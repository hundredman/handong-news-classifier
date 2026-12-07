const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export function retryGuidance(job) {
  const quota = job.dailyQuota === true || /일일.*한도|할당량.*갱신/u.test(job.error ?? "");
  return quota ? "한도 갱신 후 이어서 실행할 수 있습니다." : "저장된 배치에서 지금 이어서 실행할 수 있습니다.";
}

// Batch counts describe a phase, not the whole job. Reset on resume and phase changes.
export function createPhaseTimeEstimator() {
  let sample;
  return {
    reset() { sample = undefined; },
    estimate(progress, now = Date.now()) {
      const { completed, total } = progress ?? {};
      if (!Number.isInteger(completed) || !Number.isInteger(total) || total <= 0 || completed < 0 || completed > total) {
        sample = undefined;
        return null;
      }
      const key = `${progress.stage}:${progress.phase ?? ""}:${total}`;
      if (!sample || sample.key !== key || completed < sample.completed || now < sample.startedAt) {
        sample = { key, startedAt: now, baseline: completed, completed };
        return null;
      }
      sample.completed = completed;
      const observed = completed - sample.baseline;
      const elapsed = now - sample.startedAt;
      if (observed < 2 || elapsed < 10_000 || completed === total) return null;
      // Include time since the last batch so a slow request does not show a countdown to zero.
      return Math.ceil((elapsed / observed) * (total - completed));
    }
  };
}

function reconnectableError(cause) {
  const error = new Error("진행 상태 응답이 완전하지 않아 서버에 다시 연결하고 있습니다.");
  error.cause = cause;
  error.reconnectable = true;
  return error;
}

export async function readJsonResponse(response, fallbackMessage = "서버 응답을 읽지 못했습니다.") {
  const text = await response.text();
  if (!text.trim()) return { error: `${fallbackMessage} (HTTP ${response.status || "응답 없음"})`, malformed: true };
  try {
    return JSON.parse(text);
  } catch {
    return { error: `${fallbackMessage} 서버가 불완전한 응답을 반환했습니다. (HTTP ${response.status || "응답 없음"})`, malformed: true };
  }
}

export async function fetchJobStatus(fetchImpl, jobId, {
  attempts = 3,
  waitImpl = wait,
  baseDelayMs = 700
} = {}) {
  let lastError;
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
    try {
      const response = await fetchImpl(`/api/jobs/${jobId}`, { cache: "no-store" });
      const text = await response.text();
      let value;
      try {
        value = JSON.parse(text);
      } catch (cause) {
        throw reconnectableError(cause);
      }
      return { ok: response.ok, status: response.status, value };
    } catch (error) {
      lastError = error?.reconnectable ? error : reconnectableError(error);
      if (attempt + 1 < Math.max(1, attempts)) await waitImpl(baseDelayMs * (2 ** attempt));
    }
  }
  throw lastError ?? reconnectableError(new Error("응답 없음"));
}

// ---- 전체 남은 시간 ----
// 단계 순서. phase가 있는 단계는 "stage:phase" 단위로 따로 측정한다.
const UNIT_ORDER = ["queued", "reading", "deduplicating", "classifying", "reviewing", "reviewing:fetch", "reviewing:review", "grouping", "grouping:local", "grouping:assign", "quality", "writing"];
const BATCH_UNITS = new Set(["classifying", "reviewing:fetch", "reviewing:review", "grouping:local", "grouping:assign", "quality"]);
const GROQ_UNITS = new Set(["classifying", "reviewing:review", "grouping:local", "grouping:assign"]);
// 이력도, 이번 실행의 측정값도 없을 때만 쓰는 대략값(ms). 실측이 쌓이면 대체된다.
const OVERHEAD_PRIOR_MS = { queued: 1_000, reading: 20_000, deduplicating: 2_000, reviewing: 1_000, grouping: 2_000, writing: 10_000 };
const BATCH_PRIOR_MS = { "reviewing:fetch": 800, quality: 20_000 };
const GROQ_BATCH_PRIOR_MS = 30_000;
const timingHistoryKey = "handong-news-timing-history";

