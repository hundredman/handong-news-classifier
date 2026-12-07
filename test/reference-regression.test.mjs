import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { applyPreviousReport, parsePreviousReport } from "../src/previous-report.mjs";
import { reconcileDuplicateDecisions } from "../src/classifier.mjs";
import { compareClassifications } from "../src/evaluate.mjs";
import { FIXTURES_AVAILABLE, NO_FIXTURES } from "./helpers/fixtures.mjs";

const reference = FIXTURES_AVAILABLE
  ? JSON.parse(await fs.readFile(new URL("../fixtures/reference/2026-10-19.json", import.meta.url), "utf8"))
  : { articles: [] };
const rows = reference.articles.map(item => item.row);
const expected = new Map(reference.articles.map(item => [item.expected.id, item.expected]));
const observed = reference.articles.map(item => item.observed);
const reports = FIXTURES_AVAILABLE
  ? parsePreviousReport(await fs.readFile(new URL("../fixtures/보고목록_2026-10-12.md", import.meta.url), "utf8"))
  : [];

test("10-19 검증 기준은 546건 전체와 온라인 시험 결과를 보존한다", { skip: NO_FIXTURES }, () => {
  assert.equal(rows.length, 546);
  assert.equal(expected.size, 546);
  assert.deepEqual(reference.articles.reduce((counts, item) => {
    counts[item.expected.decision] = (counts[item.expected.decision] ?? 0) + 1;
    return counts;
  }, {}), { 분류: 157, 기보고: 94, 제외: 295 });
  const baseline = compareClassifications(new Map(observed.map(item => [item.id, item])), expected);
  assert.equal(baseline.mismatches.length, 222);
  assert.equal(baseline.confusion.분류.기보고, 43);
});

test("잘못 섞인 온라인 소제목에 기보고 단계를 다시 적용해도 신규 사건으로 전파하지 않는다", { skip: NO_FIXTURES }, () => {
  // XLSX에는 이전 단계의 판정이 없다. 기보고를 분류 후보로 돌린 뒤 해당 단계만 재실행한다.
  // 전체 AI 파이프라인의 정확도나 실행 시간을 측정한 시험이 아니다.
  const candidates = observed.map(item => ({ ...item, decision: item.decision === "기보고" ? "분류" : item.decision }));
  const result = applyPreviousReport(rows, candidates, reports);
  const reported = result.decisions.filter(item => item.decision === "기보고");
  const falseReports = reported.filter(item => expected.get(item.id).decision !== "기보고");
  assert.deepEqual(falseReports.map(item => item.id), []);
  assert.ok(reported.length >= 80, `기보고 ${reported.length}/94건 확인`);
  for (const id of ["5", "70", "76", "333", "426", "431", "484", "503", "528"]) {
    assert.equal(result.decisions.find(item => item.id === id).decision, "분류", `${id}번은 별도 신규 사건`);
  }
});

test("제목·부제목이 같은 수동 기준 기사의 판정은 중복 정리로 바뀌지 않는다", { skip: NO_FIXTURES }, () => {
  const decisions = [...expected.values()];
  const result = reconcileDuplicateDecisions(rows, decisions);
  assert.deepEqual(result.map(item => [item.id, item.decision]), decisions.map(item => [item.id, item.decision]));
});

test("온라인 499·501번의 동일 기사 판정 불일치를 바로잡고 접속 실패·후속 보도는 보존한다", { skip: NO_FIXTURES }, () => {
  const row = (id, date, subtitle = "같은 부제") => [id, "온라인", "동일한 기사 제목입니다", "매체", date, null, "한동대", null, null, null, subtitle];
  const rows = [row("a", "2026-10-10"), row("b", "2026-10-11"), row("c", "2026-10-20"), row("d", "2026-10-10"), row("e", "2026-10-10", "다른 부제")];
  const decisions = [
    { id: "a", decision: "분류", group: "새 행사", officialSource: true, confidence: 1 },
    { id: "b", decision: "기보고", group: "검증되지 않은 기보고", confidence: 1 },
    { id: "c", decision: "제외", group: "후속 보도" },
    { id: "d", decision: "제외", group: "원문 접속 불가", accessFailed: true },
    { id: "e", decision: "제외", group: "다른 내용" }
  ];
  const result = reconcileDuplicateDecisions(rows, decisions);
  assert.deepEqual(result.map(item => item.decision), ["분류", "분류", "제외", "제외", "제외"]);
  assert.equal(decisions[1].decision, "기보고", "입력은 변경하지 않음");
  const realRows = rowsForIds(["499", "501"]);
  const real = reconcileDuplicateDecisions(realRows, observed.filter(item => ["499", "501"].includes(item.id)));
  assert.ok(real.every(item => item.decision === "분류"));
});

function rowsForIds(ids) {
  return reference.articles.filter(item => ids.includes(item.expected.id)).map(item => item.row);
}

test("확인된 기보고는 동일 기사 사본에만 목록 순서를 함께 적용한다", { skip: NO_FIXTURES }, () => {
  const data = rowsForIds(["499", "501"]);
  const decisions = [{ id: "499", decision: "분류", group: "새 협약", confidence: 0.99 },
    { id: "501", decision: "기보고", group: "확인한 보고", previousReportIndex: 2, confidence: 1 }];
  const result = reconcileDuplicateDecisions(data, decisions);
  assert.ok(result.every(item => item.decision === "기보고" && item.previousReportIndex === 2));
});
