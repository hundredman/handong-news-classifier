import test from "node:test";
import assert from "node:assert/strict";
import { bodyHasReviewEvidence, bodyShowsHandongOperatedInstitution, excerptArticleBody, reviewAmbiguousArticles } from "../src/review.mjs";

test("본문 이름 검색은 실질 역할 문맥만 재검토 근거로 사용한다", () => {
  assert.equal(bodyHasReviewEvidence("참가 대학은 A대, B대, 한동대 등이다."), false);
  assert.equal(bodyHasReviewEvidence("한동대학교 글로벌체험학습센터에서 교수와 학생 멘토가 교육 프로그램을 운영했다."), true);
  assert.equal(bodyHasReviewEvidence("한동대 교수 박혜경이 작성한 칼럼이다."), true);
});

test("애매한 기사만 본문을 읽고 최종 판정한다", async () => {
  const rows = [
    ["1", null, "지역 공동사업", null, null, null, null, null, null, null, "한동대 참여", "https://example.com/1"],
    ["2", null, "한동대 연구 성과", null, null, null, null, null, null, null, "직접 연구", "https://example.com/2"]
  ];
  const decisions = [
    { id: "1", decision: "제외", confidence: 0.7, handongRole: "불명확", needsBody: true, reason: "근거 부족" },
    { id: "2", decision: "분류", confidence: 0.98, handongRole: "핵심주체", needsBody: false, reason: "직접 성과" }
  ];
  const fetched = [];
  const fetchText = async url => { fetched.push(url); return { text: "한동대학교가 사업을 공동 주관하고 학생들이 핵심 프로그램을 수행했다.".repeat(5) }; };
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    const value = { decisions: input.map(item => ({ id: item.id, decision: "분류", confidence: 0.96, handongRole: "공동주체", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: true, needsBody: false, reason: "본문에서 공동 주관 확인" })) };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" }, fetchText });
  assert.deepEqual(fetched, ["https://example.com/1"]);
  assert.equal(result.decisions[0].decision, "분류");
  assert.equal(result.decisions[1].reason, "직접 성과");
  assert.equal(result.metrics.candidates, 1);
  assert.equal(result.metrics.fetched, 1);
  assert.equal(result.metrics.failed, 0);
  assert.equal(result.metrics.apiBatches, 1);
  assert.ok(result.metrics.estimatedTokens > 0);
});

test("본문은 길이를 제한하고 작은 배치로 재검토한다", async () => {
  const rows = Array.from({ length: 3 }, (_, index) => [String(index + 1), null, `애매한 기사 ${index + 1}`, null, null, null, null, null, null, null, "한동대 참여 여부 불명확", `https://example.com/${index + 1}`]);
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.7, handongRole: "불명확", needsBody: true, reason: "근거 부족" }));
  const batchLengths = [];
  const bodyLengths = [];
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    batchLengths.push(input.length);
    bodyLengths.push(...input.map(item => item.body.length));
    const value = { decisions: input.map(item => ({ id: item.id, decision: "제외", confidence: 0.9, handongRole: "단순언급", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "직접 활동 없음" })) };
    options.validate(value);
    return value;
  } };
  await reviewAmbiguousArticles(rows, decisions, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" }, fetchText: async () => ({ text: "가".repeat(10000) }), maxBodyChars: 4000, batchSize: 2 });
  assert.deepEqual(batchLengths, [2, 1]);
  assert.ok(bodyLengths.every(length => length > 0 && length <= 4000));
});

test("긴 본문은 앞부분뿐 아니라 뒤쪽의 한동대 핵심 근거도 보존한다", () => {
  const body = `${"일반 기사 내용 ".repeat(700)} 한동대학교가 행사를 공동 주관하고 김교수가 기고했다. ${"후속 내용 ".repeat(300)}`;
  const excerpt = excerptArticleBody(body, 1200, { title: "공동 행사" });
  assert.ok(excerpt.length <= 1200);
  assert.match(excerpt, /한동대학교가 행사를 공동 주관/);
  assert.match(excerpt, /김교수가 기고/);
});

test("제목 단어가 앞부분에 반복돼도 뒤쪽 한동대 근거를 우선 보존한다", () => {
  const body = `${"영어체험학습 프로그램 안내 ".repeat(180)} 한동대학교 글로벌체험학습센터가 학생 멘토와 교육을 운영했다. ${"후속 기사 ".repeat(200)}`;
  const excerpt = excerptArticleBody(body, 1200, { title: "영어체험학습 프로그램 안내" });
  assert.match(excerpt, /한동대학교 글로벌체험학습센터/);
  assert.ok(excerpt.length <= 1200);
});

