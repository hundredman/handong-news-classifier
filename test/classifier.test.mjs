import test from "node:test";
import assert from "node:assert/strict";
import { applyConfidence, applyEditorialMetadataEvidence, applyRelatedTitleEvidence, applyTitleFirstPolicy, articleForPrompt, articlePromptsWithContext, classifyWithAi, deduplicateArticles, looksLikeNamedColumn, looksLikeOpinionTitle, metadataConfirmedHandongColumn } from "../src/classifier.mjs";
import { groupDecisionArticles, preferredGroupForArticle, reconcileMixedEventGroups } from "../src/grouping.mjs";
import { validateCoverage } from "../src/workbook.mjs";

test("낮은 신뢰도는 미분류로 이동한다", () => {
  const result = applyConfidence([{ id: "1", decision: "분류", confidence: 0.7, group: "AI 교육" }], 0.85);
  assert.deepEqual(result[0], { id: "1", decision: "미분류", confidence: 0.7, group: "" });
});

test("낮은 신뢰도의 제외 판단은 유지한다", () => {
  const result = applyConfidence([{ id: "1", decision: "제외", confidence: 0.6, group: "포항 일반" }], 0.8);
  assert.equal(result[0].decision, "제외");
});

test("AI가 직접 반환한 미분류도 빈 소제목을 갖는다", () => {
  const result = applyConfidence([{ id: "1", decision: "미분류", confidence: 0.9 }], 0.8);
  assert.equal(result[0].group, "");
});

test("칼럼 부제목의 한동대 교수·총장 소속은 AI 제외 판단보다 우선한다", () => {
  const rows = [
    ["283", null, "[우분투칼럼] 프랑스의 아프리카 디아스포라", null, null, null, "한동대", null, "생활", null, "이은별 한동대학교 커뮤니케이션학부 조교수"],
    ["288", null, "[구자문칼럼] 기후의 중요성", null, null, null, "한동대", null, "생활", null, "구자문 한동대 명예교수"],
    ["164", null, "포항시 작은도서관 세대통합 특강", null, null, null, "한동대", null, "사회", null, "이대준 한동대 명예교수 초청 강연"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.97, handongRole: "단순언급", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false }));
  const result = applyEditorialMetadataEvidence(decisions, rows);
  assert.equal(metadataConfirmedHandongColumn(rows[0]), "교수");
  assert.equal(metadataConfirmedHandongColumn(rows[1]), "교수");
  assert.equal(metadataConfirmedHandongColumn(rows[2]), "");
  assert.deepEqual(result.map(item => item.decision), ["분류", "분류", "제외"]);
  assert.ok(result.slice(0, 2).every(item => item.contentType === "칼럼" && item.handongAuthorRole === "교수" && item.bodyOverride === true));
});

test("같은 제목과 부제목 기사는 한 번만 판정한다", () => {
  const rows = [["1", null, "같은 ‘기사’", null, null, null, null, null, null, null, "부제"], ["2", null, "같은 기사", null, null, null, null, null, null, null, "부제"]];
  const result = deduplicateArticles(rows);
  assert.equal(result.representatives.length, 1);
  assert.deepEqual(result.idsByRepresentative.get("1"), ["1", "2"]);
});

test("저장된 분류 배치를 건너뛰고 남은 배치부터 이어간다", async () => {
  const rows = [
    ["1", null, "첫 기사", "언론사", null, null, null, null, null, null, "첫 부제"],
    ["2", null, "둘째 기사", "언론사", null, null, null, null, null, null, "둘째 부제"]
  ];
  const saved = { id: "1", decision: "제외", confidence: 0.95, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "저장됨" };
  let calls = 0;
  let checkpoint;
  const ai = { structuredResponse: async options => {
    calls++;
    const input = JSON.parse(options.input);
    const value = { decisions: input.map(item => ({ id: item.id, decision: "분류", confidence: 0.95, handongRole: "핵심주체", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "새 결과" })) };
    options.validate(value);
    return value;
  } };
  const result = await classifyWithAi(rows, {
    ai,
    config: { relevanceRule: "직접 관련", exclusionRule: "무관 제외" },
    batchSize: 1,
    concurrency: 1,
    resumeState: { batchIds: [["1"], ["2"]], results: [[saved], null] },
    onCheckpoint: async state => { checkpoint = state; }
  });
  assert.equal(calls, 1);
  assert.deepEqual(result.decisions.map(item => item.decision), ["제외", "분류"]);
  assert.equal(checkpoint.results.filter(Boolean).length, 2);
});

