import path from "node:path";
import process from "node:process";
import fs from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { readClassificationResult } from "./workbook.mjs";

const DECISIONS = ["분류", "미분류", "기보고", "제외"];

function ratio(numerator, denominator) {
  return denominator ? Number((numerator / denominator).toFixed(4)) : null;
}

function f1(precision, recall) {
  if (precision == null || recall == null) return null;
  return precision + recall === 0 ? 0 : Number(((2 * precision * recall) / (precision + recall)).toFixed(4));
}

// 두 결과에서 모두 '분류'인 기사 쌍이 같은 소제목에 묶였는지 비교한다.
function pairwiseGrouping(actual, expected) {
  const ids = [...expected.values()]
    .filter(item => item.decision === "분류" && actual.get(item.id)?.decision === "분류")
    .map(item => item.id);
  let truePairs = 0;
  let actualPairs = 0;
  let expectedPairs = 0;
  for (let left = 0; left < ids.length; left++) {
    for (let right = left + 1; right < ids.length; right++) {
      const sameExpected = expected.get(ids[left]).group === expected.get(ids[right]).group;
      const sameActual = actual.get(ids[left]).group === actual.get(ids[right]).group;
      if (sameExpected) expectedPairs++;
      if (sameActual) actualPairs++;
      if (sameExpected && sameActual) truePairs++;
    }
  }
  const precision = ratio(truePairs, actualPairs);
  const recall = ratio(truePairs, expectedPairs);
  return { comparedArticles: ids.length, precision, recall, f1: f1(precision, recall) };
}

export function compareClassifications(actual, expected) {
  for (const [label, entries] of [["결과", actual], ["기준", expected]]) {
    for (const entry of entries.values()) {
      if (!DECISIONS.includes(entry.decision)) throw new Error(`${label} ${entry.id}번의 처리 상태가 올바르지 않습니다: ${entry.decision}`);
    }
  }
  const confusion = Object.fromEntries(DECISIONS.map(name => [name, Object.fromEntries(DECISIONS.map(other => [other, 0]))]));
  const missingInResult = [];
  const mismatches = [];
  let matched = 0;
  let compared = 0;
  for (const answer of expected.values()) {
    const result = actual.get(answer.id);
    if (!result) {
      missingInResult.push(answer.id);
      continue;
    }
    compared++;
    confusion[answer.decision][result.decision]++;
    if (answer.decision === result.decision) matched++;
    else mismatches.push({ id: answer.id, title: answer.title, expected: answer.decision, actual: result.decision, expectedGroup: answer.group, actualGroup: result.group });
  }
  const extraInResult = [...actual.keys()].filter(id => !expected.has(id));
  const truePositive = confusion["분류"]["분류"];
  const predictedIncluded = DECISIONS.reduce((sum, name) => sum + confusion[name]["분류"], 0);
  const expectedIncluded = DECISIONS.reduce((sum, name) => sum + confusion["분류"][name], 0);
  const precision = ratio(truePositive, predictedIncluded);
  const recall = ratio(truePositive, expectedIncluded);
  return {
    expectedArticles: expected.size,
    comparedArticles: compared,
    missingInResult,
    extraInResult,
    duplicateArticles: [...actual.values()].filter(item => item.duplicateSheets?.length)
      .map(item => ({ id: item.id, sheets: [item.decision, ...item.duplicateSheets] })),
    accuracy: ratio(matched, compared),
    included: { precision, recall, f1: f1(precision, recall), expected: expectedIncluded, predicted: predictedIncluded },
    confusion,
    grouping: pairwiseGrouping(actual, expected),
    mismatches: mismatches.sort((left, right) => Number(left.id) - Number(right.id) || left.id.localeCompare(right.id))
  };
}

export async function evaluateFiles(resultPath, answerPath) {
  const readReference = async file => {
    if (path.extname(file).toLowerCase() !== ".json") return readClassificationResult(file);
    const reference = JSON.parse(await fs.readFile(file, "utf8"));
    if (reference.schemaVersion !== 1 || !Array.isArray(reference.articles)) throw new Error("검증 기준 JSON 형식이 올바르지 않습니다.");
    const entries = reference.articles.map(({ row, expected }) => {
      if (!expected?.id || !Array.isArray(row) || String(row[0]) !== String(expected.id)) throw new Error("검증 기준의 기사 ID가 일치하지 않습니다.");
      return [String(expected.id), { ...expected, id: String(expected.id), title: row[2] }];
    });
    if (new Set(entries.map(([id]) => id)).size !== entries.length) throw new Error("검증 기준에 기사 ID가 중복되어 있습니다.");
    return new Map(entries);
  };
  const [actual, expected] = await Promise.all([readClassificationResult(resultPath), readReference(answerPath)]);
  return compareClassifications(actual, expected);
}

const percent = value => value == null ? "-" : `${(value * 100).toFixed(1)}%`;

export function formatReport(report, { limit = 50 } = {}) {
  const lines = [
    `비교 기사: ${report.comparedArticles}/${report.expectedArticles}건 (결과에 없음 ${report.missingInResult.length}건, 정답에 없음 ${report.extraInResult.length}건)`,
    `중복 배치: ${report.duplicateArticles.length}건`,
    `시트 일치율: ${percent(report.accuracy)}`,
    `분류 정밀도 ${percent(report.included.precision)} · 재현율 ${percent(report.included.recall)} · F1 ${percent(report.included.f1)} (정답 ${report.included.expected}건, 결과 ${report.included.predicted}건)`,
    `소제목 묶음(기사 쌍 기준) 정밀도 ${percent(report.grouping.precision)} · 재현율 ${percent(report.grouping.recall)} · F1 ${percent(report.grouping.f1)} (공통 분류 ${report.grouping.comparedArticles}건)`,
    "",
    `정답 \\ 결과 ${DECISIONS.map(name => name.padStart(6, " ")).join(" ")}`,
    ...DECISIONS.map(name => `${name.padEnd(8, " ")} ${DECISIONS.map(other => String(report.confusion[name][other]).padStart(6, " ")).join(" ")}`)
  ];
  if (report.mismatches.length) {
    lines.push("", `판정이 다른 기사 ${report.mismatches.length}건${report.mismatches.length > limit ? ` (앞 ${limit}건만 표시)` : ""}`);
    for (const item of report.mismatches.slice(0, limit)) lines.push(`- ${item.id} [정답 ${item.expected} → 결과 ${item.actual}] ${item.title}`);
  }
  return lines.join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const files = args.filter(arg => arg !== "--json");
  if (files.length !== 2) {
    console.error("사용법: npm run evaluate -- <자동분류 결과.xlsx> <사람이 수정한 정답.xlsx> [--json]");
    process.exit(1);
  }
  const report = await evaluateFiles(path.resolve(files[0]), path.resolve(files[1]));
  console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
}