test("고신뢰 단순언급 제외 기사는 불필요하게 본문을 다시 읽지 않는다", async () => {
  const rows = [["1", null, "한동대 등 30개 대학 명단", null, null, null, null, null, null, null, "참가기관 목록", "https://example.com/1"]];
  const decisions = [{ id: "1", decision: "제외", confidence: 0.97, handongRole: "단순언급", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "기관 목록만 등장" }];
  let fetched = 0;
  const result = await reviewAmbiguousArticles(rows, decisions, { ai: { structuredResponse: async () => { throw new Error("호출되면 안 됨"); } }, config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" }, fetchText: async () => { fetched++; return { text: "본문" }; } });
  assert.equal(fetched, 0);
  assert.equal(result.metrics.candidates, 0);
});

test("공식 뉴스 목록으로 확인된 기사는 본문 재검토에서 다시 뒤집지 않는다", async () => {
  const rows = [["1", null, "포항연합기술지주 보육기업 필드아이 수상", null, null, null, "한동대", null, null, null, null, "https://example.com"]];
  const decisions = [{ id: "1", decision: "분류", confidence: 1, handongRole: "핵심주체", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, officialSource: true }];
  const result = await reviewAmbiguousArticles(rows, decisions, {
    ai: { structuredResponse: async () => { throw new Error("호출되면 안 됨"); } },
    config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" },
    fetchText: async () => { throw new Error("본문을 읽으면 안 됨"); }
  });
  assert.deepEqual(result.decisions, decisions);
  assert.equal(result.metrics.candidates, 0);
});

test("본문 AI가 포함해도 한동대 없는 대량 반복 제목은 최종 제외한다", async () => {
  const rows = Array.from({ length: 4 }, (_, index) => [String(index + 1), null, "포항시, 시민 참여형 기후회의 포항 타운홀 COP 개최", null, null, null, "한동대", null, null, null, "한동대 교수가 좌장", `https://example.com/${index + 1}`]);
  const decisions = rows.map(row => ({ id: row[0], decision: "미분류", confidence: 0.6, handongRole: "불명확", contentType: "불명확", handongAuthorRole: "없음", needsBody: true, reason: "본문 확인" }));
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    const value = { decisions: input.map(item => ({ id: item.id, decision: "분류", confidence: 0.99, handongRole: "직접활동", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "교수 좌장 참여" })) };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, { ai, config: { relevanceRule: "제목 우선", exclusionRule: "부수 언급 제외" }, fetchText: async () => ({ text: "김주일 한동대학교 교수가 좌장을 맡았다." }) });
  assert.ok(result.decisions.every(item => item.decision === "제외"));
});

test("제목에 드러나지 않은 총장 칼럼은 본문 검토 결과에 기록한다", async () => {
  const rows = [["1", null, "우리가 다시 공동체를 말해야 하는 이유", null, null, null, "한동대", null, "오피니언", null, "새로운 시대의 대학", "https://example.com/column"]];
  const decisions = [{ id: "1", decision: "분류", confidence: 0.86, handongRole: "불명확", contentType: "불명확", handongAuthorRole: "불명확", needsBody: true, reason: "의견형 기사로 본문 확인 필요" }];
  const ai = { structuredResponse: async options => {
    const value = { decisions: [{ id: "1", decision: "분류", confidence: 0.97, handongRole: "핵심주체", contentType: "칼럼", handongAuthorRole: "총장", needsBody: false, reason: "본문 바이라인에서 한동대 총장 기고 확인" }] };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" }, fetchText: async () => ({ text: "한동대학교 총장 명의의 칼럼입니다. 대학과 지역 공동체의 미래를 제안합니다.".repeat(10) }) });
  assert.equal(result.decisions[0].contentType, "칼럼");
  assert.equal(result.decisions[0].handongAuthorRole, "총장");
  assert.equal(result.metrics.fetched, 1);
});

test("인물명 연재 칼럼은 최초 AI가 제외해도 작성자 소속을 본문에서 확인한다", async () => {
  const rows = [
    ["408", null, "[박혜경의 사람학교] 어쩌다 영웅에서 어디서나 영웅으로", null, null, null, "한동대", null, "스포츠", null, null, "https://example.com/park"],
    ["409", null, "[김주일의 도시탐험] 더워지는 포항, 그 이유는?", null, null, null, "한동대", null, "생활", null, null, "https://example.com/kim"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.94, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "제목에 한동대 없음" }));
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    const value = { decisions: input.map(item => ({ id: item.id, decision: "분류", confidence: 0.99, handongRole: "핵심주체", contentType: "칼럼", handongAuthorRole: "교수", bodyOverride: true, needsBody: false, reason: "본문 바이라인에서 한동대 교수 칼럼 확인" })) };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" }, fetchText: async url => ({ text: url.endsWith("park") ? "박혜경 한동대 교수 명의의 연재 칼럼입니다.".repeat(8) : "김주일 한동대학교 공간시스템공학부 교수 명의의 연재 칼럼입니다.".repeat(8) }) });
  assert.deepEqual(result.decisions.map(item => item.decision), ["분류", "분류"]);
  assert.ok(result.decisions.every(item => item.contentType === "칼럼" && item.handongAuthorRole === "교수"));
  assert.equal(result.metrics.fetched, 2);
  assert.equal(result.metrics.deepReviewed, 2);
});

test("표시 없는 의견형 제목을 일반 제외 기사보다 먼저 본문 검토한다", async () => {
  const rows = [
    ["141", null, "한국인의 정체성과 DNA", "대경일보", null, null, "한동대", null, "생활", null, null, "https://example.com/opinion"],
    ["2", null, "지역 소식 종합", "지역신문", null, null, "한동대", null, "사회", null, null, "https://example.com/general"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.96, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "제목에 한동대 없음" }));
  const reviewedIds = [];
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    reviewedIds.push(...input.map(item => item.id));
    const value = { decisions: input.map(item => ({ id: item.id, decision: "분류", confidence: 0.99, handongRole: "핵심주체", contentType: "칼럼", handongAuthorRole: "교수", bodyOverride: true, needsBody: false, reason: "본문 바이라인에서 한동대 교수 칼럼 확인" })) };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, {
    ai, config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" }, maxArticles: 1,
    fetchText: async () => ({ text: "한국인의 정체성을 논하는 글이다. 구자문 한동대 교수 명의의 칼럼이다.".repeat(8) })
  });
  assert.deepEqual(reviewedIds, ["141"]);
  assert.equal(result.decisions[0].decision, "분류");
  assert.equal(result.decisions[1].decision, "제외");
});