test("일시정지 요청은 완료 배치를 저장하고 재개 시 남은 배치만 처리한다", async () => {
  const rows = [
    ["1", null, "첫 기사", "언론사", null, null, null, null, null, null, "첫 부제"],
    ["2", null, "둘째 기사", "언론사", null, null, null, null, null, null, "둘째 부제"]
  ];
  const decision = id => ({ id, decision: "분류", confidence: 0.95, handongRole: "핵심주체", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "테스트" });
  let calls = 0;
  let pauseChecks = 0;
  let checkpoint;
  const ai = { structuredResponse: async options => {
    calls++;
    const value = { decisions: JSON.parse(options.input).map(item => decision(item.id)) };
    options.validate(value);
    return value;
  } };
  await assert.rejects(classifyWithAi(rows, {
    ai,
    config: { relevanceRule: "직접 관련", exclusionRule: "무관 제외" },
    batchSize: 1,
    concurrency: 1,
    onCheckpoint: async state => { checkpoint = structuredClone(state); },
    onPauseCheck: async () => {
      pauseChecks++;
      if (pauseChecks === 2) throw Object.assign(new Error("paused"), { code: "JOB_PAUSED" });
    }
  }), error => error.code === "JOB_PAUSED");
  assert.equal(calls, 1);
  assert.equal(checkpoint.results.filter(Boolean).length, 1);
  const resumed = await classifyWithAi(rows, {
    ai,
    config: { relevanceRule: "직접 관련", exclusionRule: "무관 제외" },
    batchSize: 1,
    concurrency: 1,
    resumeState: checkpoint
  });
  assert.equal(calls, 2);
  assert.deepEqual(resumed.decisions.map(item => item.id), ["1", "2"]);
});

test("기사 분류 응답의 누락·중복 ID만 다시 요청해 배치를 복구한다", async () => {
  const rows = [
    ["1", null, "한동대 첫 기사", "언론사", null, null, null, null, null, null, "첫 부제"],
    ["2", null, "한동대 둘째 기사", "언론사", null, null, null, null, null, null, "둘째 부제"],
    ["3", null, "한동대 셋째 기사", "언론사", null, null, null, null, null, null, "셋째 부제"]
  ];
  const calls = [];
  const makeDecision = id => ({ id, decision: "분류", confidence: 0.95, handongRole: "핵심주체", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "한동대 제목" });
  const ai = { structuredResponse: async options => {
    const ids = JSON.parse(options.input).map(item => item.id);
    calls.push(ids);
    const value = calls.length === 1
      ? { decisions: [makeDecision("1"), makeDecision("1"), makeDecision("999"), makeDecision("3")] }
      : { decisions: ids.map(makeDecision) };
    options.validate(value);
    return value;
  } };
  const result = await classifyWithAi(rows, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "무관 제외" }, batchSize: 3, concurrency: 1 });
  assert.deepEqual(calls, [["1", "2", "3"], ["2"]]);
  assert.deepEqual(result.decisions.map(item => item.id), ["1", "2", "3"]);
  assert.deepEqual(result.metrics.idRepair, { supplementalRequests: 1, fallbackDecisions: 0, ignoredDecisions: 1, duplicateDecisions: 1 });
});

test("단일 기사 ID가 재요청에서도 누락되면 본문 재검토용 미분류로 보정한다", async () => {
  const rows = [["7", null, "내용 확인이 필요한 기사", "언론사", null, null, null, null, null, null, null]];
  let calls = 0;
  const ai = { structuredResponse: async options => {
    calls++;
    const value = { decisions: [{ id: "999", decision: "제외", confidence: 0.9, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "잘못된 ID" }] };
    options.validate(value);
    return value;
  } };
  const result = await classifyWithAi(rows, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "무관 제외" }, batchSize: 1, concurrency: 1 });
  assert.equal(calls, 2);
  assert.equal(result.decisions[0].id, "7");
  assert.equal(result.decisions[0].decision, "미분류");
  assert.equal(result.decisions[0].needsBody, true);
  assert.equal(result.metrics.idRepair.fallbackDecisions, 1);
});

test("191건·18배치의 중간 응답이 깨져도 전체 ID를 보존한다", async () => {
  const rows = Array.from({ length: 191 }, (_, index) => [String(index + 1), null, `한동대 고유 기사 ${index + 1}`, "언론사", null, null, null, null, null, null, `고유 부제 ${index + 1}`]);
  let mainBatch = 0;
  let supplemental = 0;
  const makeDecision = id => ({ id, decision: "분류", confidence: 0.95, handongRole: "핵심주체", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "한동대 제목" });
  const ai = { structuredResponse: async options => {
    const ids = JSON.parse(options.input).map(item => item.id);
    let decisions;
    if (ids.length > 1) {
      mainBatch++;
      decisions = mainBatch === 15 ? [...ids.slice(0, -1).map(makeDecision), makeDecision(ids[0])] : ids.map(makeDecision);
    } else {
      supplemental++;
      decisions = ids.map(makeDecision);
    }
    const value = { decisions };
    options.validate(value);
    return value;
  } };
  const result = await classifyWithAi(rows, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "무관 제외" }, batchSize: 11, concurrency: 1 });
  assert.equal(mainBatch, 18);
  assert.equal(supplemental, 1);
  assert.equal(result.decisions.length, 191);
  assert.equal(new Set(result.decisions.map(item => item.id)).size, 191);
  assert.equal(result.metrics.idRepair.supplementalRequests, 1);
  assert.equal(result.metrics.idRepair.fallbackDecisions, 0);
});

