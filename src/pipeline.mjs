import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { applyConfidence, applyRelatedTitleEvidence, articlePromptsWithContext, classifyWithAi, reconcileDuplicateDecisions } from "./classifier.mjs";
import { packByTokenBudget } from "./batching.mjs";
import { createAiClient } from "./ai.mjs";
import { createQuotaLedger, geminiDailyRequestLimit, isQuotaError, sharedQuotaLedger } from "./quota.mjs";
import { createCheckpointStore } from "./checkpoint.mjs";
import { createCachedAiClient } from "./request-cache.mjs";
import { excludeInaccessible, groupExcludedLocally, trustedDecisions } from "./efficiency.mjs";
import { ALUMNI_GROUP, groupDecisionArticles, reconcileMixedEventGroups, reconcileWeeklyGroups, separateConflictingEventGroups } from "./grouping.mjs";
import { applyPreviousReport, parsePreviousReport } from "./previous-report.mjs";
import { applyOfficialNewsEvidence, fetchOfficialNewsIndex, officialEvidenceForArticles } from "./official-news.mjs";
import { reviewAmbiguousArticles } from "./review.mjs";
import { applyBodyEvidenceGuards, finalQualityReview } from "./quality-review.mjs";
import { readArticles, validateCoverage, writeResult } from "./workbook.mjs";
import { buildReportDraft } from "./report-draft.mjs";
import { fetchRecentVideos, videoWindowStart } from "./youtube-videos.mjs";

function stagedPercent(progress, ranges) {
  const [start, end] = ranges[progress.phase] ?? ranges.default;
  return start + Math.round((progress.completed / Math.max(progress.total, 1)) * (end - start));
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : fallback;
}

const AUDIT_FIELDS = ["decision", "confidence", "group", "handongRole", "contentType", "handongAuthorRole", "bodyOverride", "officialSource", "reason"];

function compactDecision(item) {
  return Object.fromEntries([
    ["id", String(item.id)],
    ...AUDIT_FIELDS.filter(field => item[field] !== undefined).map(field => [field, item[field]])
  ]);
}

function usageDelta(before = {}, after = {}) {
  const beforeByModel = new Map((before.byModel ?? []).map(item => [`${item.provider}:${item.model}`, item]));
  return (after.byModel ?? []).map(item => {
    const previous = beforeByModel.get(`${item.provider}:${item.model}`) ?? {};
    return {
      provider: item.provider,
      model: item.model,
      attemptedRequests: Math.max(0, Number(item.attemptedRequests ?? 0) - Number(previous.attemptedRequests ?? 0)),
      successfulRequests: Math.max(0, Number(item.successfulRequests ?? 0) - Number(previous.successfulRequests ?? 0)),
      totalTokens: Math.max(0, Number(item.totalTokens ?? 0) - Number(previous.totalTokens ?? 0)),
      estimatedTokens: Math.max(0, Number(item.estimatedTokens ?? 0) - Number(previous.estimatedTokens ?? 0))
    };
  }).filter(item => item.attemptedRequests || item.successfulRequests || item.totalTokens || item.estimatedTokens);
}

export function createDecisionAudit() {
  let previous = new Map();
  const stages = [];
  return {
    record(stage, decisions, { provider = "rules", usageBefore, usageAfter } = {}) {
      const current = new Map(decisions.map(item => [String(item.id), compactDecision(item)]));
      const changes = [];
      for (const [id, next] of current) {
        const prior = previous.get(id);
        if (!prior) {
          changes.push({ id, after: next });
          continue;
        }
        const changedFields = AUDIT_FIELDS.filter(field => JSON.stringify(prior[field]) !== JSON.stringify(next[field]));
        if (!changedFields.length) continue;
        changes.push({
          id,
          changedFields,
          before: Object.fromEntries(changedFields.map(field => [field, prior[field]])),
          after: Object.fromEntries(changedFields.map(field => [field, next[field]]))
        });
      }
      stages.push({
        stage,
        provider,
        models: usageDelta(usageBefore, usageAfter),
        changedArticles: changes.length,
        changes
      });
      previous = current;
    },
    result() {
      return { version: 1, stages };
    }
  };
}

export function resolveFinalReviewProvenance(observed, saved, { apiBatches, requests }) {
  if (!apiBatches || requests > 0) return { ...observed, restored: false };
  const source = saved ?? (observed.providers.length ? observed : { activeProvider: null, providers: [], fallbackOccurred: false });
  return { ...source, restored: true };
}

function geminiFastAvailable(baseAi) {
  try { return baseAi.summary?.()?.available?.geminiFast === true; } catch { return false; }
}

function groqSpareAvailable(baseAi) {
  try { return baseAi.summary?.()?.available?.groqSpare === true; } catch { return false; }
}