test("의견형 제목이어도 본문에 한동대 근거가 없으면 AI를 호출하지 않는다", async () => {
  const rows = [["1", null, "지역 공동체의 미래와 정체성", "지역신문", null, null, "한동대", null, "생활", null, null, "https://example.com/opinion"]];
  const decisions = [{ id: "1", decision: "제외", confidence: 0.96, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "제목에 한동대 없음" }];
  let aiCalls = 0;
  const result = await reviewAmbiguousArticles(rows, decisions, {
    ai: { structuredResponse: async () => { aiCalls++; throw new Error("호출되면 안 됨"); } },
    config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" },
    fetchText: async () => ({ text: "지역 공동체의 변화와 미래를 다룬 외부 필자의 글이다.".repeat(8) })
  });
  assert.equal(result.metrics.fetched, 1);
  assert.equal(result.metrics.deepReviewed, 0);
  assert.equal(aiCalls, 0);
  assert.equal(result.decisions[0].decision, "제외");
});

test("본문을 확인할 수 없는 일반 방송 뉴스 목록은 미분류 대신 제외한다", async () => {
  const rows = [["251", "온라인", "뉴스투데이", "포항MBC", null, null, "한동대", null, "생활", null, null, "https://example.com/news"]];
  const decisions = [{ id: "251", decision: "분류", confidence: 0.82, handongRole: "불명확", contentType: "불명확", handongAuthorRole: "불명확", needsBody: true, reason: "본문 확인 필요" }];
  let aiCalls = 0;
  const result = await reviewAmbiguousArticles(rows, decisions, {
    ai: { structuredResponse: async () => { aiCalls++; throw new Error("호출되면 안 됨"); } },
    config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" },
    fetchText: async () => { throw new Error("본문 접근 실패"); }
  });
  assert.equal(aiCalls, 0);
  assert.equal(result.decisions[0].decision, "제외");
  assert.match(result.decisions[0].reason, /사건 정보가 없는 방송 뉴스/);
});

