import { applyEditorialMetadataEvidence, applyTitleFirstPolicy, articlePromptsWithContext, deduplicateArticles, directlyMentionsHandong, looksLikeNamedColumn, looksLikeOpinionTitle, massCoverageClusters, metadataConfirmedHandongColumn, titleMentionsHandong } from "./classifier.mjs";
import { estimateGroqTokens } from "./ai.mjs";
import { requestWithAdaptiveSplit } from "./batching.mjs";
import { isQuotaError } from "./quota.mjs";
import { bodyReviewInstructions as reviewInstructions } from "./prompts.mjs";
import { fetchArticleText } from "./content.mjs";

const reviewSchema = {
  type: "object", additionalProperties: false, properties: { decisions: { type: "array", items: { type: "object", additionalProperties: false, properties: {
    id: { type: "string" }, decision: { type: "string", enum: ["분류", "제외", "미분류"] }, confidence: { type: "number", minimum: 0, maximum: 1 },
    handongRole: { type: "string", enum: ["핵심주체", "공동주체", "직접활동", "동문", "참여", "단순언급", "없음", "불명확"] },
    contentType: { type: "string", enum: ["칼럼", "일반기사", "불명확"] }, handongAuthorRole: { type: "string", enum: ["총장", "교수", "기타", "없음", "불명확"] },
    bodyOverride: { type: "boolean" }, needsBody: { type: "boolean" }, reason: { type: "string" }
  }, required: ["id", "decision", "confidence", "handongRole", "contentType", "handongAuthorRole", "bodyOverride", "needsBody", "reason"] } } }, required: ["decisions"]
};


function keywordList(article) {
  const titleWords = `${article?.title ?? ""} ${article?.subtitle ?? ""}`
    .normalize("NFKC")
    .match(/[0-9A-Za-z가-힣]{3,}/g) ?? [];
  return [...new Set(["한동대", "한동대학교", "Handong", "총장", "교수", "칼럼", "기고", "주관", "참여", ...titleWords])].slice(0, 20);
}

export function excerptArticleBody(value, maxChars = 1200, article = {}) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= maxChars) return text;
  const ranges = [];
  const handongPattern = /한\s*동\s*(?:대학교|대)|handong/gi;
  for (const match of text.matchAll(handongPattern)) {
    ranges.push([Math.max(0, match.index - 220), Math.min(text.length, match.index + match[0].length + 360)]);
    if (ranges.length >= 4) break;
  }
  ranges.push([0, Math.min(text.length, Math.min(650, Math.floor(maxChars * 0.4)))]);
  for (const keyword of keywordList(article).filter(keyword => !/^(?:한동대|한동대학교|handong)$/i.test(keyword))) {
    let from = 0;
    for (let count = 0; count < 2; count++) {
      const index = text.toLowerCase().indexOf(keyword.toLowerCase(), from);
      if (index < 0) break;
      ranges.push([Math.max(0, index - 160), Math.min(text.length, index + keyword.length + 240)]);
      from = index + keyword.length;
    }
  }
  ranges.push([Math.max(0, text.length - 200), text.length]);
  let excerpt = "";
  const covered = [];
  for (const [start, end] of ranges) {
    let segments = [[start, end]];
    for (const [coveredStart, coveredEnd] of covered) {
      segments = segments.flatMap(([segmentStart, segmentEnd]) => {
        if (coveredEnd <= segmentStart || coveredStart >= segmentEnd) return [[segmentStart, segmentEnd]];
        return [[segmentStart, Math.min(segmentEnd, coveredStart)], [Math.max(segmentStart, coveredEnd), segmentEnd]].filter(([left, right]) => right > left);
      });
    }
    for (const [segmentStart, segmentEnd] of segments) {
      const part = text.slice(segmentStart, segmentEnd).trim();
      if (!part) continue;
      const separator = excerpt ? " … " : "";
      const remaining = maxChars - excerpt.length - separator.length;
      if (remaining <= 0) return excerpt.slice(0, maxChars);
      excerpt += separator + part.slice(0, remaining);
      covered.push([segmentStart, segmentEnd]);
    }
  }
  return excerpt.slice(0, maxChars);
}