// 최종 검수 순서: Gemini 주 모델 → Gemini 고속 모델 → Groq 120B(실행 한도 안에서) → Groq 예비 모델(별도 한도).
// 일일 한도·한도 보호로 막힌 모델은 이후 배치에서 빼고, 일시 오류는 그 배치만 다음 모델로 넘긴다.
// 모든 모델이 한도에 막히면 한도 오류를 그대로 던지고, 최종 검수는 남은 배치를 건너뛰어 기존 판정을 유지한다.
export function createFinalReviewRouter({ baseAi, preferGemini, groqAvailable, geminiFast = geminiFastAvailable(baseAi), groqSpare = groqSpareAvailable(baseAi) }) {
  const chain = [
    ...(preferGemini ? ["gemini"] : []),
    ...(preferGemini && geminiFast ? ["gemini-fast"] : []),
    ...(groqAvailable || !preferGemini ? ["groq"] : []),
    ...(groqAvailable && groqSpare ? ["groq-spare"] : [])
  ];
  const disabled = new Set();
  let quotaError;
  let activeProvider = chain[0] ?? "groq";
  let fallbackOccurred = false;
  const providers = new Set();
  async function requestGroq(provider, options) {
    let articles;
    try { articles = JSON.parse(options.input); } catch {}
    if (options.schemaName !== "final_quality_review" || !Array.isArray(articles)) return baseAi.structuredResponseFor(provider, options);
    const batches = packByTokenBudget(articles, {
      maxItems: positiveInteger(process.env.GROQ_FINAL_REVIEW_BATCH_SIZE, 6),
      tokenBudget: positiveInteger(process.env.GROQ_FINAL_REVIEW_REQUEST_BUDGET, 5000),
      optionsFor: input => ({ ...options, input: JSON.stringify(input) })
    });
    if (batches.length <= 1) return baseAi.structuredResponseFor(provider, options);
    const decisions = [];
    for (const batch of batches) {
      const result = await baseAi.structuredResponseFor(provider, { ...options, input: JSON.stringify(batch), validate: value => {
        if (!Array.isArray(value?.decisions)) throw Object.assign(new Error("최종 검수 결과 형식 오류"), { outputFormat: true, retryable: true });
      } });
      if (!Array.isArray(result?.decisions)) throw Object.assign(new Error("최종 검수 결과 형식 오류"), { outputFormat: true, retryable: true });
      decisions.push(...result.decisions);
    }
    const combined = { decisions };
    try { options.validate?.(combined); } catch (error) {
      throw Object.assign(error, { outputFormat: true, retryable: true });
    }
    return combined;
  }
  const requestFor = (provider, options) => {
    if (provider === "gemini") return baseAi.structuredResponseFor("gemini", { ...options, requestTimeoutMs: positiveInteger(process.env.GEMINI_FINAL_REVIEW_TIMEOUT_MS, 90_000), maxRetries: groqAvailable ? 1 : options.maxRetries });
    if (provider === "gemini-fast") return baseAi.structuredResponseFor("gemini-fast", { ...options, maxRetries: groqAvailable ? 1 : options.maxRetries });
    return requestGroq(provider, options);
  };
  return {
    ai: {
      async structuredResponse(options) {
        let lastError;
        const startIndex = Math.max(0, chain.indexOf(activeProvider));
        for (let index = startIndex; index < chain.length; index++) {
          const provider = chain[index];
          if (disabled.has(provider)) continue;
          try {
            const result = await requestFor(provider, options);
            providers.add(provider);
            return result;
          } catch (error) {
            if (error?.status === 413 || error?.outputFormat) throw error;
            lastError = error;
            fallbackOccurred = true;
            if (isQuotaError(error)) quotaError = error;
            if (error?.permanent || error?.dailyQuota) {
              disabled.add(provider);
              if (activeProvider === provider) activeProvider = chain.find(item => !disabled.has(item)) ?? provider;
            } else if (provider === "gemini" && activeProvider === "gemini") {
              // 주 Gemini 모델이 과부하로 실패하면 다음 배치부터는 고속 모델부터 쓴다(주 모델은 하루 요청 수가 적다).
              activeProvider = chain.find(item => item !== "gemini" && !disabled.has(item)) ?? activeProvider;
            }
          }
        }
        // 남은 모델이 일시 오류뿐이고 나머지는 한도로 막혔다면 한도 오류로 알려 남은 배치를 검수 전 판정으로 유지하게 한다.
        if (quotaError && (!lastError || !isQuotaError(lastError)) && !lastError?.permanent) throw Object.assign(quotaError, lastError ? { cause: lastError } : {});
        throw lastError ?? quotaError ?? Object.assign(new Error("최종 검수에 쓸 수 있는 AI 모델이 없습니다."), { budgetExceeded: true, dailyQuota: true, permanent: true });
      }
    },
    state() {
      return { activeProvider, providers: [...providers], fallbackOccurred };
    }
  };
}

// 일일 한도·인증 오류처럼 다시 시도해도 소용없는 20B 오류만 영구 전환 사유로 본다.
function fastModelPermanentlyUnavailable(error) {
  return error?.permanent === true || error?.dailyQuota === true;
}

// 고속 경로: (설정 시) Gemini Flash-Lite → Groq 20B → Groq 예비 모델(절반까지) → 정밀 경로(auto).
// 영구 오류(일일 한도·인증·한도 보호)가 난 모델은 이후 요청에서 빼고, 일시 오류는 그 요청만 다음 모델로 넘긴다.
export function createFastChain({ baseAi, geminiFast = geminiFastAvailable(baseAi), groqSpare = groqSpareAvailable(baseAi) }) {
  const chain = [...(geminiFast ? ["gemini-fast"] : []), "groq-fast", ...(groqSpare ? ["groq-spare"] : [])];
  const disabled = new Set();
  const used = new Set();
  let fallbackOccurred = false;
  const spareReserve = Number(process.env.GROQ_SPARE_FAST_RESERVE ?? "0.5");
  return {
    async request(options, fallback = () => baseAi.structuredResponse(options)) {
      for (const provider of chain) {
        if (disabled.has(provider)) continue;
        try {
          const result = await baseAi.structuredResponseFor(provider, provider === "groq-spare" ? { ...options, budgetReserve: Math.max(Number(options.budgetReserve ?? 0) || 0, spareReserve) } : options);
          used.add(provider);
          return result;
        } catch (error) {
          if (error?.status === 413 || error?.outputFormat) throw error;
          fallbackOccurred = true;
          if (fastModelPermanentlyUnavailable(error)) disabled.add(provider);
        }
      }
      fallbackOccurred = true;
      used.add("auto");
      return fallback();
    },
    available: () => chain.some(provider => !disabled.has(provider)),
    activeProvider: () => chain.find(provider => !disabled.has(provider)) ?? "auto",
    state: () => ({ chain, disabled: [...disabled], used: [...used], fallbackOccurred })
  };
}