test("본문 접근에 실패한 칼럼·의견형 후보는 제외하지 않고 미분류로 남긴다", async () => {
  const rows = [
    ["245", "온라인", "식량사막과 문화사막", "경북매일", null, null, "한동대", null, "사회", null, null, "https://example.com/food"],
    ["285", "온라인", "[브릿지 칼럼] 미국과 중국의 AI 기술패권경쟁", "브릿지경제", null, null, "한동대", null, "IT/과학", null, null, "https://example.com/bridge"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.97, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "제목에 한동대 없음" }));
  let aiCalls = 0;
  const result = await reviewAmbiguousArticles(rows, decisions, {
    ai: { structuredResponse: async () => { aiCalls++; throw new Error("호출되면 안 됨"); } },
    config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" },
    fetchText: async () => { throw new Error("본문 접근 실패"); }
  });
  assert.equal(aiCalls, 0);
  assert.deepEqual(result.decisions.map(item => item.decision), ["미분류", "미분류"]);
  assert.ok(result.decisions.every(item => item.contentType === "불명확" && /필자의 한동대 소속/.test(item.reason)));
});

test("부제목에서 한동대 교수 칼럼이 확정되면 본문과 AI를 다시 호출하지 않는다", async () => {
  const rows = [
    ["283", "온라인", "[우분투칼럼] 프랑스의 아프리카 디아스포라", "연합뉴스", null, null, "한동대", null, "생활", null, "이은별 한동대학교 커뮤니케이션학부 조교수", "https://example.com/ubuntu"],
    ["288", "온라인", "[구자문칼럼] 기후의 중요성", "영남경제신문", null, null, "한동대", null, "생활", null, "구자문 한동대 교수", "https://example.com/koo"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.97, handongRole: "단순언급", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "AI 제외" }));
  let fetches = 0;
  let aiCalls = 0;
  const result = await reviewAmbiguousArticles(rows, decisions, {
    ai: { structuredResponse: async () => { aiCalls++; throw new Error("호출되면 안 됨"); } },
    config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" },
    fetchText: async () => { fetches++; throw new Error("호출되면 안 됨"); }
  });
  assert.equal(fetches, 0);
  assert.equal(aiCalls, 0);
  assert.deepEqual(result.decisions.map(item => item.decision), ["분류", "분류"]);
  assert.ok(result.decisions.every(item => item.contentType === "칼럼" && item.handongAuthorRole === "교수"));
});

test("제목 없는 단독·소수 제외 기사만 본문 탐색하고 근거가 있는 기사만 AI에 보낸다", async () => {
  const rows = Array.from({ length: 35 }, (_, index) => [String(index + 1), null, index === 0 ? "청소년의 새로운 도전을 돕는 여름 이야기" : `지역 기관 자체 공고 번호 ${index + 1}`, null, null, null, "한동대", null, "사회", null, null, `https://example.com/${index}`]);
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.96, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "제목에 한동대 없음" }));
  let aiArticles = 0;
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    aiArticles += input.length;
    const value = { decisions: input.map(item => ({ id: item.id, decision: "분류", confidence: 0.96, handongRole: "공동주체", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: true, needsBody: false, reason: "본문에서 한동대 공동 운영 확인" })) };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" }, fetchText: async url => ({ text: url.endsWith("/0") ? "한동대학교가 프로그램을 공동 운영했다.".repeat(8) : "지역 기관이 자체 프로그램을 운영했다.".repeat(8) }), fetchConcurrency: 8 });
  // 단독 기사 1건과, 같은 제목이 반복되는 34건 묶음의 대표 1건만 본문을 확인한다.
  assert.equal(result.metrics.candidates, 2);
  assert.equal(result.metrics.fetched, 2);
  assert.equal(result.metrics.deepReviewed, 1);
  assert.equal(aiArticles, 1);
  assert.equal(result.decisions[0].decision, "분류");
  assert.ok(result.decisions.slice(1).every(item => item.decision === "제외"));
});

test("동일 기사는 본문 후보 선별 전에 중복 제거하고 판정을 전체에 복제한다", async () => {
  const rows = Array.from({ length: 6 }, (_, index) => [String(index + 1), null, "숨은 한동대 공동 프로그램", null, null, null, "한동대", null, "사회", null, "같은 부제", `https://example.com/${index}`]);
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.96, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "제목에 한동대 없음" }));
  let fetches = 0;
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    const value = { decisions: input.map(item => ({ id: item.id, decision: "분류", confidence: 0.98, handongRole: "공동주체", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: true, needsBody: false, reason: "본문 공동 운영" })) };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" }, fetchText: async () => { fetches++; return { text: "한동대학교가 프로그램을 공동 운영했다.".repeat(8) }; } });
  assert.equal(fetches, 1);
  assert.equal(result.metrics.candidates, 1);
  assert.equal(result.metrics.deepReviewed, 1);
  assert.ok(result.decisions.every(item => item.decision === "분류"));
});

