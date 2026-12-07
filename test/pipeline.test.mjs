import test from "node:test";
import assert from "node:assert/strict";
import { bodyReviewNeedsPrecision, createBalancedClassificationRouter, createBalancedReviewRouter, createDecisionAudit, createFinalReviewRouter, resolveFinalReviewProvenance, estimateArticleWorkload } from "../src/pipeline.mjs";

test("큰 주간 파일은 Groq·Gemini 무료 한도 위험을 사전에 알린다", () => {
  const estimate = estimateArticleWorkload(498, 238);
  assert.equal(estimate.groq.estimatedRequests, 64);
  assert.equal(estimate.groq.estimatedTokens, 262200);
  assert.equal(estimate.groq.likelyExceedsDailyTokens, true);
  assert.equal(estimate.groq.fastModelLikelyExceedsDailyTokens, false);
  assert.equal(estimate.gemini.likelyExceedsDailyRequests, true);
});

test("Gemini 최종 검수 전용 전략은 Groq 토큰과 Gemini 요청을 분리한다", () => {
  const estimate = estimateArticleWorkload(254, 151, { hybridFinalReview: true });
  assert.equal(estimate.strategy, "groq-with-gemini-final-review");
  assert.equal(estimate.groq.estimatedRequests, 38);
  assert.equal(estimate.groq.estimatedTokens, 150900);
  assert.equal(estimate.gemini.estimatedRequests, 8);
  assert.equal(estimate.gemini.likelyExceedsDailyRequests, false);
});

test("균형 전략은 20B 1차와 120B 정밀 단계 사용량을 분리한다", () => {
  const estimate = estimateArticleWorkload(254, 151, { hybridFinalReview: true, balanced: true });
  assert.equal(estimate.strategy, "balanced-quality");
  assert.equal(estimate.groq.fastModelEstimatedTokens, 168020);
  assert.equal(estimate.groq.estimatedTokens, 87350);
  assert.equal(estimate.groq.totalEstimatedTokens, 255370);
  assert.equal(estimate.groq.likelyExceedsDailyTokens, false);
  assert.equal(estimate.groq.fastModelLikelyExceedsDailyTokens, false);
  assert.equal(estimate.gemini.estimatedRequests, 8);
});

test("균형 전략은 20B 추정치가 일일 한도에 가까우면 따로 경고한다", () => {
  const estimate = estimateArticleWorkload(286, 206, { hybridFinalReview: true, balanced: true });
  assert.equal(estimate.groq.fastModelEstimatedTokens, 225120);
  assert.equal(estimate.groq.likelyExceedsDailyTokens, false);
  assert.equal(estimate.groq.fastModelLikelyExceedsDailyTokens, true);
});

test("본문 재판정은 일반 탐색과 정밀 검토 후보를 구분한다", () => {
  const options = article => ({ schemaName: "body_based_final_review", input: JSON.stringify([article]) });
  assert.equal(bodyReviewNeedsPrecision(options({ previousDecision: "제외", previousContentType: "일반기사" })), false);
  assert.equal(bodyReviewNeedsPrecision(options({ previousDecision: "미분류", previousContentType: "불명확" })), true);
  assert.equal(bodyReviewNeedsPrecision(options({ previousDecision: "제외", previousContentType: "불명확" })), false);
  assert.equal(bodyReviewNeedsPrecision(options({ previousDecision: "제외", possibleNamedColumn: true })), true);
  assert.equal(bodyReviewNeedsPrecision(options({ previousDecision: "제외", relatedTitleEvidence: [{ id: "2" }] })), true);
});

