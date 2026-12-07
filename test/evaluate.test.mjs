import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareClassifications, evaluateFiles, formatReport } from "../src/evaluate.mjs";
import { NO_FIXTURES } from "./helpers/fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entries = items => new Map(items.map(([id, decision, group]) => [id, { id, decision, group, title: `기사 ${id}` }]));

test("정답과 결과의 분류 정밀도·재현율과 소제목 묶음을 계산한다", () => {
  const expected = entries([["1", "분류", "A"], ["2", "분류", "A"], ["3", "분류", "B"], ["4", "제외", "X"]]);
  const actual = entries([["1", "분류", "가"], ["2", "분류", "가"], ["3", "미분류", "C"], ["4", "분류", "D"], ["5", "제외", "X"]]);
  const report = compareClassifications(actual, expected);
  assert.equal(report.accuracy, 0.5);
  assert.deepEqual(report.included, { precision: 0.6667, recall: 0.6667, f1: 0.6667, expected: 3, predicted: 3 });
  assert.deepEqual(report.grouping, { comparedArticles: 2, precision: 1, recall: 1, f1: 1 });
  assert.deepEqual(report.extraInResult, ["5"]);
  assert.deepEqual(report.mismatches.map(item => item.id), ["3", "4"]);
  assert.match(formatReport(report), /판정이 다른 기사 2건/u);
});

test("같은 정답 파일끼리 비교하면 모두 일치한다", { skip: NO_FIXTURES }, async () => {
  const answer = path.join(root, "fixtures", "검색기사_2026-06-01 (분류).xlsx");
  const report = await evaluateFiles(answer, answer);
  assert.equal(report.accuracy, 1);
  assert.equal(report.missingInResult.length, 0);
  assert.ok(report.included.expected > 0);
});

test("기보고의 정답·오판과 중복 배치를 빠짐없이 평가한다", () => {
  const expected = entries([["1", "기보고", "A"], ["2", "분류", "B"], ["3", "제외", "C"]]);
  const actual = entries([["1", "기보고", "A"], ["2", "기보고", "A"], ["3", "분류", "B"]]);
  actual.get("1").duplicateSheets = ["제외"];
  const report = compareClassifications(actual, expected);
  assert.equal(report.confusion.기보고.기보고, 1);
  assert.equal(report.confusion.분류.기보고, 1);
  assert.equal(report.included.recall, 0);
  assert.equal(report.included.f1, 0);
  assert.equal(report.accuracy, 0.3333);
  assert.deepEqual(report.duplicateArticles, [{ id: "1", sheets: ["기보고", "제외"] }]);
  assert.match(formatReport(report), /기보고/u);
  assert.match(formatReport(report), /중복 배치: 1건/u);
  assert.throws(() => compareClassifications(entries([["1", "오류", "A"]]), expected), /처리 상태/u);
});