function packReviewBatches(items, { maxItems, tokenBudget, instructions }) {
  const batches = [];
  let current = [];
  const limit = Math.max(1, Number.isFinite(maxItems) ? Math.floor(maxItems) : 1);
  const estimate = input => estimateGroqTokens({ instructions, input: JSON.stringify(input), schema: reviewSchema });
  for (const item of items) {
    const candidate = [...current, item];
    if (current.length && (candidate.length > limit || (Number.isFinite(tokenBudget) && estimate(candidate) > tokenBudget))) {
      batches.push(current);
      current = [item];
    } else current = candidate;
  }
  if (current.length) batches.push(current);
  return { batches, estimatedTokens: batches.reduce((sum, batch) => sum + estimate(batch), 0) };
}

const CORE_ROLES = new Set(["핵심주체", "공동주체", "직접활동", "동문"]);

// 제목 우선 원칙: 제목에 한동대가 없는 기사를 본문만으로 '분류'로 바꾸려면
// 한동대의 핵심 역할(bodyOverride=true + 핵심 역할) 또는 한동대 교수 칼럼 근거가 있어야 한다.
export function enforceTitleFirstInclusion(reviewed, { row, context, previous }) {
  if (reviewed?.decision !== "분류" || previous?.decision === "분류") return reviewed;
  if (titleMentionsHandong(row) || previous?.officialSource === true) return reviewed;
  if (context?.relatedTitleEvidence?.some(candidate => candidate.eventMatch)) return reviewed;
  if (reviewed.contentType === "칼럼" && ["총장", "교수"].includes(reviewed.handongAuthorRole)) return reviewed;
  if (reviewed.bodyOverride === true && CORE_ROLES.has(reviewed.handongRole)) return reviewed;
  return {
    ...reviewed,
    decision: previous?.decision ?? "제외",
    confidence: Number(previous?.confidence ?? reviewed.confidence ?? 0),
    handongRole: previous?.handongRole ?? reviewed.handongRole,
    bodyOverride: false,
    reason: `제목에 한동대가 없어 본문에서 한동대의 핵심 역할이 확인되어야 하지만 근거가 부족해 기존 판정을 유지함 (AI 의견: ${String(reviewed.reason ?? "").slice(0, 120)})`
  };
}

function reviewFallback(previous, id) {
  return {
    id,
    decision: previous?.decision ?? "미분류",
    confidence: Number(previous?.confidence ?? 0),
    handongRole: previous?.handongRole ?? "불명확",
    contentType: previous?.contentType ?? "불명확",
    handongAuthorRole: previous?.handongAuthorRole ?? "불명확",
    bodyOverride: previous?.bodyOverride === true,
    needsBody: false,
    reason: "본문 재검토 응답에서 기사 ID가 반복 누락되어 기존 판정을 유지함"
  };
}

// AI가 일부 ID를 빠뜨리거나 중복 반환해도 작업 전체를 멈추지 않도록 한 번 보충 요청한 뒤 기존 판정으로 채운다.
export async function requestCompleteReviewDecisions(items, { request, previousById, repairStats, repairAttempts = 1 }) {
  const expected = new Set(items.map(item => String(item.id)));
  const byId = new Map();
  const decisions = await request(items);
  for (const decision of Array.isArray(decisions) ? decisions : []) {
    const id = String(decision?.id ?? "");
    if (!expected.has(id)) {
      repairStats.ignoredDecisions++;
      continue;
    }
    if (byId.has(id)) {
      repairStats.duplicateDecisions++;
      continue;
    }
    byId.set(id, { ...decision, id });
  }
  const missing = items.filter(item => !byId.has(String(item.id)));
  if (missing.length && repairAttempts > 0) {
    repairStats.supplementalRequests++;
    const supplements = await requestCompleteReviewDecisions(missing, { request, previousById, repairStats, repairAttempts: repairAttempts - 1 });
    for (const decision of supplements) byId.set(String(decision.id), decision);
  }
  return items.map(item => {
    const id = String(item.id);
    if (byId.has(id)) return byId.get(id);
    repairStats.fallbackDecisions++;
    return reviewFallback(previousById.get(id), id);
  });
}

