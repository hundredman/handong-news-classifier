import test from "node:test";
import assert from "node:assert/strict";
import { reconcileMixedEventGroups, reconcileWeeklyGroups } from "../src/grouping.mjs";
import { applyEvidenceProtectedIntellectualWorks } from "../src/quality-review.mjs";
import { enforceTitleFirstInclusion } from "../src/review.mjs";

// 2026-09-14 주간 파일에서 확인된 오분류를 재현한 회귀 테스트다.
const row = (id, title, subtitle = "") => [String(id), "온라인", title, "테스트신문", "2026-09-10", null, "한동대", null, "사회", null, subtitle, `https://example.com/${id}`];
const decision = (id, decisionName, group, role = "핵심주체", extra = {}) => ({
  id: String(id), decision: decisionName, confidence: decisionName === "미분류" ? 0.79 : 0.95, group,
  handongRole: role, contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: false, ...extra
});

const publicInstitutionTitles = [
  "포항 미래산업과 손잡을 공공기관 모신다…맞춤형 유치 총력",
  "포항, 2차 공공기관 지방이전 총력 대응 나선다",
  "포항시, 2차 공공기관 이전 대비…유치 대상·입지 선점 나선다",
  "포항시, 2차 공공기관 이전 앞두고 ‘미래산업 연계형’ 유치 전략 본격화",
  "포항시, 2차 공공기관 지방이전 총력 대응…미래산업 연계 공공기관 유치 본격화",
  "포항시, 2차 공공기관 지방이전 총력 대응…미래산업 연계 공공기관 유치 본격화",
  "포항시, 2차 공공기관 지방이전 총력 대응",
  "포항시, 미래산업 연계 공공기관 유치 본격화",
  "포항시, 정부 2차 공공기관 이전...미래산업 연계 맞춤형 유치 나선다"
];

test("본문 AI가 근거 없이 분류로 바꾼 한 건이 같은 사건 전체를 미분류로 만들지 않는다", () => {
  const rows = publicInstitutionTitles.map((title, index) => row(index + 1, title));
  const decisions = rows.map((item, index) => index === 0
    ? decision(item[0], "분류", "포항 미래산업 공공기관 유치", "공동주체")
    : decision(item[0], "제외", "포항시 공공기관 유치", "단순언급"));
  assert.ok(reconcileMixedEventGroups(rows, decisions).every(item => item.decision === "제외"));
});

test("최종 검수 후 일부만 제외로 고쳐져도 한동대 역할이 없는 미분류 묶음은 제외로 정리한다", () => {
  const rows = publicInstitutionTitles.map((title, index) => row(index + 1, title));
  const decisions = rows.map((item, index) => index < 3
    ? decision(item[0], "제외", "포항시 공공기관 유치 추진", "없음")
    : decision(item[0], "미분류", "포항 미래산업 공공기관 유치", "단순언급"));
  assert.ok(reconcileWeeklyGroups(rows, decisions).every(item => item.decision === "제외"));
});

test("제목에 한동대가 없는 기사는 핵심 역할 근거 없이 본문 재검토만으로 분류하지 않는다", () => {
  const expertQuote = enforceTitleFirstInclusion(
    { id: "176", decision: "분류", confidence: 0.8, handongRole: "핵심주체", contentType: "일반기사", handongAuthorRole: "교수", bodyOverride: false, reason: "교수 의견" },
    { row: row(176, "포항 빈집 1311가구… 상당수 흉물 방치"), context: {}, previous: { decision: "제외", confidence: 0.95, handongRole: "없음" } }
  );
  assert.equal(expertQuote.decision, "제외");
  const participant = enforceTitleFirstInclusion(
    { id: "210", decision: "분류", confidence: 0.85, handongRole: "참여", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: true, reason: "학생 참여" },
    { row: row(210, "포항시, 제15회 옥외광고 디자인 공모전 시상식 개최"), context: {}, previous: { decision: "제외", confidence: 0.9, handongRole: "없음" } }
  );
  assert.equal(participant.decision, "제외");
  const coreRole = enforceTitleFirstInclusion(
    { id: "9", decision: "분류", confidence: 0.9, handongRole: "공동주체", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: true, reason: "공동 운영" },
    { row: row(9, "지역 청소년 캠프 성료"), context: {}, previous: { decision: "제외", confidence: 0.9 } }
  );
  assert.equal(coreRole.decision, "분류");
});

