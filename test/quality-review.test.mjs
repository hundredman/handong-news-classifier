import test from "node:test";
import assert from "node:assert/strict";
import { estimateGroqTokens } from "../src/ai.mjs";
import { namedServices, reconcileMixedEventGroups, reconcileWeeklyGroups } from "../src/grouping.mjs";
import { applyEvidenceProtectedIntellectualWorks, finalQualityReview, selectQualityReviewCandidates } from "../src/quality-review.mjs";

const row = (id, title, subtitle = "") => [String(id), "온라인", title, "테스트신문", "2026-08-24", null, "한동대", null, "사회", null, subtitle, `https://example.com/${id}`];
const decision = (id, decisionName, group, overrides = {}) => ({
  id: String(id), decision: decisionName, confidence: 0.95, group,
  handongRole: decisionName === "분류" ? "핵심주체" : "없음",
  contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: false,
  needsBody: false, reason: "최초 자동분류", ...overrides
});

function august24Cases() {
  const rows = [
    row(17, "국제옥수수재단, 몽골 최초 조생 다수확 하이브리드 옥수수 개발"),
    row(31, "몽골 혹한 이겨낸 ‘슈퍼 옥수수’…김순권 박사, 수확량 30% 늘린 잡종 개발"),
    row(38, "[신간도서 출간] ‘한권으로 끝내는 찐 주식공식’·‘트럼프 이후의 질서’ 外"),
    row(169, "포항미르치과, 창업인재 정착 돕는다", "한동대 장학금 후원 1억 돌파"),
    row(170, "포항미르치과, 한동대 장학금 1000만원 전달"),
    row(204, "한동대·포항미르치과, 청년 창업인재 육성 위해 장학사업 개편"),
    row(205, "한동대·포항미르치과, 청년 창업인재 육성 위해 장학사업 개편"),
    row(8, "‘Out of Seoul’ 프로젝트의 필요성"),
    row(109, "영덕문화원, 전통과 인문학 잇는 ‘선비아카데미’ 성료"),
    row(177, "포항시, 정원도시 청소년 포럼 개최…지속가능한 녹색도시 미래 그린다"),
    row(1, "\"AI교육에 소셜벤처 육성\"…한동대, 동해안 캠퍼스 개원"),
    row(238, "한동대, 영덕에 경북 3번째 캠퍼스 개원"),
    row(239, "한동대, 영덕에 세 번째 로컬캠퍼스 '파랑뜰' 개원"),
    row(3, "\"배워서 남 주자\" 한동대, 몽골서 지역·교육·문화 나눔 봉사"),
    row(252, "한동대학교, 배워서 남 주는 글로벌 나눔…몽골 울란바토르서 해외봉사 열전"),
    row(9, "[강영안 교수의 질문하는 삶] 나는 누구인가"),
    row(26, "[김주일의 도시탐험] 미분양의 덫"),
    row(40, "한동대, ‘세컨드블루임팩트’ 소셜벤처 행사 개최"),
    row(209, "한동대 환동해지역혁신원 '세컨드블루임팩트' 개최"),
    row(164, "친환경 소셜벤처 '오션피스', 영일만 해양 정화 리빙랩 가동"),
    row(165, "친환경 소셜벤처 오션피스, 해양폐기물 리빙랩 운영")
  ];
  const decisions = [
    decision(17, "분류", "몽골 하이브리드 옥수수 개발"),
    decision(31, "제외", "몽골 슈퍼옥수수 개발"),
    decision(38, "제외", "신간 도서 출간"),
    decision(169, "미분류", "포항미르치과 창업인재 정착"),
    decision(170, "분류", "포항미르치과 장학금 후원"),
    decision(204, "미분류", "포항미르치과 창업인재 정착"),
    decision(205, "미분류", "포항미르치과 창업인재 정착"),
    decision(8, "분류", "한동대 칼럼", { bodyOverride: true }),
    decision(109, "분류", "영덕문화원 선비아카데미 성료", { bodyOverride: true }),
    decision(177, "분류", "포항시 정원도시 청소년 포럼", { bodyOverride: true }),
    decision(1, "분류", "AI 교육·소셜벤처 육성 캠퍼스 개원"),
    decision(238, "분류", "영덕 파랑뜰 캠퍼스 개원"),
    decision(239, "분류", "영덕 파랑뜰 캠퍼스 개원"),
    decision(3, "분류", "한동대 몽골 교육·문화 봉사"),
    decision(252, "분류", "한동대 몽골 해외봉사"),
    decision(9, "분류", "한동대 칼럼", { contentType: "칼럼", handongAuthorRole: "교수" }),
    decision(26, "분류", "한동대 기고·칼럼"),
    decision(40, "분류", "친환경·소셜벤처 행사"),
    decision(209, "분류", "친환경·소셜벤처 행사"),
    decision(164, "분류", "친환경·소셜벤처 행사"),
    decision(165, "분류", "친환경·소셜벤처 행사")
  ];
  const evidence = [
    { id: "31", bodyStatus: "본문 확인 성공", body: "김순권 한동대학교 석좌교수가 몽골 옥수수 연구를 이끌었다." },
    { id: "38", bodyStatus: "본문 확인 성공", body: "한동대학교 여한구 교수가 저자로 참여한 신간을 소개한다." }
  ];
  return { rows, decisions, evidence };
}

test("8월 24일 품질 위험 사례를 최종 검수 대상으로 모두 선별한다", () => {
  const { rows, decisions, evidence } = august24Cases();
  const ids = new Set(selectQualityReviewCandidates(rows, decisions, { evidence, maxArticles: 60 }).map(item => item.id));
  for (const id of ["31", "38", "169", "204", "8", "109", "177", "1", "238", "239", "252", "26", "40", "209", "164", "165"]) {
    assert.equal(ids.has(id), true, `${id}가 최종 검수 후보여야 함`);
  }
});