function validateIds(expected, actual) {
  const counts = actual.reduce((map, id) => map.set(String(id), (map.get(String(id)) ?? 0) + 1), new Map());
  if (counts.size !== expected.size || [...expected].some(id => counts.get(id) !== 1)) throw new Error("본문 재검토 결과에 ID 누락 또는 중복이 있습니다.");
}

export function bodyHasReviewEvidence(value) {
  const text = String(value ?? "").replace(/\s+/g, " ");
  const namePattern = /한\s*동\s*(?:대(?:학교)?|대학교)|handong/gi;
  const mentions = [...text.matchAll(namePattern)];
  if (!mentions.length) return false;
  const evidence = /졸업|동문|출신|학과|전공|편입|입학|학번|공부했|다녔|교수|총장|센터|학부|대학원|연구원|연구소|캠퍼스|멘토|리빙랩|혁신학기|기고|칼럼|필자|저자|주관|공동\s*(?:주최|운영|연구|개발)|(?:직접\s*)?운영|교육\s*(?:과정|프로그램|모델|체계|활동|을|를|했다|하는|실시)|연구\s*(?:성과|과제|를|를|했다|하는)|개발\s*(?:성과|과제|을|를|했다|하는)|성과를|인재\s*양성/i;
  return mentions.some(match => {
    const start = Math.max(0, match.index - 80);
    const end = Math.min(text.length, match.index + match[0].length + 130);
    return evidence.test(text.slice(start, end));
  });
}

// 대량 보도 대표 기사 본문에서 한동대가 연구·개발·운영·출자·창업의 주체로 나오는지 본다.
// 강연·좌장·패널·참석처럼 다른 기관 행사에 한 번 참여한 언급은 묶음 전체를 다시 판정할 근거가 아니다.
// 다른 기관 대회에서 한동대 팀·학생이 최고상을 받은 경우(예: "한동대 '이음' 팀이 대상을 수상했다").
function topAwardAfter(text, match) {
  const after = text.slice(match.index + match[0].length, match.index + match[0].length + 110);
  // "대상을 수상했다" 또는 "대상을, 한남대 ○○팀이 금상을 차지했다"처럼 수상 동사가 뒤에 나오는 나열형.
  return /^[^.。]{0,30}?(?:대상|최우수상|1위|우승|그랑프리)(?:을|를|의)?(?:\s*(?:수상|차지|받|거머|영예|석권)|\s*,[^.。]{0,60}?(?:수상|차지|받았|거머|석권))/u.test(after);
}

export function bodyShowsHandongTopAward(value) {
  const text = String(value ?? "").replace(/\s+/g, " ");
  return [...text.matchAll(/한\s*동\s*(?:대학교|대)|handong/giu)].some(match => topAwardAfter(text, match));
}

// 다른 기관·학교 사례와 함께 한동대 사례를 따로 다루는 기사: 한동대가 세 번 이상 나오고,
// 한동대가 주어인 문장('한동대(총장 박성진)도 …')이나 '한동대 제공' 사진이 있다.
export function bodyShowsHandongFeature(value) {
  const text = String(value ?? "").normalize("NFKC").replace(/\s+/g, " ");
  const mentions = [...text.matchAll(/한\s*동\s*(?:대학교|대)/gu)].length;
  if (mentions < 3) return false;
  return /한\s*동\s*(?:대학교|대)\s*(?:\([^)]{1,20}\))?\s*(?:도|는|가|에서는|에서도)\s/u.test(text) || /한\s*동\s*(?:대학교|대)\s*제공/u.test(text);
}

export function bodyShowsHandongOperatedInstitution(value) {
  return /한\s*동\s*(?:대학교|대)(?:가|이|에서|의)?\s*(?:위탁\s*운영|위탁\s*받아\s*운영|운영을\s*맡은|위탁기관인)/u.test(String(value ?? "").normalize("NFKC").replace(/\s+/g, " "));
}

