import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createAiClient } from "../src/ai.mjs";
import { createQuotaLedger, isQuotaError, usedFromGroqQuotaMessage } from "../src/quota.mjs";
import { createBalancedReviewRouter, createFastChain, createFinalReviewRouter, dailyBudgetReport } from "../src/pipeline.mjs";
import { finalQualityReview } from "../src/quality-review.mjs";
import { groupDecisionArticles } from "../src/grouping.mjs";

const schema = { type: "object", additionalProperties: false, properties: { ok: { type: "boolean" } }, required: ["ok"] };
const options = { instructions: "분류", input: "기사", schema, schemaName: "test" };

function response(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const groqOk = (tokens = 1000) => response(200, { choices: [{ message: { content: "{\"ok\":true}" } }], usage: { prompt_tokens: tokens, completion_tokens: 0, total_tokens: tokens } });
const geminiOk = () => response(200, { candidates: [{ content: { parts: [{ text: "{\"ok\":true}" }] } }], usageMetadata: { totalTokenCount: 10 } });

test("Groq 일일 토큰 사용량은 하루에 걸쳐 연속으로 다시 채워진다", () => {
  let now = 0;
  const ledger = createQuotaLedger({ now: () => now });
  ledger.addGroqTokens("m", 100_000, 200_000);
  assert.equal(ledger.groqUsed("m", 200_000), 100_000);
  now = 43_200_000; // 12시간 뒤에는 한도의 절반(100K)이 다시 찬다.
  assert.equal(Math.round(ledger.groqUsed("m", 200_000)), 0);
  ledger.addGroqTokens("m", 50_000, 200_000);
  now += 21_600_000; // 6시간 뒤 50K 회복
  assert.equal(Math.round(ledger.groqUsed("m", 200_000)), 0);
});

test("한도 사용량은 파일에 남아 다음 작업(워커)에서도 이어진다", () => {
  const filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "quota-")), "ledger.json");
  const first = createQuotaLedger({ filePath, now: () => 1000 });
  first.addGroqTokens("openai/gpt-oss-120b", 150_000, 200_000);
  first.addGeminiRequest("gemini-3.5-flash");
  const second = createQuotaLedger({ filePath, now: () => 1000 });
  assert.equal(second.groqUsed("openai/gpt-oss-120b", 200_000), 150_000);
  assert.equal(second.geminiCount("gemini-3.5-flash"), 1);
});

test("Groq 429 메시지의 실제 사용량을 읽는다", () => {
  assert.equal(usedFromGroqQuotaMessage("Rate limit reached on tokens per day (TPD): Limit 200000, Used 198958, Requested 1938."), 198958);
  assert.equal(usedFromGroqQuotaMessage("other"), null);
});

test("실행 한도를 넘길 요청은 Groq에 보내지 않고 예비 모델로 넘긴다", async () => {
  const ledger = createQuotaLedger();
  ledger.addGroqTokens("openai/gpt-oss-120b", 179_900, 200_000); // 실행 한도 180K(90%) 거의 소진
  const models = [];
  const ai = createAiClient({ geminiKey: "", groqKey: "k", groqMinIntervalMs: 0, quota: ledger, groqSpareModel: "qwen/qwen3.8-27b",
    fetchImpl: async (_url, init) => { models.push(JSON.parse(init.body).model); return groqOk(); } });
  assert.deepEqual(await ai.structuredResponse(options), { ok: true });
  assert.deepEqual(models, ["qwen/qwen3.8-27b"]);
  assert.deepEqual(ai.summary().budget.exhaustedModels, ["openai/gpt-oss-120b"]);
  // 같은 실행의 다음 요청도 120B를 다시 두드리지 않는다.
  await ai.structuredResponse(options);
  assert.deepEqual(models, ["qwen/qwen3.8-27b", "qwen/qwen3.8-27b"]);
});