test("최종 품질 검수는 8월 24일 판정과 과대·과소 그룹화를 교정한다", async () => {
  const { rows, decisions, evidence } = august24Cases();
  const include = new Set(["17", "31", "38", "169", "170", "204", "205", "1", "238", "239", "3", "252", "9", "26", "40", "209", "164", "165"]);
  const groups = new Map([
    ["17", "몽골 하이브리드 옥수수 개발"], ["31", "몽골 하이브리드 옥수수 개발"],
    ["38", "한동대 교수 저서"], ["169", "포항미르치과 장학사업"], ["170", "포항미르치과 장학사업"],
    ["204", "포항미르치과 장학사업"], ["205", "포항미르치과 장학사업"],
    ["1", "동해안 로컬캠퍼스 개원"], ["238", "동해안 로컬캠퍼스 개원"], ["239", "동해안 로컬캠퍼스 개원"],
    ["3", "몽골 국제봉사 프로그램"], ["252", "몽골 국제봉사 프로그램"],
    ["9", "한동대 칼럼"], ["26", "한동대 칼럼"],
    ["40", "세컨드블루임팩트 소셜벤처"], ["209", "세컨드블루임팩트 소셜벤처"],
    ["164", "오션피스 해양폐기물 리빙랩"], ["165", "오션피스 해양폐기물 리빙랩"]
  ]);
  const reasoningEfforts = [];
  const ai = { structuredResponse: async options => {
    reasoningEfforts.push(options.reasoningEffort);
    const input = JSON.parse(options.input);
    const value = { decisions: input.map(item => ({
      id: item.id,
      decision: include.has(item.id) ? "분류" : "제외",
      confidence: 0.98,
      group: groups.get(item.id) ?? "기타사회·생활·건강",
      handongRole: include.has(item.id) ? "핵심주체" : "없음",
      contentType: ["9", "26"].includes(item.id) ? "칼럼" : "일반기사",
      handongAuthorRole: ["9", "26"].includes(item.id) ? "교수" : "없음",
      bodyOverride: ["31", "38", "169"].includes(item.id),
      reason: "최종 품질 검수"
    })) };
    options.validate(value);
    return value;
  } };
  const reviewed = await finalQualityReview(rows, decisions, {
    ai,
    config: { relevanceRule: "한동대 직접 관련", exclusionRule: "단순 언급 제외" },
    evidence,
    maxArticles: 60,
    batchSize: 8,
    requestTokenBudget: Infinity
  });
  const final = reconcileMixedEventGroups(rows, reviewed.decisions);
  const byId = new Map(final.map(item => [item.id, item]));
  assert.deepEqual(["31", "38", "169", "204", "205"].map(id => byId.get(id).decision), Array(5).fill("분류"));
  assert.deepEqual(["8", "109", "177"].map(id => byId.get(id).decision), Array(3).fill("제외"));
  assert.equal(byId.get("169").group, "포항미르치과 장학사업");
  assert.equal(byId.get("204").group, "포항미르치과 장학사업");
  assert.equal(byId.get("1").group, byId.get("238").group);
  assert.equal(byId.get("252").group, byId.get("3").group);
  assert.equal(byId.get("26").group, "한동대 칼럼");
  assert.equal(byId.get("40").group, "세컨드블루임팩트 소셜벤처");
  assert.equal(byId.get("164").group, "오션피스 해양폐기물 리빙랩");
  assert.ok(reasoningEfforts.length > 0 && reasoningEfforts.every(value => value === "medium"));
});

test("AI가 놓쳐도 본문에서 한동대 교수의 저자 참여가 확인된 신간은 분류로 보호한다", async () => {
  const rows = [row(38, "[신간도서 출간] ‘한권으로 끝내는 찐 주식공식’·‘트럼프 이후의 질서’ 外")];
  const decisions = [decision(38, "제외", "신간도서 출간")];
  const evidence = [{
    id: "38",
    bodyStatus: "본문 확인 성공",
    body: "정두희 한동대학교 교수가 저자로 참여한 신간 ‘불가능을 예측하라’를 함께 소개한다."
  }];
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    return { decisions: input.map(item => ({
      id: item.id, decision: "제외", confidence: 0.98, group: "신간도서 출간",
      handongRole: "단순언급", contentType: "일반기사", handongAuthorRole: "없음",
      bodyOverride: false, reason: "AI가 저자 관계를 놓침"
    })) };
  } };
  const result = await finalQualityReview(rows, decisions, {
    ai,
    config: { relevanceRule: "한동대 직접 관련", exclusionRule: "단순 언급 제외" },
    evidence,
    maxArticles: 60,
    requestTokenBudget: Infinity
  });
  assert.equal(result.decisions[0].decision, "분류");
  assert.equal(result.decisions[0].group, "한동대 교수 저서");
  assert.equal(result.decisions[0].bodyOverride, true);
});

test("포항시 행사에서 교수의 일회성 좌장 역할만 확인된 기사는 교수 저서 그룹 오염을 차단하고 제외한다", async () => {
  const rows = [row(177, "포항시, 정원도시 청소년 포럼 개최…지속가능한 녹색도시 미래 그린다")];
  const decisions = [decision(177, "분류", "포항 정원도시 청소년 포럼", { handongRole: "참여", bodyOverride: true })];
  const evidence = [{
    id: "177",
    bodyStatus: "본문 확인 성공",
    body: "2부에서는 김주일 한동대학교 공간환경시스템공학부 교수가 좌장을 맡아 토론을 진행했다. 포항시 관계자와 패널들이 녹색도시 방향을 논의했다."
  }];
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    return { decisions: input.map(item => ({
      id: item.id, decision: "분류", confidence: 0.98, group: "한동대 교수 저서",
      handongRole: "핵심주체", contentType: "일반기사", handongAuthorRole: "없음",
      bodyOverride: true, reason: "다른 검수 항목의 소제목을 잘못 재사용함"
    })) };
  } };
  const result = await finalQualityReview(rows, decisions, {
    ai,
    config: { relevanceRule: "한동대 직접 관련", exclusionRule: "일회성 교수 참여 제외" },
    evidence,
    maxArticles: 60,
    requestTokenBudget: Infinity
  });
  assert.equal(result.decisions[0].decision, "제외");
  assert.equal(result.decisions[0].group, "포항·지역 일반");
  assert.equal(result.decisions[0].bodyOverride, false);
});

test("제목에 한동대가 없어도 한동대가 공동 운영한 교육은 교수 강연 표현만으로 제외하지 않는다", async () => {
  const rows = [row(410, "울진군 초등학생 영어체험학습 운영")];
  const decisions = [decision(410, "분류", "울진 초등학생 영어체험학습", { handongRole: "공동주체", bodyOverride: true })];
  const evidence = [{
    id: "410",
    bodyStatus: "본문 확인 성공",
    body: "이번 영어체험학습은 한동대학교가 울진군과 공동 운영했다. 한동대 교수와 학생 멘토가 강연과 체험 프로그램을 맡았다."
  }];
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    return { decisions: input.map(item => ({
      id: item.id, decision: "분류", confidence: 0.98, group: "울진 초등학생 영어체험학습",
      handongRole: "공동주체", contentType: "일반기사", handongAuthorRole: "없음",
      bodyOverride: true, reason: "한동대 공동 운영 확인"
    })) };
  } };
  const result = await finalQualityReview(rows, decisions, {
    ai,
    config: { relevanceRule: "한동대 직접 관련", exclusionRule: "일회성 교수 참여 제외" },
    evidence,
    maxArticles: 60,
    requestTokenBudget: Infinity
  });
  assert.equal(result.decisions[0].decision, "분류");
  assert.equal(result.decisions[0].group, "울진 초등학생 영어체험학습");
});