function unitKeyOf(progress) {
  if (!progress?.stage) return undefined;
  return progress.phase ? `${progress.stage}:${progress.phase}` : progress.stage;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// 이력 가중치: 최근 실행일수록, 같은 코드 버전일수록 크게 반영한다.
// 업데이트로 처리 속도가 바뀌면 오래된·다른 버전의 기록이 예측을 끌고 가지 않게 하기 위함이다.
export const HISTORY_HALF_LIFE_RUNS = 3; // 3회 전 기록은 최신 기록의 절반 비중
export const OTHER_VERSION_WEIGHT = 0.25; // 다른 코드 버전에서 나온 기록의 비중
const MAX_HISTORY_RECORDS = 10;

export function weightedHistory(history, profile, codeVersion) {
  const sameProfile = history.filter(record => record.profile === profile);
  const records = (sameProfile.length ? sameProfile : history).slice(-MAX_HISTORY_RECORDS);
  return records.map((record, index) => {
    const age = records.length - 1 - index;
    const versionWeight = codeVersion && record.codeVersion !== codeVersion ? OTHER_VERSION_WEIGHT : 1;
    return { record, weight: 0.5 ** (age / HISTORY_HALF_LIFE_RUNS) * versionWeight };
  });
}

// 단위별 소요(배치 단계는 배치당 ms, 나머지는 단계 전체 ms)를 가중치와 함께 모은다.
function historySamples(weighted, key) {
  return weighted.flatMap(({ record, weight }) => {
    const unit = record.units?.[key];
    if (!unit || !(unit.ms > 0)) return [];
    if (!BATCH_UNITS.has(key)) return [{ value: unit.ms, weight }];
    return unit.observedBatches > 0 ? [{ value: unit.ms / unit.observedBatches, weight }] : [];
  });
}

function weightedQuantile(samples, quantile) {
  const sorted = [...samples].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, item) => sum + item.weight, 0);
  let cumulative = 0;
  for (const item of sorted) {
    cumulative += item.weight;
    if (cumulative / total >= quantile - 1e-9) return item.value;
  }
  return sorted.at(-1).value;
}

// 가중 중앙값을 기준으로, 가중 15~85% 구간을 범위로 쓴다. 비중이 작은 옛 기록은 범위 끝을 넓히지 못한다.
// 실질 표본 수가 2 미만이면(기록 1건, 또는 최근 1건이 압도적) 기준값의 0.75~1.35배를 쓴다.
export function sampleRange(samples) {
  const mid = weightedQuantile(samples, 0.5);
  const totalWeight = samples.reduce((sum, item) => sum + item.weight, 0);
  const effectiveCount = totalWeight ** 2 / samples.reduce((sum, item) => sum + item.weight ** 2, 0);
  if (effectiveCount < 2) return { low: mid * 0.75, high: mid * 1.35, mid };
  return { low: Math.min(weightedQuantile(samples, 0.15), mid * 0.85), high: Math.max(weightedQuantile(samples, 0.85), mid * 1.15), mid };
}

function observedRate(unit) {
  return unit?.observedBatches >= 2 && unit.ms > 0 ? unit.ms / unit.observedBatches : null;
}

// 이번 실행에서 이미 측정된 단계가 이력보다 빠르거나 느리면, 아직 남은 단계의 이력 속도도 같은 방향으로 보정한다.
// 업데이트 직후처럼 이력과 현재 속도가 어긋날 때를 위한 것으로, 절반만 반영하고 0.5~2배로 제한한다.
export function runCorrection(timing, weighted) {
  const ratios = [];
  for (const [key, unit] of Object.entries(timing?.units ?? {})) {
    if (!BATCH_UNITS.has(key)) continue;
    const own = observedRate(unit);
    const samples = historySamples(weighted, key);
    if (!own || !samples.length) continue;
    ratios.push({ value: Math.log(own / weightedQuantile(samples, 0.5)), weight: unit.observedBatches });
  }
  if (!ratios.length) return 1;
  const totalWeight = ratios.reduce((sum, item) => sum + item.weight, 0);
  const meanLog = ratios.reduce((sum, item) => sum + item.value * item.weight, 0) / totalWeight;
  return Math.min(2, Math.max(0.5, Math.exp(meanLog * 0.5)));
}

