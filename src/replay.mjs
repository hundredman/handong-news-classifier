#!/usr/bin/env node
// 온라인 결과 파일의 AI 판정을 입력으로 삼아, 현재 코드의 규칙 단계(공식 뉴스 근거·주간 소제목 정리·본문 가드·기보고)만
// 다시 적용하고 검수 완료 파일과 비교한다. AI·본문 다운로드를 하지 않으므로 무료 한도를 쓰지 않는다.
//   npm run replay -- --input 기사.xlsx --online 온라인결과.xlsx --expected 정답.xlsx [--official 공식뉴스.json] [--previous 보고목록.md]
import fs from "node:fs/promises";
import path from "node:path";
import { readArticles, readClassificationResult } from "./workbook.mjs";
import { reconcileWeeklyGroups, separateConflictingEventGroups } from "./grouping.mjs";
import { parsePreviousReport, applyPreviousReport } from "./previous-report.mjs";
import { applyOfficialNewsEvidence, officialEvidenceForArticles } from "./official-news.mjs";
import { applyBodyEvidenceGuards } from "./quality-review.mjs";

export async function replayOnlineResult({ input, online, expected, official, previous }) {
  const { articles } = await readArticles(input);
  const onlineResult = await readClassificationResult(online);
  const expectedResult = await readClassificationResult(expected);
  const officialNews = official ? JSON.parse(await fs.readFile(official, "utf8")) : [];
  const previousItems = previous ? parsePreviousReport(await fs.readFile(previous, "utf8")) : [];
  let decisions = [...onlineResult.values()].map(item => ({ id: item.id, decision: item.decision === "기보고" ? "분류" : item.decision, group: item.group, confidence: 0.9 }));
  decisions = applyOfficialNewsEvidence(decisions, officialEvidenceForArticles(articles, officialNews)).map(item => item.officialSource ? { ...item, group: item.officialTitle } : item);
  decisions = reconcileWeeklyGroups(articles, decisions);
  decisions = applyBodyEvidenceGuards(articles, decisions, []);
  decisions = separateConflictingEventGroups(articles, applyPreviousReport(articles, decisions, previousItems).decisions);
  const mismatches = result => [...result].filter(([id, item]) => expectedResult.has(id) && expectedResult.get(id).decision !== item.decision);
  const replayed = new Map(decisions.map(item => [String(item.id), item]));
  const after = mismatches(replayed);
  const byKind = {};
  for (const [id, item] of after) (byKind[`${expectedResult.get(id).decision}←${item.decision}`] ??= []).push(id);
  return { onlineMismatches: mismatches(onlineResult).length, replayMismatches: after.length, byKind, decisions };
}

function argument(args, name) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith(`${path.sep}replay.mjs`)) {
  const args = process.argv.slice(2);
  const options = Object.fromEntries(["input", "online", "expected", "official", "previous"].map(name => [name, argument(args, name)]));
  if (!options.input || !options.online || !options.expected) {
    console.error("사용법: npm run replay -- --input 기사.xlsx --online 온라인결과.xlsx --expected 정답.xlsx [--official 공식뉴스.json] [--previous 보고목록.md]");
    process.exit(1);
  }
  const result = await replayOnlineResult(options);
  console.log(`온라인 결과 불일치 ${result.onlineMismatches}건 → 현재 규칙 재적용 후 ${result.replayMismatches}건`);
  for (const [kind, ids] of Object.entries(result.byKind)) console.log(`  정답${kind.replace("←", " ← 재적용 ")} ${ids.length}건: ${ids.join(" ")}`);
}