test("8월 31일 본문에서 한동대 교수의 연구·대외 성과가 중심인 기사는 AI 제외를 교정한다", async () => {
  const rows = [
    row(132, "스타트레인, ‘2026 이노베이션 & 소비자가 선호하는 혁신기업·브랜드 대상’ 쾌거"),
    row(147, "척박한 몽골을 위한 조생 하이브리드 옥수수 개발 착수", "한·몽 20년 공동 육종의 결실")
  ];
  const decisions = [
    decision(132, "제외", "기술"),
    decision(147, "제외", "AI 시대 창조과학 의견")
  ];
  const evidence = [
    {
      id: "132",
      bodyStatus: "본문 확인 성공",
      body: "스타트레인 대표 정주호 박사가 국민 건강기업 부문 대상을 수상했다. 현재 스타트레인을 이끌며 한동대학교 글로벌리더십학부 겸임교수로 재직 중인 정주호 박사는 건강 교육 활동을 이어 왔다."
    },
    {
      id: "147",
      bodyStatus: "본문 확인 성공",
      body: "김순권 한동대학교 석좌교수를 역임한 박사가 몽골 환경에 적응하는 조생 다수확 하이브리드 옥수수 개발을 추진하고 있다. 김 박사가 연구를 이끌었다."
    }
  ];
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    return { decisions: input.map(item => ({
      id: item.id,
      decision: "제외",
      confidence: 0.98,
      group: item.id === "132" ? "기술" : "AI 시대 창조과학 의견",
      handongRole: "단순언급",
      contentType: "일반기사",
      handongAuthorRole: "없음",
      bodyOverride: false,
      reason: "AI가 기사 중심 인물의 한동대 교수 관계를 놓침"
    })) };
  } };
  const result = await finalQualityReview(rows, decisions, {
    ai,
    config: { relevanceRule: "한동대 직접 관련", exclusionRule: "단순 언급 제외" },
    evidence,
    maxArticles: 60,
    requestTokenBudget: Infinity
  });
  const byId = new Map(result.decisions.map(item => [item.id, item]));
  assert.equal(byId.get("132").decision, "분류");
  assert.equal(byId.get("132").group, "한동대 구성원 대외 성과");
  assert.equal(byId.get("147").decision, "분류");
  assert.equal(byId.get("147").group, "한동대 교수 연구·개발 성과");
});

test("8월 31일 분리 소제목을 합치고 특정 제외 사건에 섞인 이질 기사를 분리한다", () => {
  const rows = [
    row(162, "포항미르치과, 창업인재 정착 돕는다", "한동대 장학금 후원 1억 돌파"),
    row(163, "포항미르치과, 한동대 지역 창업인재 키울 장학금 1억원 돌파"),
    row(164, "포항미르치과, 한동대 장학금 후원"),
    row(165, "포항미르치과, 한동대 장학금 후원 1억원 돌파"),
    row(148, "친환경 소셜벤처 오션피스, 영해면 현장 밀착 리빙랩 가동"),
    row(276, "한동대, 영덕서 해양쓰레기 활용 주민참여 리빙랩 운영"),
    row(12, "[신간도서 출간] ‘한권으로 끝내는 찐 주식공식’·‘트럼프 이후의 질서’ 外"),
    row(91, "불가능을 예측하라"),
    row(145, "정두희 임팩티브 AI 대표의 ‘불가능을 예측하라’ [새책]"),
    row(144, "전 학부 자율전공… 우수 신입생 1000만원 장학금"),
    row(260, "한동대, 2027학년도 수시 716명 선발…합격생 전원 자율전공 입학"),
    row(10, "[대구소식]수성구, 청소년 중독예방 부모교육 등"),
    row(92, "수성구, 청소년 도박·디지털 중독 대응… 부모부터 예방 교육"),
    row(83, "2027학년도 학자금 지원 제한 대학 발표"),
    row(86, "경북선비아카데미 지역 대표 인문학 우뚝"),
    row(134, "영덕문화원 2026 경북선비 아카데미 종료"),
    row(70, "AI 시대 창조과학 새 지평 모색할 것"),
    row(71, "AI 시대 창조과학 새 지평 모색할 것"),
    row(68, "현대중공업터보기계 1000억 투자 SMR 생산거점 왜 포항에 구축하나"),
    row(143, "이 대통령 지역 발전 방향 제시하는 지혜로운 나침판 되길"),
    row(171, "포항시, 청년정책조정위원회 간담회 개최…청년 친화 도시 도약"),
    row(173, "포항시, 청년정책조정위원회 간담회 개최…청년 친화 도시 도약"),
    row(157, "현대중공업터보기계, 포항에 SMR 생산거점 투자"),
    row(284, "포항 SMR 생산거점 구축에 1000억원 투자")
  ];
  const decisions = [
    decision(162, "미분류", "포항미르치과 장학금 후원", { handongRole: "불명확" }),
    decision(163, "분류", "포항미르치과 장학금"),
    decision(164, "분류", "포항미르치과 장학금"),
    decision(165, "분류", "포항미르치과 장학금"),
    decision(148, "분류", "오션피스 해양리빙랩"),
    decision(276, "분류", "해양쓰레기 활용 주민참여 리빙랩 운영"),
    decision(12, "분류", "한동대 교수 저서", { bodyOverride: true }),
    decision(91, "분류", "한동대 교수 저서 출간", { bodyOverride: true }),
    decision(145, "분류", "한동대 교수 저서 출간", { bodyOverride: true }),
    decision(144, "분류", "한동대 자율전공 및 장학 혜택"),
    decision(260, "분류", "수시 신입생 전원 자율전공 선발"),
    decision(10, "제외", "수성구 청소년 중독예방 부모교육 실시"),
    decision(92, "제외", "수성구 청소년 중독예방 부모교육 실시"),
    decision(83, "제외", "수성구 청소년 중독예방 부모교육 실시"),
    decision(86, "제외", "수성구 청소년 중독예방 부모교육 실시"),
    decision(134, "제외", "수성구 청소년 중독예방 부모교육 실시"),
    decision(70, "제외", "AI 시대 창조과학 의견"),
    decision(71, "제외", "AI 시대 창조과학 의견"),
    decision(68, "제외", "AI 시대 창조과학 의견"),
    decision(143, "제외", "포항시 청년정책조정위원회 간담회 개최"),
    decision(171, "제외", "포항시 청년정책조정위원회 간담회 개최"),
    decision(173, "제외", "포항시 청년정책조정위원회 간담회 개최"),
    decision(157, "제외", "포항"),
    decision(284, "제외", "포항")
  ];
  const result = reconcileWeeklyGroups(rows, decisions);
  const byId = new Map(result.map(item => [item.id, item]));
  for (const ids of [["162", "163", "164", "165"], ["148", "276"], ["12", "91", "145"], ["144", "260"]]) {
    assert.equal(new Set(ids.map(id => byId.get(id).group)).size, 1, `${ids.join(",")} 소제목이 하나여야 함`);
  }
  assert.equal(byId.get("162").decision, "분류");
  assert.notEqual(byId.get("83").group, "수성구 청소년 중독예방 부모교육 실시");
  assert.notEqual(byId.get("86").group, "수성구 청소년 중독예방 부모교육 실시");
  assert.notEqual(byId.get("134").group, "수성구 청소년 중독예방 부모교육 실시");
  assert.notEqual(byId.get("68").group, "AI 시대 창조과학 의견");
  assert.notEqual(byId.get("143").group, "포항시 청년정책조정위원회 간담회 개최");
  assert.notEqual(byId.get("157").group, "포항시 청년정책조정위원회 간담회 개최");
  assert.notEqual(byId.get("284").group, "포항시 청년정책조정위원회 간담회 개최");
  assert.equal(byId.get("10").group, byId.get("92").group);
  assert.equal(byId.get("70").group, byId.get("71").group);
});