test("표현이 다른 같은 사건 기사는 소제목을 나누지 않는다", () => {
  const rows = [
    row(248, "한동대 스페인 몬드라곤대와 '글로벌 비즈니스 캡스톤 프로그램' 성료", "한/스페인 대학생 24명 글로벌 연합팀 구성"),
    row(275, "한동대, 스페인 몬드라곤대와 '글로벌 비즈니스 캡스톤 프로그램' 성료", "한·스페인 대학생 24명 글로벌 연합팀 구성"),
    row(276, "한동대, 스페인 몬드라곤대와 '글로벌 비즈니스 캡스톤 프로그램' 성료"),
    row(277, "한동대, 스페인 몬드라곤대와 '글로벌 비즈니스 캡스톤 프로그램' 성료", "한·스페인 대학생 24명 글로벌 연합팀 구성"),
    row(245, "한동대·스페인 몬드라곤대 맞손…포항 첨단기업 유럽 진출 해법 찾았다", "한·스페인 대학생 24명 연합팀, 사흘간 실전 창업 캡스톤 진행"),
    row(225, "한·스페인 청년들 포항 첨단기업 유럽 진출 머리 맞대", "한동대, 몬드라곤대와 글로벌 캡스톤 워크숍 성료"),
    row(247, "한동대·스페인 몬드라곤대가 함께 연합 창업 교육 성료", "24명 글로벌 팀 구성해 사흘간 실전 창업 과정 압축…지역기업 유럽 진출 전략까지")
  ];
  const decisions = rows.map(item => decision(item[0], "분류", "한동대·스페인 몬드라곤대 글로벌 비즈니스 캡스톤"));
  const result = reconcileWeeklyGroups(rows, decisions);
  assert.equal(new Set(result.map(item => item.group)).size, 1);
});

test("사진 설명 기사와 다른 기관 인사 기사는 한동대 교수 성과로 보호하지 않는다", () => {
  const rows = [
    row(58, "대구디지털혁신진흥원장 이동하 전 DGIST 산학협력단장 선임…‘실전형’ ICT 전문가", "기업·대학·연구소 두루 거친 융복합 리더십 주목"),
    row(171, "[포토] 제4회 북한인권논문 등 시상식")
  ];
  const decisions = [decision(58, "제외", "경제·산업", "단순언급"), decision(171, "제외", "사회", "참여")];
  const evidence = [
    { id: "58", bodyStatus: "본문 확인 성공", body: "LG전자에서 책임연구원을 지냈고, 한동대와 영남대 겸임교수를 거쳐 2005년부터 DGIST에서 연구했다." },
    { id: "171", bodyStatus: "본문 확인 성공", body: "수상자는 박소영 (한동대학교 법학 박사), 김OO 교수 등이다. 논문 연구 성과를 시상했다." }
  ];
  const result = applyEvidenceProtectedIntellectualWorks(rows, decisions, evidence);
  assert.ok(result.every(item => item.decision === "제외"));
});

test("머리말 뒤에 나온 전 한동대 교수 필자 표기로 칼럼을 확인한다", () => {
  const rows = [row(226, "한국 독립일 그리고 건국일")];
  const decisions = [decision(226, "제외", "역사·기념일", "단순언급")];
  const evidence = [{
    id: "226",
    bodyStatus: "본문 확인 성공",
    body: `${"메뉴 로그인 회원가입 전체기사 오피니언 ".repeat(20)} … 한국 독립일 그리고 건국일 2026-09-09 허종욱 전 한동대 교수 사회학박사, MD 지난 8월 15일 광복절 경축 행사가 여러 곳에서 있었다.`
  }];
  const [result] = applyEvidenceProtectedIntellectualWorks(rows, decisions, evidence);
  assert.equal(result.decision, "분류");
  assert.equal(result.group, "한동대 칼럼");
});

test("모두 미분류인 동일 사건도 역할 없음·단순언급이 확인됐을 때만 제외로 정리한다", () => {
  const rows = [row(1, "포항운하 가을밤 야간경관 현황"), row(2, "포항운하 가을밤 야간경관 현황")];
  const absent = [decision(1, "미분류", "포항운하 문화행사", "없음"), decision(2, "미분류", "포항운하 문화행사", "단순언급")];
  assert.ok(reconcileWeeklyGroups(rows, absent).every(item => item.decision === "제외"));
  const unclear = absent.map(item => ({ ...item, handongRole: "불명확" }));
  assert.ok(reconcileWeeklyGroups(rows, unclear).every(item => item.decision === "미분류"));
  const relevant = absent.map(item => ({ ...item, handongRole: "공동주체", bodyOverride: true }));
  assert.ok(reconcileWeeklyGroups(rows, relevant).every(item => item.decision === "미분류"));
  const fourRows = [...rows, row(3, rows[0][2]), row(4, rows[0][2])];
  const mixed = [...absent, decision(3, "미분류", "포항운하 문화행사", "없음"),
    decision(4, "미분류", "포항운하 문화행사", "공동주체", { bodyOverride: true })];
  assert.ok(reconcileWeeklyGroups(fourRows, mixed).every(item => item.decision === "미분류"));
});
