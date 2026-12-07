import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createAiClient, estimateGroqTokens } from "../src/ai.mjs";
import { createQuotaLedger, resetSharedQuotaLedgerForTests } from "../src/quota.mjs";

// 기존 테스트는 예비 모델·과부하 대기 없이 동작을 확인한다. 새 동작은 아래 전용 테스트에서 인자로 켠다.
process.env.GROQ_SPARE_MODEL = "";
process.env.GEMINI_OVERLOAD_RETRIES = "0";
beforeEach(() => resetSharedQuotaLedgerForTests(createQuotaLedger()));

const schema = {
  type: "object",
  additionalProperties: false,
  properties: { ok: { type: "boolean" } },
  required: ["ok"]
};

function response(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("Gemini 구조화 출력을 기본으로 사용한다", async () => {
  const requests = [];
  const ai = createAiClient({
    geminiKey: "gemini-test",
    groqKey: "",
    primaryProvider: "gemini",
    retries: 0,
    fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return response(200, { candidates: [{ content: { parts: [{ text: "{\"ok\":true}" }] } }] });
    }
  });
  assert.deepEqual(await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.match(requests[0].url, /gemini-3\.5-flash:generateContent/);
  assert.deepEqual(requests[0].body.generationConfig.responseJsonSchema, schema);
  assert.deepEqual(ai.summary().providers, ["Gemini"]);
});

test("Gemini 실패 시 Groq로 자동 전환한다", async () => {
  const urls = [];
  const ai = createAiClient({
    geminiKey: "gemini-test",
    groqKey: "groq-test",
    primaryProvider: "gemini",
    retries: 0,
    fetchImpl: async (url, options) => {
      urls.push(url);
      if (url.includes("googleapis")) return response(429, { error: "quota" });
      const body = JSON.parse(options.body);
      assert.equal(body.response_format.json_schema.strict, true);
      return response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
    }
  });
  assert.deepEqual(await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.equal(urls.length, 2);
  assert.deepEqual(ai.summary().providers, ["Groq"]);
  assert.equal(ai.summary().fallbackOccurred, true);
});

test("기본 자동 선택은 Groq를 먼저 사용한다", async () => {
  const urls = [];
  const ai = createAiClient({
    geminiKey: "gemini-test",
    groqKey: "groq-test",
    retries: 0,
    groqMinIntervalMs: 0,
    fetchImpl: async url => {
      urls.push(url);
      return response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
    }
  });
  assert.deepEqual(await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.match(urls[0], /groq\.com/);
});

test("Groq가 반환한 실제 토큰 사용량을 모델별로 집계한다", async () => {
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 0,
    groqMinIntervalMs: 0,
    fetchImpl: async () => response(200, { choices: [{ message: { content: "{\"ok\":true}" } }], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } })
  });
  await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" });
  const usage = ai.summary().usage;
  assert.equal(usage.measurement, "actual");
  assert.equal(usage.totalTokens, 150);
  assert.equal(usage.promptTokens, 120);
  assert.equal(usage.byModel[0].model, "openai/gpt-oss-120b");
});

test("Groq 최종 검수 요청은 지정한 추론 강도를 전달한다", async () => {
  let requestBody;
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 0,
    groqMinIntervalMs: 0,
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
    }
  });
  await ai.structuredResponse({ instructions: "최종 검수", input: "기사", schema, schemaName: "test", reasoningEffort: "medium" });
  assert.equal(requestBody.reasoning_effort, "medium");
});

test("재시도가 있으면 실제 성공 토큰과 별도로 전체 요청량을 추정 표시한다", async () => {
  let calls = 0;
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 1,
    groqMinIntervalMs: 0,
    waitImpl: async () => {},
    fetchImpl: async () => ++calls === 1
      ? response(429, { error: { message: "Please try again in 1s." } })
      : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
  });
  await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" });
  const usage = ai.summary().usage;
  assert.equal(usage.measurement, "estimated");
  assert.equal(usage.attemptedRequests, 2);
  assert.equal(usage.successfulRequests, 1);
  assert.ok(usage.estimatedTokens > usage.totalTokens);
});

test("Groq 요청 크기에 따라 호출 간격을 계산한다", async () => {
  const small = estimateGroqTokens({ instructions: "분류", input: "짧은 기사", schema });
  const large = estimateGroqTokens({ instructions: "분류", input: "긴 본문".repeat(1000), schema });
  assert.ok(large > small);
  const delays = [];
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 0,
    groqMinIntervalMs: 1000,
    groqTpmBudget: 7000,
    nowImpl: () => 1000,
    waitImpl: async milliseconds => delays.push(milliseconds),
    fetchImpl: async () => response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] })
  });
  await ai.structuredResponse({ instructions: "분류", input: "짧은 기사", schema, schemaName: "test" });
  await ai.structuredResponse({ instructions: "분류", input: "다음 기사", schema, schemaName: "test" });
  assert.equal(delays.length, 1);
  assert.ok(delays[0] >= 1000 && delays[0] < 10000);
});

