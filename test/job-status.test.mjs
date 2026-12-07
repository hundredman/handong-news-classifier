import test from "node:test";
import assert from "node:assert/strict";
import { createPhaseTimeEstimator, fetchJobStatus, readJsonResponse } from "../web/job-status.js";

test("단계 예상 시간은 실제 처리한 배치로 계산하며 재개·단계 전환 시 다시 측정한다", () => {
  const timer = createPhaseTimeEstimator();
  const progress = { stage: "classifying", completed: 5, total: 10 };
  assert.equal(timer.estimate(progress, 0), null); // Five restored batches must not count as fresh work.
  assert.equal(timer.estimate({ ...progress, completed: 6 }, 10_000), null);
  assert.equal(timer.estimate({ ...progress, completed: 7 }, 20_000), 30_000);
  assert.equal(timer.estimate({ ...progress, completed: 7 }, 40_000), 60_000);
  assert.equal(timer.estimate({ ...progress, stage: "reviewing", phase: "fetch", completed: 0 }, 41_000), null);
  assert.equal(timer.estimate({ ...progress, stage: "reviewing", phase: "fetch", completed: 2 }, 61_000), 80_000);
  assert.equal(timer.estimate({ ...progress, stage: "reviewing", phase: "review", completed: 2 }, 62_000), null);
  timer.reset();
  assert.equal(timer.estimate({ ...progress, completed: 9 }, 70_000), null);
  assert.equal(timer.estimate({ ...progress, completed: 10 }, 80_000), null);
  assert.equal(timer.estimate({ stage: "writing" }, 90_000), null);
});

test("503의 빈 응답은 JSON 예외 대신 이해할 수 있는 오류로 바꾼다", async () => {
  const value = await readJsonResponse(new Response("", { status: 503 }), "서버 기동 실패");
  assert.equal(value.malformed, true);
  assert.match(value.error, /서버 기동 실패.*HTTP 503/u);
});

test("진행 상태 JSON이 한 번 잘리면 같은 작업 ID를 자동 재조회한다", async () => {
  const urls = [];
  const delays = [];
  let calls = 0;
  const fetchImpl = async url => {
    urls.push(url);
    calls++;
    return calls === 1
      ? new Response('{"status":"running"', { status: 200 })
      : new Response('{"status":"running","progress":{"percent":97}}', { status: 200 });
  };
  const result = await fetchJobStatus(fetchImpl, "same-job-id", { attempts: 3, waitImpl: async value => delays.push(value) });
  assert.equal(result.value.progress.percent, 97);
  assert.deepEqual(urls, ["/api/jobs/same-job-id", "/api/jobs/same-job-id"]);
  assert.deepEqual(delays, [700]);
});

test("진행 상태 응답이 계속 불완전해도 재연결 가능한 오류로 구분한다", async () => {
  await assert.rejects(
    fetchJobStatus(async () => new Response("", { status: 200 }), "kept-job-id", { attempts: 2, waitImpl: async () => {} }),
    error => error.reconnectable === true && /다시 연결/u.test(error.message)
  );
});

test("전체 남은 시간은 측정값이 없으면 숫자 대신 계산 중으로 둔다", async () => {
  const { estimateTotalRemaining, formatTotalRemaining } = await import("../web/job-status.js");
  const plan = { profile: "balanced", uniqueArticles: 100, units: { classifying: 10, "reviewing:fetch": 30, "reviewing:review": 10, "grouping:local": 1, "grouping:assign": 1, quality: 3 } };
  const progress = { stage: "classifying", completed: 1, total: 10, plan };
  const estimate = estimateTotalRemaining({ progress, timing: { activeMs: 1_000, units: { classifying: { ms: 1_000, observedBatches: 1 } } } });
  assert.equal(estimate, null);
  assert.equal(formatTotalRemaining(estimate), "전체 예상 시간 계산 중");
});