export function bodyShowsHandongCoreRole(value) {
  const text = String(value ?? "").replace(/\s+/g, " ");
  // '한동대 주최 ○○ 행사도 열렸다'처럼 다른 행사 기사 속 짧은 소개는 묶음 전체의 근거로 보지 않으므로 단독 '주최·주관'은 넣지 않는다.
  const core = /공동\s*(?:연구|개발|운영|주최|주관|기획|교신저자|저자)|교신저자|연구팀|연구진|개발했|개발한|창업|자회사|기술지주|출자|산학협력단|위탁\s*운영|졸업생|졸업한|졸업했|을\s*졸업|를\s*졸업|동문|출신의/u;
  const appearance = /강연|특강|좌장|패널|참석|토론자|발표자|주제\s*발표|발표한다|발표했다|제시한다|제시했다|축사|심사위원|채용/u;
  return [...text.matchAll(/한\s*동\s*(?:대학교|대)|handong/giu)].some(match => {
    if (topAwardAfter(text, match)) return true;
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 25);
    const before = text.slice(Math.max(0, match.index - 25), match.index);
    // '한동대와 포항대, 선린대' 같은 기관 나열은 한동대의 역할이 아니다.
    if (/^\s*(?:,|·|와|과|및)\s*[가-힣A-Za-z]{2,12}(?:대학교|대|고|원)/u.test(after) || /[가-힣A-Za-z]{2,12}(?:대학교|대|고)\s*(?:,|·|와|과|및)\s*$/u.test(before)) return false;
    const window = text.slice(Math.max(0, match.index - 20), Math.min(text.length, match.index + match[0].length + 60));
    return core.test(window) && !appearance.test(window);
  });
}

function initialReviewCandidate(item, row) {
  const excludedDirectMention = item.decision === "제외" && directlyMentionsHandong(row) && (item.confidence < 0.9 || item.handongRole !== "단순언급");
  return item.needsBody || item.contentType === "불명확" || (item.contentType === "칼럼" && item.handongAuthorRole === "불명확") || excludedDirectMention || (item.decision === "분류" && !directlyMentionsHandong(row)) || item.handongRole === "참여" || item.handongRole === "불명확";
}

function isUnverifiableBroadcastListing(item, row, context) {
  if (item?.bodyStatus === "본문 확인 성공" || titleMentionsHandong(row)) return false;
  if (String(row?.[10] ?? "").trim() || context?.relatedTitleEvidence?.length) return false;
  const title = String(row?.[2] ?? "").normalize("NFKC").replace(/[\s\[\](){}'‘’“”"·:：_-]/g, "");
  return /^(?:뉴스|뉴스투데이|뉴스데스크|뉴스광장|아침뉴스|저녁뉴스|오늘의뉴스|지역뉴스|주요뉴스)$/.test(title);
}

function unresolvedEditorialFallback(item, row) {
  if (item?.bodyStatus === "본문 확인 성공" || metadataConfirmedHandongColumn(row)) return null;
  if (!looksLikeNamedColumn(row) && !looksLikeOpinionTitle(row)) return null;
  return {
    id: String(row[0]), decision: "미분류", confidence: 0.5, handongRole: "불명확",
    contentType: "불명확", handongAuthorRole: "불명확", bodyOverride: false, needsBody: false,
    reason: "칼럼·의견형 제목이지만 본문 접근에 실패해 필자의 한동대 소속을 확인하지 못함"
  };
}

async function mapConcurrent(items, limit, run) {
  let next = 0;
  const settled = await Promise.allSettled(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await run(items[index]);
    }
  }));
  const rejected = settled.find(item => item.status === "rejected");
  if (rejected) throw rejected.reason;
}