test("한동대 표기가 생략된 동일 행사 제목에 파일 전체 근거를 연결한다", () => {
  const rows = [
    ["1", null, "영어 캠프", null, null, null, "영어캠프", null, null, null, "초등학생 대상 프로그램"],
    ["2", null, "한동대 영어캠프", null, null, null, "한동대", null, null, null, "초등학생 대상 프로그램"],
    ["3", null, "여름 과학 캠프", null, null, null, "과학", null, null, null, "지역 프로그램"]
  ];
  const articles = articlePromptsWithContext(rows);
  assert.equal(articles[0].relatedTitleEvidence[0].id, "2");
  assert.equal(articles[0].relatedTitleEvidence[0].similarity, 1);
  assert.deepEqual(articles[2].relatedTitleEvidence, []);
  const linked = applyRelatedTitleEvidence([
    { id: "1", decision: "제외", confidence: 0.8, handongRole: "없음", needsBody: false },
    { id: "2", decision: "분류", confidence: 0.98, handongRole: "핵심주체", needsBody: false },
    { id: "3", decision: "제외", confidence: 0.95, handongRole: "없음", needsBody: false }
  ], articles);
  assert.equal(linked[0].decision, "분류");
  assert.equal(linked[0].needsBody, true);
  assert.equal(linked[2].decision, "제외");
});

test("한동대 없는 대량 반복 제목은 본문 참여가 있어도 제외한다", () => {
  const rows = Array.from({ length: 4 }, (_, index) => [String(index + 1), null, "포항시, 시민 참여형 기후회의 포항 타운홀 COP 개최", null, null, null, "한동대", null, null, null, index === 0 ? "한동대 교수가 좌장으로 참여" : "시민 기후회의"]);
  const articles = articlePromptsWithContext(rows);
  const decisions = rows.map(row => ({ id: row[0], decision: "분류", confidence: 0.98, handongRole: "직접활동", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "본문에서 교수 참여 확인" }));
  const result = applyTitleFirstPolicy(decisions, articles);
  assert.ok(result.every(item => item.decision === "제외"));
  assert.ok(result.every(item => item.handongRole === "단순언급"));
});

test("다른 기관 행사 제목과 한동대 교수 초청 부제목만 있으면 제외한다", () => {
  const rows = [["1", null, "포항시, 작은도서관 중심 세대통합 여름특강 개최", null, null, null, "한동대", null, null, null, "이대준 한동대 명예교수 초청, 시민 45명 참석"]];
  const articles = articlePromptsWithContext(rows);
  const initial = applyTitleFirstPolicy([{
    id: "1", decision: "분류", confidence: 0.95, handongRole: "직접활동", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false
  }], articles);
  assert.equal(initial[0].decision, "제외");
  assert.equal(initial[0].needsBody, false);

  const reviewed = applyTitleFirstPolicy([{ ...initial[0], decision: "미분류", confidence: 0.72, bodyOverride: false, needsBody: false }], articles);
  assert.equal(reviewed[0].decision, "제외");
  assert.equal(reviewed[0].needsBody, false);
});

test("인물명 연재 제목은 본문 작성자 확인이 필요한 칼럼 후보로 표시한다", () => {
  const park = ["408", null, "[박혜경의 사람학교] 어쩌다 영웅에서 어디서나 영웅으로"];
  const kim = ["409", null, "[김주일의 도시탐험] 더워지는 포항, 그 이유는?"];
  assert.equal(looksLikeNamedColumn(park), true);
  assert.equal(looksLikeNamedColumn(kim), true);
  assert.equal(articleForPrompt(park).possibleNamedColumn, true);
  assert.equal(looksLikeNamedColumn(["1", null, "[단독] 포항시 신규 사업 발표"]), false);
  assert.equal(looksLikeNamedColumn(["1", null, "포항의 재료로 빵을 굽다…한동대 행사"]), false);
});

test("칼럼 표시 없는 의견형 제목도 본문 필자 확인 후보로 표시한다", () => {
  const opinion = ["141", null, "한국인의 정체성과 DNA", "대경일보", null, null, "한동대", null, "생활"];
  assert.equal(looksLikeOpinionTitle(opinion), true);
  assert.equal(articleForPrompt(opinion).possibleOpinionColumn, true);
  assert.equal(looksLikeOpinionTitle(["1", null, "포항시, 작은도서관 여름특강 개최", null, null, null, null, null, "생활"]), false);
  assert.equal(looksLikeOpinionTitle(["2", null, "한동대, 지역기업 ESG 교육 운영", null, null, null, null, null, "사회"]), false);
});

test("본문의 강한 한동대 근거는 대량 반복 제목의 강제 제외를 넘을 수 있다", () => {
  const articles = Array.from({ length: 4 }, (_, index) => ({ id: String(index + 1), titleHasHandongMention: false, similarTitleArticleCount: 4, relatedTitleEvidence: [] }));
  const decisions = articles.map(article => ({ id: article.id, decision: "분류", confidence: 0.96, handongRole: "공동주체", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: true, needsBody: false, reason: "본문에서 한동대 공동 운영 확인" }));
  assert.ok(applyTitleFirstPolicy(decisions, articles).every(item => item.decision === "분류"));
});

