import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCheckpointStore } from "../src/checkpoint.mjs";

test("체크포인트를 원자적으로 저장하고 같은 입력에서 복원한다", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "handong-checkpoint-test-"));
  const filePath = path.join(directory, "checkpoint.json");
  try {
    const first = await createCheckpointStore(filePath, "same-input");
    await first.save("classification", { results: [[{ id: "1" }]] });
    const restored = await createCheckpointStore(filePath, "same-input");
    assert.deepEqual(restored.get("classification"), { results: [[{ id: "1" }]] });
    const changed = await createCheckpointStore(filePath, "changed-input");
    assert.equal(changed.get("classification"), undefined);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("저장 경로가 없는 실행도 메모리에서 완료 응답을 재사용한다", async () => {
  const {createCachedAiClient}=await import('../src/request-cache.mjs');
  const store=await createCheckpointStore(undefined,'input');
  let calls=0;
  const ai=createCachedAiClient({summary:()=>({}),structuredResponse:async()=>{calls++;return {ok:true};}},()=>store);
  assert.deepEqual(await ai.structuredResponse({input:'same'}),{ok:true});
  assert.deepEqual(await ai.structuredResponse({input:'same'}),{ok:true});
  assert.equal(calls,1);
  assert.equal(ai.summary().cachedRequests,1);
});