test("균형 본문 라우터는 일반 후보만 20B로 보내고 고위험 후보는 정밀 경로로 보낸다", async () => {
  const calls = [];
  const validated = [];
  const baseAi = {
    summary: () => ({ usage: {} }),
    async structuredResponseFor(provider) { calls.push(provider); return { provider }; },
    async structuredResponse() { calls.push("precision"); return { provider: "precision" }; }
  };
  const router = createBalancedReviewRouter({ baseAi });
  const validate = result => validated.push(result.provider);
  const general = { schemaName: "body_based_final_review", input: JSON.stringify([{ previousDecision: "제외", previousContentType: "일반기사" }]), validate };
  const risky = { schemaName: "body_based_final_review", input: JSON.stringify([{ previousDecision: "미분류", previousContentType: "불명확" }]), validate };
  assert.deepEqual(await router.ai.structuredResponse(general), { provider: "groq-fast" });
  assert.deepEqual(await router.ai.structuredResponse(risky), { provider: "precision" });
  assert.deepEqual(calls, ["groq-fast", "precision"]);
  assert.deepEqual(validated, ["groq-fast", "precision"]);
  assert.deepEqual(router.state(), { fastAvailable: true, fastRequests: 1, precisionRequests: 1, fallbackOccurred: false });
});

test("균형 본문 응답 형식 오류는 단독·혼합 배치 모두 체크포인트 재개 대상으로 남긴다", async () => {
  for (const articles of [
    [{ id: "1", previousDecision: "제외" }],
    [{ id: "1", previousDecision: "미분류" }],
    [{ id: "1", previousDecision: "미분류" }, { id: "2", previousDecision: "제외" }]
  ]) {
    const router = createBalancedReviewRouter({ baseAi: {
      structuredResponseFor: async () => ({ decisions: "invalid" }),
      structuredResponse: async () => ({ decisions: "invalid" })
    } });
    await assert.rejects(router.ai.structuredResponse({
      schemaName: "body_based_final_review",
      input: JSON.stringify(articles),
      validate: value => { if (!Array.isArray(value?.decisions)) throw new Error("본문 형식 오류"); }
    }), error => error.retryable === true && error.permanent === false && Boolean(error.provider));
  }
});

test("혼합 본문 배치의 두 번째 모델 응답과 잘못된 항목도 재개 가능한 오류로 처리한다", async () => {
  for (const [precision, fast] of [
    [{ decisions: [{ id: "1" }] }, { decisions: null }],
    [{ decisions: [null] }, { decisions: [{ id: "2" }] }]
  ]) {
    const router = createBalancedReviewRouter({ baseAi: {
      structuredResponse: async () => precision,
      structuredResponseFor: async () => fast
    } });
    await assert.rejects(router.ai.structuredResponse({
      schemaName: "body_based_final_review",
      input: JSON.stringify([{ id: "1", previousDecision: "미분류" }, { id: "2", previousDecision: "제외" }])
    }), error => error.retryable === true && error.provider === "AI");
  }
});

test("한 본문 배치에 일반·고위험 후보가 섞여도 기사별 모델로 나눠 다시 합친다", async () => {
  const calls = [];
  const respond = (provider, options) => {
    const articles = JSON.parse(options.input);
    calls.push({ provider, ids: articles.map(item => item.id), hasValidate: typeof options.validate === "function" });
    return { decisions: articles.map(article => ({ id: article.id, provider })) };
  };
  const baseAi = {
    summary: () => ({ usage: {} }),
    structuredResponseFor: async (_provider, options) => respond("fast", options),
    structuredResponse: async options => respond("precision", options)
  };
  const router = createBalancedReviewRouter({ baseAi });
  const options = {
    schemaName: "body_based_final_review",
    input: JSON.stringify([
      { id: "1", previousDecision: "제외", previousContentType: "일반기사" },
      { id: "2", previousDecision: "미분류", previousContentType: "불명확" }
    ]),
    validate: value => assert.deepEqual(value.decisions.map(item => item.id), ["1", "2"])
  };
  const result = await router.ai.structuredResponse(options);
  assert.deepEqual(result.decisions, [{ id: "1", provider: "fast" }, { id: "2", provider: "precision" }]);
  assert.deepEqual(calls, [
    { provider: "precision", ids: ["2"], hasValidate: true },
    { provider: "fast", ids: ["1"], hasValidate: true }
  ]);
  assert.deepEqual(router.state(), { fastAvailable: true, fastRequests: 1, precisionRequests: 1, fallbackOccurred: false });
});

