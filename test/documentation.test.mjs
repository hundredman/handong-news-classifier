import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const markdownFiles = ["README.md", "docs/CLASSIFICATION.md", "docs/CONFIGURATION.md", "docs/DEPLOYMENT.md", "docs/PERFORMANCE.md", "docs/HANDOVER.md"];

test("프로젝트 문서의 상대 링크가 실제 파일을 가리킨다", async () => {
  for (const relativePath of markdownFiles) {
    const contents = await fs.readFile(path.join(root, relativePath), "utf8");
    for (const match of contents.matchAll(/\[[^\]]+\]\((?!https?:|#)([^)]+)\)/g)) {
      const target = path.resolve(root, path.dirname(relativePath), match[1]);
      await assert.doesNotReject(fs.access(target), `${relativePath}의 링크 ${match[1]}가 존재해야 함`);
    }
  }
});

test("환경 변수 예시에는 중복·폐기 항목·설명 누락이 없다", async () => {
  const example = await fs.readFile(path.join(root, ".env.example"), "utf8");
  const configuration = await fs.readFile(path.join(root, "docs/CONFIGURATION.md"), "utf8");
  const variables = example.split(/\n/)
    .map(line => line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1])
    .filter(Boolean);
  assert.equal(new Set(variables).size, variables.length);
  assert.equal(variables.includes("APP_USERNAME"), false);
  assert.equal(variables.includes("APP_PASSWORD"), false);
  for (const variable of variables) assert.equal(configuration.includes(`\`${variable}\``), true, `${variable} 설명이 필요함`);
});