test("모든 Groq 모델이 한도에 닿으면 API 호출 없이 한도 보호 오류를 낸다", async () => {
  const ledger = createQuotaLedger();
  for (const model of ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"]) ledger.addGroqTokens(model, 200_000, 200_000);
  let calls = 0;
  const ai = createAiClient({ geminiKey: "", groqKey: "k", groqMinIntervalMs: 0, quota: ledger, fetchImpl: async () => { calls++; return groqOk(); } });
  const error = await ai.structuredResponse(options).catch(value => value);
  assert.equal(calls, 0);
  assert.ok(isQuotaError(error));
});

test("남겨 둘 몫(reserve)을 지정한 요청은 그 몫을 쓰지 않는다", async () => {
  const ledger = createQuotaLedger();
  ledger.addGroqTokens("openai/gpt-oss-120b", 140_000, 200_000);
  let calls = 0;
  const ai = createAiClient({ geminiKey: "", groqKey: "k", groqMinIntervalMs: 0, quota: ledger, groqSpareModel: "", fetchImpl: async () => { calls++; return groqOk(); } });
  // 180K × (1 - 0.3) = 126K < 140K 이므로 막힌다. 영구 소진은 아니라 reserve 없는 요청은 계속 쓸 수 있다.
  const error = await ai.structuredResponseFor("groq", { ...options, budgetReserve: 0.3 }).catch(value => value);
  assert.equal(error.budgetExceeded, true);
  assert.equal(error.permanent, false);
  assert.deepEqual(await ai.structuredResponseFor("groq", options), { ok: true });
  assert.equal(calls, 1);
});

test("Groq가 일일 토큰 한도를 알리면 실제 사용량으로 기록을 맞춘다", async () => {
  const ledger = createQuotaLedger();
  const ai = createAiClient({ geminiKey: "", groqKey: "k", groqMinIntervalMs: 0, quota: ledger, groqSpareModel: "", retries: 0,
    fetchImpl: async () => response(429, { error: { message: "Rate limit reached on tokens per day (TPD): Limit 200000, Used 199000, Requested 3000." } }) });
  await assert.rejects(ai.structuredResponseFor("groq", options), /일일 무료 토큰 한도/);
  assert.equal(Math.round(ledger.groqUsed("openai/gpt-oss-120b", 200_000)), 199_000);
});

test("Gemini 과부하(503)는 한도를 쓰지 않으므로 기다렸다가 다시 보낸다", async () => {
  const waits = [];
  let calls = 0;
  const ai = createAiClient({ geminiKey: "g", groqKey: "", geminiFastModel: "lite", geminiFastMinIntervalMs: 0, quota: createQuotaLedger(), retries: 0,
    geminiOverloadRetries: 4, waitImpl: async ms => { waits.push(ms); },
    fetchImpl: async () => ++calls <= 2 ? response(503, { error: { code: 503, message: "high demand" } }) : geminiOk() });
  assert.deepEqual(await ai.structuredResponseFor("gemini-fast", options), { ok: true });
  assert.equal(calls, 3);
  assert.deepEqual(waits, [5000, 10000]);
  assert.equal(ai.summary().budget.geminiOverloadRetries, 2);
});

test("Gemini 과부하 대기는 실행 전체 상한을 넘기지 않는다", async () => {
  const waits = [];
  const ai = createAiClient({ geminiKey: "g", groqKey: "", geminiFastModel: "lite", geminiFastMinIntervalMs: 0, quota: createQuotaLedger(), retries: 0,
    geminiOverloadRetries: 4, geminiOverloadWaitBudgetMs: 12_000, waitImpl: async ms => { waits.push(ms); },
    fetchImpl: async () => response(503, { error: { code: 503, message: "high demand" } }) });
  await assert.rejects(ai.structuredResponseFor("gemini-fast", options), /503/);
  assert.deepEqual(waits, [5000]);
  await assert.rejects(ai.structuredResponseFor("gemini-fast", options), /503/);
  assert.deepEqual(waits, [5000, 5000]);
});

test("Gemini 주 모델은 하루 요청 수 한도까지만 쓴다", async () => {
  const ledger = createQuotaLedger();
  for (let index = 0; index < 20; index++) ledger.addGeminiRequest("gemini-3.5-flash");
  let calls = 0;
  const ai = createAiClient({ geminiKey: "g", groqKey: "", quota: ledger, fetchImpl: async () => { calls++; return geminiOk(); } });
  const error = await ai.structuredResponseFor("gemini", options).catch(value => value);
  assert.ok(isQuotaError(error));
  assert.equal(calls, 0);
});

test("고속 경로는 Flash-Lite·20B가 막히면 예비 모델을 절반까지만 쓰고 정밀 경로로 넘긴다", async () => {
  const calls = [];
  const baseAi = {
    summary: () => ({ available: { geminiFast: true, groqSpare: true } }),
    structuredResponseFor: async (provider, value) => {
      calls.push([provider, value.budgetReserve ?? 0]);
      throw Object.assign(new Error("한도"), { dailyQuota: true, permanent: true });
    },
    structuredResponse: async () => { calls.push(["auto", 0]); return { ok: true }; }
  };
  const fast = createFastChain({ baseAi });
  assert.deepEqual(await fast.request({}), { ok: true });
  assert.deepEqual(calls, [["gemini-fast", 0], ["groq-fast", 0], ["groq-spare", 0.5], ["auto", 0]]);
});

test("본문 정밀 재판정이 한도에 막히면 고속 모델로 판정한다", async () => {
  const calls = [];
  const baseAi = {
    summary: () => ({ available: {} }),
    structuredResponse: async value => { calls.push(["precision", value.budgetReserve]); throw Object.assign(new Error("120B 한도 보호"), { budgetExceeded: true, permanent: false }); },
    structuredResponseFor: async (provider, value) => { calls.push([provider]); return { decisions: JSON.parse(value.input).map(item => ({ id: item.id, decision: "분류" })) }; }
  };
  const router = createBalancedReviewRouter({ baseAi });
  const result = await router.ai.structuredResponse({ schemaName: "body_based_final_review", input: JSON.stringify([{ id: "1", titleHasHandongMention: true }]) });
  assert.deepEqual(result.decisions, [{ id: "1", decision: "분류" }]);
  assert.deepEqual(calls, [["precision", 0.15], ["groq-fast"]]);
  assert.equal(router.state().precisionDegraded, 1);
});

test("최종 검수는 Gemini → 고속 → 120B → Groq 예비 순서로 넘기고 모두 한도면 한도 오류를 낸다", async () => {
  const calls = [];
  const baseAi = {
    summary: () => ({ available: { geminiFast: true, groqSpare: true } }),
    structuredResponseFor: async provider => { calls.push(provider); throw Object.assign(new Error("한도"), { dailyQuota: true, permanent: true }); }
  };
  const router = createFinalReviewRouter({ baseAi, preferGemini: true, groqAvailable: true });
  const error = await router.ai.structuredResponse({ schemaName: "x", input: "[]" }).catch(value => value);
  assert.ok(isQuotaError(error));
  assert.deepEqual(calls, ["gemini", "gemini-fast", "groq", "groq-spare"]);
  // 다음 배치는 모델을 다시 부르지 않고 바로 한도 오류를 낸다.
  await router.ai.structuredResponse({ schemaName: "x", input: "[]" }).catch(() => {});
  assert.equal(calls.length, 4);
});

test("최종 검수 모델이 모두 한도에 막히면 작업을 멈추지 않고 검수 전 판정을 유지한다", async () => {
  const rows = [["1", "온라인", "한동대 학생팀 대회 대상", "매체", "2026-11-20", null, "한동대", null, "사회", null, "", "https://a"],
    ["2", "온라인", "포항시 행사에 한동대 교수 참석", "매체", "2026-11-20", null, "한동대", null, "사회", null, "", "https://b"]];
  const decisions = [{ id: "1", decision: "분류", confidence: 0.7, group: "대회", handongRole: "직접활동", contentType: "일반기사", handongAuthorRole: "없음" },
    { id: "2", decision: "미분류", confidence: 0.5, group: "기타", handongRole: "불명확", contentType: "일반기사", handongAuthorRole: "없음" }];
  const ai = { structuredResponse: async () => { throw Object.assign(new Error("한도"), { dailyQuota: true, permanent: true }); } };
  const result = await finalQualityReview(rows, decisions, { ai, config: { categories: {} }, maxArticles: 10 });
  assert.equal(result.decisions.find(item => item.id === "1").decision, "분류");
  assert.equal(result.decisions.find(item => item.id === "2").decision, "미분류");
  assert.ok(result.metrics.quotaSkipped >= 1);
});

test("소제목 그룹화가 한도에 막히면 지정 소제목·제목으로 임시 소제목을 만든다", async () => {
  const rows = [["1", "온라인", "한동대 에세이 공모전 시상식", "매체", "2026-11-20", null, "한동대", null, "사회", null, "", "https://a"],
    ["2", "온라인", "한동대 에세이 공모전 시상식", "다른매체", "2026-11-20", null, "한동대", null, "사회", null, "", "https://b"],
    ["3", "온라인", "한동대 국제법률대학원 변호사 합격", "매체", "2026-11-20", null, "한동대", null, "사회", null, "", "https://c"]];
  const decisions = rows.map(row => ({ id: row[0], decision: "분류", confidence: 0.9, handongRole: "핵심주체", contentType: "일반기사" }));
  let fallbacks = 0;
  const ai = { structuredResponse: async () => { throw Object.assign(new Error("한도"), { budgetExceeded: true, dailyQuota: true, permanent: true }); } };
  const grouped = await groupDecisionArticles(rows, decisions, "분류", { ai, onQuotaFallback: () => { fallbacks++; } });
  assert.ok(fallbacks >= 1);
  assert.ok(grouped.every(item => item.group && item.group !== "기타"));
  assert.equal(grouped[0].group, grouped[1].group);
});

test("한도 보호 결과는 건너뛴 작업 수를 모아 보여 준다", () => {
  const report = dailyBudgetReport({ budget: { share: 0.9, exhaustedModels: ["openai/gpt-oss-120b"] } }, { review: { quotaSkipped: 3 }, quality: { quotaSkipped: 0 }, groupingQuotaFallbacks: 1 });
  assert.equal(report.limited, true);
  assert.equal(report.reviewKeptFirstPass, 3);
  assert.deepEqual(report.exhaustedModels, ["openai/gpt-oss-120b"]);
});
