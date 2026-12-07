// 2026-10-26 주간 온라인 결과에서 확인된 오분류를 막는 회귀 시험.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyTitleFirstPolicy, articlePromptsWithContext } from "../src/classifier.mjs";
import { conflictingUniversity } from "../src/official-news.mjs";
import { applyBodyEvidenceGuards } from "../src/quality-review.mjs";
import { reconcileWeeklyGroups, separateConflictingEventGroups } from "../src/grouping.mjs";
import { matchPreviousReport, parsePreviousReport } from "../src/previous-report.mjs";
import { readArticles, readClassificationResult } from "../src/workbook.mjs";
import { NO_FIXTURES } from "./helpers/fixtures.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));

const row = (id, title, subtitle = "", published = "2026-10-20 10:00") =>
  [String(id), "온라인", title, "매체", published, null, "한동대", "기자", "사회", null, subtitle, `https://example.com/${id}`];

test("행사 형식 명사(워크숍)만 겹치는 다른 기관 행사는 한동대 기사와 같은 사건이 아니다", () => {
  const rows = [
    row(1, "12개국 청년, 바다를 향기에 담다… 한동대 글로컬대학30 '오션피스 리빙랩' 다국적 학생 워크숍 개최"),
    row(2, "포항 남구정신건강복지센터, 아동·청소년 상담 종사자 대상 워크숍 개최"),
    row(3, "한동대학교, 12개국 학생과 해양 업사이클링 워크숍 개최"),
    row(4, "한동대, 12개국 학생과 해양 업사이클링 워크숍 개최")
  ];
  const context = new Map(articlePromptsWithContext(rows).map(item => [item.id, item]));
  assert.deepEqual(context.get("2").relatedTitleEvidence, []);
  assert.ok(context.get("3").relatedTitleEvidence.some(item => item.id === "4"), "같은 워크숍의 다른 제목 연결은 유지");
});

test("한동대 없는 대량 반복 보도는 미분류로 미뤄도 제외한다", () => {
  const title = "운하 위 마지막 불빛, ‘2026 포항 낙화의 밤’ 사흘간의 여정 마무리";
  const rows = Array.from({ length: 5 }, (_, index) => row(index + 1, title));
  const articles = articlePromptsWithContext(rows);
  const decisions = rows.map(item => ({ id: item[0], decision: "미분류", confidence: 0.6, handongRole: "불명확" }));
  assert.ok(applyTitleFirstPolicy(decisions, articles).every(item => item.decision === "제외"));
});

test("제목이 달라도 고유명사가 같은 가까운 날짜 기사는 지난 보고로 옮긴다", () => {
  const items = parsePreviousReport([
    "한동대 홍참길 교수, 美 산타클라라대서 ‘LLM은 부정 표현에서 무엇을 배우나’ 연구 성과발표 - 글로컬타임스",
    "한동대, 와디즈파트너스·포항연합기술지주와 ‘환동해 소셜벤처’ 육성 협력 - 대학in",
    "한동대 박성진 총장, 美 베일러대 방문… 공학 복수 박사학위 등 이공계 협력 논의 - 아시아경제"
  ].join("\n"));
  const rows = [
    row(1, "한동대 홍참길 교수, 美 산타클라라대서 ‘LLM은 부정 표현에서 무엇을 배우나’ 연구 성과발표", "", "2026-10-18 17:00"),
    row(2, "한동대, 美 산타클라라대서 LLM 추론 원리 연구 성과 발표", "", "2026-10-18 09:00"),
    row(3, "한동대, 와디즈파트너스·포항연합기술지주와 ‘환동해 소셜벤처’ 육성 협력", "", "2026-10-19 12:00"),
    row(4, "한동대, 크라우드펀딩으로 시장 검증하고 투자로 잇는다", "지난 14일 와디즈파트너스·포항연합기술지주와 유망기업 육성 MOU 체결", "2026-10-19 15:00"),
    // 같은 총장의 다른 대학 방문은 이름만 같다고 연결하지 않는다.
    row(5, "한동대 박성진 총장, 美 바이올라대 방문… 2+2 복수학위·AI 교육 등 협력 확대 논의", "", "2026-10-20 16:00"),
    // 3일이 지난 같은 주제 기사는 새 소식으로 남긴다.
    row(6, "한동대, 美 산타클라라대 LLM 연구 후속 협력", "", "2026-10-25 09:00")
  ];
  const matches = matchPreviousReport(rows, items);
  assert.deepEqual([...matches.keys()].sort(), ["1", "2", "3", "4"]);
});

test("'미래세대' 같은 일반어는 다른 대학 이름으로 보지 않는다", () => {
  assert.equal(conflictingUniversity("한국환경보전원·CJ프레시웨이, 미래세대 기후행동 아이디어 현장 적용", "한국환경보전원-CJ프레시웨이, 청년 기후 아이디어 현장 적용"), false);
  assert.equal(conflictingUniversity("한동대·美 바이올라대 협력", "한동대·美 베일러대 협력"), true);
});

