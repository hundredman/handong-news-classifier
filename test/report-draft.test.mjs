import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildReportDraft, outletTier } from "../src/report-draft.mjs";
import { applyOfficialNewsEvidence, officialEvidenceForArticles } from "../src/official-news.mjs";
import { normalizeArticleUrl, parsePreviousReport } from "../src/previous-report.mjs";
import { readArticles, readClassificationResult } from "../src/workbook.mjs";
import { NO_FIXTURES } from "./helpers/fixtures.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixture = name => path.resolve(testDir, "../fixtures", name);
const row = (id, title, outlet, published = "2026-11-05 10:00") =>
  [String(id), "온라인", title, outlet, published, null, "한동대", "기자", "사회", null, "", `https://example.com/${id}`];

test("사건마다 기사 하나: 한동대 중심 제목 → 언론사 등급 순으로 고르고 공식 사건은 공식 제목을 쓴다", () => {
  const rows = [
    row(1, "유니트윈 주관 4개 대학, 국제개발협력 컨퍼런스 개최", "동아일보"),
    row(2, "한동대, 2026 유네스코 유니트윈 국제개발협력 컨퍼런스", "중도일보"),
    row(3, "한동대, 2026 유네스코 유니트윈 국제개발협력 컨퍼런스 개최", "인터넷한국뉴스"),
    row(4, "예강희망키움재단, 한동대 장학생과 국내 기업탐방", "경북도민일보", "2026-11-06 10:00"),
    row(5, "예강희망키움재단, 한동대 장학생과 국내 기업탐방", "뉴시스", "2026-11-06 11:00")
  ];
  const official = { officialSource: true, officialTitle: "한동대, 2026 유네스코 유니트윈 국제개발협력 컨퍼런스 개최", officialPublishedAt: "2026-11-05", officialUrl: "https://www.handong.edu/kor/square/inform/news/?mode=view&id=52000&group=0" };
  const decisions = [
    { id: "1", decision: "분류", group: "유니트윈", ...official },
    { id: "2", decision: "분류", group: "유니트윈", ...official },
    { id: "3", decision: "분류", group: "유니트윈", ...official },
    { id: "4", decision: "분류", group: "유학생 협의체" },
    { id: "5", decision: "기보고", group: "유학생 협의체" }
  ];
  const draft = buildReportDraft(rows, decisions);
  assert.equal(draft.entries.length, 2);
  assert.equal(draft.entries[0].outlet, "중도일보");
  assert.equal(draft.entries[0].title, official.officialTitle);
  assert.equal(draft.entries[0].section, "main");
  // 기보고 기사는 후보가 아니다.
  assert.equal(draft.entries[1].outlet, "경북도민일보");
  assert.equal(draft.entries[1].section, "external");
  // 본문 목록: 제목에는 한동대 공식 뉴스 링크, 언론사 이름에는 기사 링크.
  assert.ok(draft.markdown.startsWith("* [한동대, 2026 유네스코 유니트윈 국제개발협력 컨퍼런스 개최](https://www.handong.edu/kor/square/inform/news/?mode=view&id=52000&group=0) - [중도일보](https://example.com/2)\n"));
  // 외부 發 등 나머지 구역은 언론사 이름에 링크를 걸지 않는다.
  assert.match(draft.markdown, /\* \[예강희망키움재단, 한동대 장학생과 국내 기업탐방\]\(https:\/\/example\.com\/4\) - 경북도민일보$/u);
  assert.match(draft.markdown, /\n\n■ 외부 發 한동기사\n\n/u);
});

test("같은 3줄 묶음 안에서는 같은 언론사를 피하고, 칼럼은 기사마다 번호를 붙인다", () => {
  const rows = [
    row(1, "한동대 행사 A", "경북도민일보", "2026-11-01 09:00"), row(2, "한동대 행사 A", "대경일보", "2026-11-01 10:00"),
    row(3, "한동대 행사 B", "경북도민일보", "2026-11-02 09:00"), row(4, "한동대 행사 B", "대경일보", "2026-11-02 10:00"),
    row(5, "[구자문 칼럼] 주택가 소음", "대경일보", "2026-11-03 09:00"), row(6, "[[김주일의 도시탐험]] 부캉이", "경북일보", "2026-11-03 10:00")
  ];
  const decisions = [
    ...["1", "2"].map(id => ({ id, decision: "분류", group: "행사 A", officialSource: true, officialTitle: "한동대 행사 A", officialPublishedAt: "2026-11-01" })),
    ...["3", "4"].map(id => ({ id, decision: "분류", group: "행사 B", officialSource: true, officialTitle: "한동대 행사 B", officialPublishedAt: "2026-11-02" })),
    { id: "5", decision: "분류", group: "한동대 칼럼" }, { id: "6", decision: "분류", group: "한동대 칼럼" }
  ];
  const draft = buildReportDraft(rows, decisions);
  const main = draft.entries.filter(entry => entry.section === "main");
  assert.notEqual(main[0].outlet, main[1].outlet);
  assert.match(draft.markdown, /1\. \[\[구자문 칼럼\] 주택가 소음\]/u);
  assert.match(draft.markdown, /2\. \[\[김주일의 도시탐험\] 부캉이\]/u);
});