/**
 * 진행 중인 작업 전체의 남은 시간을 범위로 추정한다.
 * - 현재 단계: 이번 실행에서 실제 처리한 배치 속도(2개 이상) → 이력 → 대략값
 * - 이후 단계: 서버가 보낸 예상 배치 수 × (가중 이력 속도 × 이번 실행 보정 → 이번 실행의 Groq 속도 → 대략값)
 * 이력도 이번 실행 측정값도 없으면 null을 돌려 "계산 중"으로 표시하게 한다.
 */
export function estimateTotalRemaining({ progress, timing, history = [], codeVersion } = {}) {
  const plan = progress?.plan;
  const currentKey = unitKeyOf(progress);
  const currentIndex = UNIT_ORDER.indexOf(currentKey);
  if (!plan?.units || currentIndex < 0 || !timing?.units) return null;
  const weighted = weightedHistory(history, plan.profile, codeVersion);
  const correction = runCorrection(timing, weighted);
  const groqRates = Object.entries(timing.units).filter(([key]) => GROQ_UNITS.has(key)).map(([, unit]) => observedRate(unit)).filter(Boolean);
  const runGroqRate = groqRates.length ? median(groqRates) : null;
  let low = 0;
  let high = 0;
  let usedPrior = false;
  let usedRun = false;
  let usedHistory = false;

  const rateFor = (key, isCurrent) => {
    const own = isCurrent ? observedRate(timing.units[key]) : null;
    if (own) { usedRun = true; return { low: own * 0.85, high: own * 1.3 }; }
    const samples = historySamples(weighted, key);
    if (samples.length) {
      usedHistory = true;
      const range = sampleRange(samples);
      return { low: range.low * correction, high: range.high * correction };
    }
    if (GROQ_UNITS.has(key) && runGroqRate) { usedRun = true; return { low: runGroqRate * 0.6, high: runGroqRate * 1.8 }; }
    usedPrior = true;
    const prior = BATCH_PRIOR_MS[key] ?? GROQ_BATCH_PRIOR_MS;
    return { low: prior * 0.5, high: prior * 2 };
  };

  for (const key of UNIT_ORDER.slice(currentIndex)) {
    const isCurrent = key === currentKey;
    if (BATCH_UNITS.has(key)) {
      const total = isCurrent && Number.isInteger(progress.total) ? progress.total : plan.units[key];
      const completed = isCurrent && Number.isInteger(progress.completed) ? progress.completed : 0;
      const remaining = Math.max(0, (Number(total) || 0) - completed);
      if (!remaining) continue;
      const rate = rateFor(key, isCurrent);
      low += remaining * rate.low;
      high += remaining * rate.high;
    } else {
      const samples = historySamples(weighted, key);
      const expected = samples.length ? sampleRange(samples) : { low: OVERHEAD_PRIOR_MS[key] ?? 0, high: (OVERHEAD_PRIOR_MS[key] ?? 0) * 2 };
      const spent = isCurrent ? (timing.units[key]?.ms ?? 0) : 0;
      low += Math.max(0, expected.low - spent);
      high += Math.max(0, expected.high - spent);
    }
  }
  // 대략값만으로는 숫자를 보여 주지 않는다. 배치 단계가 이번 실행이나 이력으로 한 번이라도 측정돼야 한다.
  if (!usedRun && !usedHistory) return null;
  return {
    lowMs: Math.round(low),
    highMs: Math.round(Math.max(high, low)),
    basis: usedHistory && !usedPrior ? "history" : "run",
    historyRuns: usedHistory ? weighted.length : 0,
    correction: Math.round(correction * 100) / 100,
    includesRoughDefaults: usedPrior
  };
}