export function createBalancedClassificationRouter({ baseAi, geminiFast }) {
  const fast = createFastChain({ baseAi, geminiFast });
  return {
    ai: {
      summary: () => baseAi.summary(),
      structuredResponse: options => fast.request(options)
    },
    state() {
      const state = fast.state();
      return { activeProvider: fast.activeProvider(), fallbackOccurred: state.fallbackOccurred };
    },
    providersUsed: () => fast.state().used
  };
}

function bodyArticleNeedsPrecision(article) {
  return Boolean(
    article?.possibleNamedColumn === true ||
    article?.possibleOpinionColumn === true ||
    article?.previousDecision === "미분류" ||
    article?.previousContentType === "칼럼" ||
    article?.titleHasHandongMention === true ||
    (Array.isArray(article?.relatedTitleEvidence) && article.relatedTitleEvidence.length > 0)
  );
}

function bodyReviewArticles(options) {
  if (options?.schemaName !== "body_based_final_review") return null;
  try {
    const articles = JSON.parse(options.input);
    return Array.isArray(articles) && articles.length ? articles : null;
  } catch {
    return null;
  }
}

export function bodyReviewNeedsPrecision(options) {
  const articles = bodyReviewArticles(options);
  return !articles || articles.some(bodyArticleNeedsPrecision);
}

export function createBalancedReviewRouter({ baseAi, geminiFast }) {
  const fast = createFastChain({ baseAi, geminiFast });
  let fastRequests = 0;
  let precisionRequests = 0;
  let precisionDegraded = 0;
  let fallbackOccurred = false;
  return {
    ai: {
      summary: () => baseAi.summary(),
      async structuredResponse(options) {
        const articles = bodyReviewArticles(options);
        if (!articles || !fast.available()) {
          precisionRequests++;
          return baseAi.structuredResponse({ ...options, budgetReserve: Number(process.env.BODY_REVIEW_PRECISION_RESERVE ?? "0.15") });
        }
        const precisionArticles = articles.filter(bodyArticleNeedsPrecision);
        const fastArticles = articles.filter(article => !bodyArticleNeedsPrecision(article));
        const partialOptions = input => ({ ...options, input: JSON.stringify(input), validate: value => {
          if (!Array.isArray(value?.decisions) || value.decisions.some(item => !item || typeof item !== "object")) {
            throw Object.assign(new Error("본문 재검토 결과 형식이 올바르지 않습니다."), { retryable: true, permanent: false, provider: "AI", outputFormat: true });
          }
        } });
        // 본문 재판정은 120B 실행 한도의 일부를 소제목 그룹화 몫으로 남긴다.
        const precisionReserve = Number(process.env.BODY_REVIEW_PRECISION_RESERVE ?? "0.15");
        const requestPrecision = async input => {
          precisionRequests++;
          try {
            return await baseAi.structuredResponse({ ...partialOptions(input), budgetReserve: precisionReserve });
          } catch (error) {
            // 정밀 모델이 한도에 막히거나 예비 경로까지 일시 오류이면, 건너뛰기 전에 고속 모델로 한 번 더 판정한다.
            if (error?.status === 413 || error?.outputFormat || !fast.available()) throw error;
            precisionDegraded += input.length;
            return fast.request(partialOptions(input), () => { throw error; });
          }
        };
        const requestFast = async input => {
          let fellBack = false;
          const result = await fast.request(partialOptions(input), () => { fellBack = true; return requestPrecision(input); });
          if (fellBack) fallbackOccurred = true;
          else fastRequests++;
          return result;
        };
        const validateResult = result => {
          try {
            options.validate?.(result);
          } catch (error) {
            throw Object.assign(error, { retryable: true, permanent: false, provider: "AI", outputFormat: true });
          }
          return result;
        };
        if (!fastArticles.length) return validateResult(await requestPrecision(precisionArticles));
        if (!precisionArticles.length) return validateResult(await requestFast(fastArticles));
        const requireDecisions = result => {
          if (!Array.isArray(result?.decisions) || result.decisions.some(item => !item || typeof item !== "object")) {
            throw Object.assign(new Error("본문 재검토 결과 형식이 올바르지 않습니다."), { retryable: true, permanent: false, provider: "AI", outputFormat: true });
          }
          return result.decisions;
        };
        // 정밀(120B)과 고속 모델은 한도가 따로라 동시에 요청한다.
        const [precisionResult, fastResult] = await Promise.all([requestPrecision(precisionArticles), requestFast(fastArticles)]);
        const decisionsById = new Map([...requireDecisions(precisionResult), ...requireDecisions(fastResult)].map(item => [String(item.id), item]));
        const combined = { decisions: articles.map(article => decisionsById.get(String(article.id))).filter(Boolean) };
        return validateResult(combined);
      }
    },
    state() {
      return { fastAvailable: fast.available(), fastRequests, precisionRequests, ...(precisionDegraded ? { precisionDegraded } : {}), fallbackOccurred: fallbackOccurred || fast.state().fallbackOccurred };
    },
    providersUsed: () => fast.state().used
  };
}

