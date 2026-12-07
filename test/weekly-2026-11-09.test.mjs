// 2026-11-09 주간 온라인 결과에서 확인된 오분류를 막는 회귀 시험.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { officialEvidenceForArticles, applyOfficialNewsEvidence } from "../src/official-news.mjs";
import { applyPreviousReport, matchPreviousReport, parsePreviousReport } from "../src/previous-report.mjs";
import { applyBodyEvidenceGuards } from "../src/quality-review.mjs";
import { reconcileWeeklyGroups, separateConflictingEventGroups } from "../src/grouping.mjs";
import { bodyShowsHandongCoreRole, bodyShowsHandongTopAward } from "../src/review.mjs";
import { readArticles, readClassificationResult } from "../src/workbook.mjs";
import { NO_FIXTURES } from "./helpers/fixtures.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixture = name => path.resolve(testDir, "../fixtures", name);
const row = (id, title, subtitle = "", published = "2026-11-05 10:00") =>
  [String(id), "온라인", title, "매체", published, null, "한동대", "기자", "사회", null, subtitle, `https://example.com/${id}`];

async function week() {
  const data = await readArticles(fixture("검색기사_2026-11-09.xlsx"));
  const official = JSON.parse(await fs.readFile(fixture("reference/공식뉴스_2026-11-09.json"), "utf8"));
  const items = parsePreviousReport(await fs.readFile(fixture("보고목록_2026-11-02.md"), "utf8"));
  const expected = await readClassificationResult(fixture("검색기사_2026-11-09 (분류).xlsx"));
  return { rows: data.articles, official, items, expected };
}

test("11-09: 부제목의 일반어('활성화')만 겹치는 기사는 공식 뉴스·지난 보고에 연결하지 않고, 조사가 붙은 고유명사는 연결한다", { skip: NO_FIXTURES }, async () => {
  const { rows, official, items, expected } = await week();
  assert.equal(officialEvidenceForArticles(rows, official).has("142"), false);
  const matches = matchPreviousReport(rows, items);
  assert.equal(matches.has("142"), false);
  // '창업팀에'의 조사를 떼어 IR 챔피언십 보고 항목과 잇는다.
  assert.ok(matches.has("44"));
  const wrong = [...matches.keys()].filter(id => expected.get(id)?.decision !== "기보고");
  assert.deepEqual(wrong, []);
});

test("11-09: 공식 사건 소제목에 보고 기사와 이어진 기사가 있으면 제목을 새로 쓴 같은 공식 사건 기사도 기보고로 옮긴다", { skip: NO_FIXTURES }, async () => {
  const { rows, official, items, expected } = await week();
  const evidence = officialEvidenceForArticles(rows, official);
  const decisions = applyOfficialNewsEvidence([...expected.values()].map(item => ({
    id: item.id, decision: item.decision === "기보고" ? "분류" : item.decision,
    group: item.decision === "기보고" ? `보고:${item.group}` : item.group,
    handongRole: ["79", "80"].includes(item.id) ? "공동주체" : "핵심주체"
  })), evidence).map(item => ({ ...item, group: item.group }));
  const result = new Map(applyPreviousReport(rows, decisions, items).decisions.map(item => [item.id, item]));
  for (const id of ["296", "313", "314", "315", "316", "79", "80"]) assert.equal(result.get(id).decision, "기보고", `${id}번`);
  const falseReports = [...result.values()].filter(item => item.decision === "기보고" && expected.get(item.id).decision !== "기보고");
  assert.deepEqual(falseReports.map(item => item.id), []);
});

