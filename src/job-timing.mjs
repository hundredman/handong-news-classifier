// 작업의 실제 처리시간을 단계(stage)·세부 단계(phase)별로 누적한다.
// 실행 중(status === "running")인 시간만 세므로 일시정지·한도 대기 중인 시간은 빠지고,
// 재개 전후의 시간은 같은 작업 안에서 합산된다.

export function progressUnitKey(progress) {
  if (!progress?.stage) return undefined;
  return progress.phase ? `${progress.stage}:${progress.phase}` : progress.stage;
}

function cloneUnits(units = {}) {
  return Object.fromEntries(Object.entries(units).map(([key, value]) => [key, { ...value }]));
}

// 직전 갱신 이후의 시간을 직전 단계에 더하고, 새 진행 상태로 현재 단계를 바꾼다.
// 체크포인트에서 복원돼 한꺼번에 늘어난 완료 배치는 실제 처리 배치(observedBatches)로 세지 않는다.
export function advanceJobTiming(timing, progress, { now = Date.now(), running = true } = {}) {
  const next = { activeMs: 0, ...(timing ?? {}), units: cloneUnits(timing?.units) };
  if (next.lastTickAt != null && now > next.lastTickAt && next.currentKey) {
    const delta = now - next.lastTickAt;
    next.activeMs += delta;
    next.units[next.currentKey] ??= { ms: 0, observedBatches: 0 };
    next.units[next.currentKey].ms += delta;
  }
  const key = progressUnitKey(progress);
  if (key) {
    const unit = next.units[key] ??= { ms: 0, observedBatches: 0 };
    const { completed, total } = progress;
    if (Number.isInteger(completed) && completed >= 0) {
      if (key === next.currentKey && Number.isInteger(unit.lastCompleted) && completed > unit.lastCompleted) {
        unit.observedBatches += completed - unit.lastCompleted;
      }
      unit.lastCompleted = completed;
    }
    if (Number.isInteger(total) && total >= 0) unit.total = total;
    next.currentKey = key;
  }
  if (progress?.plan?.profile) next.profile = progress.plan.profile;
  if (Number.isInteger(progress?.plan?.uniqueArticles)) next.uniqueArticles = progress.plan.uniqueArticles;
  next.lastTickAt = running ? now : undefined;
  return next;
}

// 서버 시각을 노출하지 않고, 응답 시점까지의 진행 중 시간을 포함해 돌려준다(브라우저와의 시계 차이 방지).
export function publicJobTiming(timing, { now = Date.now(), running = false } = {}) {
  if (!timing) return undefined;
  const openMs = running && timing.lastTickAt != null ? Math.max(0, now - timing.lastTickAt) : 0;
  const units = Object.fromEntries(Object.entries(timing.units ?? {}).map(([key, unit]) => [key, {
    ms: Math.round(unit.ms + (key === timing.currentKey ? openMs : 0)),
    observedBatches: unit.observedBatches ?? 0,
    ...(Number.isInteger(unit.total) ? { total: unit.total } : {})
  }]));
  return { activeMs: Math.round((timing.activeMs ?? 0) + openMs), currentKey: timing.currentKey, profile: timing.profile, uniqueArticles: timing.uniqueArticles, units };
}

export function timingHistoryRecord(job, { now = Date.now(), codeVersion } = {}) {
  const timing = publicJobTiming(job?.timing);
  if (!timing || job.compareProviders === true || !timing.profile || !timing.activeMs) return null;
  const units = Object.fromEntries(Object.entries(timing.units).map(([key, unit]) => [key, { ms: unit.ms, observedBatches: unit.observedBatches }]));
  return { jobId: job.id, completedAt: now, ...(codeVersion ? { codeVersion } : {}), profile: timing.profile, uniqueArticles: timing.uniqueArticles, activeMs: timing.activeMs, units };
}

// 브라우저와 같은 병합 규칙을 쓴다.
export { mergeTimingHistory } from "../web/job-status.js";