test("10-26 주간 파일: 지난 보고 목록 매칭은 직접 검토한 기보고에만 걸린다", { skip: NO_FIXTURES }, async () => {
  const data = await readArticles(path.resolve(testDir, "../fixtures/검색기사_2026-10-26.xlsx"));
  const items = parsePreviousReport(await fs.readFile(path.resolve(testDir, "../fixtures/보고목록_2026-10-19.md"), "utf8"));
  const expected = await readClassificationResult(path.resolve(testDir, "../fixtures/검색기사_2026-10-26 (분류).xlsx"));
  const matches = matchPreviousReport(data.articles, items);
  const wrong = [...matches.keys()].filter(id => expected.get(id)?.decision !== "기보고");
  assert.deepEqual(wrong, []);
  assert.ok(matches.size >= 39, `기보고 매칭 ${matches.size}건`);
});

test("확인된 본문 근거가 없는 미분류·칼럼·저서·동문 판정은 제외한다", () => {
  const rows = [
    row(1, "부산테크노파크, 에티오피아 가죽·신발기업 6개사 부산 전시회 참가 지원"),
    row(2, "포항 흥해중, 통합사례관리 슈퍼비전 협의회 개최"),
    row(3, "[새로 나온 책] 아브라함 카이퍼의 세 마리 작은 여우"),
    row(4, "[새로 나온 책] 티끌은 어떻게 별이 되었나 외"),
    row(5, "잠자는 에코백은 장바구니로, 식판에는 먹을 만큼 \"청년들 제안 현장으로\"")
  ];
  const decisions = [
    { id: "1", decision: "미분류", group: "에티오피아 가죽전시 협력" },
    { id: "2", decision: "분류", group: "한동대 칼럼" },
    { id: "3", decision: "분류", group: "한동대 교수 저서" },
    { id: "4", decision: "분류", group: "한동대 교수 저서" },
    { id: "5", decision: "분류", group: "한동 동문 소식" }
  ];
  const ok = "본문 확인 성공";
  const evidence = [
    { id: "1", bodyStatus: ok, body: "부산테크노파크는 29일부터 벡스코에서 열리는 패패부산에 에티오피아 기업 6곳의 공동관을 운영한다." },
    { id: "3", bodyStatus: ok, body: "총신대 신학대학원 이상웅 교수가 옮겼다. 강영안 한동대 석좌교수는 추천사에서 이 책의 물음이 오늘날 교회에도 유효하다고 평했다." },
    { id: "4", bodyStatus: ok, body: "한동대 김기호, 김한나 교수의 '기독교 변증 카운슬러'는 47가지 핵심 질문에 답한다. 이 책은 청년들을 위한 신간이다." },
    { id: "5", bodyStatus: ok, body: "우수상인 한국환경보전원장상은 한동대학교 '무빙루프' 팀이 받는다." }
  ];
  const result = new Map(applyBodyEvidenceGuards(rows, decisions, evidence).map(item => [item.id, item]));
  assert.equal(result.get("1").decision, "제외", "본문에 한동대가 없는 미분류");
  assert.equal(result.get("2").decision, "제외", "일반 기사 제목의 칼럼 오염");
  assert.equal(result.get("3").decision, "제외", "추천사만 쓴 책");
  assert.equal(result.get("4").decision, "분류", "한동대 교수 저자의 책은 유지");
  assert.equal(result.get("5").decision, "제외", "졸업 이력이 없는 동문 판정");
});

test("서로 다른 공식 사건과 서로 다른 협력 대학 기사는 한 소제목에 섞이지 않는다", () => {
  const viola = "한동대 박성진 총장, 美 바이올라대 방문… 2+2 복수학위·AI 교육 등 협력 확대 논의";
  const azusa = "한동대, 美 아주사퍼시픽대·캘리포니아침례대 찾아 학생 교류·AI 시대 교육 협력 방안 모색";
  const rows = [
    row(1, viola), row(2, "한동대, 美 바이올라대와 2+2 복수학위·AI 교육 협력 추진"),
    row(3, azusa), row(4, "한동대, 美 아주사퍼시픽대·캘리포니아침례대 방문"),
    row(5, "한동대·美 댈러스침례대, AI 윤리교육·공동 교육과정 협력 강화")
  ];
  const official = (id, officialId, officialTitle) => ({ id, decision: "분류", group: viola, officialSource: true, officialId, officialTitle, confidence: 1 });
  const mixed = [
    official("1", 2674, viola), { id: "2", decision: "분류", group: viola, confidence: 0.9 },
    official("3", 2678, azusa), { id: "4", decision: "분류", group: viola, confidence: 0.9 },
    { id: "5", decision: "분류", group: viola, confidence: 0.9 }
  ];
  const groups = new Map(separateConflictingEventGroups(rows, mixed).map(item => [item.id, item.group]));
  assert.equal(groups.get("1"), groups.get("2"));
  assert.equal(groups.get("3"), azusa);
  assert.equal(groups.get("4"), azusa);
  assert.notEqual(groups.get("5"), groups.get("1"));
  // 전역 통합 단계도 공식 ID가 다른 묶음을 합치지 않는다.
  const separated = [official("1", 2674, viola), { ...official("3", 2678, azusa), group: azusa }];
  const reconciled = new Map(reconcileWeeklyGroups(rows, separated).map(item => [item.id, item.group]));
  assert.notEqual(reconciled.get("1"), reconciled.get("3"));
});