export function estimateArticleWorkload(articleCount, uniqueArticles = articleCount, { hybridFinalReview = false, balanced = false } = {}) {
  const unique = Math.max(0, positiveInteger(uniqueArticles, 0));
  const groqDailyTokens = positiveInteger(process.env.GROQ_DAILY_TOKEN_BUDGET, 200_000);
  const geminiDailyRequests = positiveInteger(process.env.GEMINI_DAILY_REQUEST_BUDGET, 20);
  const likelyBodyReviews = Math.min(unique, Math.max(30, Math.ceil(unique * (balanced ? 0.58 : 0.25))));
  const likelyFinalReviews = Math.min(unique, 60);
  const groqFinalRequests = hybridFinalReview ? 0 : Math.ceil(likelyFinalReviews / 6);
  const groqRequests = Math.ceil(unique / 12) + Math.ceil(likelyBodyReviews / 3) + (2 * Math.ceil(unique / 50)) + groqFinalRequests + (unique ? 4 : 0);
  const geminiRequests = hybridFinalReview
    ? Math.ceil(likelyFinalReviews / 8)
    : Math.ceil(unique / 40) + Math.ceil(likelyBodyReviews / 5) + (2 * Math.ceil(unique / 50)) + Math.ceil(likelyFinalReviews / 8) + (unique ? 4 : 0);
  const fullGroqTokens = unique ? 15_000 + (unique * 900) + (hybridFinalReview ? 0 : likelyFinalReviews * 550) : 0;
  const likelyFastBodyReviews = balanced ? Math.ceil(likelyBodyReviews * 0.65) : 0;
  const fastModelTokens = balanced && unique ? 6_000 + (unique * 420) + (likelyFastBodyReviews * 1_700) : 0;
  const estimatedTokens = balanced && unique
    ? 12_000 + (Math.ceil(likelyBodyReviews * 0.35) * 1_700) + (unique * 150)
    : fullGroqTokens;
  // Groq 무료 등급의 일일 토큰 한도는 모델별로 따로 적용되므로 20B와 120B를 각각 비교한다.
  const warningThreshold = groqDailyTokens * 0.9;
  return {
    inputArticles: articleCount,
    uniqueArticles: unique,
    strategy: balanced ? "balanced-quality" : hybridFinalReview ? "groq-with-gemini-final-review" : "single-provider",
    groq: {
      estimatedRequests: groqRequests,
      estimatedTokens,
      fastModelEstimatedTokens: fastModelTokens,
      totalEstimatedTokens: estimatedTokens + fastModelTokens,
      dailyTokenBudget: groqDailyTokens,
      likelyExceedsDailyTokens: estimatedTokens > warningThreshold,
      fastModelLikelyExceedsDailyTokens: balanced && fastModelTokens > warningThreshold
    },
    gemini: { estimatedRequests: geminiRequests, estimatedTokens, dailyRequestBudget: geminiDailyRequests, likelyExceedsDailyRequests: geminiRequests > geminiDailyRequests }
  };
}

// 아직 시작하지 않은 단계의 배치 수를 추정한다. 각 단계가 시작되면 실제 배치 수로 바뀐다.
// 비율은 estimateArticleWorkload와 같은 보수적 가정이며, 전체 남은 시간 계산에만 쓴다.
export function planStageWork({
  uniqueArticles = 0,
  aiCandidates,
  classificationBatches,
  fetchArticles,
  includedArticles,
  balanced = false,
  classificationBatchSize = 12,
  bodyReviewMax = 250,
  bodyReviewBatchSize = 3,
  groupingBatchSize = 50,
  finalReviewMax = 60,
  finalReviewBatchSize = 8
} = {}) {
  const unique = Math.max(0, positiveInteger(uniqueArticles, 0));
  const candidates = Number.isInteger(aiCandidates) && aiCandidates >= 0 ? Math.min(unique, aiCandidates) : unique;
  const likelyFetch = Number.isInteger(fetchArticles) ? fetchArticles
    : Math.min(Math.max(0, bodyReviewMax), candidates, Math.max(Math.min(30, candidates), Math.ceil(candidates * (balanced ? 0.58 : 0.25))));
  const included = Number.isInteger(includedArticles) ? includedArticles : Math.ceil(unique * 0.35);
  const ceilDiv = (value, size) => value > 0 ? Math.ceil(value / Math.max(1, size)) : 0;
  return {
    classifying: Number.isInteger(classificationBatches) ? classificationBatches : ceilDiv(candidates, classificationBatchSize),
    "reviewing:fetch": likelyFetch,
    "reviewing:review": ceilDiv(likelyFetch, bodyReviewBatchSize),
    "grouping:local": ceilDiv(included, groupingBatchSize),
    "grouping:assign": included > 0 ? 1 : 0,
    quality: ceilDiv(Math.min(unique, Math.max(0, finalReviewMax)), finalReviewBatchSize)
  };
}