test("본문 검수가 다른 기관 행사에서 교수의 일회성 참여만 확인하면 최종적으로 제외한다", () => {
  const rows = [
    ["1", null, "대한의료윤리학회, 의료윤리 심포지엄 개최", null, null, null, "한동대", null, null, null, "한동대 교수가 패널로 참석"],
    ["2", null, "수성구, 청소년 중독예방 부모교육 실시", null, null, null, "한동대", null, null, null, "한동대 교수가 강연"]
  ];
  const articles = articlePromptsWithContext(rows);
  const decisions = rows.map(current => ({
    id: current[0], decision: "분류", confidence: 0.98, handongRole: "직접활동",
    contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: true,
    needsBody: false, reason: "본문에서 교수 참여 확인"
  }));
  const result = applyTitleFirstPolicy(decisions, articles);
  assert.ok(result.every(item => item.decision === "제외"));
  assert.ok(result.every(item => item.bodyOverride === false));
});

test("행사명이 생략돼도 핵심 제목 단어가 같으면 같은 대량 보도로 센다", () => {
  const rows = [
    ["1", null, "포항시, 시민 참여형 기후회의 개최…탄소중립 정책 점검", null, null, null, "한동대"],
    ["2", null, "포항시, 시민 참여형 기후회의 ‘2026 포항 타운홀 COP’ 개최", null, null, null, "한동대"],
    ["3", null, "포항시, 시민 참여형 기후회의 ‘2026 포항 타운홀 COP’ 개최", null, null, null, "한동대"],
    ["4", null, "포항시, 시민 참여형 기후회의 ‘2026 포항 타운홀 COP’ 개최", null, null, null, "한동대"]
  ];
  const articles = articlePromptsWithContext(rows);
  assert.equal(articles[0].similarTitleArticleCount, 4);
});

test("한동대 제목의 동일 행사 근거와 단독·소수 보도는 제목 우선 예외로 유지한다", () => {
  const rows = [
    ["1", null, "영어 캠프 개최", null, null, null, "한동대", null, null, null, "지역 학생 대상"],
    ["2", null, "영어 캠프 개최", null, null, null, "한동대", null, null, null, "지역 학생 대상"],
    ["3", null, "영어 캠프 개최", null, null, null, "한동대", null, null, null, "지역 학생 대상"],
    ["4", null, "한동대 영어 캠프 개최", null, null, null, "한동대", null, null, null, "지역 학생 대상"],
    ["5", null, "지역 혁신 특강", null, null, null, "한동대", null, null, null, "한동대 단독 운영"]
  ];
  const articles = articlePromptsWithContext(rows);
  const decisions = rows.map(row => ({ id: row[0], decision: "분류", confidence: 0.95, handongRole: "직접활동", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "관련성 확인" }));
  const result = applyTitleFirstPolicy(decisions, articles);
  assert.ok(result.every(item => item.decision === "분류"));
  assert.ok(articles.slice(0, 3).every(article => article.relatedTitleEvidence.some(item => item.id === "4")));
  assert.equal(articles[4].similarTitleArticleCount, 1);
});

test("긴 제목과 짧은 제목의 핵심 행사 어구가 같으면 한동대 제목 근거를 연결한다", () => {
  const rows = [
    ["1", null, "제5회 코위크 아카데미 성료…전국 67개 대학 학생 참여", null, null, null, "한동대"],
    ["2", null, "한동대, 코위크 아카데미 5년 연속 참여", null, null, null, "한동대"],
    ["3", null, "AI로 울릉 관광 알린다…주민들 홍보 웹페이지 직접 제작", null, null, null, "한동대"],
    ["4", null, "한동대 K-U시티 연계…울릉 주민들 AI 관광 홍보 웹페이지 직접 제작", null, null, null, "한동대"]
  ];
  const articles = articlePromptsWithContext(rows);
  assert.ok(articles[0].relatedTitleEvidence.some(item => item.id === "2" && item.eventMatch));
  assert.ok(articles[2].relatedTitleEvidence.some(item => item.id === "4" && item.eventMatch));
});

test("한동 영어캠프 같은 한동대 고유 행사명도 제목의 직접 근거로 인정한다", () => {
  const rows = [
    ["1", null, "영어실력 키우기엔 ‘한동 영어캠프’가 최고", null, null, null, "한동대"],
    ["2", null, "한동훈 장관 인터뷰", null, null, null, "한동대"]
  ];
  const articles = articlePromptsWithContext(rows);
  assert.equal(articles[0].titleHasHandongMention, true);
  assert.equal(articles[1].titleHasHandongMention, false);
});