test("20B 1차 분류가 실패하면 같은 작업을 자동 고품질 경로로 이어간다", async () => {
  const calls = [];
  const baseAi = {
    summary: () => ({ usage: {} }),
    async structuredResponseFor(provider) {
      calls.push(provider);
      throw Object.assign(new Error("20B 한도"), { dailyQuota: true, status: 429 });
    },
    async structuredResponse() {
      calls.push("auto");
      return { ok: true };
    }
  };
  const router = createBalancedClassificationRouter({ baseAi });
  assert.deepEqual(await router.ai.structuredResponse({}), { ok: true });
  assert.deepEqual(await router.ai.structuredResponse({}), { ok: true });
  assert.deepEqual(calls, ["groq-fast", "auto", "auto"]);
  assert.deepEqual(router.state(), { activeProvider: "auto", fallbackOccurred: true });
});

test("20B 일시 오류는 해당 요청만 고품질 경로로 넘기고 다음 배치는 20B를 다시 쓴다", async () => {
  const calls = [];
  let fastCalls = 0;
  const baseAi = {
    summary: () => ({ usage: {} }),
    async structuredResponseFor(provider) {
      calls.push(provider);
      if (++fastCalls === 1) throw Object.assign(new Error("불완전한 JSON"), { retryable: true, permanent: false });
      return { provider };
    },
    async structuredResponse() {
      calls.push("auto");
      return { provider: "auto" };
    }
  };
  const router = createBalancedClassificationRouter({ baseAi });
  assert.deepEqual(await router.ai.structuredResponse({}), { provider: "auto" });
  assert.deepEqual(await router.ai.structuredResponse({}), { provider: "groq-fast" });
  assert.deepEqual(calls, ["groq-fast", "auto", "groq-fast"]);
  assert.deepEqual(router.state(), { activeProvider: "groq-fast", fallbackOccurred: true });
});

test("본문 20B 일시 오류는 20B 경로를 끄지 않는다", async () => {
  let fastCalls = 0;
  const baseAi = {
    summary: () => ({ usage: {} }),
    async structuredResponseFor() {
      if (++fastCalls === 1) throw Object.assign(new Error("일시 오류"), { status: 503, permanent: false });
      return { decisions: [{ id: "1" }] };
    },
    async structuredResponse() { return { decisions: [{ id: "1" }] }; }
  };
  const router = createBalancedReviewRouter({ baseAi });
  const options = { schemaName: "body_based_final_review", input: JSON.stringify([{ id: "1", previousDecision: "제외", previousContentType: "일반기사" }]) };
  await router.ai.structuredResponse(options);
  await router.ai.structuredResponse(options);
  assert.deepEqual(router.state(), { fastAvailable: true, fastRequests: 1, precisionRequests: 1, fallbackOccurred: true });
});

test("Gemini 최종 검수 한도 오류는 같은 배치부터 Groq 120B로 자동 전환한다", async () => {
  const calls = [];
  let geminiCalls = 0;
  const baseAi = {
    async structuredResponseFor(provider) {
      calls.push(provider);
      if (provider === "gemini" && ++geminiCalls === 2) {
        throw Object.assign(new Error("Gemini 일일 무료 요청 한도"), { dailyQuota: true, permanent: true, status: 429 });
      }
      return { provider };
    }
  };
  const router = createFinalReviewRouter({ baseAi, preferGemini: true, groqAvailable: true });
  assert.deepEqual(await router.ai.structuredResponse({}), { provider: "gemini" });
  assert.deepEqual(await router.ai.structuredResponse({}), { provider: "groq" });
  assert.deepEqual(await router.ai.structuredResponse({}), { provider: "groq" });
  assert.deepEqual(calls, ["gemini", "gemini", "groq", "groq"]);
  assert.deepEqual(router.state(), { activeProvider: "groq", providers: ["gemini", "groq"], fallbackOccurred: true });
});