export async function estimateWorkbookWorkload(inputPath, { providerMode = "auto" } = {}) {
  const data = await readArticles(path.resolve(inputPath));
  const unique = new Set(data.articles.map(row => [row[2] ?? "", row[10] ?? ""].map(value => String(value).normalize("NFKC").replace(/[‘’“”"']/g, "").replace(/\s+/g, " ").trim().toLowerCase()).join("|"))).size;
  const hybridFinalReview = providerMode === "auto" && Boolean(process.env.GEMINI_API_KEY) && Boolean(process.env.GROQ_API_KEY) && process.env.GEMINI_FINAL_REVIEW !== "0";
  const balanced = hybridFinalReview && process.env.AI_BALANCED_MODE !== "0";
  const activeProviders = providerMode === "compare" ? ["groq", "gemini"]
    : providerMode === "groq" ? ["groq"]
      : [process.env.GROQ_API_KEY ? "groq" : "gemini", ...(hybridFinalReview ? ["gemini"] : [])];
  return { ...estimateArticleWorkload(data.articles.length, unique, { hybridFinalReview, balanced }), providerMode, activeProviders, quota: quotaSnapshot() };
}

// 전역 재정리 뒤에도 동문 기사는 사건과 관계없이 한 소제목에 모은다.
// 본문에서 규칙으로 확인한 한동대 핵심 역할(타 기관 대회 최고상 수상, 대표 본문으로 확인한 반복 보도 묶음)은
// 제목만 보고 '단순 참가'로 판단하기 쉬운 최종 검수가 뒤집지 못하게 한다. 소제목·사유 같은 다른 변경은 그대로 둔다.
// 이번 실행이 일일 한도 보호 때문에 건너뛴 작업을 한곳에 모은다. 화면과 판정 이력에서 확인한다.
// 서버가 기억하는 모델별 오늘 사용량(재시작 뒤에는 한도 초과 응답을 받을 때까지 0으로 시작한다).
export function quotaSnapshot(env = process.env) {
  const groqModels = [env.GROQ_MODEL ?? "openai/gpt-oss-120b", env.GROQ_FALLBACK_MODEL ?? "openai/gpt-oss-20b", env.GROQ_SPARE_MODEL ?? "qwen/qwen3.8-27b"].filter(Boolean);
  const fastModel = env.GEMINI_FAST_MODEL || "";
  const geminiModels = env.GEMINI_API_KEY ? [env.GEMINI_MODEL ?? "gemini-3.5-flash", fastModel].filter(Boolean) : [];
  // 작업은 별도 워커에서 돌므로 파일을 다시 읽어 최신 사용량을 보여 준다.
  const ledger = env.AI_QUOTA_LEDGER_PATH ? createQuotaLedger({ filePath: env.AI_QUOTA_LEDGER_PATH }) : sharedQuotaLedger();
  return ledger.snapshot({ groqModels: env.GROQ_API_KEY ? [...new Set(groqModels)] : [], geminiModels, geminiLimitFor: model => geminiDailyRequestLimit(model, { fastModel, env }) });
}

export function finalReviewProviderName(provider) {
  return provider === "gemini" ? "Gemini" : provider === "gemini-fast" ? "Gemini 고속 모델" : provider === "groq-spare" ? "Groq 예비 모델" : "Groq 120B";
}

export function dailyBudgetReport(summary = {}, { review = {}, quality = {}, groupingQuotaFallbacks = 0 } = {}) {
  const budget = summary.budget ?? {};
  return {
    share: budget.share ?? null,
    exhaustedModels: budget.exhaustedModels ?? [],
    skippedRequests: budget.skippedRequests ?? {},
    geminiOverloadRetries: budget.geminiOverloadRetries ?? 0,
    geminiOverloadWaitMs: budget.geminiOverloadWaitMs ?? 0,
    reviewKeptFirstPass: review.quotaSkipped ?? 0,
    finalReviewKeptBefore: quality.quotaSkipped ?? 0,
    groupingFallbackBatches: groupingQuotaFallbacks,
    limited: Boolean((review.quotaSkipped ?? 0) || (quality.quotaSkipped ?? 0) || groupingQuotaFallbacks)
  };
}

// 판정·소제목은 그대로 두고 공식 뉴스 연결 정보만 채운다.
export function attachOfficialIds(decisions, officialEvidence) {
  return decisions.map(item => {
    const evidence = officialEvidence?.get?.(String(item.id));
    if (!evidence || item.officialId != null) return item;
    return { ...item, officialId: evidence.id, officialTitle: evidence.title, officialUrl: evidence.url, officialPublishedAt: evidence.publishedAt };
  });
}

export function keepBodyVerifiedRoles(before, after) {
  const beforeById = new Map(before.map(item => [String(item.id), item]));
  return after.map(item => {
    const previous = beforeById.get(String(item.id));
    if (previous?.bodyVerifiedRole !== true) return item;
    if (previous.decision === "분류" && item.decision !== "분류") {
      return { ...item, decision: "분류", handongRole: previous.handongRole, bodyOverride: true, bodyVerifiedRole: true,
        reason: `본문에서 확인한 한동대 역할을 최종 검수 판정보다 우선함: ${previous.reason ?? ""}`.trim() };
    }
    return item.bodyVerifiedRole === true ? item : { ...item, bodyVerifiedRole: true };
  });
}

export function lockAlumniGroup(decisions) {
  return decisions.map(item => item.decision === "분류" && item.handongRole === "동문" && item.group !== ALUMNI_GROUP
    ? { ...item, group: ALUMNI_GROUP }
    : item);
}

export async function classifyWorkbook({ inputPath, outputPath, ai, provider, previousReport = "", includeDecisions = false, checkpointPath, onProgress = () => {}, onPauseCheck = async () => {} }) {
  const config = JSON.parse(await fs.readFile(new URL("../config/classification.json", import.meta.url), "utf8"));
  const threshold = Number(process.env.CLASSIFICATION_CONFIDENCE ?? "0.80");
  await onPauseCheck();
  onProgress({ stage: "reading", percent: 4, message: "Excel 파일을 읽고 있습니다." });
  const data = await readArticles(path.resolve(inputPath));
  onProgress({ stage: "reading", percent: 7, message: "한동대학교 공식 뉴스 목록을 확인하고 있습니다." });
  let officialNews = { items: [], fetchedPages: 0, failedPages: 0 };
  let officialNewsAvailable = false;
  try {
    officialNews = await fetchOfficialNewsIndex();
    officialNewsAvailable = true;
  } catch {}
  const officialEvidence = officialEvidenceForArticles(data.articles, officialNews.items);
  onProgress({
    stage: "reading",
    percent: 8,
    message: officialNewsAvailable
      ? `공식 뉴스 목록에서 ${officialEvidence.size}개 기사 근거를 확인했습니다.`
      : "공식 뉴스 목록에 접속하지 못해 기존 제목·본문 기준으로 계속합니다."
  });
  let checkpoint;
  const baseAi = createCachedAiClient(ai ?? createAiClient(), () => checkpoint);
  const efficientMode = process.env.AI_EFFICIENT_MODE !== "0";
  const previousItems = parsePreviousReport(previousReport);
  const preclassified = efficientMode ? trustedDecisions(data.articles, officialEvidence, previousItems) : [];
  const selectedAi = provider ? {
    structuredResponse: options => baseAi.structuredResponseFor(provider, options),
    summary: () => ({ ...baseAi.summary(), forcedProvider: provider })
  } : baseAi;
  const balancedMode = !provider && !ai && Boolean(process.env.GEMINI_API_KEY) && Boolean(process.env.GROQ_API_KEY) &&
    process.env.AI_BALANCED_MODE !== "0" && process.env.GEMINI_FINAL_REVIEW !== "0" &&
    typeof baseAi.structuredResponseFor === "function";
  const classificationRouter = balancedMode ? createBalancedClassificationRouter({ baseAi }) : null;
  const classificationAi = classificationRouter?.ai ?? selectedAi;
  const reviewRouter = balancedMode ? createBalancedReviewRouter({ baseAi }) : null;
  const reviewAi = reviewRouter?.ai ?? selectedAi;
  let plan;
  const planInputs = {};
  const actualBatches = {};
  const updatePlan = inputs => {
    Object.assign(planInputs, inputs);
    if (!Number.isInteger(planInputs.uniqueArticles)) return;
    plan = {
      profile: balancedMode ? "balanced" : (provider ?? effectiveProvider),
      uniqueArticles: planInputs.uniqueArticles,
      units: { ...planStageWork({ ...planInputs, balanced: balancedMode, classificationBatchSize, bodyReviewMax: Number(process.env.BODY_REVIEW_MAX ?? "250"), bodyReviewBatchSize, groupingBatchSize, finalReviewMax: Number(process.env.FINAL_REVIEW_MAX ?? "120"), finalReviewBatchSize }), ...actualBatches }
    };
  };
  const recordActualBatches = (key, total) => {
    if (Number.isInteger(total)) actualBatches[key] = total;
    updatePlan({});
  };
  const report = progress => onProgress({ ...progress, usage: selectedAi.summary().usage, ...(plan ? { plan } : {}) });
  const effectiveProvider = provider ?? process.env.AI_PRIMARY_PROVIDER ?? "groq";
  const useGeminiForFinalReview = !provider && Boolean(process.env.GEMINI_API_KEY) && process.env.GEMINI_FINAL_REVIEW !== "0" && typeof baseAi.structuredResponseFor === "function";
  const initialFinalReviewProvider = useGeminiForFinalReview ? "gemini" : effectiveProvider;
  const finalReviewRouter = provider || typeof baseAi.structuredResponseFor !== "function"
    ? null
    : createFinalReviewRouter({ baseAi, preferGemini: useGeminiForFinalReview, groqAvailable: Boolean(process.env.GROQ_API_KEY) });
  const finalReviewAi = finalReviewRouter?.ai ?? selectedAi;
  const classificationBatchSize = Number(effectiveProvider === "groq"
    ? (process.env.GROQ_CLASSIFICATION_BATCH_SIZE ?? "12")
    : (process.env.GEMINI_CLASSIFICATION_BATCH_SIZE ?? "40"));
  const groupingBatchSize = Number(effectiveProvider === "groq"
    ? (process.env.GROQ_GROUPING_BATCH_SIZE ?? "50")
    : (process.env.GEMINI_GROUPING_BATCH_SIZE ?? "50"));
  const bodyReviewBatchSize = Number(effectiveProvider === "groq"
    ? (process.env.GROQ_BODY_REVIEW_BATCH_SIZE ?? "3")
    : (process.env.GEMINI_BODY_REVIEW_BATCH_SIZE ?? "5"));
  const bodyReviewTokenBudget = effectiveProvider === "groq" ? Number(process.env.GROQ_REVIEW_REQUEST_BUDGET ?? "5000") : Infinity;
  const finalReviewBatchSize = Number(initialFinalReviewProvider === "groq"
    ? (process.env.GROQ_FINAL_REVIEW_BATCH_SIZE ?? "6")
    : (process.env.GEMINI_FINAL_REVIEW_BATCH_SIZE ?? "8"));
  const finalReviewTokenBudget = initialFinalReviewProvider === "groq" ? Number(process.env.GROQ_FINAL_REVIEW_REQUEST_BUDGET ?? "5000") : Infinity;
  const classificationTokenBudget = effectiveProvider === "groq" ? Number(process.env.GROQ_CLASSIFICATION_REQUEST_BUDGET ?? "5000") : Infinity;
  const groupingTokenBudget = effectiveProvider === "groq" ? Number(process.env.GROQ_GROUPING_REQUEST_BUDGET ?? "5000") : Infinity;
  const fastGeminiReady = balancedMode && geminiFastAvailable(baseAi);
  // Gemini 고속 모델과 Groq 20B는 한도가 따로라 두 배치를 동시에 보내도 서로 기다리지 않는다.
  const classificationConcurrency = positiveInteger(process.env.CLASSIFICATION_CONCURRENCY, fastGeminiReady ? 2 : (effectiveProvider === "groq" ? 1 : 2));
  const inputHash = createHash("sha256").update(await fs.readFile(path.resolve(inputPath))).digest("hex");
  const checkpointFingerprint = createHash("sha256").update(JSON.stringify({
    version: 13,
    inputHash,
    provider: provider ?? "auto",
    config,
    threshold,
    classificationBatchSize,
    groupingBatchSize,
    bodyReviewBatchSize,
    bodyReviewTokenBudget,
    classificationTokenBudget,
    groupingTokenBudget,
    finalReviewBatchSize,
    finalReviewTokenBudget,
    balancedMode,
    bodyReviewMax: process.env.BODY_REVIEW_MAX ?? "250",
    bodyReviewChars: process.env.BODY_REVIEW_CHARS ?? "1200",
    bodyFetchConcurrency: process.env.BODY_FETCH_CONCURRENCY ?? "6",
    models: [process.env.GROQ_MODEL, process.env.GROQ_FALLBACK_MODEL, process.env.GEMINI_MODEL, process.env.GEMINI_FAST_MODEL]
  })).digest("hex");
  // Keep the existing fingerprint so users can reuse their paid-for completed batches.
  checkpoint = await createCheckpointStore(checkpointPath, checkpointFingerprint);
  const audit = createDecisionAudit();

  await onPauseCheck();
  report({ stage: "deduplicating", percent: 10, message: `${data.articles.length}개 기사를 정리하고 있습니다.` });
  let usageBefore = selectedAi.summary().usage;
  const classified = await classifyWithAi(data.articles, { ai: classificationAi, config, preclassified, batchSize: classificationBatchSize, requestTokenBudget: classificationTokenBudget, concurrency: classificationConcurrency, resumeState: checkpoint.get("classification"), onCheckpoint: state => checkpoint.save("classification", state), onPauseCheck, onProgress: batch => {
    updatePlan({ uniqueArticles: batch.uniqueArticles, aiCandidates: batch.candidates });
    recordActualBatches("classifying", batch.total);
    const percent = 12 + Math.round((batch.completed / Math.max(batch.total, 1)) * 68);
    report({ stage: "classifying", percent, message: `${balancedMode ? (fastGeminiReady ? "고속 모델 1차 분류" : "Groq 20B 1차 분류") : "AI 분류"} ${batch.completed}/${batch.total} 배치`, ...batch });
  } });
  let decisions = classified.decisions;
  const classificationProvider = balancedMode
    ? (classificationRouter.providersUsed().join(" → ") || classificationRouter.state().activeProvider)
    : effectiveProvider;
  audit.record("classification", decisions, { provider: classificationProvider, usageBefore, usageAfter: selectedAi.summary().usage });
  decisions = applyConfidence(decisions, threshold);
  decisions = applyOfficialNewsEvidence(decisions.filter(item => item.decision !== "기보고"), officialEvidence)
    .concat(decisions.filter(item => item.decision === "기보고"));
  audit.record("confidence-and-official-evidence", decisions);
  updatePlan({ includedArticles: decisions.filter(item => item.decision === "분류" && !(efficientMode && item.officialSource)).length });
  report({ stage: "reviewing", percent: 81, message: "애매한 기사의 본문을 확인하고 있습니다." });
  usageBefore = selectedAi.summary().usage;
  await onPauseCheck();
  const reviewed = await reviewAmbiguousArticles(data.articles, decisions, { ai: reviewAi, config, excludeAccessFailures: true, batchSize: bodyReviewBatchSize, requestTokenBudget: bodyReviewTokenBudget, resumeState: checkpoint.get("review"), onCheckpoint: state => checkpoint.save("review", state), onPauseCheck, onProgress: progress => {
    if (progress.phase === "fetch") updatePlan({ fetchArticles: progress.total });
    recordActualBatches(`reviewing:${progress.phase}`, progress.total);
    const percent = stagedPercent(progress, { fetch: [81, 83], review: [83, 86], default: [81, 86] });
    report({ stage: "reviewing", percent, message: progress.phase === "fetch" ? `기사 본문 확인 ${progress.completed}/${progress.total}` : `${balancedMode ? "본문 위험도별 재판정" : "본문 기반 재판정"} ${progress.completed}/${progress.total} 배치`, ...progress });
  } });
  decisions = applyRelatedTitleEvidence(reviewed.decisions, articlePromptsWithContext(data.articles));
  decisions = excludeInaccessible(decisions, reviewed.evidence);
  const reviewProvider = balancedMode
    ? `balanced(${reviewRouter.state().fastRequests} fast/${reviewRouter.state().precisionRequests} precision)`
    : effectiveProvider;
  audit.record("body-and-related-title-review", decisions, { provider: reviewProvider, usageBefore, usageAfter: selectedAi.summary().usage });
  report({ stage: "grouping", percent: 87, message: "분류 기사 소제목을 동적으로 만들고 있습니다." });
  usageBefore = selectedAi.summary().usage;
  await onPauseCheck();
  const fixed = efficientMode ? decisions.filter(item => item.officialSource && item.decision === "분류") : [];
  const fixedIds = new Set(fixed.map(item => String(item.id)));
  let groupingQuotaFallbacks = 0;
  decisions = await groupDecisionArticles(data.articles, decisions.filter(item => !fixedIds.has(String(item.id))), "분류", { ai: selectedAi, onQuotaFallback: () => { groupingQuotaFallbacks++; }, batchSize: groupingBatchSize, requestTokenBudget: groupingTokenBudget, resumeState: checkpoint.get("grouping-included"), onCheckpoint: state => checkpoint.save("grouping-included", state), onPauseCheck, onProgress: progress => {
    recordActualBatches(`grouping:${progress.phase}`, progress.total);
    const percent = stagedPercent(progress, { local: [87, 88], assign: [89, 90], default: [88, 89] });
    report({ stage: "grouping", percent, message: `분류 소제목 ${progress.phase === "assign" ? "범용 그룹 재검토" : "생성"} ${progress.completed}/${progress.total}`, ...progress });
  } });
  decisions = decisions.concat(fixed);
  await onPauseCheck();
  if (efficientMode) decisions = groupExcludedLocally(data.articles, decisions);
  else decisions = await groupDecisionArticles(data.articles, decisions, "제외", { ai: selectedAi, onQuotaFallback: () => { groupingQuotaFallbacks++; }, batchSize: groupingBatchSize, requestTokenBudget: groupingTokenBudget, resumeState: checkpoint.get("grouping-excluded"), onCheckpoint: state => checkpoint.save("grouping-excluded", state), onPauseCheck, onProgress: progress => {
    const percent = stagedPercent(progress, { local: [90, 91], assign: [92, 93], default: [91, 92] });
    report({ stage: "grouping", percent, message: `제외 소제목 ${progress.phase === "assign" ? "범용 그룹 재검토" : "생성"} ${progress.completed}/${progress.total}`, ...progress });
  } });
  decisions = reconcileMixedEventGroups(data.articles, decisions);
  audit.record("initial-grouping", decisions, { provider: effectiveProvider, usageBefore, usageAfter: selectedAi.summary().usage });
  report({ stage: "quality", percent: 93, message: `${initialFinalReviewProvider === "gemini" ? "Gemini" : "Groq"}가 판정과 소제목의 위험 항목을 최종 검수하고 있습니다.` });
  usageBefore = selectedAi.summary().usage;
  await onPauseCheck();
  const decisionsBeforeFinalReview = decisions;
  const quality = await finalQualityReview(data.articles, decisions, {
    ai: finalReviewAi,
    config,
    evidence: reviewed.evidence,
    batchSize: finalReviewBatchSize,
    requestTokenBudget: finalReviewTokenBudget,
    resumeState: checkpoint.get("final-quality"),
    onCheckpoint: state => checkpoint.save("final-quality", state),
    onPauseCheck,
    onProgress: progress => {
      const currentProvider = finalReviewRouter?.state().activeProvider ?? initialFinalReviewProvider;
      recordActualBatches("quality", progress.total);
      const percent = 93 + Math.round((progress.completed / Math.max(progress.total, 1)) * 4);
      report({ stage: "quality", percent, message: `${finalReviewProviderName(currentProvider)} 최종 품질 검수 ${progress.completed}/${progress.total} 배치`, ...progress });
    }
  });
  const observedFinalReview = finalReviewRouter?.state() ?? { activeProvider: initialFinalReviewProvider, providers: [initialFinalReviewProvider], fallbackOccurred: false };
  const finalReviewState = resolveFinalReviewProvenance(observedFinalReview, checkpoint.get("final-review-provider"), {
    apiBatches: quality.metrics.apiBatches,
    requests: Math.max(0, Number(selectedAi.summary().usage?.attemptedRequests ?? 0) - Number(usageBefore?.attemptedRequests ?? 0))
  });
  if (!finalReviewState.restored && quality.metrics.apiBatches) await checkpoint.save("final-review-provider", observedFinalReview);
  const finalReviewProviderLabel = finalReviewState.restored ? "checkpoint" : finalReviewState.providers.join(" → ") || finalReviewState.activeProvider;
  audit.record("final-quality-review", quality.decisions, { provider: finalReviewProviderLabel, usageBefore, usageAfter: selectedAi.summary().usage });
  // 최종 검수 결과에는 공식 뉴스 연결이 빠질 수 있다. 서로 다른 공식 사건이 전역 통합에서 합쳐지지 않도록 다시 붙인다.
  decisions = lockAlumniGroup(reconcileWeeklyGroups(data.articles, attachOfficialIds(keepBodyVerifiedRoles(decisionsBeforeFinalReview, quality.decisions), officialEvidence)));
  decisions = excludeInaccessible(decisions, reviewed.evidence);
  decisions = applyBodyEvidenceGuards(data.articles, decisions, reviewed.evidence);
  decisions = reconcileDuplicateDecisions(data.articles, decisions);
  audit.record("final-reconciliation", decisions);
  // 소제목은 후보를 좁히는 용도이며, 각 기사가 보고 항목과 같은 사건인지 다시 확인한다.
  const previous = applyPreviousReport(data.articles, decisions, previousItems);
  // 최종 불변식: 기보고 처리 뒤에도 한 소제목에 서로 다른 공식 사건·협력 대학이 섞이지 않게 한 번 더 확인한다.
  decisions = separateConflictingEventGroups(data.articles, reconcileDuplicateDecisions(data.articles, previous.decisions));
  if (previousItems.length) audit.record("previous-report", decisions);
  validateCoverage(data.articles, decisions);
  await onPauseCheck();
  report({ stage: "writing", percent: 98, message: "결과 Excel을 만들고 있습니다." });
  // 보고 목록 초안: 이번 주 분류(기보고 제외)에서 사건마다 기사 하나를 언론사 등급·다양성 기준으로 고른다.
  // '최근 업로드된 한동대 동영상/Shorts' 구역: 공식 유튜브 채널의 이번 주 영상 제목. 못 가져오면 구역 없이 만든다.
  const recentVideos = await fetchRecentVideos({ since: videoWindowStart(data.articles) });
  const reportDraft = buildReportDraft(data.articles, decisions, { evidence: reviewed.evidence, videos: recentVideos.videos });
  const workbook = await writeResult({ ...data, decisions, reportDraft, outputPath: path.resolve(outputPath) });
  const counts = decisions.reduce((result, item) => {
    result[item.decision] = (result[item.decision] ?? 0) + 1;
    return result;
  }, {});

  report({ stage: "complete", percent: 100, message: "분류가 완료되었습니다." });
  return {
    outputPath: path.resolve(outputPath),
    mode: "ai",
    ai: selectedAi.summary(),
    threshold,
    metrics: classified.metrics,
    review: reviewed.metrics,
    grouping: { quotaFallbackBatches: groupingQuotaFallbacks },
    budget: dailyBudgetReport(selectedAi.summary(), { review: reviewed.metrics, quality: quality.metrics, groupingQuotaFallbacks }),
    quality: { ...quality.metrics, restored: finalReviewState.restored, provider: finalReviewState.activeProvider, providers: finalReviewState.providers, fallbackOccurred: finalReviewState.fallbackOccurred },
    audit: audit.result(),
    previousReport: { items: previousItems.length, matchedArticles: decisions.filter(item => item.decision === "기보고").length, directMatches: previous.direct },
    officialNews: { available: officialNewsAvailable, matchedArticles: officialEvidence.size, indexedArticles: officialNews.items.length, fetchedPages: officialNews.fetchedPages, failedPages: officialNews.failedPages },
    ...(includeDecisions ? { decisions } : {}),
    counts,
    reportDraft: { markdown: reportDraft.markdown, entries: reportDraft.entries.length, videos: reportDraft.videos.length, videosAvailable: recentVideos.available },
    sheets: workbook.worksheets.map(sheet => sheet.name)
  };
}