test("언론사 등급과 신앙 주제의 기독교 매체", () => {
  assert.equal(outletTier("국민일보"), 1);
  assert.equal(outletTier("경북도민일보"), 2);
  assert.equal(outletTier("대경일보"), 2.5);
  assert.equal(outletTier("한국대학신문"), 3);
  assert.equal(outletTier("인터넷한국뉴스"), 4);
  assert.equal(outletTier("기독일보", "박성진 총장, 신학대학원 방문"), 1);
  assert.equal(outletTier("기독일보", "이차전지 인재 양성"), 3);
});

test("지난 보고 목록 재현: 10-26·11-02·11-09 주간에서 선생님이 고른 기사의 대부분이 초안이나 후보 3개 안에 든다", { skip: NO_FIXTURES }, async () => {
  const weeks = [
    ["검색기사_2026-10-26.xlsx", "검색기사_2026-10-26 (분류).xlsx", "reference/공식뉴스_2026-10-26.json", "보고목록_2026-10-26.md"],
    ["검색기사_2026-11-02.xlsx", "검색기사_2026-11-02 (분류).xlsx", "reference/공식뉴스_2026-11-02.json", "보고목록_2026-11-02.md"],
    ["검색기사_2026-11-09.xlsx", "검색기사_2026-11-09 (분류).xlsx", "reference/공식뉴스_2026-11-09.json", "보고목록_2026-11-09.md"]
  ];
  let picks = 0, exact = 0, top = 0;
  for (const [input, expectedName, officialName, reportName] of weeks) {
    const rows = (await readArticles(fixture(input))).articles;
    const expected = await readClassificationResult(fixture(expectedName));
    const official = JSON.parse(await fs.readFile(fixture(officialName), "utf8"));
    // 보고 목록은 그 주 분류에서 뽑았으므로 그 주 기보고(이전 주 보고분)는 빼고, 분류만 후보로 쓴다.
    const decisions = applyOfficialNewsEvidence([...expected.values()].map(item => ({ id: item.id, decision: item.decision, group: item.group })),
      officialEvidenceForArticles(rows, official)).map(item => ({ ...item, decision: expected.get(item.id).decision, group: expected.get(item.id).group }));
    const draft = buildReportDraft(rows, decisions);
    const byUrl = new Map(rows.map(current => [normalizeArticleUrl(current[11]), String(current[0])]));
    for (const item of parsePreviousReport(await fs.readFile(fixture(reportName), "utf8"))) {
      const id = byUrl.get(normalizeArticleUrl(item.url));
      if (!id || expected.get(id)?.decision !== "분류") continue;
      picks++;
      const entry = draft.entries.find(current => current.articleId === id || current.alternatives.some(candidate => candidate.articleId === id));
      if (entry?.articleId === id) exact++;
      if (entry) top++;
    }
  }
  assert.ok(picks >= 25, `비교 대상 ${picks}건`);
  assert.ok(exact / picks >= 0.55, `같은 기사 ${exact}/${picks}`);
  assert.ok(top / picks >= 0.8, `후보 3개 안 ${top}/${picks}`);
});

test("초안의 구역 제목은 다음 주 지난 보고 목록 입력에서 기사가 아닌 구역으로 읽힌다", () => {
  const rows = [row(1, "한동대 행사", "뉴시스"), row(2, "예강재단, 한동대 장학생 기업탐방", "경북매일"), row(3, "[구자문 칼럼] 소음", "대경일보")];
  const decisions = [{ id: "1", decision: "분류", group: "행사", officialSource: true, officialTitle: "한동대 행사", officialPublishedAt: "2026-11-05" },
    { id: "2", decision: "분류", group: "다른 소식" }, { id: "3", decision: "분류", group: "한동대 칼럼" }];
  const items = parsePreviousReport(buildReportDraft(rows, decisions).markdown);
  assert.deepEqual(items.map(item => item.url), ["https://example.com/1", "https://example.com/2", "https://example.com/3"]);
  assert.equal(items[1].section, "외부 發 한동기사");
  assert.equal(items[2].section, "한동 구성원 기고글/인터뷰");
});