test("칼럼 필자 표기: 사이트 메뉴 뒤 머리말, 기사 끝 '/이름 한동대 교수' 서명, 연재명의 총장 직함을 인정한다", () => {
  const rows = [row(1, "청소년 SNS 이용 제한, 더 중요한 것은 리터러시다"), row(2, "리더십을 배운다는 것, 예수를 닮는다는 것"), row(3, "지역 경제 칼럼")];
  const decisions = rows.map(current => ({ id: current[0], decision: "분류", group: "한동대 칼럼", contentType: "칼럼", handongAuthorRole: "교수" }));
  const evidence = [
    { id: "1", bodyStatus: "본문 확인 성공", body: "시대지성 청소년 SNS 이용 제한 등록일 2026-11-05 기사수정 스크랩버튼 공유하기 글자크기 설정 가 가 가 가 주재원 한동대 교수 이재명 대통령이 최근 청소년의 SNS 이용 제한 방안을 검토하라고 지시했다. 늦었지만 필요한 논의다. … 더 나은 디지털 세상으로 나아갈 수 있을 것이다. /주재원 한동대 교수 많이 본 뉴스 1 울릉도 저동항 상가 2 경주 한옥 3 낚시 4 DJ 5 베트남 최저임금 김은주의 공감정치 기사리스트 사업제휴 광고문의 불편신고 편집규약 저작권문의 고충처리인 개인정보취급방침 청소년보호정책 이메일수집거부" },
    { id: "2", bodyStatus: "본문 확인 성공", body: "리더십을 배운다는 것, 예수를 닮는다는 것 입력: 2026-11-04 [박성진 총장의 기독대학의 소명] 예수님의 리더십 한동대 학생이 지난달 10일 경북 포항의 한동대에서 진행된 ‘사랑의 마라톤’에서 어르신의 손을 잡고 교정을 걷고 있다. 한동대 제공 리더십을 아주 간단하게 표현하면 영향력이다." },
    // 본문 중간에 인터뷰 대상으로 소개된 교수는 필자가 아니다.
    { id: "3", bodyStatus: "본문 확인 성공", body: "지역 경제가 어렵다는 이야기가 많다. 시장은 침체됐다. 김철수 한동대 교수는 \"대학이 나서야 한다\"고 말했다. 이어 다른 전문가들도 의견을 냈다." }
  ];
  const result = applyBodyEvidenceGuards(rows, decisions, evidence);
  assert.deepEqual(result.map(item => item.decision), ["분류", "분류", "제외"]);
});

test("다른 기관 대회에서 한동대 팀의 최고상 수상은 본문 핵심 역할로 보고, 참가·대상자 표현은 보지 않는다", () => {
  const won = "심사 결과 한동대 ‘이음’팀이 대상을, 한남대 ‘드론스톡’과 국립한밭대 ‘한밭 소방서’팀이 금상을 수상했다.";
  const won2 = "평가했으며 한동대 '이음' 팀이 대상을 수상했다. 한동대 이음 팀은 전국 대회 본선에 진출한다.";
  assert.equal(bodyShowsHandongTopAward(won), true);
  assert.equal(bodyShowsHandongTopAward(won2), true);
  assert.equal(bodyShowsHandongCoreRole(won2), true);
  assert.equal(bodyShowsHandongTopAward("한밭대, 충북대, 한남대, 한동대, 홍익대 세종 등 5개 대학 10개 팀이 참가했다. 대상은 한남대가 차지했다."), false);
  assert.equal(bodyShowsHandongTopAward("한동대 학생 대상으로 특강을 열었다."), false);
});

test("참여 대학을 나열한 같은 사건 기사는 대학 이름이 없는 공식 사건 소제목에서 떼어 내지 않는다", () => {
  const rows = [
    row(1, "한동대, 포항시·지역 대학과 '외국인 유학생 취업·정착 지원 협의체' 발대식"),
    row(2, "포항지역 외국인 유학생 취업·정착 지원 협의체 출범"),
    row(3, "포항시·한동대·포항대·선린대, 외국인 유학생 정착 지원 손모아")
  ];
  const group = "외국인 유학생 취업·정착 지원 협의체";
  const decisions = [
    { id: "1", decision: "분류", group, officialSource: true, officialId: 1, officialTitle: rows[0][2] },
    { id: "2", decision: "분류", group, officialSource: true, officialId: 1, officialTitle: rows[0][2] },
    { id: "3", decision: "분류", group, handongRole: "공동주체" }
  ];
  const result = separateConflictingEventGroups(rows, decisions);
  assert.equal(new Set(result.map(item => item.group)).size, 1);
});