test("판정 이력은 단계별 변경 전후와 실제 모델 사용량을 남긴다", () => {
  const audit = createDecisionAudit();
  audit.record("classification", [
    { id: "31", decision: "미분류", confidence: 0.7, group: "몽골 하이브리드 옥수수 개발", reason: "초기 판정" }
  ], {
    provider: "groq",
    usageBefore: { byModel: [] },
    usageAfter: { byModel: [{ provider: "Groq", model: "openai/gpt-oss-120b", attemptedRequests: 1, successfulRequests: 1, totalTokens: 1200, estimatedTokens: 1400 }] }
  });
  audit.record("final-quality-review", [
    { id: "31", decision: "분류", confidence: 0.95, group: "몽골 하이브리드 옥수수 개발", reason: "동일 사건" }
  ], {
    provider: "gemini",
    usageBefore: { byModel: [{ provider: "Groq", model: "openai/gpt-oss-120b", attemptedRequests: 1, successfulRequests: 1, totalTokens: 1200, estimatedTokens: 1400 }] },
    usageAfter: { byModel: [
      { provider: "Groq", model: "openai/gpt-oss-120b", attemptedRequests: 1, successfulRequests: 1, totalTokens: 1200, estimatedTokens: 1400 },
      { provider: "Gemini", model: "gemini-3.5-flash", attemptedRequests: 1, successfulRequests: 1, totalTokens: 900, estimatedTokens: 1000 }
    ] }
  });
  const result = audit.result();
  assert.equal(result.stages[0].models[0].model, "openai/gpt-oss-120b");
  assert.equal(result.stages[1].models[0].model, "gemini-3.5-flash");
  assert.deepEqual(result.stages[1].changes[0].before, { decision: "미분류", confidence: 0.7, reason: "초기 판정" });
  assert.deepEqual(result.stages[1].changes[0].after, { decision: "분류", confidence: 0.95, reason: "동일 사건" });
});

test("Gemini 최종 검수를 Groq로 전환하면 Groq 배치 상한에 맞춰 재포장한다", async () => {
  const calls=[];
  const router=createFinalReviewRouter({preferGemini:true,groqAvailable:true,baseAi:{structuredResponseFor:async(provider,options)=>{
    if(provider==='gemini')throw Object.assign(new Error('busy'),{status:503});
    const input=JSON.parse(options.input);calls.push(input.map(item=>item.id));
    const value={decisions:input.map(item=>({id:item.id}))};
    options.validate?.(value);
    return value;
  }}});
  const articles=Array.from({length:8},(_,index)=>({id:String(index+1)}));
  const result=await router.ai.structuredResponse({schemaName:'final_quality_review',schema:{},input:JSON.stringify(articles),validate:value=>assert.deepEqual(value.decisions.map(item=>item.id),articles.map(item=>item.id))});
  assert.equal(calls.length,2);
  assert.ok(calls.every(items=>items.length<=6));
  assert.deepEqual(result.decisions.map(item=>item.id),articles.map(item=>item.id));
});

test("저장된 최종 검수는 재실행 때 실제 호출하지 않은 기본 모델로 표시하지 않는다", () => {
  const observed={activeProvider:'gemini',providers:[],fallbackOccurred:false};
  const saved={activeProvider:'groq',providers:['groq'],fallbackOccurred:true};
  assert.deepEqual(resolveFinalReviewProvenance(observed,saved,{apiBatches:1,requests:0}),{...saved,restored:true});
  const unknown=resolveFinalReviewProvenance(observed,undefined,{apiBatches:1,requests:0});
  assert.equal(unknown.activeProvider,null);
  assert.equal(unknown.restored,true);
  assert.equal(resolveFinalReviewProvenance(observed,saved,{apiBatches:1,requests:1}).restored,false);
});

test("남은 단계 계획은 시작 전 추정치를 쓰고 실제 배치 수가 주어지면 그 값을 쓴다", async () => {
  const { planStageWork } = await import("../src/pipeline.mjs");
  const estimated = planStageWork({ uniqueArticles: 337, aiCandidates: 232, balanced: true });
  assert.equal(estimated.classifying, 20);
  assert.equal(estimated["reviewing:fetch"], 135);
  assert.equal(estimated["reviewing:review"], 45);
  assert.equal(estimated.quality, 8);
  const refined = planStageWork({ uniqueArticles: 337, aiCandidates: 232, balanced: true, classificationBatches: 22, fetchArticles: 90, includedArticles: 120 });
  assert.equal(refined.classifying, 22);
  assert.equal(refined["reviewing:review"], 30);
  assert.equal(refined["grouping:local"], 3);
  assert.deepEqual(planStageWork({ uniqueArticles: 0 }), { classifying: 0, "reviewing:fetch": 0, "reviewing:review": 0, "grouping:local": 0, "grouping:assign": 0, quality: 0 });
});