test("제외 기사도 파일 내용에 따라 동적으로 묶고 중복 전체 재배치를 생략한다", async () => {
  const rows = Array.from({ length: 26 }, (_, index) => [String(index + 1), null, `곡성교육지원청 Wee프로젝트 ${index + 1}`, null, null, null, null, null, null, null, "상담 연수"]);
  rows.push(["27", null, "곡성교육지원청 Wee프로젝트 1", null, null, null, null, null, null, null, "상담 연수"]);
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.9 }));
  let calls = 0;
  const ai = { structuredResponse: async options => {
    calls++;
    const input = JSON.parse(options.input);
    const value = options.schemaName.endsWith("final_assignment")
      ? { assignments: input.map(item => ({ id: item.id, group: "곡성교육지원청 Wee프로젝트" })) }
      : { groups: [{ name: "곡성교육지원청 Wee프로젝트", ids: input.map(item => item.id) }] };
    options.validate(value);
    return value;
  } };
  const result = await groupDecisionArticles(rows, decisions, "제외", { ai, batchSize: 25 });
  assert.equal(calls, 2);
  assert.equal(result.find(item => item.id === "1").group, result.find(item => item.id === "27").group);
  assert.equal(result[0].group, "곡성교육지원청 Wee프로젝트");
});

test("제외의 반복 사건은 구체적으로 유지하고 단독·소수 잡음은 넓은 주제로 합친다", async () => {
  const rows = [
    ["1", null, "정몽구재단 AI 기후테크 포럼 개최"],
    ["2", null, "AI 기후테크 혁신 포럼 금융 논의"],
    ["3", null, "제2회 기후테크 혁신 포럼 성료"],
    ["4", null, "청년 신앙의 길을 묻다"],
    ["5", null, "디아스포라 청소년 캠프 성료"],
    ["6", null, "글로벌 에이전틱 AI 생태계 개막"],
    ["7", null, "첨단 원전 기술로 에너지 강국 도약"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.96 }));
  const calls = [];
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    calls.push({ name: options.schemaName, instructions: options.instructions });
    let value;
    if (options.schemaName === "excluded_weekly_groups") {
      value = { groups: [
        { name: "정기 AI 기후테크 포럼", ids: ["1", "2", "3"] },
        ...input.filter(item => Number(item.id) >= 4).map(item => ({ name: item.title, ids: [item.id] }))
      ] };
    } else {
      const idsFor = pattern => input.filter(item => item.sampleTitles.some(title => pattern.test(title))).map(item => item.id);
      value = { groups: [
        { name: "정기 AI 기후테크 포럼", ids: input.filter(item => item.articleCount >= 3).map(item => item.id) },
        { name: "교회", ids: idsFor(/신앙|디아스포라/) },
        { name: "기술", ids: idsFor(/에이전틱|원전/) }
      ] };
    }
    options.validate(value);
    return value;
  } };
  const result = await groupDecisionArticles(rows, decisions, "제외", { ai, batchSize: 25 });
  assert.deepEqual(calls.map(call => call.name), ["excluded_weekly_groups", "excluded_canonical_groups"]);
  assert.match(calls[0].instructions, /1~2건뿐인 단독·소수 제외 기사/);
  assert.match(calls[1].instructions, /articleCount.*3건 이상/);
  assert.deepEqual(result.slice(0, 3).map(item => item.group), Array(3).fill("정기 AI 기후테크 포럼"));
  assert.deepEqual(result.slice(3, 5).map(item => item.group), ["교회", "교회"]);
  assert.deepEqual(result.slice(5).map(item => item.group), ["기술", "기술"]);
});

test("서로 다른 한동대 교수 칼럼은 하나의 공통 소제목으로 묶는다", async () => {
  const rows = [
    ["1", null, "[기고] 지역소멸과 대학", null, null, null, "한동대", null, "오피니언", null, "김교수 한동대 교수"],
    ["2", null, "[칼럼] 인공지능 시대의 교육", null, null, null, "한동대학교", null, "칼럼", null, "박교수의 제언"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "분류", confidence: 0.95 }));
  let call = 0;
  const ai = { structuredResponse: async options => {
    call++;
    const input = JSON.parse(options.input);
    const value = options.schemaName.endsWith("final_assignment")
      ? { assignments: input.map(item => ({ id: item.id, group: item.currentGroup })) }
      : { groups: input.map(item => ({ name: `개별 칼럼 ${item.id}`, ids: [item.id] })) };
    options.validate(value);
    return value;
  } };
  const result = await groupDecisionArticles(rows, decisions, "분류", { ai, batchSize: 25 });
  assert.equal(call, 1);
  assert.deepEqual(result.map(item => item.group), ["한동대 칼럼", "한동대 칼럼"]);
  assert.equal(preferredGroupForArticle({ title: "한동대 교수 기고", subtitle: "지역의 미래" }, "분류"), "한동대 칼럼");
  assert.equal(preferredGroupForArticle({ title: "지역의 미래", subtitle: "" }, "분류", { contentType: "칼럼", handongAuthorRole: "총장" }), "한동대 칼럼");
});

