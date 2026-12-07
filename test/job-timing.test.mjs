import test from "node:test";
import assert from "node:assert/strict";
import { advanceJobTiming, publicJobTiming, timingHistoryRecord } from "../src/job-timing.mjs";

test("실행 시간은 단계별로 누적하고 일시정지 시간과 복원 배치는 빼고 센다", () => {
  let timing = advanceJobTiming(undefined, { stage: "classifying", completed: 5, total: 10 }, { now: 0 });
  timing = advanceJobTiming(timing, { stage: "classifying", completed: 6, total: 10 }, { now: 30_000 });
  timing = advanceJobTiming(timing, { stage: "classifying", completed: 7, total: 10 }, { now: 60_000 });
  // 일시정지: 마지막 배치 이후 10초까지 반영한 뒤 시간 측정을 멈춘다.
  timing = advanceJobTiming(timing, { stage: "classifying", completed: 7, total: 10 }, { now: 70_000, running: false });
  // 한 시간 뒤 재개. 멈춰 있던 시간은 더하지 않는다.
  timing = advanceJobTiming(timing, { stage: "classifying", completed: 7, total: 10 }, { now: 3_670_000 });
  timing = advanceJobTiming(timing, { stage: "classifying", completed: 8, total: 10 }, { now: 3_700_000 });
  timing = advanceJobTiming(timing, { stage: "reviewing", phase: "fetch", completed: 0, total: 40 }, { now: 3_705_000 });
  assert.equal(timing.activeMs, 105_000);
  assert.equal(timing.units.classifying.ms, 105_000);
  assert.equal(timing.units.classifying.observedBatches, 3);
  assert.equal(timing.units["reviewing:fetch"].total, 40);
  assert.equal(timing.currentKey, "reviewing:fetch");
  const shown = publicJobTiming(timing, { now: 3_715_000, running: true });
  assert.equal(shown.activeMs, 115_000);
  assert.equal(shown.units["reviewing:fetch"].ms, 10_000);
  assert.equal("lastTickAt" in shown, false);
});

test("완료 이력은 실행 방식과 단계별 실제 처리량을 남기고 비교 모드는 제외한다", () => {
  let timing = advanceJobTiming(undefined, { stage: "classifying", completed: 0, total: 2, plan: { profile: "balanced", uniqueArticles: 30, units: {} } }, { now: 0 });
  timing = advanceJobTiming(timing, { stage: "classifying", completed: 2, total: 2 }, { now: 50_000, running: false });
  const record = timingHistoryRecord({ id: "job-1", timing }, { now: 99 });
  assert.deepEqual(record, { jobId: "job-1", completedAt: 99, profile: "balanced", uniqueArticles: 30, activeMs: 50_000, units: { classifying: { ms: 50_000, observedBatches: 2 } } });
  assert.equal(timingHistoryRecord({ id: "job-2", timing, compareProviders: true }), null);
});
