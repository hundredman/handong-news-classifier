import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadEnv } from "../src/env.mjs";

test(".env 값을 읽되 기존 환경변수는 덮어쓰지 않는다", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "handong-env-test-"));
  const file = path.join(directory, ".env");
  await fs.writeFile(file, "HANDONG_ENV_NEW='new value'\nHANDONG_ENV_KEEP=from-file\n");
  process.env.HANDONG_ENV_KEEP = "existing";
  try {
    assert.equal(await loadEnv(file), true);
    assert.equal(process.env.HANDONG_ENV_NEW, "new value");
    assert.equal(process.env.HANDONG_ENV_KEEP, "existing");
  } finally {
    delete process.env.HANDONG_ENV_NEW;
    delete process.env.HANDONG_ENV_KEEP;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