test("분류와 제외에 나뉜 동일 사건 소제목은 전체를 하나의 미분류 묶음으로 합친다", () => {
  const decisions = [
    { id: "1", decision: "분류", confidence: 0.98, group: "울진 초등학생 영어체험학습" },
    { id: "2", decision: "분류", confidence: 0.95, group: "울진 초등학생 영어체험학습" },
    { id: "3", decision: "제외", confidence: 0.96, group: "울진군 초등생 영어체험학습" },
    { id: "4", decision: "제외", confidence: 0.99, group: "한밭대 자율주행 캠프" }
  ];
  const result = reconcileMixedEventGroups(decisions);
  assert.deepEqual(result.slice(0, 3).map(item => item.decision), ["미분류", "미분류", "미분류"]);
  assert.ok(result.slice(0, 3).every(item => item.group === "울진 초등학생 영어체험학습"));
  assert.equal(result[3].decision, "제외");
});

test("기타·칼럼처럼 넓거나 짧은 소제목은 혼합 사건으로 합치지 않는다", () => {
  const decisions = [
    { id: "1", decision: "분류", confidence: 0.98, group: "한동대 칼럼" },
    { id: "2", decision: "제외", confidence: 0.96, group: "기타 언론 보도 및 칼럼" }
  ];
  assert.deepEqual(reconcileMixedEventGroups(decisions), decisions);
});

test("소제목 표현이 달라도 기사 제목상 같은 사건만 함께 미분류로 합친다", () => {
  const rows = [
    ["99", null, "울진초, 영어로 배우고 AI로 울진 알렸다", null, null, null, null, null, null, null, "한동대서 3박 4일 영어체험학습과 원어민 몰입교육 진행"],
    ["149", null, "울진군, 초등 5학년 251명 영어체험학습 한동대서 진행", null, null, null, null, null, null, null, "AI 기반 영어학습 제공"],
    ["160", null, "울릉군-한동대, 글로컬30 K-U시티 사업 본격 추진", null, null, null, null, null, null, null, "울릉군 교육혁신 사업"],
    ["100", null, "울진초, 5학년 영어체험학습 실시", null, null, null, null, null, null, null, "영어로 소통하며 세계를 향한 꿈을 키우다"],
    ["104", null, "울진군, 2026년 초등학생 영어체험학습으로 글로벌 인재 육성", null, null, null, null, null, null, null, "관내 초등학생 대상 영어체험학습"]
  ];
  const decisions = [
    { id: "99", decision: "분류", confidence: 0.95, group: "한동대 울진·울릉 영어·AI 체험학습" },
    { id: "149", decision: "분류", confidence: 0.95, group: "한동대 울진·울릉 영어·AI 체험학습" },
    { id: "160", decision: "분류", confidence: 0.95, group: "한동대 울진·울릉 영어·AI 체험학습" },
    { id: "100", decision: "제외", confidence: 0.95, group: "울진초등학교 영어체험학습 실시" },
    { id: "104", decision: "제외", confidence: 0.95, group: "울진초등학교 영어체험학습 실시" }
  ];
  const result = reconcileMixedEventGroups(rows, decisions);
  assert.deepEqual(result.filter(item => item.decision === "미분류").map(item => item.id).sort(), ["100", "104", "149", "99"]);
  assert.equal(result.find(item => item.id === "160").decision, "분류");
  assert.ok(result.filter(item => item.decision === "미분류").every(item => item.group === "울진초등학교 영어체험학습"));
});

test("부제목 차이로 갈라진 동일·유사 제목 기사를 제목 우선으로 같은 그룹에 합친다", () => {
  const rows = [
    ["27", null, "한동대RISE사업단, 지역기업 지속가능경영 역량 강화에 앞장서", null, null, null, null, null, null, null, "ESG 중소기업 사내전문가 자격과정 운영"],
    ["28", null, "한동대RISE사업단, 지역기업 지속가능경영 역량 강화에 앞장서", null, null, null, null, null, null, null, "ESG 컨설턴트 자격시험 응시"],
    ["29", null, "한동대RISE사업단, 지역기업 지속가능경영 역량 강화에 앞장서", null, null, null, null, null, null, null, "ESG 중소기업 사내전문가 자격과정 운영"],
    ["30", null, "한동대RISE사업단, 지역기업 지속가능경영 역량 강화에 앞장서"],
    ["31", null, "한동대RISE사업단 지역기업 지속가능경영 역량 강화에 앞장서", null, null, null, null, null, null, null, "ESG 중소기업 사내전문가 자격과정 운영"],
    ["163", null, "포항시, 작은도서관 통한 세대 통합 및 지역 공동체 활성화 본격화"],
    ["164", null, "포항시, 작은도서관 중심 '세대통합' 여름특강 개최… 지역 미래 논의", null, null, null, null, null, null, null, "이대준 한동대 명예교수 초청, 지속가능한 공동체 발전 방향 모색"]
  ];
  const decisions = [
    { id: "27", decision: "미분류", confidence: 0.78, group: "ESG 사내전문가 양성 자격과정 개설" },
    { id: "28", decision: "미분류", confidence: 0.79, group: "ESG 사내전문가 양성 자격과정 개설" },
    { id: "29", decision: "미분류", confidence: 0.77, group: "ESG 사내전문가 양성 자격과정 개설" },
    { id: "30", decision: "분류", confidence: 0.95, group: "한동대·포항상의 중소기업 ESG 전문가 양성" },
    { id: "31", decision: "미분류", confidence: 0.79, group: "ESG 사내전문가 양성 자격과정 개설" },
    { id: "163", decision: "제외", confidence: 0.95, group: "포항시 작은도서관 공동체 활성화" },
    { id: "164", decision: "분류", confidence: 0.95, group: "이대준 한동대 명예교수 세대통합 특강" }
  ];

  const result = reconcileMixedEventGroups(rows, decisions);
  const esg = result.filter(item => ["27", "28", "29", "30", "31"].includes(item.id));
  assert.ok(esg.every(item => item.decision === "분류"));
  assert.ok(esg.every(item => item.group === "한동대·포항상의 중소기업 ESG 전문가 양성"));
  const library = result.filter(item => ["163", "164"].includes(item.id));
  assert.ok(library.every(item => item.decision === "제외"));
  assert.ok(library.every(item => item.group === "이대준 한동대 명예교수 세대통합 특강"));
});