test("8월 31일 최종 그룹화는 외부 행사 참여를 다시 제외하고 같은 치매 서비스 기사를 함께 분류한다", () => {
  const rows = [
    row(2, "대한의료윤리학회, 의료윤리 심포지엄 개최", "한동대 교수가 패널로 참석"),
    row(10, "수성구, 청소년 도박·디지털 중독 대응… 부모부터 예방 교육", "한동대 교수가 강연"),
    row(132, "스타트레인, ‘2026 이노베이션 & 소비자가 선호하는 혁신기업·브랜드 대상’ 쾌거"),
    row(20, "포항북부경찰서, 치매 실종 예방 ‘집(zip)’ 서비스 도입"),
    row(74, "치매 어르신 실종 막는 집(zip) 서비스 포항서 시작"),
    row(166, "포항서 치매 실종 예방 서비스 시행"),
    row(167, "치매 실종 예방 위한 집(zip) 서비스 도입"),
    row(168, "포항북부경찰서·한동대, 치매 안심 서비스 ‘집(zip)’ 출시")
  ];
  const decisions = [
    decision(2, "분류", "한동대 구성원 대외 성과", { handongRole: "직접활동", bodyOverride: true }),
    decision(10, "분류", "한동대 구성원 대외 성과", { handongRole: "직접활동", bodyOverride: true }),
    decision(132, "분류", "한동대 구성원 대외 성과", { handongRole: "직접활동", bodyOverride: true }),
    decision(20, "제외", "치매 실종예방 서비스 도입"),
    decision(74, "제외", "치매 실종예방 서비스 도입"),
    decision(166, "제외", "치매 실종예방 서비스 도입"),
    decision(167, "제외", "치매 실종예방 서비스 도입"),
    decision(168, "분류", "치매 안심 서비스 앱 개발", { handongRole: "공동주체", bodyOverride: true })
  ];
  const result = reconcileWeeklyGroups(rows, decisions);
  const byId = new Map(result.map(item => [item.id, item]));
  assert.equal(byId.get("2").decision, "제외");
  assert.equal(byId.get("10").decision, "제외");
  assert.equal(byId.get("132").decision, "분류");
  assert.ok(["20", "74", "166", "167", "168"].every(id => byId.get(id).decision === "분류"));
  assert.equal(new Set(["20", "74", "166", "167", "168"].map(id => byId.get(id).group)).size, 1);
});

test("대표 기사에서 확인한 외부 교수 강연 근거를 동일 송고 기사 전체에 적용한다", () => {
  const rows = [
    row(1, "수성구, 청소년 중독예방 부모교육 실시", "한동대 신성만 교수가 강연"),
    row(2, "수성구, 청소년 중독예방 부모교육 실시", "한동대 신성만 교수가 강연"),
    row(3, "수성구, 청소년 중독예방 부모교육 실시", "한동대 신성만 교수가 강연")
  ];
  const decisions = rows.map(current => decision(current[0], "분류", "한동대 구성원 대외 성과", {
    handongRole: "핵심주체", bodyOverride: true
  }));
  const evidence = [{
    id: "1", bodyStatus: "본문 확인 성공",
    body: "수성구가 마련한 교육에서 한동대학교 신성만 교수가 초청 강연을 진행했다."
  }];
  const result = applyEvidenceProtectedIntellectualWorks(rows, decisions, evidence);
  assert.deepEqual(result.map(item => item.decision), ["제외", "제외", "제외"]);
  assert.ok(result.every(item => item.bodyOverride === false));
});

test("9월 7일 치매 집 서비스의 표현과 괄호가 달라도 한동대 공동개발 기사 판정을 전체에 확산한다", () => {
  const rows = [
    row(237, "포항북부경찰서·한동대·포항시북구치매안심센터 공동 개발 치매 안심 서비스 '집' 출시"),
    row(29, "“기억을 잃어도 가족의 품으로”…포항북부서, 치매 실종예방 ‘집(zip)’ 서비스 현장 적용"),
    row(30, "‘기억을 잃어도, 가족에게 돌아갈 수 있도록’ 치매 실종예방 집(zip) 서비스 현장 적용"),
    row(238, "포항북부경찰서, 치매 실종 예방 ‘집’ 서비스 시범 운영")
  ];
  const decisions = [
    decision(237, "분류", "포항·한동대 치매 안심 서비스", { handongRole: "공동주체", bodyOverride: true }),
    decision(29, "미분류", "치매 실종 예방을 위한 집 서비스 운영"),
    decision(30, "미분류", "치매 실종 예방을 위한 집 서비스 운영"),
    decision(238, "미분류", "치매 실종 예방을 위한 집 서비스 운영")
  ];
  const result = reconcileWeeklyGroups(rows, decisions);
  assert.ok(result.every(item => item.decision === "분류"));
  assert.equal(new Set(result.map(item => item.group)).size, 1);
});

test("본문에서 한동대 교수 필자가 확인된 의견 글은 잘못된 저서 그룹에서 칼럼으로 복원한다", () => {
  const rows = [row(46, "등록금 0원 정책, 지역대학을 살리는 길인가")];
  const decisions = [decision(46, "분류", "한동대 교수 저서", { bodyOverride: true })];
  const evidence = [{
    id: "46", bodyStatus: "본문 확인 성공",
    body: "주재원 한동대학교 교수. 지역대학 정책의 지속 가능성을 살펴본다."
  }];
  const [result] = applyEvidenceProtectedIntellectualWorks(rows, decisions, evidence);
  assert.equal(result.decision, "분류");
  assert.equal(result.group, "한동대 칼럼");
  assert.equal(result.contentType, "칼럼");
  assert.equal(result.handongAuthorRole, "교수");
});

test("9월 7일처럼 교수 특강·타 대학·비성과 기사가 보호 소제목에 들어가도 최종 제외한다", () => {
  const rows = [
    row(1, "수성구, 청소년 중독예방 부모교육 실시", "한동대 교수가 특강"),
    row(2, "영일만 관광특구 발전 포럼 개최", "한동대 교수가 발제"),
    row(3, "가톨릭관동대 김교수, 차세대 소재 연구 성과 발표"),
    row(4, "이국운 한국법제연구원장, 법률신문사 내방")
  ];
  const decisions = [
    decision(1, "분류", "한동대 구성원 대외 성과", { bodyOverride: true }),
    decision(2, "분류", "한동대 교수 저서", { bodyOverride: true }),
    decision(3, "분류", "한동대 교수 연구·개발 성과", { bodyOverride: true }),
    decision(4, "분류", "한동대 교수 연구·개발 성과", { bodyOverride: true })
  ];
  const result = reconcileWeeklyGroups(rows, decisions);
  assert.ok(result.every(item => item.decision === "제외"));
});

test("한 소제목의 지배적 대형 사건과 소수 이질 기사를 분리하고 서로 다른 행사명을 다시 합치지 않는다", () => {
  const rows = [
    row(1, "한동대, ‘모두의 창업 2기’ 참가팀 모집"),
    row(2, "한동대 ‘모두의 창업 2기’ 본격 운영"),
    row(3, "‘모두의 창업 2기’ 지역 창업가 육성"),
    row(4, "한동대, ‘모두의 창업 2기’ 데모데이 개최"),
    row(5, "한동대, ‘지역 혁신 투자조합’ 결성"),
    row(6, "경북 ‘지역 혁신 투자조합’ 출범…한동대 참여")
  ];
  const decisions = rows.map(current => decision(current[0], "분류", "모두의 창업"));
  const result = reconcileWeeklyGroups(rows, decisions);
  const first = new Set(result.filter(item => ["1", "2", "3", "4"].includes(item.id)).map(item => item.group));
  const second = new Set(result.filter(item => ["5", "6"].includes(item.id)).map(item => item.group));
  assert.equal(first.size, 1);
  assert.equal(second.size, 1);
  assert.notEqual([...first][0], [...second][0]);
});

