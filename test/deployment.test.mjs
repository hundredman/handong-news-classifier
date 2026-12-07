import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Docker 이미지에 분류 설정 파일을 포함한다", async () => {
  const dockerfile = await fs.readFile(path.join(root, "Dockerfile"), "utf8");
  const config = JSON.parse(await fs.readFile(path.join(root, "config", "classification.json"), "utf8"));

  assert.match(dockerfile, /^COPY config \.\/config$/m);
  assert.equal(typeof config.relevanceRule, "string");
  assert.equal(typeof config.exclusionRule, "string");
});