test("전체 남은 시간은 현재 속도와 남은 단계의 예상 배치 수를 합산한다", async () => {
  const { estimateTotalRemaining, formatTotalRemaining } = await import("../web/job-status.js");
  const plan = { profile: "balanced", uniqueArticles: 100, units: { classifying: 10, "reviewing:fetch": 0, "reviewing:review": 10, "grouping:local": 0, "grouping:assign": 0, quality: 0 } };
  const progress = { stage: "classifying", completed: 4, total: 10, plan };
  const timing = { activeMs: 120_000, units: { classifying: { ms: 120_000, observedBatches: 4 } } };
  const estimate = estimateTotalRemaining({ progress, timing });
  // 분류 6배치 × 30초 × (0.85~1.3) + 본문 10배치 × 30초 × (0.6~1.8) + 고정 단계 대략값
  assert.equal(estimate.basis, "run");
  assert.ok(estimate.lowMs >= 6 * 25_500 + 10 * 18_000);
  assert.ok(estimate.highMs >= 6 * 39_000 + 10 * 54_000);
  assert.ok(estimate.lowMs < estimate.highMs);
  assert.match(formatTotalRemaining(estimate), /^전체 약 \d+분~\d+분 남음 \(이번 실행 속도 기준 대략치\)$/u);
});

test("완료 이력이 있으면 같은 실행 방식의 배치당 시간으로 처음부터 범위를 보여 준다", async () => {
  const { estimateTotalRemaining, formatTotalRemaining, mergeTimingHistory } = await import("../web/job-status.js");
  const units = { classifying: { ms: 200_000, observedBatches: 10 }, "reviewing:fetch": { ms: 20_000, observedBatches: 40 }, "reviewing:review": { ms: 300_000, observedBatches: 12 }, "grouping:local": { ms: 60_000, observedBatches: 2 }, "grouping:assign": { ms: 20_000, observedBatches: 1 }, quality: { ms: 90_000, observedBatches: 6 }, reading: { ms: 15_000, observedBatches: 0 }, writing: { ms: 5_000, observedBatches: 0 } };
  const history = mergeTimingHistory([
    { jobId: "a", completedAt: 1, profile: "balanced", units },
    { jobId: "b", completedAt: 2, profile: "balanced", units: { ...units, classifying: { ms: 300_000, observedBatches: 10 } } },
    { jobId: "a", completedAt: 1, profile: "balanced", units }
  ]);
  assert.equal(history.length, 2);
  const plan = { profile: "balanced", uniqueArticles: 100, units: { classifying: 10, "reviewing:fetch": 40, "reviewing:review": 12, "grouping:local": 2, "grouping:assign": 1, quality: 6 } };
  const estimate = estimateTotalRemaining({ progress: { stage: "classifying", completed: 0, total: 10, plan }, timing: { activeMs: 0, units: {} }, history });
  assert.equal(estimate.basis, "history");
  assert.equal(estimate.historyRuns, 2);
  assert.match(formatTotalRemaining(estimate), /최근 완료 2회 기준/u);
  assert.ok(estimate.highMs - estimate.lowMs >= 100_000); // 이력의 분류 속도 차이(20초~30초/배치)가 범위에 반영된다.
});

test("남은 시간과 경과시간은 한 시간 이상도 읽기 쉽게 표시한다", async () => {
  const { formatElapsed, formatTotalRemaining } = await import("../web/job-status.js");
  assert.equal(formatElapsed(65_000), "01:05");
  assert.equal(formatElapsed(3_725_000), "1:02:05");
  assert.equal(formatTotalRemaining({ lowMs: 65 * 60_000, highMs: 100 * 60_000, basis: "run" }), "전체 약 1시간 5분~1시간 40분 남음 (이번 실행 속도 기준 대략치)");
});