test("구체적으로 보이는 한 소제목에도 서로 다른 대형 제목 군집이 섞이면 다시 분리한다", () => {
  const rows = [
    row(1, "한동대, 9개국 유학생 모국어로 지역기업 해외 진출 돕는다"),
    row(2, "한동대, 외국인 유학생 활용 지역기업 해외진출 프로그램 운영"),
    row(3, "유학생 모국어가 지역 AI 기업 해외 진출 열쇠 됐다…한동대 실무 프로젝트"),
    row(4, "한동대 앵커사업단, AI·XR로 포항 명소 새롭게 구현"),
    row(5, "한동대, 포항 XR 관광·문화 콘텐츠 제작"),
    row(6, "한동대, 국제 AI·메타버스 영상제서 포항 XR 관광콘텐츠 선보여")
  ];
  const decisions = rows.map(current => decision(current[0], "분류", "AI·XR 포항 관광 프로젝트"));
  const result = reconcileWeeklyGroups(rows, decisions);
  const first = new Set(result.filter(item => ["1", "2", "3"].includes(item.id)).map(item => item.group));
  const second = new Set(result.filter(item => ["4", "5", "6"].includes(item.id)).map(item => item.group));
  assert.equal(first.size, 1);
  assert.equal(second.size, 1);
  assert.notEqual([...first][0], [...second][0]);
});

test("세미나명이 생략된 후속 제목도 진로·심리 학생지원체계라는 같은 사건 근거로 합친다", () => {
  const rows = [
    row(224, "한동대 'Gen Z × AI 시대' 대학 진로상담 방향 모색… 통합연계상담세미나 개최", "교내 9개 학생 지원 부서 한자리에…원스톱 학생지원체계 구축 논의"),
    row(259, "한동대, ‘Gen Z × AI 시대’ 맞춤형 통합연계상담세미나 개최", "원스톱 학생지원체계 구축 논의"),
    row(279, "한동대, 학생 진로·심리 아우르는 통합지원체계 강화")
  ];
  const decisions = [
    decision(224, "분류", "Gen Z·AI 진로상담 세미나"),
    decision(259, "분류", "Gen Z·AI 진로상담 세미나"),
    decision(279, "분류", "학생 통합지원체계 구축")
  ];
  const result = reconcileWeeklyGroups(rows, decisions);
  assert.equal(new Set(result.map(item => item.group)).size, 1);
});

test("같은 판정 안에서 강하게 유사한 사건이 다른 소제목으로 갈리면 하나로 합친다", () => {
  const rows = [
    row(1, "한동대, 몽골서 교육·문화 해외봉사 진행"),
    row(2, "한동대학교, 몽골서 교육·문화 해외봉사 마무리")
  ];
  const decisions = [decision(1, "분류", "몽골 교육문화 봉사"), decision(2, "분류", "몽골 해외봉사")];
  const result = reconcileMixedEventGroups(rows, decisions);
  assert.equal(result[0].group, result[1].group);
});

test("8월 24일 실제 분리 그룹과 동일 소제목 미분류를 주간 전체 기준으로 통합한다", () => {
  const rows = [
    row(17, "국제옥수수재단, 몽골 최초 조생 다수확 하이브리드 옥수수 개발"),
    row(18, "김순권 박사 '몽골 첫 조생 다수확 하이브리드 옥수수' 개발"),
    row(31, "몽골 혹한 이겨낸 ‘슈퍼 옥수수’…김순권 박사, 수확량 30% 늘린 잡종 개발"),
    row(3, "\"배워서 남 주자\" 한동대, 몽골서 지역·교육·문화 나눔 봉사"),
    row(4, "\"배워서 남주자\"… 한동대 학생들의 몽골 사랑 이야기"),
    row(228, "한동대, 몽골 UFE서 2026 JOIN+ 해외봉사…교육·문화·지역교류 성공적 마무리"),
    row(252, "한동대학교, 배워서 남 주는 글로벌 나눔…몽골 울란바토르서 해외봉사 열전"),
    row(1, "\"AI교육에 소셜벤처 육성\"…한동대, 동해안 캠퍼스 개원"),
    row(239, "한동대, 영덕에 세 번째 로컬캠퍼스 '파랑뜰' 개원"),
    row(169, "포항미르치과, 창업인재 정착 돕는다", "한동대 장학금 후원 1억 돌파"),
    row(170, "포항미르치과, 한동대 장학금 1000만원 전달"),
    row(198, "한동대 리빙랩 ‘오션피스’, 영해면서 해양폐기물 새활용 실험…주민 참여형 해법 찾는다"),
    row(164, "친환경 소셜벤처 '오션피스', 영해면 현장 밀착 리빙랩 가동"),
    row(201, "한동대 울릉캠퍼스, 'AI 활용한 XR 공간 제작' 특강"),
    row(200, "한동대 울릉캠퍼스 울릉도서 지역특화산업특강 6회차 성료... XR로 그리는 울릉 관광의 미래"),
    row(90, "한동대 AI혁신센터, 지역 AI 인재 양성"),
    row(91, "한동대 생성형 AI 교육과정 운영"),
    row(92, "타 대학 AI 세미나 개최")
  ];
  const decisions = [
    decision(17, "분류", "몽골 하이브리드 옥수수 개발"),
    decision(18, "분류", "몽골 하이브리드 옥수수 개발"),
    decision(31, "미분류", "몽골 하이브리드 옥수수 개발", { handongRole: "불명확" }),
    decision(3, "분류", "몽골 해외봉사·글로벌 나눔"),
    decision(4, "분류", "몽골 글로벌 나눔 봉사 활동"),
    decision(228, "분류", "한동대 몽골 해외봉사 활동"),
    decision(252, "분류", "몽골 해외봉사 활동"),
    decision(1, "분류", "동해안 로컬캠퍼스 개원"),
    decision(239, "분류", "한동대 영덕 로컬캠퍼스 개원"),
    decision(169, "분류", "포항미르치과 한동대 장학금 기부"),
    decision(170, "분류", "포항미르치과 장학금 지원"),
    decision(198, "분류", "오션피스 지역혁신 리빙랩"),
    decision(164, "분류", "오션피스 지역혁신·리빙랩"),
    decision(201, "분류", "울릉캠퍼스 지역특화 특강"),
    decision(200, "분류", "울릉캠퍼스 XR 특강 시리즈"),
    decision(90, "분류", "한동대 AI혁신센터"),
    decision(91, "분류", "AI"),
    decision(92, "제외", "AI")
  ];
  const result = reconcileWeeklyGroups(rows, decisions);
  const byId = new Map(result.map(item => [item.id, item]));
  assert.equal(byId.get("31").decision, "분류");
  assert.equal(byId.get("31").group, "몽골 하이브리드 옥수수 개발");
  for (const ids of [["3", "4", "228", "252"], ["1", "239"], ["169", "170"], ["198", "164"], ["201", "200"]]) {
    const groups = ids.map(id => byId.get(id).group);
    assert.equal(new Set(groups).size, 1, `${ids.join(",")} 소제목이 하나여야 함: ${groups.join(" / ")}`);
  }
  assert.equal(byId.get("90").group, "한동대 AI혁신센터");
  assert.equal(byId.get("91").decision, "분류");
  assert.equal(byId.get("92").decision, "제외");
});