export async function reviewAmbiguousArticles(rows, decisions, { ai, config, excludeAccessFailures = false, fetchText = fetchArticleText, maxArticles = Number(process.env.BODY_REVIEW_MAX ?? "250"), maxBodyChars = Number(process.env.BODY_REVIEW_CHARS ?? "1200"), fetchConcurrency = Number(process.env.BODY_FETCH_CONCURRENCY ?? "6"), batchSize = 3, requestTokenBudget = Number(process.env.GROQ_REVIEW_REQUEST_BUDGET ?? "5000"), reviewConcurrency = Number(process.env.BODY_REVIEW_CONCURRENCY ?? "2"), resumeState, onCheckpoint = async () => {}, onPauseCheck = async () => {}, onProgress = () => {} }) {
  decisions = applyEditorialMetadataEvidence(decisions, rows);
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const contextualById = new Map(articlePromptsWithContext(rows).map(article => [article.id, article]));
  const decisionById = new Map(decisions.map(item => [String(item.id), item]));
  const reviewPriority = (item, row) => {
    if (item.needsBody) return 0;
    if (looksLikeNamedColumn(row)) return 1;
    if (looksLikeOpinionTitle(row)) return 2;
    if (item.contentType === "불명확" || (item.contentType === "칼럼" && item.handongAuthorRole === "불명확")) return 3;
    if (item.decision === "제외" && directlyMentionsHandong(row)) return 4;
    if (item.decision === "분류" && !directlyMentionsHandong(row)) return 5;
    if (item.handongRole === "불명확") return 6;
    if (massLeaders.has(String(row?.[0]))) return 7;
    return 8;
  };
  const { representatives, idsByRepresentative } = deduplicateArticles(rows);
  // 대량 보도 묶음은 대표 1건의 본문만 확인한다. 대표 본문에 한동대 역할 근거가 있으면 묶음 전체를 다시 판정한다.
  const { clusterOf } = massCoverageClusters(rows);
  const massLeaderOf = new Map();
  const massLeaders = new Set();
  const leaderByCluster = new Map();
  for (const row of representatives) {
    const id = String(row[0]);
    const item = decisionById.get(id);
    if (!clusterOf.has(id) || !item || item.officialSource === true || item.decision === "기보고") continue;
    const cluster = clusterOf.get(id);
    if (!leaderByCluster.has(cluster)) {
      leaderByCluster.set(cluster, id);
      massLeaders.add(id);
    } else massLeaderOf.set(id, leaderByCluster.get(cluster));
  }
  const membersByLeader = new Map([...massLeaders].map(id => [id, []]));
  for (const [id, leaderId] of massLeaderOf) membersByLeader.get(leaderId).push(id);
  const candidates = representatives.map(row => ({ row, item: decisionById.get(String(row[0])), context: contextualById.get(String(row[0])) })).filter(({ row, item, context }) => {
    if (!item || item.officialSource === true || item.decision === "기보고") return false;
    if (massLeaderOf.has(String(row[0]))) return false;
    if (massLeaders.has(String(row[0]))) return true;
    if (metadataConfirmedHandongColumn(row)) return false;
    const limitedDiscovery = (context?.similarTitleArticleCount ?? 1) <= 3 || Boolean(context?.relatedTitleEvidence?.length);
    return initialReviewCandidate(item, row) || looksLikeNamedColumn(row) || looksLikeOpinionTitle(row) ||
      (item.decision === "제외" && !titleMentionsHandong(row) && limitedDiscovery);
  }).sort((left, right) => reviewPriority(left.item, left.row) - reviewPriority(right.item, right.row));
  const limited = candidates.slice(0, maxArticles).map(candidate => candidate.row);
  if (!limited.length) return { decisions, evidence: [], metrics: { candidates: 0, fetched: 0, failed: 0, deepReviewed: 0, apiBatches: 0, estimatedTokens: 0 } };
  const candidateIds = limited.map(row => String(row[0]));
  const savedEnriched = new Map((resumeState?.enriched ?? []).filter(Boolean).map(item => [String(item.id), item]));
  const enriched = Array.from({ length: limited.length }, (_, index) => {
    const saved = savedEnriched.get(candidateIds[index]);
    return saved?.id === candidateIds[index] && saved.url === (limited[index][11] ?? "") ? saved : null;
  });
  let fetchCompleted = enriched.filter(Boolean).length;
  onProgress({ phase: "fetch", completed: fetchCompleted, total: limited.length });
  let checkpointQueue = Promise.resolve();
  const bodiesByUrl = new Map();
  const pendingFetches = limited.map((row, index) => ({ row, index })).filter(item => !enriched[item.index]);
  const remainingByUrl = new Map();
  for (const { row } of pendingFetches) {
    const url = String(row[11] ?? "");
    remainingByUrl.set(url, (remainingByUrl.get(url) ?? 0) + 1);
  }
  await mapConcurrent(pendingFetches, Number.isFinite(fetchConcurrency) ? Math.max(1, Math.floor(fetchConcurrency)) : 1, async ({ index }) => {
    await onPauseCheck();
    const row = limited[index];
    const url = String(row[11] ?? "");
    let body = "";
    let bodyStatus = "접근 실패";
    try {
      if (!row[11]) throw new Error("URL 없음");
      // Share the full response; each article still gets its own evidence excerpt.
      if (!bodiesByUrl.has(url)) bodiesByUrl.set(url, Promise.resolve().then(() => fetchText(url)));
      body = excerptArticleBody((await bodiesByUrl.get(url)).text, maxBodyChars, contextualById.get(String(row[0])));
      bodyStatus = "본문 확인 성공";
    } catch {} finally {
      const remaining = remainingByUrl.get(url) - 1;
      remainingByUrl.set(url, remaining);
      if (!remaining) bodiesByUrl.delete(url);
    }
    const previous = decisionById.get(String(row[0]));
    enriched[index] = { ...contextualById.get(String(row[0])), url: row[11] ?? "", bodyStatus, body, previousDecision: previous?.decision, previousRole: previous?.handongRole, previousContentType: previous?.contentType, previousAuthorRole: previous?.handongAuthorRole, previousReason: previous?.reason };
    fetchCompleted++;
    checkpointQueue = checkpointQueue.then(() => onCheckpoint({ candidateIds, enriched, batchIds: resumeState?.batchIds, results: resumeState?.results }));
    await checkpointQueue;
    onProgress({ phase: "fetch", completed: fetchCompleted, total: limited.length });
  });
  const fetched = enriched.filter(item => item.bodyStatus === "본문 확인 성공").length;
  const failed = enriched.length - fetched;
  const forcedByRepresentative = new Map();
  for (let index = 0; index < enriched.length; index++) {
    const item = enriched[index];
    const row = limited[index];
    const context = contextualById.get(String(row[0]));
    if (massLeaders.has(String(row[0])) && item.bodyStatus !== "본문 확인 성공") continue;
    if (excludeAccessFailures && item.bodyStatus !== "본문 확인 성공") {
      forcedByRepresentative.set(String(row[0]), { ...decisionById.get(String(row[0])), id: String(row[0]), decision: "제외", group: "원문 접속 불가", accessFailed: true, needsBody: false, reason: "원문 접속 실패로 제외 처리" });
      continue;
    }
    if (isUnverifiableBroadcastListing(item, row, context)) {
      forcedByRepresentative.set(String(row[0]), {
        id: String(row[0]), decision: "제외", confidence: 0.98, handongRole: "불명확",
        contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: false, needsBody: false,
        reason: "본문 접근에 실패했고 제목·부제목에 사건 정보가 없는 방송 뉴스 목록"
      });
      continue;
    }
    const editorialFallback = unresolvedEditorialFallback(item, row);
    if (editorialFallback) forcedByRepresentative.set(String(row[0]), editorialFallback);
  }
  const reviewEnriched = enriched.filter((item, index) => {
    const row = limited[index];
    if (forcedByRepresentative.has(String(row[0]))) return false;
    const previous = decisionById.get(String(row[0]));
    const context = contextualById.get(String(row[0]));
    const limitedDiscovery = (context?.similarTitleArticleCount ?? 1) <= 3 || Boolean(context?.relatedTitleEvidence?.length);
    if (massLeaders.has(String(row[0]))) return item.bodyStatus === "본문 확인 성공" && bodyShowsHandongCoreRole(item.body);
    return initialReviewCandidate(previous, row) || looksLikeNamedColumn(row) ||
      (limitedDiscovery && bodyHasReviewEvidence(item.body)) ||
      (item.bodyStatus !== "본문 확인 성공" && directlyMentionsHandong(row));
  });
  if (!reviewEnriched.length && !forcedByRepresentative.size) return { decisions, evidence: enriched, metrics: { candidates: limited.length, fetched, failed, deepReviewed: 0, apiBatches: 0, estimatedTokens: 0 } };
  const reviewedByRepresentative = new Map(forcedByRepresentative);
  const instructions = reviewInstructions(config);
  const repairStats = { supplementalRequests: 0, fallbackDecisions: 0, ignoredDecisions: 0, duplicateDecisions: 0 };
  const quotaSkippedIds = [];
  const packed = packReviewBatches(reviewEnriched, { maxItems: batchSize, tokenBudget: requestTokenBudget, instructions });
  const batches = packed.batches;
  const batchIds = batches.map(batch => batch.map(item => item.id));
  const savedReviews = new Map((resumeState?.results ?? []).filter(Array.isArray).flat().filter(Boolean).map(item => [String(item.id), item]));
  const results = Array.from({ length: batches.length }, (_, index) => {
    const saved = batchIds[index].map(id => savedReviews.get(id));
    if (!Array.isArray(saved)) return null;
    if (saved.some(item => !item)) return null;
    try {
      validateIds(new Set(batchIds[index]), saved.map(item => item.id));
      return saved;
    } catch {
      return null;
    }
  });
  for (const result of results.filter(Boolean)) for (const item of result) reviewedByRepresentative.set(String(item.id), { ...item, bodyOverride: item.bodyOverride === true, needsBody: false });
  let reviewCompleted = results.filter(Boolean).length;
  onProgress({ phase: "review", completed: reviewCompleted, total: batches.length });
  // 빠른 경로와 정밀 경로가 서로 다른 모델 한도를 쓰므로 배치를 동시에 보낸다. 체크포인트 저장은 순서대로 한다.
  let reviewCheckpointQueue = Promise.resolve();
  const pendingReviews = batches.map((batch, index) => ({ batch, index })).filter(item => !results[item.index]);
  await mapConcurrent(pendingReviews, Number.isFinite(reviewConcurrency) ? Math.max(1, Math.floor(reviewConcurrency)) : 1, async ({ batch, index }) => {
    await onPauseCheck();
    const input = batch.filter(item => !savedReviews.has(String(item.id)));
    const requestReview = async current => (await ai.structuredResponse({
      instructions, input: JSON.stringify(current), schema: reviewSchema, schemaName: "body_based_final_review",
      validate: value => { if (!Array.isArray(value?.decisions)) throw new Error("본문 재검토 결과 형식이 올바르지 않습니다."); }
    })).decisions;
    let fresh;
    try {
      fresh = input.length ? await requestWithAdaptiveSplit(input, {
        request: current => requestCompleteReviewDecisions(current, { request: requestReview, previousById: decisionById, repairStats }),
        merge: (left, right) => [...left, ...right]
      }) : [];
    } catch (error) {
      // 일일 한도를 넘기면서까지 재검토하지 않는다. 이 배치는 1차 판정을 유지하고 결과에 건수를 남긴다.
      if (!isQuotaError(error)) throw error;
      fresh = input.map(item => ({ ...reviewFallback(decisionById.get(String(item.id)), String(item.id)), reason: "AI 일일 한도 보호로 본문 재검토를 건너뛰고 1차 판정을 유지함", quotaSkipped: true }));
      quotaSkippedIds.push(...fresh.map(item => item.id));
    }
    for (const item of fresh) savedReviews.set(String(item.id), item);
    const decisionsForBatch = batch.map(item => savedReviews.get(String(item.id)));
    results[index] = decisionsForBatch;
    for (const item of decisionsForBatch) reviewedByRepresentative.set(String(item.id), { ...item, bodyOverride: item.bodyOverride === true, needsBody: false });
    reviewCheckpointQueue = reviewCheckpointQueue.then(() => onCheckpoint({ candidateIds, enriched, batchIds, results }));
    await reviewCheckpointQueue;
    reviewCompleted++;
    onProgress({ phase: "review", completed: reviewCompleted, total: batches.length });
  });
  const reviewedById = new Map();
  for (const row of limited) {
    const representativeId = String(row[0]);
    const reviewed = enforceTitleFirstInclusion(reviewedByRepresentative.get(representativeId), {
      row,
      context: contextualById.get(representativeId),
      previous: decisionById.get(representativeId)
    });
    if (!reviewed) continue;
    for (const id of idsByRepresentative.get(representativeId) ?? []) reviewedById.set(id, { ...reviewed, id });
  }
  // 본문에 한동대 팀·학생의 최고상 수상이 명시되면 AI가 '참가 대학 중 하나'로 보더라도 한동대 구성원 성과로 남긴다.
  for (let index = 0; index < enriched.length; index++) {
    const id = String(limited[index][0]);
    const item = enriched[index];
    if (item.bodyStatus !== "본문 확인 성공" || !bodyShowsHandongTopAward(item.body)) continue;
    const current = reviewedById.get(id) ?? decisionById.get(id);
    if (current?.decision === "분류" && current.bodyOverride === true) {
      // AI도 포함으로 판정했으면 판정은 그대로 두고, 이후 정리 단계에서 지킬 본문 근거 표시만 붙인다.
      for (const target of idsByRepresentative.get(id) ?? [id]) reviewedById.set(target, { ...(reviewedById.get(target) ?? current), id: target, bodyVerifiedRole: true });
      continue;
    }
    for (const target of idsByRepresentative.get(id) ?? [id]) {
      reviewedById.set(target, { ...current, id: target, decision: "분류", handongRole: "직접활동", bodyOverride: true, bodyVerifiedRole: true, needsBody: false,
        confidence: Math.max(Number(current?.confidence ?? 0), 0.9), reason: "본문에서 한동대 팀·학생의 최고상 수상이 확인되어 한동대 구성원 대외 성과로 포함함" });
    }
  }
  // 본문 재검토가 포함으로 판정했고 본문이 한동대 사례를 따로 다루면, 제목만 보는 최종 검수가 '단순 언급'으로 지우지 못하게 표시한다.
  for (let index = 0; index < enriched.length; index++) {
    const id = String(limited[index][0]);
    const item = enriched[index];
    const current = reviewedById.get(id);
    if (item.bodyStatus !== "본문 확인 성공" || current?.decision !== "분류" || current.bodyOverride !== true || current.bodyVerifiedRole === true) continue;
    // 한동대가 위탁 운영하는 기관(예: 급식관리지원센터)의 소식도 본문에 그 운영 사실이 적혀 있으면 지킨다.
    if (!bodyShowsHandongFeature(item.body) && !bodyShowsHandongOperatedInstitution(item.body)) continue;
    for (const target of idsByRepresentative.get(id) ?? [id]) reviewedById.set(target, { ...(reviewedById.get(target) ?? current), id: target, bodyVerifiedRole: true });
  }
  // 대표 본문으로 한동대 핵심 역할이 확인된 대량 보도 묶음은 같은 판정을 묶음 전체에 적용한다.
  for (const [leaderId, memberIds] of membersByLeader) {
    const reviewed = reviewedById.get(leaderId);
    if (!reviewed || reviewed.bodyOverride !== true || !["분류", "미분류"].includes(reviewed.decision)) continue;
    // 대표 본문으로 확인된 묶음이라는 표시. 제목이 다른 대학 행사여도 이후 정리 단계에서 유지하는 근거가 된다.
    for (const id of idsByRepresentative.get(leaderId) ?? [leaderId]) reviewedById.set(id, { ...reviewedById.get(id), bodyVerifiedRole: true });
    for (const memberId of memberIds) {
      for (const id of idsByRepresentative.get(memberId) ?? [memberId]) {
        reviewedById.set(id, { ...reviewed, id, bodyVerifiedRole: true, reason: `대량 보도 묶음의 대표 기사(${leaderId}) 본문에서 확인한 근거를 함께 적용함: ${reviewed.reason ?? ""}`.trim() });
      }
    }
  }
  const reviewedDecisions = decisions.map(item => reviewedById.get(String(item.id)) ?? item);
  return { decisions: applyTitleFirstPolicy(reviewedDecisions, [...contextualById.values()]), evidence: enriched, metrics: { candidates: limited.length, fetched, failed, deepReviewed: reviewEnriched.length, apiBatches: batches.length, estimatedTokens: packed.estimatedTokens, idRepair: repairStats, quotaSkipped: quotaSkippedIds.length, quotaSkippedIds } };
}