test("처리시간 이력은 최근 실행과 같은 코드 버전을 더 크게 반영한다", async () => {
  const { weightedHistory, sampleRange, HISTORY_HALF_LIFE_RUNS, OTHER_VERSION_WEIGHT } = await import("../web/job-status.js");
  const record = (jobId, codeVersion, ms) => ({ jobId, profile: "balanced", codeVersion, units: { classifying: { ms, observedBatches: 10 } } });
  const history = [record("a", "old", 600_000), record("b", "old", 600_000), record("c", "new", 200_000), record("d", "new", 220_000)];
  const weighted = weightedHistory(history, "balanced", "new");
  assert.equal(weighted.at(-1).weight, 1);
  assert.equal(weighted.at(-2).weight, 0.5 ** (1 / HISTORY_HALF_LIFE_RUNS));
  assert.equal(weighted[0].weight, 0.5 ** (3 / HISTORY_HALF_LIFE_RUNS) * OTHER_VERSION_WEIGHT);
  // 업데이트 전의 느린 기록(배치당 60초)은 비중이 작아 기준값과 범위를 끌어올리지 못한다.
  const range = sampleRange(weighted.map(({ record: item, weight }) => ({ value: item.units.classifying.ms / 10, weight })));
  assert.equal(range.mid, 22_000);
  assert.ok(range.high < 60_000);
});

test("이번 실행이 이력보다 느리면 남은 단계의 이력 속도도 절반만큼 보정한다", async () => {
  const { estimateTotalRemaining, formatTotalRemaining, runCorrection, weightedHistory } = await import("../web/job-status.js");
  const units = { classifying: { ms: 200_000, observedBatches: 10 }, "reviewing:review": { ms: 200_000, observedBatches: 10 } };
  const history = [{ jobId: "a", profile: "balanced", units }];
  const timing = { activeMs: 160_000, units: { classifying: { ms: 160_000, observedBatches: 4 } } }; // 배치당 40초, 이력의 2배
  assert.equal(Math.round(runCorrection(timing, weightedHistory(history, "balanced")) * 1000) / 1000, Math.round(Math.SQRT2 * 1000) / 1000);
  const plan = { profile: "balanced", uniqueArticles: 100, units: { classifying: 10, "reviewing:fetch": 0, "reviewing:review": 10, "grouping:local": 0, "grouping:assign": 0, quality: 0 } };
  const corrected = estimateTotalRemaining({ progress: { stage: "classifying", completed: 4, total: 10, plan }, timing, history });
  const plain = estimateTotalRemaining({ progress: { stage: "classifying", completed: 4, total: 10, plan }, timing: { activeMs: 80_000, units: { classifying: { ms: 80_000, observedBatches: 4 } } }, history });
  assert.equal(plain.correction, 1);
  assert.equal(corrected.correction, 1.41);
  assert.match(formatTotalRemaining(corrected), /최근 완료 1회·이번 실행 속도 보정 기준/u);
});

test("완료 화면은 실제 시계 기준 시작·완료 시각과 전체 소요 시간을 보여 준다", async () => {
  const { formatDuration, formatRunSummary } = await import("../web/job-status.js");
  assert.equal(formatDuration(30_000), "1분 미만");
  assert.equal(formatDuration(12 * 60_000 + 40_000), "12분");
  assert.equal(formatDuration(65 * 60_000), "1시간 5분");
  assert.equal(formatDuration(120 * 60_000), "2시간");
  const start = new Date(2026, 9, 26, 15, 11).getTime();
  assert.equal(formatRunSummary({ startedAt: start, finishedAt: start + 65 * 60_000 }), "시작 15:11 · 완료 16:16 · 총 1시간 5분");
  assert.equal(formatRunSummary({ startedAt: start }), "");
});

test("완료 화면은 단계별 처리시간과 모델별 사용량을 짧게 보여준다", async () => {
  const { formatStageSummary, formatModelUsage } = await import("../web/job-status.js");
  const summary = formatStageSummary({ units: { classifying: { ms: 125_000 }, "reviewing:fetch": { ms: 20_000 }, "reviewing:review": { ms: 40_000 }, writing: { ms: 300 } } });
  assert.match(summary, /^1차 분류 .+ · 본문 재판정 .+$/);
  assert.doesNotMatch(summary, /저장/);
  assert.equal(formatModelUsage({ byModel: [{ model: "gemini-3.5-flash-lite", attemptedRequests: 12, totalTokens: 51234 }, { model: "x", attemptedRequests: 0 }] }), "gemini-3.5-flash-lite 12회·51,234 토큰");
});