test("넓은 소제목에 섞인 서로 다른 고유 사건은 제목별로 분리하고 분류 기사를 일괄 미분류로 내리지 않는다", () => {
  const rows = [
    row(40, "한동대, ‘세컨드블루임팩트’ 소셜벤처 행사 개최"),
    row(209, "한동대 환동해지역혁신원 '세컨드블루임팩트' 개최… 소셜벤처 아이디어에서 투자까지"),
    row(164, "친환경 소셜벤처 '오션피스', 영해면 현장 밀착 리빙랩 가동"),
    row(165, "친환경 소셜벤처 ‘오션피스’, 영해면 현장 밀착 리빙랩 가동"),
    row(187, "한동대 '오션피스', 주민과 함께 지역 위기 넘는다"),
    row(198, "한동대 리빙랩 ‘오션피스’, 영해면서 해양폐기물 새활용 실험"),
    row(300, "포항시, 친환경 창업기업 교류 행사 개최")
  ];
  const decisions = [
    decision(40, "분류", "친환경·소셜벤처 행사"),
    decision(209, "분류", "친환경·소셜벤처 행사"),
    decision(164, "제외", "친환경·소셜벤처 행사"),
    decision(165, "제외", "친환경·소셜벤처 행사"),
    decision(187, "분류", "친환경·소셜벤처 행사"),
    decision(198, "분류", "친환경·소셜벤처 행사"),
    decision(300, "제외", "친환경·소셜벤처 행사")
  ];
  const result = reconcileWeeklyGroups(rows, decisions);
  const byId = new Map(result.map(item => [item.id, item]));
  assert.ok(result.filter(item => item.id !== "300").every(item => item.decision === "분류"));
  assert.equal(byId.get("300").decision, "제외");
  assert.ok(["40", "209"].every(id => byId.get(id).group.includes("세컨드블루임팩트")));
  assert.ok(["164", "165", "187", "198"].every(id => byId.get(id).group.includes("오션피스")));
  assert.notEqual(byId.get("40").group, byId.get("164").group);
});

test("슬래시로 서로 다른 소식을 함께 담은 기사는 특정 한 사건 그룹에 합치지 않는다", () => {
  const rows = [
    row(164, "친환경 소셜벤처 '오션피스', 영해면 현장 밀착 리빙랩 가동"),
    row(198, "한동대 리빙랩 ‘오션피스’, 영해면서 해양폐기물 새활용 실험"),
    row(208, "[한동대] 한동대 오션피스, 영덕 해양폐기물 활용 / 울릉캠퍼스, 고교생 AI·XR 교육"),
    row(168, "포항/경주지역 대학일자리플러스센터, AI 기반 산업·직무 분석 역량 강화 프로그램 운영")
  ];
  const decisions = rows.map(current => decision(current[0], "분류", current[0] === "168" ? "포항·경주 AI 직무 분석" : "오션피스 지역위기 리빙랩"));
  const result = reconcileWeeklyGroups(rows, decisions);
  const byId = new Map(result.map(item => [item.id, item]));
  assert.equal(byId.get("164").group, byId.get("198").group);
  assert.equal(byId.get("208").group, "오션피스·울릉캠퍼스 주요 소식");
  assert.notEqual(byId.get("208").group, byId.get("164").group);
  assert.equal(byId.get("168").group, "포항·경주 AI 직무 분석");
});

test("제외의 단독 소제목은 같은 주간의 공통 상위 범주로 재통합한다", () => {
  const rows = [
    row(1, "모스 탄, 복음통일과 세계 선교 강조"),
    row(2, "교계 지도자 민족복음화대성회 참여"),
    row(3, "성경스토리텔링 교사아카데미 개강"),
    row(4, "개정 노조법과 파업 대체인력 쟁점"),
    row(5, "노란봉투법 원·하청 본교섭 확대"),
    row(6, "2027학년도 학자금 지원 제한 대학 발표"),
    row(7, "대구·경북 2027 대입 수시 비중 90% 돌파"),
    row(8, "포항시청 앞 거대 아파트 논란")
  ];
  const decisions = [
    decision(1, "제외", "교계·선교"), decision(2, "제외", "교계·선교"),
    decision(3, "제외", "교육·교사 연수"), decision(4, "제외", "노동·노조"),
    decision(5, "제외", "노동법·노란봉투"), decision(6, "제외", "대학 정책"),
    decision(7, "제외", "대입·입시"), decision(8, "제외", "경제·부동산")
  ];
  const result = reconcileWeeklyGroups(rows, decisions);
  const byId = new Map(result.map(item => [item.id, item]));
  assert.equal(byId.get("3").group, "교계·선교");
  assert.equal(byId.get("4").group, "노동·법률");
  assert.equal(byId.get("5").group, "노동·법률");
  assert.equal(byId.get("6").group, "교육·대학");
  assert.equal(byId.get("7").group, "교육·대학");
  assert.equal(byId.get("8").group, "경제·부동산");
});

test("최종 검수의 누락·중복 ID는 기존 판정으로 보정하고 체크포인트에서 재개한다", async () => {
  const rows = [
    row(1, "한동대, 영덕 로컬캠퍼스 개원"),
    row(2, "한동대학교, 영덕에 세 번째 캠퍼스 개원")
  ];
  const decisions = [
    decision(1, "분류", "동해안 캠퍼스"),
    decision(2, "분류", "영덕 파랑뜰")
  ];
  let checkpoint;
  let calls = 0;
  const ai = { structuredResponse: async options => {
    calls++;
    const [first] = JSON.parse(options.input);
    return { decisions: [
      { id: first.id, decision: "분류", confidence: 0.98, group: "영덕 로컬캠퍼스 개원", handongRole: "핵심주체", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: false, reason: "최종 검수" },
      { id: first.id, decision: "제외", confidence: 0.2, group: "잘못된 중복", handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: false, reason: "중복 응답" }
    ] };
  } };
  const firstRun = await finalQualityReview(rows, decisions, {
    ai,
    config: { relevanceRule: "한동대 직접 관련", exclusionRule: "단순 언급 제외" },
    maxArticles: 60,
    batchSize: 8,
    requestTokenBudget: Infinity,
    onCheckpoint: async value => { checkpoint = structuredClone(value); }
  });
  assert.equal(firstRun.decisions.length, 2);
  assert.deepEqual(firstRun.decisions.map(item => item.decision), ["분류", "분류"]);
  assert.equal(calls, 1);

  const resumed = await finalQualityReview(rows, decisions, {
    ai: { structuredResponse: async () => { throw new Error("저장된 배치를 다시 호출하면 안 됨"); } },
    config: { relevanceRule: "한동대 직접 관련", exclusionRule: "단순 언급 제외" },
    maxArticles: 60,
    batchSize: 8,
    requestTokenBudget: Infinity,
    resumeState: checkpoint
  });
  assert.deepEqual(resumed.decisions, firstRun.decisions);
});