test("제목에 한동대가 없어도 본문에서 실질 역할을 확인한 동일 사건은 분류한다", () => {
  const rows = [
    ["1", null, "포항시, 작은도서관 중심 세대통합 여름특강 개최", null, null, null, null, null, null, null, "한동대 명예교수 초청"],
    ["2", null, "포항시 작은도서관 세대 통합 여름특강 개최"]
  ];
  const decisions = [
    { id: "1", decision: "분류", confidence: 0.95, group: "한동대 교수 세대통합 특강", handongRole: "공동주체", bodyOverride: true },
    { id: "2", decision: "제외", confidence: 0.95, group: "포항시 작은도서관 특강" }
  ];
  const result = reconcileMixedEventGroups(rows, decisions);
  assert.ok(result.every(item => item.decision === "분류"));
  assert.ok(result.every(item => item.group === "한동대 교수 세대통합 특강"));
});

test("공식 뉴스 목록 근거는 제목이 같은 제외 기사까지 분류로 통합한다", () => {
  const rows = [
    ["1", null, "포항연합기술지주 보육기업 필드아이 G-Star Pitchday 최우수상"],
    ["2", null, "필드아이, G-Star Pitchday 예선 최우수상"]
  ];
  const decisions = [
    { id: "1", decision: "분류", confidence: 1, group: "필드아이 피치데이 수상", officialSource: true },
    { id: "2", decision: "제외", confidence: 0.95, group: "지역기업 수상" }
  ];
  const result = reconcileMixedEventGroups(rows, decisions);
  assert.ok(result.every(item => item.decision === "분류"));
});

test("부제목만 같고 제목 사건이 다른 기사는 합치지 않는다", () => {
  const rows = [
    ["1", null, "한동대 RISE 지역기업 ESG 전문가 과정 운영", null, null, null, null, null, null, null, "지역 미래 역량 강화"],
    ["2", null, "포항시 작은도서관 세대통합 여름특강 개최", null, null, null, null, null, null, null, "지역 미래 역량 강화"]
  ];
  const decisions = [
    { id: "1", decision: "분류", confidence: 0.95, group: "한동대 ESG 전문가 과정" },
    { id: "2", decision: "분류", confidence: 0.95, group: "작은도서관 세대통합 특강" }
  ];
  assert.deepEqual(reconcileMixedEventGroups(rows, decisions), decisions);
});

test("같은 행사 제목이어도 타 대학 중심 기사는 한동대 묶음으로 승격하지 않는다", () => {
  const rows = [
    ["1", null, "한동대, UIA 임팩톤 참여…지역혁신 청년 리더십 강화"],
    ["2", null, "한신대, 2026 UIA 임팩톤 춘천 참가"],
    ["3", null, "한밭대학교, UIA 임팩톤 참가로 지역혁신 강화"]
  ];
  const decisions = [
    { id: "1", decision: "분류", confidence: 0.95, group: "한동대 UIA 임팩톤 참여" },
    { id: "2", decision: "제외", confidence: 0.95, group: "타 대학 UIA 임팩톤" },
    { id: "3", decision: "제외", confidence: 0.95, group: "타 대학 UIA 임팩톤" }
  ];
  assert.deepEqual(reconcileMixedEventGroups(rows, decisions), decisions);
});

