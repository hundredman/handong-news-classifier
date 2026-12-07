import { geminiDailyRequestLimit, groqDailyTokenLimit, isQuotaError, sharedQuotaLedger, usedFromGroqQuotaMessage } from "./quota.mjs";

const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta/models";
const GROQ_API = "https://api.groq.com/openai/v1/chat/completions";

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// AI 응답 형식 검증 실패는 같은 체크포인트에서 다시 요청하면 해결될 수 있으므로 재개 가능 오류로 표시한다.
function validatedResult(options, result, provider) {
  try {
    options.validate?.(result);
  } catch (error) {
    if (error && typeof error === "object") {
      error.retryable ??= true;
      error.permanent ??= false;
      error.provider ??= provider;
      error.outputFormat ??= true;
    }
    throw error;
  }
  return result;
}

function retryable(status, detail = "") {
  if (dailyQuotaExceeded(detail)) return false;
  return status === 429 || status === 408 || status >= 500 || (status === 400 && /json_validate_failed|does not match the expected schema/i.test(detail));
}

function dailyQuotaExceeded(detail) {
  return /GenerateRequestsPerDay|quotaId[^}]*PerDay|tokens per day\s*\(TPD\)|requests per day\s*\(RPD\)|\b(?:TPD|RPD)\b[^}]*limit/i.test(detail);
}

function durationMilliseconds(value) {
  let total = 0;
  let matched = false;
  for (const match of String(value).matchAll(/([\d.]+)\s*(ms|h|m|s)/gi)) {
    matched = true;
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    total += amount * (unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : unit === "s" ? 1000 : 1);
  }
  return matched ? Math.ceil(total) : 0;
}