test("최종 검수 프롬프트는 반복 메타데이터와 본문을 압축한다", async () => {
  const { rows, decisions } = august24Cases();
  const evidence = [{ id: "31", bodyStatus: "본문 확인 성공", body: `한동대학교 연구 성과 ${"본문".repeat(500)}` }];
  const requests = [];
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    requests.push({ input, estimatedTokens: estimateGroqTokens(options) });
    return { decisions: input.map(item => ({
      id: item.id,
      decision: item.previousDecision,
      confidence: item.previousConfidence,
      group: item.previousGroup,
      handongRole: item.previousRole,
      contentType: item.previousContentType,
      handongAuthorRole: item.previousAuthorRole,
      bodyOverride: item.previousBodyOverride,
      reason: "기존 판정 유지"
    })) };
  } };
  await finalQualityReview(rows, decisions, {
    ai,
    config: { relevanceRule: "한동대 직접 관련", exclusionRule: "단순 언급 제외" },
    evidence,
    maxArticles: 60,
    batchSize: 60,
    requestTokenBudget: Infinity
  });
  const input = requests.flatMap(item => item.input);
  const bodyArticle = input.find(item => item.id === "31");
  assert.ok(bodyArticle.body.length <= 500);
  assert.equal("publisher" in bodyArticle, false);
  assert.equal("searchTerm" in bodyArticle, false);
  assert.ok(input.every(item => item.relatedArticles.length <= 3));
  assert.ok(requests.reduce((sum, item) => sum + item.estimatedTokens, 0) < 20_000);
});

test("서비스 이름 추출은 따옴표와 영문 병기 차이를 무시하고 일반 단어는 뽑지 않는다", () => {
  assert.deepEqual([...namedServices("치매 실종예방 집(zip) 서비스 현장 적용")], ["집"]);
  assert.deepEqual([...namedServices("치매 안심 서비스 '집' 출시")], ["집"]);
  assert.deepEqual([...namedServices("한동대 ‘AI 튜터’ 앱 출시")], ["ai튜터"]);
  assert.deepEqual([...namedServices("포항시 복지 서비스 확대")], []);
});

test("최종 검수 상한을 넘은 위험 기사 수를 결과 지표로 남긴다", async () => {
  const rows = [row(1, "지역 행사 소식 하나"), row(2, "전혀 다른 지역 소식 둘"), row(3, "세 번째 별개 기사")];
  const decisions = rows.map(item => decision(item[0], "미분류", ""));
  const ai = { structuredResponse: async options => ({ decisions: JSON.parse(options.input).map(item => ({
    id: item.id, decision: "제외", confidence: 0.9, group: "지역 일반", handongRole: "없음",
    contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: false, reason: "검수"
  })) }) };
  const result = await finalQualityReview(rows, decisions, {
    ai,
    config: { relevanceRule: "한동대 직접 관련", exclusionRule: "단순 언급 제외" },
    maxArticles: 2,
    requestTokenBudget: Infinity
  });
  assert.equal(result.metrics.candidates, 2);
  assert.equal(result.metrics.skippedCandidates, 1);
});

test("재배열된 본문 발췌의 대학 교수진 목록을 칼럼 필자로 오인하지 않는다", () => {
  const rows=[row(99,'배움의 선택지를 넓히고 학생의 미래를 설계하다')];
  const evidence=[{id:'99',bodyStatus:'본문 확인 성공',body:'서울대, 연세대, 한동대 등 여러 대학의 교수진과 연계한 고교 프로그램이 있다. 박경숙 리포터가 강일고등학교를 취재했다.'}];
  const result=applyEvidenceProtectedIntellectualWorks(rows,[decision(99,'제외','타 기관 교육')],evidence);
  assert.equal(result[0].decision,'제외');
});

test("AI가 대학 교수진 목록을 칼럼 필자로 오인해도 본문 근거 없는 승격은 되돌린다", () => {
  const rows=[row(99,'배움의 선택지를 넓히고 학생의 미래를 설계하다')];
  const before=[decision(99,'제외','타 기관 교육')];
  const wrong=[decision(99,'분류','한동대 칼럼',{contentType:'칼럼',handongAuthorRole:'교수'})];
  const evidence=[{id:'99',bodyStatus:'본문 확인 성공',body:'서울대, 연세대, 한동대 등 여러 대학의 교수진과 연계한 고교 프로그램이다. 박경숙 리포터가 강일고등학교를 취재했다.'}];
  const result=applyEvidenceProtectedIntellectualWorks(rows,wrong,evidence,before);
  assert.equal(result[0].decision,'제외');
  assert.equal(result[0].contentType,'일반기사');
});

test("동문으로 잘못 묶인 한동대 교수 인터뷰는 제외하지 않고 구성원 인터뷰로 옮긴다", async () => {
  const { applyBodyEvidenceGuards, centralHandongFaculty, FACULTY_INTERVIEW_GROUP } = await import("../src/quality-review.mjs");
  const body = "최근 세무사 시험에서 생성형 AI 부정행위가 드러났다. 기독 철학자 강영안 한동대 석좌교수가 23일 인터뷰에서 말했다. 강영안 교수는 정직을 강조했다. 강영안 교수는 교회의 역할도 짚었다. " + "본문 ".repeat(40);
  assert.equal(centralHandongFaculty(body), "강영안");
  const rows = [["50", "온라인", "모든 시험 불신 시대…교회, 타인 공감·정직 가르치는 보루 돼야", "국민일보", "2026-11-23", null, "한동대", null, "종교", null, "", "https://a"]];
  const [item] = applyBodyEvidenceGuards(rows, [{ id: "50", decision: "분류", group: "한동 동문 소식", handongRole: "동문" }], [{ id: "50", bodyStatus: "본문 확인 성공", body }]);
  assert.equal(item.decision, "분류");
  assert.equal(item.group, FACULTY_INTERVIEW_GROUP);
  // 교수가 한 번 스쳐 지나가는 기사는 여전히 제외한다.
  const passing = "포항 행사에 여러 인사가 참석했다. 김철수 한동대 교수도 자리했다. " + "본문 ".repeat(60);
  const [other] = applyBodyEvidenceGuards(rows, [{ id: "50", decision: "분류", group: "한동 동문 소식", handongRole: "동문" }], [{ id: "50", bodyStatus: "본문 확인 성공", body: passing }]);
  assert.equal(other.decision, "제외");
});

test("교수 인터뷰는 이름을 한 번 쓰고 '강 교수'로 이어 불러도 중심 인물로 본다", async () => {
  const { centralHandongFaculty } = await import("../src/quality-review.mjs");
  assert.equal(centralHandongFaculty("기독 철학자 강영안 한동대 석좌교수가 23일 내놓은 고언이다. 이에 강 교수를 비롯한 교육자들이 나섰다. 강 교수는 교회를 짚었다."), "강영안");
  assert.equal(centralHandongFaculty("행사에는 김철수 한동대 교수가 참석했다. 이 교수 외에도 여러 명이 왔다."), null);
});