test("기타처럼 넓은 그룹에 속한 기사만 선택적으로 재검토한다", async () => {
  const rows = [
    ["1", null, "한동대 창업 성과", null, null, null, null, null, null, null, "학생 창업팀 수상"],
    ["2", null, "한동대 일반 소식", null, null, null, null, null, null, null, "창업 행사 참석"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "분류", confidence: 0.95 }));
  const calls = [];
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    calls.push({ name: options.schemaName, ids: input.map(item => item.id) });
    const value = options.schemaName.endsWith("final_assignment")
      ? { assignments: [{ id: "2", group: "한동대 창업 성과" }] }
      : options.schemaName.endsWith("canonical_groups")
        ? { groups: input.map(item => ({ name: item.currentName, ids: [item.id] })) }
        : { groups: [{ name: "한동대 창업 성과", ids: ["1"] }, { name: "한동대 기타", ids: ["2"] }] };
    options.validate(value);
    return value;
  } };
  const result = await groupDecisionArticles(rows, decisions, "분류", { ai, batchSize: 25 });
  assert.deepEqual(calls.map(call => call.name), ["included_weekly_groups", "included_canonical_groups", "included_final_assignment"]);
  assert.deepEqual(calls.at(-1).ids, ["2"]);
  assert.deepEqual(result.map(item => item.group), ["한동대 창업 성과", "한동대 창업 성과"]);
});

test("저장된 소제목 배치를 건너뛰고 그룹화를 이어간다", async () => {
  const rows = [
    ["1", null, "기관 A 행사", null, null, null, null, null, null, null, "첫 행사"],
    ["2", null, "기관 B 행사", null, null, null, null, null, null, null, "둘째 행사"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.95 }));
  const calls = [];
  const ai = { structuredResponse: async options => {
    calls.push(options.schemaName);
    const input = JSON.parse(options.input);
    const value = { groups: input.map(item => ({ name: item.currentName ?? "기관 B 행사", ids: [item.id] })) };
    options.validate(value);
    return value;
  } };
  const result = await groupDecisionArticles(rows, decisions, "제외", {
    ai,
    batchSize: 1,
    resumeState: {
      articleIds: ["1", "2"],
      localBatchIds: [["1"], ["2"]],
      localResults: [[{ name: "기관 A 행사", ids: ["1"] }], null]
    }
  });
  assert.deepEqual(calls, ["excluded_weekly_groups", "excluded_canonical_groups"]);
  assert.deepEqual(result.map(item => item.group), ["기관 A 행사", "기관 B 행사"]);
});

test("AI 그룹화 응답의 ID 누락·중복·알 수 없는 ID를 자동 보정한다", async () => {
  const rows = [
    ["1", null, "한동대 포항집 매거진 발간", null, null, null, "한동대", null, null, null, "죽도시장 기록"],
    ["2", null, "한동대 포항집 매거진 발간", null, null, null, "한동대", null, null, null, "지역민 참여"],
    ["3", null, "한동대 포항집 매거진 발간", null, null, null, "한동대", null, null, null, "로컬 콘텐츠 제작"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "분류", confidence: 0.95 }));
  const ai = { structuredResponse: async options => {
    const value = { groups: [{ name: "한동대 포항집 매거진", ids: ["1", "1", "999"] }] };
    options.validate(value);
    return value;
  } };
  const result = await groupDecisionArticles(rows, decisions, "분류", { ai, batchSize: 25 });
  assert.deepEqual(result.map(item => item.group), ["한동대 포항집 매거진", "한동대 포항집 매거진", "한동대 포항집 매거진"]);
});

test("누락과 중복을 거부한다", () => {
  const articles = [["1"], ["2"]];
  assert.throws(() => validateCoverage(articles, [{ id: "1" }, { id: "1" }]), /누락=2.*중복=1/);
});

test("제목 관계 캐시는 반환값 수정과 입력 변경으로 오염되지 않는다", () => {
  const rows=[["1",null,"한동대, 의료 AI 공동연구 성과 발표"],["2",null,"한동대, 의료 AI 공동연구 성과 발표"]];
  const first=articlePromptsWithContext(rows);
  assert.equal(first[0].similarTitleArticleCount,2);
  first[0].title='잘못 수정한 제목';
  first[0].relatedTitleEvidence.length=0;
  const reused=articlePromptsWithContext(rows);
  assert.equal(reused[0].title,rows[0][2]);
  assert.ok(reused[0].relatedTitleEvidence.length>0);
  rows[1][2]='포항시, 지역 관광 축제 개최';
  const changed=articlePromptsWithContext(rows);
  assert.equal(changed[0].similarTitleArticleCount,1);
  assert.equal(changed[1].title,rows[1][2]);
  assert.equal(changed[0].relatedTitleEvidence.length,0);
});

test("시상식·연도만 같은 다른 행사는 같은 사건으로 보지 않는다", async () => {
  const { sameTitleEvent } = await import("../src/classifier.mjs");
  assert.equal(sameTitleEvent("청년의 새로운 시도, 산업의 새로운 전환, 청년 뉴턴(NEW:TURN) 2026 시상식 개최", "한동대, ‘2026 한동 에세이 공모전’ 시상식 개최… 일상의 헌신으로 써 내려간 공동체 기록 조명"), false);
  assert.equal(sameTitleEvent("한동대, ‘2026 한동 에세이 공모전’ 시상식 개최", "2026 한동 에세이 공모전 시상식… 133명 응모"), true);
});