test("한동대 없는 대량 반복 보도는 본문의 참가 교수 언급만으로 심층 검토하지 않는다", async () => {
  const rows = Array.from({ length: 4 }, (_, index) => [String(index + 1), null, "타 대학 자율주행 캠프 성료", null, null, null, "한동대", null, "사회", null, "참여 대학 안내", `https://example.com/${index}`]);
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.96, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "타 대학 중심" }));
  let aiCalls = 0;
  const result = await reviewAmbiguousArticles(rows, decisions, {
    ai: { structuredResponse: async () => { aiCalls++; throw new Error("호출되면 안 됨"); } },
    config: { relevanceRule: "제목 우선", exclusionRule: "부수 언급 제외" },
    fetchText: async () => ({ text: "한동대 교수가 참가 대학 구성원으로 강연했다.".repeat(8) })
  });
  // 묶음 대표 1건만 본문을 확인하고, 참가 교수 강연 언급만으로는 AI 심층 검토를 하지 않는다.
  assert.equal(result.metrics.candidates, 1);
  assert.equal(result.metrics.fetched, 1);
  assert.equal(result.metrics.deepReviewed, 0);
  assert.equal(aiCalls, 0);
  assert.ok(result.decisions.every(item => item.decision === "제외"));
});

test("대량 보도 묶음 대표 본문에 한동대 공동 연구가 확인되면 묶음 전체를 다시 판정한다", async () => {
  const rows = Array.from({ length: 5 }, (_, index) => [String(index + 1), null, index % 2 ? "디컴포지션, 나노플라스틱 정량 신기술 국제학술지 게재" : "디컴포지션, 나노플라스틱 정량 신기술 개발", null, null, null, "한동대", null, "사회", null, null, `https://example.com/${index}`]);
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.96, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "대량 보도" }));
  let aiArticles = 0;
  let fetches = 0;
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    aiArticles += input.length;
    const value = { decisions: input.map(item => ({ id: item.id, decision: "분류", confidence: 0.95, handongRole: "공동주체", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: true, needsBody: false, reason: "한동대 연구팀 공동 연구" })) };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" }, fetchText: async () => { fetches++; return { text: "디컴포지션은 한동대 김아람 교수 연구팀과 공동 연구로 효소 기반 정량 기술을 개발했다.".repeat(4) }; } });
  assert.equal(fetches, 1);
  assert.equal(aiArticles, 1);
  assert.ok(result.decisions.every(item => item.decision === "분류" && item.bodyOverride === true));
});

test("같은 영어체험학습 묶음은 본문에 한동대 운영 근거가 있으면 모두 제외에서 벗어난다", async () => {
  const rows = [
    ["1", null, "울진초, 5학년 영어체험학습 실시", null, null, null, "한동대", null, "사회", null, null, "https://example.com/1"],
    ["2", null, "울진군, 초등학생 영어체험학습으로 글로벌 인재 육성", null, null, null, "한동대", null, "사회", null, null, "https://example.com/2"],
    ["3", null, "영어로 배우며 세계를 꿈꾸다… 울진 초등생 글로벌 캠프 참가", null, null, null, "한동대", null, "사회", null, null, "https://example.com/3"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.96, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "제목에 한동대 없음" }));
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    const value = { decisions: input.map(item => ({ id: item.id, decision: "미분류", confidence: 0.72, handongRole: "불명확", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: false, needsBody: false, reason: "한동대 시설과 멘토가 확인되지만 주관 정도가 경계 사례" })) };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, { ai, config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" }, fetchText: async () => ({ text: "한동대학교 글로벌체험학습센터에서 대학생 멘토와 영어체험학습을 진행했다.".repeat(8) }) });
  assert.ok(result.decisions.every(item => item.decision === "미분류"));
});