test("Groq 모델 전환은 다른 모델의 토큰 대기를 물려받지 않고 최소 요청 간격은 유지한다", async () => {
  let now = 1000;
  const delays = [];
  const ai = createAiClient({
    geminiKey: "", groqKey: "test", retries: 0,
    groqModel: "precision", groqFallbackModel: "fast",
    groqMinIntervalMs: 1000, groqTpmBudget: 7000,
    nowImpl: () => now,
    waitImpl: async milliseconds => { delays.push(milliseconds); now += milliseconds; },
    fetchImpl: async () => response(200, { choices: [{ message: { content: '{"ok":true}' } }] })
  });
  const options = { instructions: "분류", input: "기사", schema, schemaName: "test" };
  await ai.structuredResponseFor("groq-fast", options);
  await ai.structuredResponseFor("groq", options);
  assert.deepEqual(delays, [1000]);
  await ai.structuredResponseFor("groq-fast", options);
  assert.equal(delays[1], Math.ceil(estimateGroqTokens(options) / 7000 * 60_000) - 1000);
});

test("Gemini 429가 안내한 시간만큼 기다린 뒤 재시도한다", async () => {
  const delays = [];
  let calls = 0;
  const ai = createAiClient({
    geminiKey: "gemini-test",
    groqKey: "",
    retries: 1,
    geminiMinIntervalMs: 0,
    waitImpl: async milliseconds => delays.push(milliseconds),
    fetchImpl: async () => ++calls === 1
      ? response(429, { error: { message: "Please retry in 45.25s." } })
      : response(200, { candidates: [{ content: { parts: [{ text: "{\"ok\":true}" }] } }] })
  });
  assert.deepEqual(await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.deepEqual(delays, [45250]);
  assert.equal(calls, 2);
});

test("Groq TPM 429가 안내한 시간만큼 기다린 뒤 재시도한다", async () => {
  const delays = [];
  let calls = 0;
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 1,
    groqMinIntervalMs: 0,
    waitImpl: async milliseconds => delays.push(milliseconds),
    fetchImpl: async () => ++calls === 1
      ? response(429, { error: { message: "Please try again in 22.305s." } })
      : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] })
  });
  assert.deepEqual(await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.deepEqual(delays, [25305]);
  assert.equal(calls, 2);
});

test("Groq 복합 재시도 시간의 분과 초를 함께 해석한다", async () => {
  const delays = [];
  let calls = 0;
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 1,
    groqMinIntervalMs: 0,
    waitImpl: async milliseconds => delays.push(milliseconds),
    fetchImpl: async () => ++calls === 1
      ? response(429, { error: { message: "Rate limit reached on tokens per minute. Please try again in 1m2.5s." } })
      : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] })
  });
  await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" });
  assert.deepEqual(delays, [65500]);
});

test("품질 우선 Groq 전용 처리는 120B TPM 제한에서 20B로 자동 강등하지 않는다", async () => {
  const models = [];
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 0,
    groqTransientRetries: 0,
    groqMinIntervalMs: 0,
    waitImpl: async () => {},
    fetchImpl: async (_url, options) => {
      const model = JSON.parse(options.body).model;
      models.push(model);
      return model === "openai/gpt-oss-120b"
        ? response(429, { error: { message: "Rate limit reached on tokens per minute. Please try again in 23.925s." } })
        : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
    }
  });
  await assert.rejects(ai.structuredResponseFor("groq", { instructions: "분류", input: "기사", schema, schemaName: "test" }), /Groq API 오류 \(429\)/);
  assert.deepEqual(models, ["openai/gpt-oss-120b"]);
  assert.equal(ai.summary().fallbackOccurred, false);
});