function retryDelay(response, detail, attempt, provider) {
  const configuredSafetyMs = Number(process.env.GROQ_RATE_LIMIT_SAFETY_MS ?? "3000");
  const rateLimitSafetyMs = provider === "Groq" && response.status === 429 && Number.isFinite(configuredSafetyMs) && configuredSafetyMs >= 0
    ? configuredSafetyMs
    : 0;
  const retryAfter = Number(response.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000 + rateLimitSafetyMs;
  const messageDelay = detail.match(/(?:retry|try again) in\s+([\d.]+(?:\s*(?:ms|h|m|s)[\d.\s]*)+)/i);
  if (messageDelay) {
    const parsed = durationMilliseconds(messageDelay[1]);
    if (parsed > 0) return parsed + rateLimitSafetyMs;
  }
  return Math.min(30_000, 800 * (2 ** attempt)) + rateLimitSafetyMs;
}

async function requestWithRetry(run, provider, retries, waitImpl = wait, { rateLimitRetries = retries } = {}) {
  let lastError;
  const maximumRetries = Math.max(retries, rateLimitRetries);
  for (let attempt = 0; attempt <= maximumRetries; attempt++) {
    let response;
    try {
      response = await run();
    } catch (cause) {
      lastError = new Error(`${provider} 네트워크 요청이 시간 초과되었거나 연결에 실패했습니다: ${cause.message}`);
      lastError.provider = provider;
      lastError.permanent = false;
      if (attempt >= retries) throw lastError;
      await waitImpl(800 * (2 ** attempt));
      continue;
    }
    if (response.ok) return response;
    const detail = (await response.text()).slice(0, 1200);
    const isDailyQuota = dailyQuotaExceeded(detail);
    const quotaKind = /tokens per day|\bTPD\b/i.test(detail) ? "토큰" : "요청";
    lastError = isDailyQuota
      ? new Error(`${provider} 일일 무료 ${quotaKind} 한도를 모두 사용했습니다. 할당량이 갱신된 뒤 다시 실행하거나 유료 등급을 사용해 주세요.`)
      : new Error(`${provider} API 오류 (${response.status}): ${detail}`);
    lastError.detail = detail;
    lastError.provider = provider;
    lastError.status = response.status;
    lastError.dailyQuota = isDailyQuota;
    lastError.permanent = isDailyQuota || response.status === 401 || response.status === 403;
    const schemaFailure = response.status === 400 && /json_validate_failed|does not match the expected schema/i.test(detail);
    if (schemaFailure) {
      lastError.message = `${provider}가 올바른 JSON 형식을 생성하지 못했습니다. 배치를 나눠 자동 복구합니다.`;
      lastError.outputFormat = true;
      lastError.retryable = true;
    }
    const allowedRetries = response.status === 429 && !isDailyQuota ? rateLimitRetries : retries;
    if (!retryable(response.status, detail) || attempt >= allowedRetries || (schemaFailure && attempt >= 1)) throw lastError;
    await waitImpl(retryDelay(response, detail, attempt, provider));
  }
  throw lastError;
}

function positiveTimeout(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function geminiText(response) {
  const text = response.candidates?.[0]?.content?.parts?.map(part => part.text ?? "").join("");
  if (!text) {
    const reason = response.promptFeedback?.blockReason ?? response.candidates?.[0]?.finishReason ?? "응답 없음";
    throw new Error(`Gemini 응답 본문을 찾지 못했습니다: ${reason}`);
  }
  return text;
}

export function estimateGroqTokens({ instructions = "", input = "", schema = {} }) {
  const bytes = Buffer.byteLength(`${instructions}\n${input}\n${JSON.stringify(schema)}`, "utf8");
  return Math.max(1, Math.ceil(bytes / 3) + 600);
}

function numeric(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function usageFromPayload(provider, payload) {
  if (provider === "Groq") {
    const usage = payload?.usage ?? {};
    const promptTokens = numeric(usage.prompt_tokens);
    const completionTokens = numeric(usage.completion_tokens);
    const reasoningTokens = numeric(usage.completion_tokens_details?.reasoning_tokens);
    return { promptTokens, completionTokens, reasoningTokens, totalTokens: numeric(usage.total_tokens) || promptTokens + completionTokens };
  }
  const usage = payload?.usageMetadata ?? {};
  const promptTokens = numeric(usage.promptTokenCount);
  const completionTokens = numeric(usage.candidatesTokenCount);
  const reasoningTokens = numeric(usage.thoughtsTokenCount);
  return { promptTokens, completionTokens, reasoningTokens, totalTokens: numeric(usage.totalTokenCount) || promptTokens + completionTokens + reasoningTokens };
}

function createUsageTracker() {
  const total = { attemptedRequests: 0, successfulRequests: 0, reportedRequests: 0, estimatedTokens: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 };
  const byModel = new Map();
  const bucketFor = (provider, model) => {
    const key = `${provider}:${model}`;
    if (!byModel.has(key)) byModel.set(key, { provider, model, attemptedRequests: 0, successfulRequests: 0, reportedRequests: 0, estimatedTokens: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 });
    return byModel.get(key);
  };
  const add = (target, values) => {
    for (const [key, value] of Object.entries(values)) target[key] += value;
  };
  return {
    attempt(provider, model, estimatedTokens) {
      const values = { attemptedRequests: 1, estimatedTokens: numeric(estimatedTokens) };
      add(total, values);
      add(bucketFor(provider, model), values);
    },
    success(provider, model, payload) {
      const measured = usageFromPayload(provider, payload);
      const values = { successfulRequests: 1, reportedRequests: measured.totalTokens > 0 ? 1 : 0, ...measured };
      add(total, values);
      add(bucketFor(provider, model), values);
    },
    summary() {
      const allSuccessfulUsageReported = total.reportedRequests === total.successfulRequests && total.successfulRequests > 0;
      const noUnmeasuredRetries = total.attemptedRequests === total.successfulRequests;
      return { ...total, measurement: allSuccessfulUsageReported && noUnmeasuredRetries ? "actual" : "estimated", byModel: [...byModel.values()].map(item => ({ ...item })) };
    }
  };
}

export function createAiClient({
  geminiKey = process.env.GEMINI_API_KEY,
  groqKey = process.env.GROQ_API_KEY,
  geminiModel = process.env.GEMINI_MODEL ?? "gemini-3.5-flash",
  // 대량 1차 처리용 고속 모델(예: gemini-3.5-flash-lite). 비우면 고속 경로는 Groq 20B를 쓴다.
  geminiFastModel = process.env.GEMINI_FAST_MODEL ?? "",
  groqModel = process.env.GROQ_MODEL ?? "openai/gpt-oss-120b",
  groqFallbackModel = process.env.GROQ_FALLBACK_MODEL ?? "openai/gpt-oss-20b",
  // 120B·20B와 별도의 일일 한도를 쓰는 예비 모델. 최종 검수와 120B 소진 시 정밀 판정에 쓴다.
  groqSpareModel = process.env.GROQ_SPARE_MODEL ?? "qwen/qwen3.8-27b",
  primaryProvider = process.env.AI_PRIMARY_PROVIDER ?? "groq",
  retries = Number(process.env.AI_MAX_RETRIES ?? "3"),
  groqTransientRetries = Number(process.env.GROQ_TRANSIENT_MAX_RETRIES ?? "10"),
  qualityFirst = process.env.AI_QUALITY_FIRST !== "0",
  geminiMinIntervalMs = Number(process.env.GEMINI_MIN_INTERVAL_MS ?? "13000"),
  geminiFastMinIntervalMs = Number(process.env.GEMINI_FAST_MIN_INTERVAL_MS ?? "4500"),
  groqMinIntervalMs = Number(process.env.GROQ_MIN_INTERVAL_MS ?? "1000"),
  groqTpmBudget = Number(process.env.GROQ_TPM_BUDGET ?? "7500"),
  requestTimeoutMs = Number(process.env.AI_REQUEST_TIMEOUT_MS ?? "90000"),
  // 모델별 일일 무료 한도 중 한 번의 실행이 쓸 수 있는 비율. 나머지는 재시도·다음 실행 여유분이다.
  dailyBudgetShare = Number(process.env.AI_DAILY_BUDGET_SHARE ?? "0.9"),
  // Gemini 과부하(503)·분당 한도(429)는 한도를 쓰지 않으므로 Groq로 넘기기 전에 기다렸다가 다시 보낸다.
  geminiOverloadRetries = Number(process.env.GEMINI_OVERLOAD_RETRIES ?? "4"),
  geminiOverloadWaitBudgetMs = Number(process.env.GEMINI_OVERLOAD_WAIT_BUDGET_MS ?? "480000"),
  quota = sharedQuotaLedger(),
  malformedJsonRetries = Number(process.env.AI_MALFORMED_JSON_RETRIES ?? "1"),
  waitImpl = wait,
  nowImpl = Date.now,
  fetchImpl = fetch
} = {}) {
  if (!geminiKey && !groqKey) throw new Error("GEMINI_API_KEY 또는 GROQ_API_KEY를 설정해야 합니다.");
  const providersUsed = new Set();
  const groqModelsUsed = new Set();
  let geminiUnavailable = false;
  let groqUnavailable = false;
  let groqPrimaryUnavailable = false;
  let geminiUnavailableError;
  let groqUnavailableError;
  let fallbackOccurred = false;
  // Gemini 한도는 모델별로 따로 적용되므로 요청 간격도 모델별로 잡는다.
  const nextGeminiModelRequestAt = new Map();
  let geminiFastUnavailable = false;
  let nextGroqRequestAt = 0;
  const nextGroqModelRequestAt = new Map();
  const usageTracker = createUsageTracker();
  const effectiveRequestTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : 90_000;
  const budgetShare = Number.isFinite(dailyBudgetShare) && dailyBudgetShare > 0 && dailyBudgetShare <= 1 ? dailyBudgetShare : 0.9;
  const exhaustedModels = new Set();
  let geminiOverloadWaitedMs = 0;
  let geminiOverloadRetriesUsed = 0;
  const budgetSkips = new Map();

  function budgetError(provider, model, message, { permanent = true } = {}) {
    budgetSkips.set(model, (budgetSkips.get(model) ?? 0) + 1);
    return Object.assign(new Error(`${provider} ${model} 일일 무료 한도 보호: ${message}`), { provider, model, budgetExceeded: true, dailyQuota: permanent, permanent });
  }

  // 일일 한도 안에서만 요청한다. reserve는 뒤 단계(소제목·최종 검수)가 쓸 몫으로 남겨 둘 비율이다.
  function checkGroqBudget(options, model) {
    if (exhaustedModels.has(model)) throw budgetError("Groq", model, "오늘 한도를 모두 사용해 이 모델을 건너뜁니다.");
    const limit = groqDailyTokenLimit(model);
    const reserve = Math.min(0.9, Math.max(0, Number(options.budgetReserve ?? 0) || 0));
    const need = estimateGroqTokens(options);
    const used = quota.groqUsed(model, limit);
    if (used + need <= limit * budgetShare * (1 - reserve)) return;
    if (reserve === 0) exhaustedModels.add(model);
    throw budgetError("Groq", model, `사용 추정 ${Math.round(used)}토큰 + 요청 ${need}토큰이 실행 한도 ${Math.round(limit * budgetShare * (1 - reserve))}토큰을 넘습니다.`, { permanent: reserve === 0 });
  }

  function checkGeminiBudget(model, options = {}) {
    if (exhaustedModels.has(model)) throw budgetError("Gemini", model, "오늘 한도를 모두 사용해 이 모델을 건너뜁니다.");
    const limit = geminiDailyRequestLimit(model, { fastModel: geminiFastModel });
    const reserve = Math.min(0.95, Math.max(0, Number(options.budgetReserve ?? 0) || 0));
    const allowed = Math.floor(limit * (1 - reserve));
    if (quota.geminiCount(model) < allowed) return;
    if (reserve === 0) exhaustedModels.add(model);
    throw budgetError("Gemini", model, `오늘 쓸 수 있는 ${allowed}회 요청을 모두 사용했습니다.`, { permanent: reserve === 0 });
  }

  async function parseStructuredProviderResponse(provider, request, extractText, trackUsage) {
    const retriesForJson = Number.isFinite(malformedJsonRetries) ? Math.max(0, Math.floor(malformedJsonRetries)) : 1;
    let lastError;
    for (let attempt = 0; attempt <= retriesForJson; attempt++) {
      try {
        const response = await request();
        const payload = await response.json();
        trackUsage(payload);
        return JSON.parse(extractText(payload));
      } catch (cause) {
        if (!(cause instanceof SyntaxError)) throw cause;
        lastError = new Error(`${provider}가 불완전한 JSON을 반환했습니다. 저장된 배치에서 다시 시도할 수 있습니다.`);
        lastError.provider = provider;
        lastError.permanent = false;
        lastError.retryable = true;
        lastError.outputFormat = true;
        if (attempt >= retriesForJson) throw lastError;
        await waitImpl(800 * (2 ** attempt));
      }
    }
    throw lastError;
  }

  async function waitForGeminiSlot(model) {
    const interval = model === geminiFastModel && model !== geminiModel ? geminiFastMinIntervalMs : geminiMinIntervalMs;
    const scheduledAt = Math.max(nowImpl(), nextGeminiModelRequestAt.get(model) ?? 0);
    nextGeminiModelRequestAt.set(model, scheduledAt + (Number.isFinite(interval) && interval >= 0 ? interval : 13_000));
    const delay = scheduledAt - nowImpl();
    if (delay > 0) await waitImpl(delay);
  }

  async function waitForGroqSlot(options, model) {
    const estimatedTokens = estimateGroqTokens(options);
    const minimumInterval = Number.isFinite(groqMinIntervalMs) && groqMinIntervalMs >= 0 ? groqMinIntervalMs : 1000;
    const tokenBudget = Number.isFinite(groqTpmBudget) && groqTpmBudget > 0 ? groqTpmBudget : 7000;
    const tokenIntervalMs = minimumInterval === 0 ? 0 : Math.ceil((estimatedTokens / tokenBudget) * 60_000);
    const intervalMs = Math.max(minimumInterval, tokenIntervalMs);
    const scheduledAt = Math.max(nowImpl(), nextGroqRequestAt, nextGroqModelRequestAt.get(model) ?? 0);
    // Keep the global request spacing, but each model has its own token budget.
    nextGroqRequestAt = scheduledAt + minimumInterval;
    nextGroqModelRequestAt.set(model, scheduledAt + intervalMs);
    const delay = scheduledAt - nowImpl();
    if (delay > 0) await waitImpl(delay);
    return { scheduledAt, reservedUntil: scheduledAt + intervalMs, minimumInterval, tokenBudget };
  }

  function reconcileGroqSlot(model, slot, payload) {
    const tokens = usageFromPayload("Groq", payload).totalTokens;
    // Do not move a slot another concurrent request has already reserved.
    if (!slot || slot.minimumInterval === 0 || tokens <= 0 || nextGroqModelRequestAt.get(model) !== slot.reservedUntil) return;
    const interval = Math.max(slot.minimumInterval, Math.ceil(tokens / slot.tokenBudget * 60_000));
    nextGroqModelRequestAt.set(model, slot.scheduledAt + interval);
  }

  async function gemini(options, model = geminiModel) {
    const { instructions, input, schema } = options;
    checkGeminiBudget(model, options);
    const limit = geminiDailyRequestLimit(model, { fastModel: geminiFastModel });
    const patience = Number.isFinite(geminiOverloadRetries) ? Math.max(0, Math.floor(geminiOverloadRetries)) : 4;
    const waitBudget = Number.isFinite(geminiOverloadWaitBudgetMs) ? Math.max(0, geminiOverloadWaitBudgetMs) : 480_000;
    // 과부하를 기다리는 동안에는 짧은 내부 재시도를 줄여 같은 배치에 요청이 몰리지 않게 한다.
    const innerRetries = patience > 0 ? Math.min(options.maxRetries ?? retries, 1) : (options.maxRetries ?? retries);
    for (let overloadAttempt = 0; ; overloadAttempt++) {
      try {
        const result = await parseStructuredProviderResponse("Gemini", () => requestWithRetry(async () => {
          await waitForGeminiSlot(model);
          usageTracker.attempt("Gemini", model, estimateGroqTokens(options));
          return fetchImpl(`${GEMINI_API}/${encodeURIComponent(model)}:generateContent`, {
            method: "POST",
            signal: AbortSignal.timeout(positiveTimeout(options.requestTimeoutMs, effectiveRequestTimeoutMs)),
            headers: { "x-goog-api-key": geminiKey, "Content-Type": "application/json" },
            body: JSON.stringify({
              system_instruction: { parts: [{ text: instructions }] },
              contents: [{ role: "user", parts: [{ text: input }] }],
              generationConfig: {
                responseMimeType: "application/json",
                responseJsonSchema: schema,
                temperature: 0.1
              }
            })
          });
        }, "Gemini", innerRetries, waitImpl),
          payload => geminiText(payload),
          payload => {
            usageTracker.success("Gemini", model, payload);
            quota.addGeminiRequest(model);
          });
        providersUsed.add("Gemini");
        return result;
      } catch (error) {
        if (error?.dailyQuota) {
          exhaustedModels.add(model);
          quota.markGeminiExhausted(model, limit);
          throw error;
        }
        const overloaded = error?.status === 503 || error?.status === 500 || (error?.status === 429 && !error?.dailyQuota) || /네트워크 요청이 시간 초과/.test(error?.message ?? "");
        if (!overloaded || options.overloadPatience === false || overloadAttempt >= patience) throw error;
        const delay = Math.min(60_000, 5_000 * (2 ** overloadAttempt));
        if (geminiOverloadWaitedMs + delay > waitBudget) throw error;
        geminiOverloadWaitedMs += delay;
        geminiOverloadRetriesUsed++;
        await waitImpl(delay);
      }
    }
  }

  async function requestGroq(options, model) {
    checkGroqBudget(options, model);
    const limit = groqDailyTokenLimit(model);
    try {
      return await requestGroqUnchecked(options, model, limit);
    } catch (error) {
      if (error?.dailyQuota && !error?.budgetExceeded) {
        exhaustedModels.add(model);
        quota.syncGroqUsed(model, usedFromGroqQuotaMessage(error.detail) ?? limit);
      }
      throw error;
    }
  }

  async function requestGroqUnchecked({ instructions, input, schema, schemaName, reasoningEffort = "low" }, model, limit) {
    let slot;
    const result = await parseStructuredProviderResponse("Groq", () => requestWithRetry(async () => {
      slot = await waitForGroqSlot({ instructions, input, schema }, model);
      usageTracker.attempt("Groq", model, estimateGroqTokens({ instructions, input, schema }));
      return fetchImpl(GROQ_API, {
        method: "POST",
        signal: AbortSignal.timeout(effectiveRequestTimeoutMs),
        headers: { Authorization: `Bearer ${groqKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "system", content: instructions }, { role: "user", content: input }],
          reasoning_effort: reasoningEffort,
          response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } }
        })
      });
    }, "Groq", retries, waitImpl, {
      rateLimitRetries: qualityFirst
        ? Math.max(retries, Number.isFinite(groqTransientRetries) ? groqTransientRetries : retries)
        : retries
    }),
      payload => {
        const text = payload.choices?.[0]?.message?.content;
        if (!text) throw new Error("Groq 응답 본문을 찾지 못했습니다.");
        return text;
      },
      payload => {
        usageTracker.success("Groq", model, payload);
        quota.addGroqTokens(model, usageFromPayload("Groq", payload).totalTokens || estimateGroqTokens({ instructions, input, schema }), limit);
        reconcileGroqSlot(model, slot, payload);
      });
    groqModelsUsed.add(model);
    return result;
  }

  // 120B 한도를 다 쓰면 별도 한도의 예비 모델로 이어간다. 예비 모델의 절반은 최종 검수 몫으로 남긴다.
  async function requestSpare(options, error) {
    if (!groqSpareModel || groqSpareModel === groqModel || !isQuotaError(error)) throw error;
    fallbackOccurred = true;
    const reserve = Math.max(Number(options.budgetReserve ?? 0) || 0, Number(process.env.GROQ_SPARE_PRECISION_RESERVE ?? "0.5"));
    const result = await requestGroq({ ...options, budgetReserve: reserve }, groqSpareModel);
    providersUsed.add("Groq");
    return result;
  }

  async function groq(options, { allowTransientModelFallback = false } = {}) {
    if (groqPrimaryUnavailable && groqFallbackModel && groqFallbackModel !== groqModel) {
      const result = await requestGroq(options, groqFallbackModel);
      providersUsed.add("Groq");
      return result;
    }
    try {
      const result = await requestGroq(options, groqModel);
      providersUsed.add("Groq");
      return result;
    } catch (error) {
      if (isQuotaError(error) && groqSpareModel && groqSpareModel !== groqModel) return requestSpare(options, error);
      const transientRateLimit = error.status === 429 && !error.dailyQuota;
      const canUseFallback = (!qualityFirst && error.dailyQuota) || (allowTransientModelFallback && transientRateLimit);
      if (!canUseFallback || !groqFallbackModel || groqFallbackModel === groqModel) throw error;
      groqPrimaryUnavailable = true;
      fallbackOccurred = true;
      const result = await requestGroq(options, groqFallbackModel);
      providersUsed.add("Groq");
      return result;
    }
  }

  return {
    async structuredResponseFor(provider, options) {
      const validate = result => validatedResult(options, result, provider === "gemini" ? "Gemini" : "Groq");
      if (provider === "gemini") {
        if (!geminiKey) throw new Error("GEMINI_API_KEY가 설정되지 않았습니다.");
        return validate(await gemini(options));
      }
      if (provider === "gemini-fast") {
        if (!geminiKey || !geminiFastModel) throw Object.assign(new Error("GEMINI_FAST_MODEL이 설정되지 않았습니다."), { permanent: true });
        if (geminiFastUnavailable) throw Object.assign(new Error("Gemini 고속 모델 한도를 모두 사용했습니다."), { permanent: true, dailyQuota: true });
        try {
          return validate(await gemini(options, geminiFastModel));
        } catch (error) {
          if (error?.permanent) geminiFastUnavailable = true;
          throw error;
        }
      }
      if (provider === "groq-fast") {
        if (!groqKey) throw new Error("GROQ_API_KEY가 설정되지 않았습니다.");
        if (!groqFallbackModel) throw new Error("GROQ_FALLBACK_MODEL이 설정되지 않았습니다.");
        const result = await requestGroq(options, groqFallbackModel);
        providersUsed.add("Groq");
        return validate(result);
      }
      if (provider === "groq-spare") {
        if (!groqKey) throw new Error("GROQ_API_KEY가 설정되지 않았습니다.");
        if (!groqSpareModel) throw Object.assign(new Error("GROQ_SPARE_MODEL이 설정되지 않았습니다."), { permanent: true });
        const result = await requestGroq(options, groqSpareModel);
        providersUsed.add("Groq");
        return validate(result);
      }
      if (provider === "groq") {
        if (!groqKey) throw new Error("GROQ_API_KEY가 설정되지 않았습니다.");
        return validate(await groq(options, { allowTransientModelFallback: !qualityFirst }));
      }
      throw new Error(`지원하지 않는 AI 제공자입니다: ${provider}`);
    },
    async structuredResponse(options) {
      const validate = result => validatedResult(options, result, "AI");
      const order = primaryProvider === "gemini" ? ["gemini", "groq"] : ["groq", "gemini"];
      let lastError;
      let groqTransientError;
      for (const provider of order) {
        if (provider === "gemini" && geminiKey && !geminiUnavailable) {
          // Groq가 주 경로일 때 Gemini 주 모델(하루 20회 등)은 최종 검수 몫이므로 일부만 예비로 쓴다.
          const geminiOptions = primaryProvider === "gemini" ? options
            : { ...options, budgetReserve: Math.max(Number(options.budgetReserve ?? 0) || 0, Number(process.env.GEMINI_PRECISION_RESERVE ?? "0.6")) };
          try { return validate(await gemini(geminiOptions)); }
          catch (error) {
            if (error.status === 413 || error.outputFormat) throw error;
            lastError = error;
            fallbackOccurred = true;
            if (error.permanent) { geminiUnavailable = true; geminiUnavailableError = error; }
          }
        }
        if (provider === "groq" && groqKey && !groqUnavailable) {
          try { return validate(await groq(options, { allowTransientModelFallback: !qualityFirst && !geminiKey })); }
          catch (error) {
            if (error.status === 413 || error.outputFormat) throw error;
            lastError = error;
            fallbackOccurred = true;
            if (error.permanent) { groqUnavailable = true; groqUnavailableError = error; }
            else groqTransientError = error;
          }
        }
      }
      const groqCanRecoverAfterFallback = groqTransientError && (groqTransientError.status == null || groqTransientError.status === 408 || groqTransientError.status === 429 || groqTransientError.status >= 500);
      if (primaryProvider !== "gemini" && geminiUnavailable && groqCanRecoverAfterFallback && groqKey && !groqUnavailable) {
        try { return validate(await groq(options, { allowTransientModelFallback: !qualityFirst })); }
        catch (error) {
          lastError = error;
          if (error.permanent) { groqUnavailable = true; groqUnavailableError = error; }
        }
      }
      // Groq가 일일 한도로 막혔고 Gemini는 일시 과부하라면, 실패 원인을 한도로 알려 단계별 한도 보호(기존 판정 유지)가 동작하게 한다.
      const groqQuotaError = [groqUnavailableError, groqTransientError].find(isQuotaError);
      if (groqQuotaError && lastError && !isQuotaError(lastError) && !lastError.permanent) {
        throw Object.assign(groqQuotaError, { cause: lastError });
      }
      throw lastError ?? groqUnavailableError ?? geminiUnavailableError ?? new Error("사용 가능한 AI 제공자가 없습니다.");
    },
    summary() {
      return {
        providers: [...providersUsed],
        fallbackOccurred,
        geminiModel: geminiKey ? geminiModel : null,
        geminiFastModel: geminiKey && geminiFastModel ? geminiFastModel : null,
        groqModel: groqKey ? groqModel : null,
        groqFallbackModel: groqKey ? groqFallbackModel : null,
        groqSpareModel: groqKey ? groqSpareModel || null : null,
        budget: {
          share: budgetShare,
          exhaustedModels: [...exhaustedModels],
          skippedRequests: Object.fromEntries(budgetSkips),
          geminiOverloadRetries: geminiOverloadRetriesUsed,
          geminiOverloadWaitMs: geminiOverloadWaitedMs
        },
        qualityFirst,
        groqModelsUsed: [...groqModelsUsed],
        primaryProvider,
        usage: usageTracker.summary(),
        available: { gemini: Boolean(geminiKey), geminiFast: Boolean(geminiKey && geminiFastModel), groq: Boolean(groqKey), groqSpare: Boolean(groqKey && groqSpareModel) }
      };
    }
  };
}