test("Gemini 고속 모델이 설정되면 1차 분류는 Flash-Lite를 먼저 쓰고 일일 한도 후 Groq 20B로 넘긴다", async () => {
  const calls = [];
  let liteCalls = 0;
  const baseAi = {
    summary: () => ({ available: { geminiFast: true } }),
    structuredResponseFor: async provider => {
      calls.push(provider);
      if (provider === "gemini-fast" && ++liteCalls > 1) throw Object.assign(new Error("한도"), { permanent: true, dailyQuota: true });
      return { decisions: [] };
    },
    structuredResponse: async () => { calls.push("auto"); return { decisions: [] }; }
  };
  const router = createBalancedClassificationRouter({ baseAi });
  await router.ai.structuredResponse({ input: "[]" });
  await router.ai.structuredResponse({ input: "[]" });
  await router.ai.structuredResponse({ input: "[]" });
  assert.deepEqual(calls, ["gemini-fast", "gemini-fast", "groq-fast", "groq-fast"]);
  assert.equal(router.state().activeProvider, "groq-fast");
  assert.deepEqual(router.providersUsed(), ["gemini-fast", "groq-fast"]);
});

test("본문 재판정은 정밀·고속 요청을 동시에 보낸다", async () => {
  let inFlight = 0, maxInFlight = 0;
  const slow = async input => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise(r => setTimeout(r, 20)); inFlight--; return { decisions: JSON.parse(input).map(a => ({ id: a.id, decision: "제외" })) }; };
  const baseAi = { summary: () => ({ available: {} }), structuredResponseFor: async (_p, o) => slow(o.input), structuredResponse: async o => slow(o.input) };
  const router = createBalancedReviewRouter({ baseAi });
  const result = await router.ai.structuredResponse({ schemaName: "body_based_final_review", input: JSON.stringify([{ id: "1", titleHasHandongMention: true }, { id: "2" }]) });
  assert.equal(maxInFlight, 2);
  assert.deepEqual(result.decisions.map(d => d.id), ["1", "2"]);
});

test("최종 검수는 주 Gemini 한도 초과 시 Gemini 고속 모델, 그다음 Groq 순으로 넘긴다", async () => {
  const calls = [];
  const baseAi = { summary: () => ({ available: { geminiFast: true } }), structuredResponseFor: async provider => {
    calls.push(provider);
    if (provider === "gemini") throw Object.assign(new Error("RPD"), { status: 429, dailyQuota: true, permanent: true });
    return { decisions: [] };
  } };
  const router = createFinalReviewRouter({ baseAi, preferGemini: true, groqAvailable: true });
  await router.ai.structuredResponse({ schemaName: "final_quality_review", input: "[]" });
  await router.ai.structuredResponse({ schemaName: "final_quality_review", input: "[]" });
  assert.deepEqual(calls, ["gemini", "gemini-fast", "gemini-fast"]);
  assert.equal(router.state().activeProvider, "gemini-fast");
  assert.equal(router.state().fallbackOccurred, true);
});

test("최종 검수 뒤 빠진 공식 뉴스 연결을 판정은 그대로 두고 다시 붙인다", async () => {
  const { attachOfficialIds } = await import("../src/pipeline.mjs");
  const evidence = new Map([["1", { id: "52718", title: "이안 협약", url: "u", publishedAt: "2026-11-26" }]]);
  const [first, second] = attachOfficialIds([{ id: "1", decision: "분류", group: "협약" }, { id: "2", decision: "제외", group: "기타" }], evidence);
  assert.equal(first.officialId, "52718");
  assert.equal(first.decision, "분류");
  assert.equal(second.officialId, undefined);
});