test("한동대가 주어인 보도·한동대 운영 기관 소식은 본문 목록, 동문 소식은 별도 구역, 칼럼 연재명은 본문에서 붙인다", () => {
  const rows = [
    row(1, "쓰고, 고치고, 다시 받는다… 대학일자리플러스센터 첨삭", "중도일보", "2026-11-05 09:00"),
    row(2, "한동대, 전문가 1대1 첨삭으로 자기소개서 지원", "경북도민일보", "2026-11-05 10:00"),
    row(3, "포항시 I 어린이·사회복지급식관리지원센터, 적량 배식마스터 자가점검", "베리타스알파", "2026-11-06 09:00"),
    row(4, "인서울 제친 한림대·한동대·울산대 법인", "한국경제", "2026-11-06 10:00"),
    row(5, "\"착한 사업도 수익 내야\"…장애인 일자리 키운 힘", "한국경제", "2026-11-03 09:00"),
    row(6, "리더십을 배운다는 것, 예수를 닮는다는 것", "국민일보", "2026-11-04 09:00")
  ];
  const decisions = [
    { id: "1", decision: "분류", group: "자기소개서 첨삭" }, { id: "2", decision: "분류", group: "자기소개서 첨삭" },
    { id: "3", decision: "분류", group: "급식센터 자가점검" }, { id: "4", decision: "분류", group: "인서울 법인" },
    { id: "5", decision: "분류", group: "한동 동문 소식" }, { id: "6", decision: "분류", group: "한동대 칼럼", contentType: "칼럼" }
  ];
  const evidence = [{ id: "6", bodyStatus: "본문 확인 성공", body: "입력: 2026-11-04 [박성진 총장의 기독대학의 소명] 예수님의 리더십 한동대 학생이 교정을 걷고 있다. 리더십은 영향력이다." }];
  const draft = buildReportDraft(rows, decisions, { evidence });
  const section = group => draft.entries.find(entry => entry.group === group).section;
  assert.equal(section("자기소개서 첨삭"), "main");
  assert.equal(section("급식센터 자가점검"), "main");
  assert.equal(section("인서울 법인"), "external");
  assert.equal(section("한동 동문 소식"), "alumni");
  assert.equal(draft.entries.find(entry => entry.group === "한동대 칼럼").title, "[박성진 총장의 기독대학의 소명]리더십을 배운다는 것, 예수를 닮는다는 것");
  assert.match(draft.markdown, /■ 한동 동문 소식\/근황\n\n\* \[/u);
});

test("같은 동문을 다룬 기사 둘은 동문 소식에서 한 줄로 합치고, 다른 동문은 따로 둔다", () => {
  const rows = [
    row(1, "[G&G 人사이드-② 강봉수 딥비전스 대표] \"성장에 중요한 건 선택과 집중\"", "K글로벌타임스", "2026-11-04 09:00"),
    row(2, "딥비전스, CCTV 미세먼지 분석 넘어 글로벌 스마트농업 시장 공략", "K글로벌타임스", "2026-11-04 10:00"),
    row(3, "\"착한 사업도 수익 내야\"…장애인 일자리 키운 힘", "한국경제", "2026-11-03 09:00")
  ];
  const decisions = rows.map(current => ({ id: current[0], decision: "분류", group: "한동 동문 소식" }));
  const draft = buildReportDraft(rows, decisions);
  const alumni = draft.entries.filter(entry => entry.section === "alumni");
  assert.equal(alumni.length, 2);
  const merged = alumni.find(entry => ["1", "2"].includes(entry.articleId));
  assert.equal(merged.alternatives.length, 1);
});


test("6~8월 선생님 목록(링크 없음) 재현: 구역 배치와 후보 안 포함 비율", { skip: NO_FIXTURES }, async () => {
  const { titleSimilarity } = await import("../src/classifier.mjs");
  const weeks = ["2026-06-01", "2026-06-08", "2026-06-15", "2026-06-29", "2026-07-20", "2026-08-03"];
  const want = { "": "main", "외부 發 한동기사": "external", "한동 구성원 기고글/인터뷰": "column", "한동 동문 소식/근황": "alumni" };
  const norm = value => String(value ?? "").replace(/\s|일보|신문|뉴스/g, "");
  let picks = 0, top = 0, sectionOk = 0;
  for (const week of weeks) {
    const rows = (await readArticles(fixture(`검색기사_${week}.xlsx`))).articles;
    const expected = await readClassificationResult(fixture(`검색기사_${week} (분류).xlsx`));
    const draft = buildReportDraft(rows, [...expected.values()].map(item => ({ id: item.id, decision: item.decision, group: item.group })));
    for (const item of parsePreviousReport(await fs.readFile(fixture(`보고목록_${week}.md`), "utf8"))) {
      if (!item.media) continue;
      const match = rows.filter(current => norm(current[3]).startsWith(norm(item.media)) || norm(item.media).startsWith(norm(current[3])))
        .map(current => ({ current, similarity: titleSimilarity(current[2], item.title) })).filter(candidate => candidate.similarity >= 0.45)
        .sort((left, right) => right.similarity - left.similarity)[0];
      const id = match && String(match.current[0]);
      if (!id || expected.get(id)?.decision !== "분류") continue;
      picks++;
      const entry = draft.entries.find(current => current.articleId === id || current.alternatives.some(candidate => candidate.articleId === id));
      if (entry) top++;
      const placed = entry ?? draft.entries.find(current => current.group === expected.get(id).group);
      if (placed?.section === want[item.section]) sectionOk++;
    }
  }
  assert.ok(picks >= 80, `비교 ${picks}건`);
  assert.ok(top / picks >= 0.8, `후보 안 ${top}/${picks}`);
  assert.ok(sectionOk / picks >= 0.88, `구역 ${sectionOk}/${picks}`);
});

test("제목 첫머리에 한동대가 공동 주체로 나오면 본문 목록, 여러 대학을 나열한 제목은 외부 發", () => {
  const rows = [
    row(1, "GOODTV·한동대 맞손…미디어 선교 인재 키운다", "GOODTV"),
    row(2, "포스텍·한동대, 대구·경북 연합 창업 캠프 '미니 텍스코어'", "뉴시스"),
    row(3, "인서울 제친 한림대·한동대·울산대 법인", "한국경제")
  ];
  const decisions = rows.map(current => ({ id: current[0], decision: "분류", group: `사건 ${current[0]}` }));
  const sections = buildReportDraft(rows, decisions).entries.map(entry => [entry.articleId, entry.section]);
  assert.deepEqual(Object.fromEntries(sections), { 1: "main", 2: "main", 3: "external" });
});

test("새 링크 형식은 지난 보고 목록으로 다시 읽을 때 기사 링크와 공식 뉴스 링크를 모두 한 항목으로 잡는다", () => {
  const rows = [row(1, "한동대, 팀 미션 성과공유회 개최", "경북도민일보"), row(2, "한동대 교수 행사 안내", "대경일보")];
  const decisions = [
    { id: "1", decision: "분류", group: "팀 미션", officialSource: true, officialTitle: "한동대, 2026 팀 미션 성과공유회 개최", officialPublishedAt: "2026-11-05", officialUrl: "https://www.handong.edu/kor/square/inform/news/?mode=view&id=52818&group=0" },
    { id: "2", decision: "분류", group: "한동대 교수 행사" }
  ];
  const draft = buildReportDraft(rows, decisions);
  // 공식 뉴스에 없는 본문 사건은 제목에도 기사 링크를 건다.
  assert.match(draft.markdown, /\* \[한동대 교수 행사 안내\]\(https:\/\/example\.com\/2\) - \[대경일보\]\(https:\/\/example\.com\/2\)/u);
  const items = parsePreviousReport(draft.markdown);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, "한동대, 2026 팀 미션 성과공유회 개최");
  assert.equal(items[0].media, "경북도민일보");
  assert.deepEqual(items[0].urls, ["https://www.handong.edu/kor/square/inform/news/?mode=view&id=52818&group=0", "https://example.com/1"]);
});

test("최근 업로드된 한동대 동영상/Shorts 구역에는 영상 제목만 쓴다", () => {
  const draft = buildReportDraft([row(1, "한동대 행사", "경북도민일보")], [{ id: "1", decision: "분류", group: "행사" }],
    { videos: [{ title: "북한을 향한 한동의 기도, 북한중보기도주간", url: "https://www.youtube.com/watch?v=B9GRisaz-hE", published: "2026-12-10T09:00:00+00:00" }] });
  assert.match(draft.markdown, /\n\n■ 최근 업로드된 한동대 동영상\/Shorts\n\n\* 🎬 북한을 향한 한동의 기도, 북한중보기도주간$/u);
  assert.doesNotMatch(draft.markdown, /youtube/u);
  assert.equal(draft.videos.length, 1);
  assert.doesNotMatch(buildReportDraft([row(1, "한동대 행사", "경북도민일보")], [{ id: "1", decision: "분류", group: "행사" }]).markdown, /동영상/u);
});