test("뉴스 브리핑 기사는 총장 인터뷰 제목이 들어 있어도 칼럼으로 남기지 않는다", async () => {
  const { applyBodyEvidenceGuards } = await import("../src/quality-review.mjs");
  const rows = [["219", "온라인", "폴리뉴스 모닝브리핑 11월 24일 화요일", "폴리뉴스", "2026-11-24", null, "한동대", null, "정치", null, "", "https://a"]];
  const body = "오늘의 주요 기사. [경제인터뷰] 박성진 한동대 총장 \"글로벌 네트워크로 제2의 삼성·포스코 키운다\" 외 여러 기사.";
  const [item] = applyBodyEvidenceGuards(rows, [{ id: "219", decision: "분류", group: "한동대 칼럼", contentType: "칼럼", handongAuthorRole: "총장" }], [{ id: "219", bodyStatus: "본문 확인 성공", body }]);
  assert.equal(item.decision, "제외");
});

test("'이름 / 한동대학교 교수' 필자 상자가 있는 칼럼은 제목에 한동대가 없어도 남긴다", async () => {
  // 2026-12-07 주: 뉴스앤조이 손화철 교수 칼럼이 이 표기를 읽지 못해 제외됐다.
  const { applyBodyEvidenceGuards } = await import("../src/quality-review.mjs");
  const rows = [row(75, "학교다운 학교, 배움다운 배움 [보통 사람의 사회]")];
  const body = "손화철 / 한동대학교 교수 포항 청소년자유학교가 보여 준 하나님나라의 학교. 지난달 학교는 오래 정든 건물을 떠났다. " + "학교 이야기가 이어진다. ".repeat(60);
  const [item] = applyBodyEvidenceGuards(rows, [decision(75, "분류", "한동대 칼럼", { contentType: "칼럼", handongAuthorRole: "교수" })], [{ id: "75", bodyStatus: "본문 확인 성공", body }]);
  assert.equal(item.decision, "분류");
  const listed = "행사에는 여러 대학이 참여했다. 참석자 김철수·한동대 교수 등이 자리했다. " + "다른 이야기. ".repeat(80);
  const [other] = applyBodyEvidenceGuards(rows, [decision(75, "분류", "한동대 칼럼", { contentType: "칼럼", handongAuthorRole: "교수" })], [{ id: "75", bodyStatus: "본문 확인 성공", body: listed }]);
  assert.equal(other.decision, "제외", "가운뎃점으로 이은 참석자 소개는 필자 표기가 아님");
});

test("이름·직함 뒤 괄호에 한동대를 적은 필자 표기를 칼럼 필자로 인정한다", () => {
  const rows = [row(144, "정체기 맞은 교회, 다음세대 위한 말씀 준비해야")];
  const decisions = [decision(144, "제외", "교회·종교 일반", { contentType: "칼럼" })];
  const evidence = [{ id: "144", bodyStatus: "본문 확인 성공", body: "교회가 다음세대를 위해 무엇을 준비해야 하는지 묻는다. 말씀 사역의 본질을 돌아봐야 한다. 홍길동 총장(한동대)" }];
  const [result] = applyEvidenceProtectedIntellectualWorks(rows, decisions, evidence);
  assert.equal(result.decision, "분류");
  assert.equal(result.group, "한동대 칼럼");
  assert.equal(result.handongAuthorRole, "총장");
});

test("사진 설명 속 참석자 나열이나 다른 기자가 쓴 기사의 한동대 교수는 칼럼 필자로 보지 않는다", () => {
  const caption = [...row(134, "시민단체, 정부 고발 예고… 법률 없는 허가 규탄")];
  caption[7] = "김기자";
  const decisions = [decision(134, "제외", "기타 일반 보도")];
  const evidence = [{ id: "134", bodyStatus: "본문 확인 성공", body: "시민단체가 기자회견을 열었다. ▲이몽룡 국회의원, 성춘향 한동대학교 교수, 변학도 상임총무 등이 구호를 외치고 있다. 단체는 고발을 예고했다." }];
  const [result] = applyEvidenceProtectedIntellectualWorks([caption], decisions, evidence);
  assert.equal(result.decision, "제외");
  assert.notEqual(result.group, "한동대 칼럼");
});

test("제목 연재명의 필자가 본문에서 한동대 소속으로 나오면 최종 점검에서 칼럼을 지킨다", async () => {
  const { applyBodyEvidenceGuards } = await import("../src/quality-review.mjs");
  const rows = [row(253, "[홍길동 교수의 질문하는 삶] 무너져가는 교회에 던지는 질문")];
  const body = "교회가 무너지고 있다는 말이 들린다. 우리는 어떤 질문을 던져야 하는가. 예배당은 비어 가고 다음세대는 교회를 떠난다. 교회는 세상을 향해 말하기 전에 먼저 스스로에게 물어야 한다. 무엇을 믿는지, 왜 모이는지, 누구를 섬기는지 다시 묻는 데서 회복이 시작된다. 질문을 멈춘 공동체는 길을 잃는다. … 홍길동 한동대 석좌교수 … 많이 본 뉴스 목록과 사이트 하단 안내 문구가 이어진다. 저작권 안내와 구독 신청 안내, 회사 소개, 고객센터 안내, 광고 문의, 개인정보 처리방침, 청소년 보호정책, 이메일 무단수집 거부, 기사 제보 안내와 각종 메뉴 링크가 길게 붙는다. 오늘의 주요 기사 목록과 지역별 소식, 오피니언 목록, 연재 목록, 사진 목록, 영상 목록, 독자 의견 안내, 지면 보기 안내, 전자신문 구독 안내, 모바일 앱 설치 안내, 기사 검색 안내, 사이트맵 안내가 이어진다. 회사 주소와 대표 전화, 등록 번호, 발행인과 편집인 이름, 청소년보호책임자 이름이 차례로 나온다. 이어서 제휴사 목록과 협력 기관 배너, 행사 공지, 구독 이벤트 안내, 독자 투고 안내, 정정 보도 청구 안내, 고충처리인 안내, 윤리강령 안내, 편집 규약 안내, 기사 배열 기본방침 안내, 광고 단가 안내, 채용 공고 안내가 또 길게 붙는다.";
  const [item] = applyBodyEvidenceGuards(rows, [{ id: "253", decision: "분류", group: "한동대 칼럼", contentType: "칼럼", handongAuthorRole: "교수" }], [{ id: "253", bodyStatus: "본문 확인 성공", body }]);
  assert.equal(item.decision, "분류");
  assert.equal(item.group, "한동대 칼럼");
});

test("한동대 기관이 주어로 연 행사는 교수 발표가 있어도 일회성 출연으로 제외하지 않는다", () => {
  const rows = [row(129, "포항 대표 관광명소 영일대 지속가능한 환경 보전 방안은?")];
  const decisions = [decision(129, "분류", "영일대 생태계 도시환경 정책제안 보고회", { handongRole: "직접활동", bodyOverride: true })];
  const evidence = [{ id: "129", bodyStatus: "본문 확인 성공", body: "한동대학교 환경지역혁신센터는 지난 7일 교내에서 '영일대 생태계 도시환경 정책제안 보고회'를 개최했다고 밝혔다. 이날 한동대 생명과학부 홍길동 명예교수가 학생들과 함께 연구 결과를 발표했다." }];
  const [result] = applyEvidenceProtectedIntellectualWorks(rows, decisions, evidence);
  assert.equal(result.decision, "분류");
});