test("균형 모드의 명시적 1차 분류는 Groq 20B만 호출한다", async () => {
  const models = [];
  const ai = createAiClient({
    geminiKey: "gemini-test",
    groqKey: "groq-test",
    retries: 0,
    groqMinIntervalMs: 0,
    fetchImpl: async (_url, options) => {
      models.push(JSON.parse(options.body).model);
      return response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
    }
  });
  assert.deepEqual(await ai.structuredResponseFor("groq-fast", { instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.deepEqual(models, ["openai/gpt-oss-20b"]);
  assert.deepEqual(ai.summary().groqModelsUsed, ["openai/gpt-oss-20b"]);
});

test("Gemini가 없는 품질 우선 자동 선택도 120B TPM 제한에서 20B로 자동 강등하지 않는다", async () => {
  const models = [];
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 0,
    groqTransientRetries: 0,
    groqMinIntervalMs: 0,
    waitImpl: async () => {},
    fetchImpl: async (_url, options) => {
      const model = JSON.parse(options.body).model;
      models.push(model);
      return model === "openai/gpt-oss-120b"
        ? response(429, { error: { message: "Rate limit reached on tokens per minute. Please try again in 23.925s." } })
        : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
    }
  });
  await assert.rejects(ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), /Groq API 오류 \(429\)/);
  assert.deepEqual(models, ["openai/gpt-oss-120b"]);
});

test("품질 우선 모드는 Groq 120B 일일 토큰 소진도 20B로 숨겨서 전환하지 않는다", async () => {
  const models = [];
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 3,
    groqMinIntervalMs: 0,
    fetchImpl: async (_url, options) => {
      const model = JSON.parse(options.body).model;
      models.push(model);
      return model === "openai/gpt-oss-120b"
        ? response(429, { error: { message: "Rate limit reached on tokens per day (TPD): Limit 200000, Used 198958, Requested 1938. Please try again in 6m27s." } })
        : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
    }
  });
  await assert.rejects(ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), /일일 무료 토큰 한도/);
  assert.deepEqual(models, ["openai/gpt-oss-120b"]);
  assert.deepEqual(ai.summary().groqModelsUsed, []);
});

test("명시적으로 품질 우선을 끄면 120B TPM 제한에서 20B를 사용할 수 있다", async () => {
  const models = [];
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 0,
    groqTransientRetries: 0,
    qualityFirst: false,
    groqMinIntervalMs: 0,
    waitImpl: async () => {},
    fetchImpl: async (_url, options) => {
      const model = JSON.parse(options.body).model;
      models.push(model);
      return model === "openai/gpt-oss-120b"
        ? response(429, { error: { message: "Rate limit reached on tokens per minute. Please try again in 23.925s." } })
        : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
    }
  });
  assert.deepEqual(await ai.structuredResponseFor("groq", { instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.deepEqual(models, ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
});

test("품질 우선을 명시적으로 끄면 Groq 120B 일일 소진을 기억해 20B로 보낸다", async () => {
  const models = [];
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 0,
    qualityFirst: false,
    groqMinIntervalMs: 0,
    fetchImpl: async (_url, options) => {
      const model = JSON.parse(options.body).model;
      models.push(model);
      return model === "openai/gpt-oss-120b"
        ? response(429, { error: { message: "Rate limit reached on tokens per day (TPD): Limit 200000" } })
        : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
    }
  });
  const options = { instructions: "분류", input: "기사", schema, schemaName: "test" };
  await ai.structuredResponse(options);
  await ai.structuredResponse(options);
  assert.deepEqual(models, ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "openai/gpt-oss-20b"]);
});

test("413은 Gemini로 넘기지 않고 상위 배치 분할 계층에 전달한다", async () => {
  const urls = [];
  const ai = createAiClient({
    geminiKey: "gemini-test",
    groqKey: "groq-test",
    retries: 0,
    groqMinIntervalMs: 0,
    fetchImpl: async url => {
      urls.push(url);
      return response(413, { error: { message: "Request too large" } });
    }
  });
  await assert.rejects(ai.structuredResponse({ instructions: "분류", input: "큰 요청", schema, schemaName: "test" }), error => error.status === 413);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /groq\.com/);
});

test("Groq JSON 스키마 생성 실패 400을 자동 재시도한다", async () => {
  const delays = [];
  let calls = 0;
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 3,
    groqMinIntervalMs: 0,
    waitImpl: async milliseconds => delays.push(milliseconds),
    fetchImpl: async () => ++calls === 1
      ? response(400, { error: { code: "json_validate_failed", message: "Generated JSON does not match the expected schema." } })
      : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] })
  });
  assert.deepEqual(await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.deepEqual(delays, [800]);
  assert.equal(calls, 2);
});

test("Groq JSON 스키마 실패는 최대 1회만 다시 요청한다", async () => {
  const delays = [];
  let calls = 0;
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 3,
    groqMinIntervalMs: 0,
    waitImpl: async milliseconds => delays.push(milliseconds),
    fetchImpl: async () => {
      calls++;
      return response(400, { error: { code: "json_validate_failed", message: "Generated JSON does not match the expected schema." } });
    }
  });
  await assert.rejects(() => ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), error => error.outputFormat === true && error.retryable === true && error.status === 400);
  assert.deepEqual(delays, [800]);
  assert.equal(calls, 2);
});