test("저장된 본문은 다시 내려받지 않고 남은 기사부터 이어간다", async () => {
  const rows = [
    ["1", null, "첫 기사", null, null, null, null, null, null, null, "첫 부제", "https://example.com/1"],
    ["2", null, "둘째 기사", null, null, null, null, null, null, null, "둘째 부제", "https://example.com/2"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "미분류", confidence: 0.5, handongRole: "불명확", contentType: "불명확", handongAuthorRole: "불명확", needsBody: true, reason: "확인 필요" }));
  const savedArticle = { id: "1", title: "첫 기사", subtitle: "첫 부제", url: "https://example.com/1", bodyStatus: "본문 확인 성공", body: "저장된 본문", previousDecision: "미분류", previousRole: "불명확", previousContentType: "불명확", previousAuthorRole: "불명확", previousReason: "확인 필요" };
  let fetches = 0;
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    const value = { decisions: input.map(item => ({ id: item.id, decision: "제외", confidence: 0.9, handongRole: "없음", contentType: "일반기사", handongAuthorRole: "없음", needsBody: false, reason: "본문 확인" })) };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, {
    ai,
    config: { relevanceRule: "직접 관련", exclusionRule: "무관 제외" },
    fetchText: async () => { fetches++; return { text: "새 본문" }; },
    batchSize: 2,
    resumeState: { candidateIds: ["1", "2"], enriched: [savedArticle, null] }
  });
  assert.equal(fetches, 1);
  assert.equal(result.metrics.fetched, 2);
  assert.deepEqual(result.decisions.map(item => item.decision), ["제외", "제외"]);
});

test("본문 재검토 응답에서 ID가 빠지면 보충 요청 후 기존 판정을 유지한다", async () => {
  const rows = [
    ["1", null, "지역 공동사업", null, null, null, null, null, null, null, "한동대 참여", "https://example.com/1"],
    ["2", null, "다른 공동사업", null, null, null, null, null, null, null, "한동대 참여", "https://example.com/2"]
  ];
  const decisions = [
    { id: "1", decision: "제외", confidence: 0.7, handongRole: "불명확", needsBody: true, reason: "근거 부족" },
    { id: "2", decision: "미분류", confidence: 0.6, handongRole: "불명확", needsBody: true, reason: "경계 사례" }
  ];
  const requests = [];
  const ai = { structuredResponse: async options => {
    const input = JSON.parse(options.input);
    requests.push(input.map(item => item.id));
    const value = { decisions: input.filter(item => item.id === "1").map(item => ({ id: item.id, decision: "분류", confidence: 0.95, handongRole: "공동주체", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: true, needsBody: false, reason: "본문 확인" })) };
    options.validate(value);
    return value;
  } };
  const result = await reviewAmbiguousArticles(rows, decisions, {
    ai,
    config: { relevanceRule: "직접 관련", exclusionRule: "단순 언급 제외" },
    fetchText: async () => ({ text: "한동대학교가 사업을 공동 주관하고 학생들이 핵심 프로그램을 수행했다.".repeat(5) }),
    batchSize: 2
  });
  assert.deepEqual(requests, [["1", "2"], ["2"]]);
  assert.equal(result.decisions[0].decision, "분류");
  assert.equal(result.decisions[1].decision, "미분류");
  assert.match(result.decisions[1].reason, /기존 판정을 유지/u);
  assert.equal(result.metrics.idRepair.supplementalRequests, 1);
  assert.equal(result.metrics.idRepair.fallbackDecisions, 1);
});

test("다른 학교와 함께 한동대 사례를 따로 다룬 본문은 한동대 사례 기사로 본다", async () => {
  const { bodyShowsHandongFeature } = await import("../src/review.mjs");
  const featured = "신학대들이 AI 부정행위에 대응하고 있다. 합동신학대학원대는 구술 고사를 도입했다. 한동대(총장 박성진)도 시험 전 양심 서약을 받는다. 한동대 시험 답안지 모습. 한동대 제공";
  assert.equal(bodyShowsHandongFeature(featured), true);
  const listed = "행사에는 포스텍, 한동대, 포항대 등이 참여했다. 다른 소식으로 한동대 축제가 열렸다는 기사도 있다. 한동대 관련 링크";
  assert.equal(bodyShowsHandongFeature(listed), false);
});

test("한동대 위탁 운영 기관 소식은 본문의 운영 표기로 알아본다", () => {
  // 2026-12-07 주: 급식관리지원센터 경로당 지원 확대 기사가 본문 확인 뒤에도 최종 검수에서 제외됐다.
  assert.equal(bodyShowsHandongOperatedInstitution("한동대학교가 위탁 운영하는 포항시 어린이·사회복지급식관리지원센터는 최근 운영위원회를 열었다."), true);
  assert.equal(bodyShowsHandongOperatedInstitution("센터는 한동대가 위탁받아 운영하고 있다."), true);
  assert.equal(bodyShowsHandongOperatedInstitution("행사에는 한동대 등 여러 기관이 참석했다."), false);
});