test("같은 축제를 다룬 한동대 근거 없는 제외 기사는 주제가 비슷해도 분류 사건 소제목에 합치지 않는다", () => {
  const rows = [
    row(1, "한동대, 포항 원도심서 '다시, 육거리 RE:CROSSING 2.0' 진행", "건축 졸업전시부터 시민 참여 팝업까지"),
    row(2, "빈 상가에 전시·팝업이 들어섰다…한동대, 포항 원도심서 '다시, 육거리 RE:CROSSING 2.0' 진행"),
    row(3, "“쇠와 감자의 엉뚱한 만남, 도시의 일상이 되다”", "한동대 조관필 교수팀, 2026 포항스틸아트페스티벌서 ‘다시 육거리 RE:CROSSING’ 전시"),
    row(4, "(현장) 포항스틸아트페스티벌, ’철강‘ 예술로 재탄생…축제도 패러다임 전환기 맞아", "코르텐강으로 세운 40m '포항의 철벽'")
  ];
  const group = "원도심 '다시, 육거리 RE:CROSSING 2.0' 진행";
  const decisions = [
    { id: "1", decision: "분류", group, handongRole: "핵심주체" },
    { id: "2", decision: "분류", group, handongRole: "핵심주체" },
    { id: "3", decision: "분류", group, handongRole: "직접활동" },
    { id: "4", decision: "제외", group: "지역 축제·관광", handongRole: "없음" }
  ];
  const result = new Map(reconcileWeeklyGroups(rows, decisions).map(item => [item.id, item]));
  assert.equal(result.get("4").decision, "제외");
});

test("본문으로 확인한 한동대 역할은 최종 검수가 '단순 참가'로 뒤집지 못한다", async () => {
  const { keepBodyVerifiedRoles } = await import("../src/pipeline.mjs");
  const before = [
    { id: "1", decision: "분류", group: "한밭모비", handongRole: "직접활동", bodyOverride: true, bodyVerifiedRole: true, reason: "본문 대상 수상" },
    { id: "2", decision: "분류", group: "기타", handongRole: "참여" }
  ];
  const after = [
    { id: "1", decision: "제외", group: "타 기관 행사", handongRole: "단순언급", bodyOverride: false, reason: "단순 참가" },
    { id: "2", decision: "제외", group: "타 기관 행사", reason: "단순 참가" }
  ];
  const result = keepBodyVerifiedRoles(before, after);
  assert.equal(result[0].decision, "분류");
  assert.equal(result[0].group, "타 기관 행사");
  assert.equal(result[1].decision, "제외");
});

test("'국립한밭대'와 '한밭대'는 같은 대학으로 보고, '유네스코'만 겹치는 다른 사업은 합치지 않는다", async () => {
  const { universityNames } = await import("../src/official-news.mjs");
  assert.deepEqual([...universityNames("국립한밭대, 공학페스티벌 성료")], [...universityNames("다채로운 체험… 한밭대, 공학페스티벌 성료")]);
  const rows = [
    row(1, "숙명여대, 인공지능 시대 고등교육 국제협력 논의", "국내 4개 유니트윈 대학 공동 개최"),
    row(2, "한동대·포항시·UNAI Korea, 4년째 외식경영인 교육 개강… '유네스코 미식창의도시 포항' 향한다")
  ];
  const decisions = [
    { id: "1", decision: "분류", group: "유네스코 유니트윈 국제개발 컨퍼런스", handongRole: "공동주체" },
    { id: "2", decision: "분류", group: "한동대·포항시·UNAI Korea, 4년째 외식경영인 교육 개강… '유네스코 미식창의도시 포항' 향한다", handongRole: "핵심주체" }
  ];
  const result = reconcileWeeklyGroups(rows, decisions);
  assert.notEqual(result[0].group, result[1].group);
});

test("한동대 구성원이 아닌 필자의 칼럼은 사건 소제목으로 묶여도 한동대가 사례로만 나오면 제외한다", () => {
  const rows = [row(1, "포항다운 건축, 원도심에서 시작하자")];
  const decisions = [{ id: "1", decision: "분류", group: "원도심 활성화 건축작품전", contentType: "칼럼", handongAuthorRole: "없음", handongRole: "직접활동", bodyOverride: true }];
  const evidence = [{ id: "1", bodyStatus: "본문 확인 성공", body: "오피니언 김은주의 공감정치 포항다운 건축, 원도심에서 시작하자 김은주 포항시의원·더불어민주당 얼마 전 포항 중앙상가에서 열린 건축문화제는 의미 있는 행사였다. 건축문화제와 함께 찾은 한동대학교 건축학과 졸업작품전은 인상적이었다. /김은주 포항시의원·더불어민주당" }];
  assert.equal(applyBodyEvidenceGuards(rows, decisions, evidence)[0].decision, "제외");
});
