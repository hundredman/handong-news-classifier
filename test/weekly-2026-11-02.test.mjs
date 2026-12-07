// 2026-11-02 주간 온라인 결과에서 확인된 오분류를 막는 회귀 시험.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { officialEvidenceForArticles } from "../src/official-news.mjs";
import { applyBodyEvidenceGuards } from "../src/quality-review.mjs";
import { reconcileWeeklyGroups } from "../src/grouping.mjs";
import { readArticles, readClassificationResult } from "../src/workbook.mjs";
import { NO_FIXTURES } from "./helpers/fixtures.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const row = (id, title, subtitle = "", published = "2026-10-30 10:00") =>
  [String(id), "온라인", title, "매체", published, null, "한동대", "기자", "사회", null, subtitle, `https://example.com/${id}`];

test("11-02 주간 파일: 제목을 새로 쓴 기사도 고유명사로 공식 뉴스 사건에 연결하고 잘못 연결하지 않는다", { skip: NO_FIXTURES }, async () => {
  const data = await readArticles(path.resolve(testDir, "../fixtures/검색기사_2026-11-02.xlsx"));
  const official = JSON.parse(await fs.readFile(path.resolve(testDir, "../fixtures/reference/공식뉴스_2026-11-02.json"), "utf8"));
  const expected = await readClassificationResult(path.resolve(testDir, "../fixtures/검색기사_2026-11-02 (분류).xlsx"));
  const evidence = officialEvidenceForArticles(data.articles, official);
  // 울릉 콘텐츠 특강(411), 뉴트리패밀리(372), 모두의 창업(473), RC 워크숍(28)은 제목에 공식 제목 표현이 거의 없다.
  assert.equal(evidence.get("411")?.id, 2686);
  assert.equal(evidence.get("372")?.id, 2689);
  assert.equal(evidence.get("473")?.id, 2687);
  assert.equal(evidence.get("28")?.id, 2696);
  const wrong = [...evidence.keys()].filter(id => expected.get(id)?.decision === "제외");
  assert.deepEqual(wrong, []);
  // 숙명여대가 중심인 유니트윈 기사는 한동대 공식 사건에 붙이지 않는다.
  assert.equal(evidence.has("433"), false);
});

test("한동대 없는 미분류 소제목이 4건 이상 반복되면 제외하고, 본문 역할이 확인된 묶음은 남긴다", () => {
  const rows = Array.from({ length: 5 }, (_, index) => row(index + 1, index % 2 ? "포항시, AI와 첨단기술 체험하는 가족캠프 개최" : "AI로 앱 만들고 드론 조종까지…포항서 가족 530여 명 체험"));
  const pending = rows.map(item => ({ id: item[0], decision: "미분류", group: "포항시 AI·SW 체험 캠프" }));
  assert.ok(applyBodyEvidenceGuards(rows, pending, []).every(item => item.decision === "제외"));
  const credible = pending.map((item, index) => index ? item : { ...item, handongRole: "공동주체", bodyOverride: true });
  assert.ok(applyBodyEvidenceGuards(rows, credible, []).every(item => item.decision === "미분류"));
});

test("칼럼 소제목은 본문의 필자 표기가 있어야 하며, 본문 중간에 소개된 교수는 필자가 아니다", () => {
  const rows = [
    row(1, "교과서 속으로 들어온 신문… 현실 쟁점 읽는 학습자료로"),
    row(2, "지역재생을 망치는 것들 - (하)모두성공한 사업들")
  ];
  const decisions = rows.map(item => ({ id: item[0], decision: "분류", group: "한동대 칼럼" }));
  const ok = "본문 확인 성공";
  const evidence = [
    { id: "1", bodyStatus: ok, body: `${"신문 기사가 교과서에 실린다. ".repeat(10)}지학사 중학교 도덕에는 역경을 극복한 이지선 한동대 교수의 삶을 조명한 인터뷰 기사가 포함됐다. ${"국어 교과서에도 실렸다. ".repeat(30)}` },
    { id: "2", bodyStatus: ok, body: `${"도시재생 사업은 끝나면 다시 비었다. ".repeat(20)}나 역시 한동대학교 학생들과 다시 육거리를 경험했다. 조관필 한동대 교수` }
  ];
  const result = new Map(applyBodyEvidenceGuards(rows, decisions, evidence).map(item => [item.id, item]));
  assert.equal(result.get("1").decision, "제외");
  assert.equal(result.get("2").decision, "분류");
});

test("다른 학교 학생의 탐구 성과는 한동대 구성원 성과가 아니고, 공식 사건은 칼럼 소제목과 합치지 않는다", () => {
  const rows = [
    row(1, "포항고등학교, 미래 과학 인재들의 탐구 성과 한자리에", "2026학년도 과학중점학교 심화탐구학술문화제 개최"),
    row(2, "한동대학교, 캠브리지 '링구아스킬' 시범 시행… 재학생 영어 4개 영역 국제 기준으로 진단", "결과 토대로 2027년 본 검증연구"),
    row(3, "교과서 속으로 들어온 신문… 2027년부터 교과서 수록", "")
  ];
  const decisions = [
    { id: "1", decision: "분류", group: "한동대 구성원 대외 성과", handongRole: "직접활동", bodyOverride: true },
    { id: "2", decision: "분류", group: "한동대학교, 캠브리지 '링구아스킬' 시범 시행", officialSource: true, officialId: 2690, officialTitle: "한동대학교, 캠브리지 '링구아스킬' 시범 시행" },
    { id: "3", decision: "분류", group: "한동대 칼럼", contentType: "칼럼", handongAuthorRole: "교수" }
  ];
  const result = new Map(reconcileWeeklyGroups(rows, decisions).map(item => [item.id, item]));
  assert.equal(result.get("1").decision, "제외");
  assert.notEqual(result.get("2").group, "한동대 칼럼");
});