function formatMinutes(minutes) {
  if (minutes < 60) return `${minutes}분`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}시간 ${rest}분` : `${hours}시간`;
}

export function formatTotalRemaining(estimate) {
  if (!estimate) return "전체 예상 시간 계산 중";
  const low = Math.max(1, Math.floor(estimate.lowMs / 60_000));
  const high = Math.max(low, Math.ceil(estimate.highMs / 60_000));
  const range = high - low <= 1 ? `약 ${formatMinutes(high)}` : `약 ${formatMinutes(low)}~${formatMinutes(high)}`;
  const corrected = estimate.correction && Math.abs(estimate.correction - 1) >= 0.05;
  const basis = estimate.basis === "history"
    ? `최근 완료 ${estimate.historyRuns}회${corrected ? "·이번 실행 속도 보정" : ""} 기준`
    : "이번 실행 속도 기준 대략치";
  return `전체 ${range} 남음 (${basis})`;
}

export function formatElapsed(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const clock = `${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  return hours ? `${hours}:${clock}` : clock;
}

// 사람이 읽는 전체 소요 시간. 예: "1시간 6분", "12분", "1분 미만".
export function formatDuration(milliseconds) {
  const minutes = Math.floor(Math.max(0, Number(milliseconds) || 0) / 60_000);
  if (minutes < 1) return "1분 미만";
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}시간${minutes % 60 ? ` ${minutes % 60}분` : ""}` : `${minutes}분`;
}

function clockTime(timestamp) {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

// 완료 화면의 실제 시계 기준 시작·완료 시각과 전체 소요 시간. 일시정지·한도 대기 시간도 포함한다.
export function formatRunSummary({ startedAt, finishedAt } = {}) {
  const start = Number(startedAt);
  const end = Number(finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "";
  return `시작 ${clockTime(start)} · 완료 ${clockTime(end)} · 총 ${formatDuration(end - start)}`;
}

export function mergeTimingHistory(...lists) {
  const byId = new Map();
  for (const record of lists.flat()) {
    if (!record?.jobId || !record.units || !record.profile) continue;
    byId.set(record.jobId, record);
  }
  return [...byId.values()].sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0)).slice(-20);
}

// 무료 서버는 재시작 때 이력을 잃을 수 있어 브라우저에도 보관한다. 저장소를 쓸 수 없으면 서버 이력만 쓴다.
export function loadLocalTimingHistory(storage = globalThis.localStorage) {
  try {
    const value = JSON.parse(storage?.getItem(timingHistoryKey) ?? "[]");
    return Array.isArray(value) ? mergeTimingHistory(value) : [];
  } catch {
    return [];
  }
}

export function saveLocalTimingRecord(record, storage = globalThis.localStorage) {
  if (!record) return;
  try {
    storage?.setItem(timingHistoryKey, JSON.stringify(mergeTimingHistory(loadLocalTimingHistory(storage), [record])));
  } catch {}
}

const STAGE_LABELS = { reading: "읽기", deduplicating: "정리", classifying: "1차 분류", reviewing: "본문 재판정", grouping: "소제목", quality: "최종 검수", writing: "저장" };

// 완료 화면용: 단계별 실제 처리시간(1초 미만 단계는 생략)을 큰 단계 기준으로 합산한다.
export function formatStageSummary(timing) {
  const totals = new Map();
  for (const [key, unit] of Object.entries(timing?.units ?? {})) {
    const stage = key.split(":")[0];
    if (!STAGE_LABELS[stage]) continue;
    totals.set(stage, (totals.get(stage) ?? 0) + (Number(unit?.ms) || 0));
  }
  return Object.keys(STAGE_LABELS)
    .filter(stage => (totals.get(stage) ?? 0) >= 1000)
    .map(stage => `${STAGE_LABELS[stage]} ${formatDuration(totals.get(stage))}`)
    .join(" · ");
}

// 완료 화면용: 모델별 요청 수·토큰을 짧게 보여준다.
export function formatModelUsage(usage) {
  const format = value => new Intl.NumberFormat("ko-KR").format(Math.max(0, Math.round(value ?? 0)));
  return (usage?.byModel ?? [])
    .filter(item => (item.attemptedRequests ?? 0) > 0)
    .map(item => `${item.model ?? item.provider} ${item.attemptedRequests}회·${format(item.totalTokens || item.estimatedTokens)} 토큰`)
    .join(" · ");
}