test("Groq의 JSON 본문이 중간에 잘리면 같은 모델로 자동 재요청한다", async () => {
  let calls = 0;
  const delays = [];
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 0,
    malformedJsonRetries: 1,
    groqMinIntervalMs: 0,
    waitImpl: async milliseconds => delays.push(milliseconds),
    fetchImpl: async () => response(200, { choices: [{ message: { content: ++calls === 1 ? '{"ok":' : '{"ok":true}' } }] })
  });
  assert.deepEqual(await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [800]);
});

test("불완전 JSON 재요청도 실패하면 체크포인트 재개 가능한 오류로 표시한다", async () => {
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 0,
    malformedJsonRetries: 1,
    groqMinIntervalMs: 0,
    waitImpl: async () => {},
    fetchImpl: async () => response(200, { choices: [{ message: { content: '{"ok":' } }] })
  });
  await assert.rejects(
    ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }),
    error => error.retryable === true && /불완전한 JSON/u.test(error.message)
  );
});

test("AI 네트워크 시간 초과는 대기 후 자동 재시도한다", async () => {
  const delays = [];
  let calls = 0;
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 1,
    groqMinIntervalMs: 0,
    waitImpl: async milliseconds => delays.push(milliseconds),
    fetchImpl: async () => {
      calls++;
      if (calls === 1) throw new Error("request timed out");
      return response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
    }
  });
  assert.deepEqual(await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.deepEqual(delays, [800]);
  assert.equal(calls, 2);
});

test("Gemini 일일 할당량 소진은 재시도하지 않는다", async () => {
  let calls = 0;
  const ai = createAiClient({
    geminiKey: "gemini-test",
    groqKey: "",
    retries: 3,
    geminiMinIntervalMs: 0,
    fetchImpl: async () => {
      calls++;
      return response(429, { error: { message: "Quota exceeded", details: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] } });
    }
  });
  await assert.rejects(() => ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), /일일 무료 요청 한도/);
  assert.equal(calls, 1);
});

test("품질 우선 모드는 Groq 일시 오류를 같은 120B 요청에서 재시도한다", async () => {
  let groqCalls = 0;
  let geminiCalls = 0;
  const ai = createAiClient({
    geminiKey: "gemini-test",
    groqKey: "groq-test",
    retries: 0,
    groqMinIntervalMs: 0,
    geminiMinIntervalMs: 0,
    waitImpl: async () => {},
    fetchImpl: async url => {
      if (url.includes("groq.com")) {
        groqCalls++;
        return groqCalls === 1
          ? response(429, { error: { message: "Please try again in 1s." } })
          : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
      }
      geminiCalls++;
      return response(200, { candidates: [{ content: { parts: [{ text: "{\"ok\":true}" }] } }] });
    }
  });
  await ai.structuredResponse({ instructions: "분류", input: "첫 배치", schema, schemaName: "test" });
  await ai.structuredResponse({ instructions: "분류", input: "다음 배치", schema, schemaName: "test" });
  assert.equal(groqCalls, 3);
  assert.equal(geminiCalls, 0);
});

test("품질 우선 모드는 Groq 일시 오류가 회복되면 Gemini를 불필요하게 호출하지 않는다", async () => {
  let groqCalls = 0;
  let geminiCalls = 0;
  const ai = createAiClient({
    geminiKey: "gemini-test",
    groqKey: "groq-test",
    retries: 0,
    groqMinIntervalMs: 0,
    geminiMinIntervalMs: 0,
    waitImpl: async () => {},
    fetchImpl: async url => {
      if (url.includes("groq.com")) {
        groqCalls++;
        return groqCalls === 1
          ? response(429, { error: { message: "Please try again in 1s." } })
          : response(200, { choices: [{ message: { content: "{\"ok\":true}" } }] });
      }
      geminiCalls++;
      return response(429, { error: { details: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] } });
    }
  });
  assert.deepEqual(await ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), { ok: true });
  assert.equal(groqCalls, 2);
  assert.equal(geminiCalls, 0);
  assert.equal(ai.summary().fallbackOccurred, false);
});

test("Groq의 긴 429 재시도 설정은 일반 네트워크 오류 횟수를 늘리지 않는다", async () => {
  let calls = 0;
  const ai = createAiClient({
    geminiKey: "",
    groqKey: "groq-test",
    retries: 1,
    groqTransientRetries: 10,
    groqMinIntervalMs: 0,
    waitImpl: async () => {},
    fetchImpl: async () => {
      calls++;
      throw new Error("network down");
    }
  });
  await assert.rejects(ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), /네트워크 요청/);
  assert.equal(calls, 2);
});

