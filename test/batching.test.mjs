import test from "node:test";
import assert from "node:assert/strict";
import { packByTokenBudget, requestWithAdaptiveSplit } from "../src/batching.mjs";
import { estimateGroqTokens } from "../src/ai.mjs";

const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };

test("배치 최대 건수와 토큰 예산을 동시에 지킨다", () => {
  const items = Array.from({ length: 9 }, (_, index) => ({ id: String(index + 1), text: "긴 기사 ".repeat(180) }));
  const optionsFor = batch => ({ instructions: "기사 분류", input: JSON.stringify(batch), schema });
  const batches = packByTokenBudget(items, { maxItems: 5, tokenBudget: 2500, optionsFor });
  assert.deepEqual(batches.flat(), items);
  assert.ok(batches.every(batch => batch.length <= 5));
  assert.ok(batches.every(batch => estimateGroqTokens(optionsFor(batch)) <= 2500));
});

test("기사 한 건이 예산보다 커도 누락하지 않고 단독 배치로 보낸다", () => {
  const items = [{ id: "1", text: "가".repeat(10000) }];
  const batches = packByTokenBudget(items, { maxItems: 5, tokenBudget: 1000, optionsFor: batch => ({ instructions: "분류", input: JSON.stringify(batch), schema }) });
  assert.deepEqual(batches, [items]);
});

test("413 응답이면 배치를 절반으로 나눠 결과를 합친다", async () => {
  const calls = [];
  const items = ["1", "2", "3", "4"];
  const result = await requestWithAdaptiveSplit(items, {
    request: async current => {
      calls.push([...current]);
      if (current.length > 1) {
        const error = new Error("Request too large");
        error.status = 413;
        throw error;
      }
      return current;
    },
    merge: (left, right) => [...left, ...right]
  });
  assert.deepEqual(result, items);
  assert.ok(calls.some(call => call.length === 2));
  assert.equal(calls.filter(call => call.length === 1).length, 4);
});