test("Groq JSON 400과 Gemini 일일 한도가 겹쳐도 같은 Groq 요청 묶음을 반복하지 않는다", async () => {
  let groqCalls = 0;
  let geminiCalls = 0;
  const ai = createAiClient({
    geminiKey: "gemini-test",
    groqKey: "groq-test",
    retries: 3,
    groqMinIntervalMs: 0,
    geminiMinIntervalMs: 0,
    waitImpl: async () => {},
    fetchImpl: async url => {
      if (url.includes("groq.com")) {
        groqCalls++;
        return response(400, { error: { code: "json_validate_failed", message: "Generated JSON does not match the expected schema." } });
      }
      geminiCalls++;
      return response(429, { error: { details: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] } });
    }
  });
  await assert.rejects(() => ai.structuredResponse({ instructions: "분류", input: "기사", schema, schemaName: "test" }), error => error.outputFormat === true && error.status === 400);
  assert.equal(groqCalls, 2);
  assert.equal(geminiCalls, 0);
});

test("AI 응답 형식 검증 실패는 체크포인트에서 이어갈 수 있는 오류로 표시한다", async () => {
  const client = createAiClient({
    groqKey: "test",
    geminiKey: "",
    groqMinIntervalMs: 0,
    waitImpl: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ decisions: "wrong" }) } }], usage: { total_tokens: 10 } }), { status: 200 })
  });
  await assert.rejects(
    client.structuredResponseFor("groq", { instructions: "x", input: "[]", schema: {}, schemaName: "x", validate: value => { if (!Array.isArray(value.decisions)) throw new Error("형식 오류"); } }),
    error => error.retryable === true && error.permanent === false && error.provider === "Groq"
  );
});

test('예비 경로가 있는 최종 Gemini 요청은 일반 HTTP 오류를 반복하지 않을 수 있다', async () => {
  let calls=0;
  const ai=createAiClient({geminiKey:'test',groqKey:'',retries:3,geminiMinIntervalMs:0,waitImpl:async()=>{},fetchImpl:async()=>{
    calls++;return response(503,{error:{message:'temporarily unavailable'}});
  }});
  await assert.rejects(ai.structuredResponseFor('gemini',{instructions:'검수',input:'기사',schema,schemaName:'test',maxRetries:0,requestTimeoutMs:45000}),/503/);
  assert.equal(calls,1);
});

test("실제 사용량을 받으면 다음 모델 호출 간격을 실제 토큰으로 보정한다", async () => {
  for (const tokens of [150,7000]) {
    let now=0;
    const delays=[];
    const ai=createAiClient({geminiKey:'',groqKey:'test',groqMinIntervalMs:1000,groqTpmBudget:6000,nowImpl:()=>now,waitImpl:async ms=>{delays.push(ms);now+=ms;},fetchImpl:async()=>response(200,{choices:[{message:{content:'{"ok":true}'}}],usage:{total_tokens:tokens}})});
    const options={instructions:'분류',input:'기사',schema,schemaName:'test'};
    await ai.structuredResponse(options);
    await ai.structuredResponse(options);
    assert.deepEqual(delays,[Math.max(1000,Math.ceil(tokens/6000*60000))]);
  }
});

test("늦게 도착한 응답이 다른 요청의 예약 시간을 덮어쓰지 않는다", async () => {
  let now=0;
  const delays=[];
  const resolvers=[];
  const ai=createAiClient({geminiKey:'',groqKey:'test',groqMinIntervalMs:1000,groqTpmBudget:6000,nowImpl:()=>now,waitImpl:async ms=>{delays.push(ms);now+=ms;},fetchImpl:async()=>new Promise(resolve=>resolvers.push(resolve))});
  const options={instructions:'분류',input:'기사',schema,schemaName:'test'};
  const success=()=>response(200,{choices:[{message:{content:'{"ok":true}'}}],usage:{total_tokens:1}});
  const first=ai.structuredResponse(options);
  await new Promise(resolve=>setImmediate(resolve));
  const second=ai.structuredResponse(options);
  await new Promise(resolve=>setImmediate(resolve));
  resolvers[0](success());await first;
  const third=ai.structuredResponse(options);
  await new Promise(resolve=>setImmediate(resolve));
  const interval=Math.ceil(estimateGroqTokens(options)/6000*60000);
  assert.deepEqual(delays,[interval,interval]);
  resolvers[1](success());resolvers[2](success());
  await Promise.all([second,third]);
});
