import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";
import { applyPreviousReport, matchPreviousReport, normalizeArticleUrl, parsePreviousReport, splitPreviousReport } from "../src/previous-report.mjs";
import { readArticles, writeResult } from "../src/workbook.mjs";
import { lockAlumniGroup } from "../src/pipeline.mjs";
import { preferredGroupForArticle } from "../src/grouping.mjs";
import { enforceTitleFirstInclusion } from "../src/review.mjs";
import { NO_FIXTURES } from "./helpers/fixtures.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const row = (id, title, date, url = "", subtitle = "") => [String(id), "온라인", title, "매체", `${date} 10:00`, null, "한동대", "", "", null, subtitle, url];

test("주간 보고 목록의 링크·구역·링크 없는 제목을 읽는다", () => {
  const items = parsePreviousReport([
    "* [한동대, 美 테일러대와 MOU 체결… 교육 분야 협력 논의](https://www.handong.edu/kor/square/inform/news/?mode=view&id=52426&group=0)",
    "* 외부 發  한동기사",
    "1. [[박혜경의 사람학교] 누군가의 소중한 사람을 만날 때](https://www.yeongnam.com/web/view.php?key=20261005020395032) - 영남일보",
    "* [[현장인터뷰] “캄보디아 두려워하다 기회까지 놓쳐선 안돼”(문동진 대표, 기계 06)](http://www.dongponews.net/news/articleView.html?idxno=60807) - 재외동포신문",
    "* ",
    "한동대 파랑뜰, 자율전공형 시민대학 문 열어 - 경북도민",
    "포항시 탄소중립지원센터 서포터즈 http://www.dkilbo.com/news/articleView.html?idxno=556508"
  ].join("\n"));
  assert.equal(items.length, 5);
  assert.equal(items[0].section, "");
  assert.equal(items[1].title, "[박혜경의 사람학교] 누군가의 소중한 사람을 만날 때");
  assert.equal(items[1].media, "영남일보");
  assert.equal(items[1].section, "외부 發 한동기사");
  assert.equal(items[2].matchTitle, "[현장인터뷰] “캄보디아 두려워하다 기회까지 놓쳐선 안돼”");
  assert.deepEqual([items[3].title, items[3].media, items[3].url], ["한동대 파랑뜰, 자율전공형 시민대학 문 열어", "경북도민", ""]);
  assert.equal(items[4].url, "http://www.dkilbo.com/news/articleView.html?idxno=556508");
});

test("기사 URL은 www·모바일 주소와 추적 매개변수 차이를 무시한다", () => {
  assert.equal(
    normalizeArticleUrl("https://m.example.com/news/articleView.html?idxno=12&utm_source=x"),
    normalizeArticleUrl("http://www.example.com/news/articleView.html/?idxno=12")
  );
  assert.notEqual(normalizeArticleUrl("https://example.com/view?idxno=12"), normalizeArticleUrl("https://example.com/view?idxno=13"));
  // 매체마다 기사 번호 매개변수 이름이 다르다(인터넷한국뉴스는 number).
  assert.notEqual(normalizeArticleUrl("http://www.ihknews.kr/detail.php?number=107849"), normalizeArticleUrl("http://www.ihknews.kr/detail.php?number=107909"));
  assert.equal(normalizeArticleUrl("https://www.sedaily.com/article/20088012?ref=naver"), normalizeArticleUrl("https://www.sedaily.com/article/20088012"));
});

test("URL·같은 제목·3일 안의 같은 사건 기사만 지난 보고와 일치시킨다", () => {
  const items = parsePreviousReport([
    "* [한동대, 15일 '포항 미래에너지환경 포럼' 개최](https://news.example.com/a?idxno=1)",
    "* [한동대, 美 테일러대와 MOU 체결… 교육 분야 협력 논의](https://www.handong.edu/x)"
  ].join("\n"));
  const rows = [
    row(1, "전혀 다른 제목의 같은 링크", "2026-10-08", "https://news.example.com/a?idxno=1"),
    row(2, "한동대, 美 테일러대와 MOU 체결… 교육 분야 협력 논의", "2026-10-10"),
    row(3, "한동대, '포항 미래에너지환경 포럼' 15일 라한호텔서 개최", "2026-10-09"),
    row(4, "한동대 '포항 미래에너지환경 포럼' 성료…해외 협력 성과", "2026-10-16"),
    row(5, "한동대, 美 휘튼대와 MOU 체결… 교육 분야 협력 논의", "2026-10-10")
  ];
  const matches = matchPreviousReport(rows, items);
  assert.equal(matches.get("1").how, "url");
  assert.equal(matches.get("2").how, "title");
  assert.ok(["title", "event"].includes(matches.get("3")?.how), "같은 행사 다른 매체 기사");
  assert.equal(matches.has("4"), false, "3일 넘게 늦은 후속 보도는 새 소식");
  assert.equal(matches.has("5"), false, "다른 대학 이름이면 같은 기사로 보지 않음");
});

test("같은 사건 소제목은 함께 옮기되 칼럼 같은 유형 소제목과 제외 소제목은 직접 일치 기사만 옮긴다", () => {
  const items = parsePreviousReport([
    "* [\"각자의 모습으로, 같은 길\"… 한동대 제18회 '사랑의 마라톤', 장애인·재학생 600명 함께 걸었다](https://www.handong.edu/m)",
    "* [[구자문칼럼]한국건설사와 중동건설사업](http://www.ynenews.kr/news/articleView.html?idxno=83569)",
    "* [2026 신임법관 배출(최근 5년, 출신 학부 한동대 5명)](http://www.veritas-a.com/news/articleView.html?idxno=630595)"
  ].join("\n"));
  const rows = [
    row(1, "\"각자의 모습으로, 같은 길\"… 한동대 제18회 '사랑의 마라톤', 장애인/재학생 600명 함께 걸었다", "2026-10-12"),
    row(2, "“각자의 모습으로, 같은 길을”", "2026-10-11"),
    row(3, "한동대 사랑의 마라톤 후기 영상 공개", "2026-10-20"),
    row(4, "[구자문칼럼]한국건설사와 중동건설사업", "2026-10-05", "http://www.ynenews.kr/news/articleView.html?idxno=83569"),
    row(5, "[구자문칼럼]노아의 방주 재현 방안", "2026-09-27"),
    row(6, "2026 신임법관 배출 로스쿨 서울대 24명 '최다'", "2026-10-06", "http://www.veritas-a.com/news/articleView.html?idxno=630595"),
    row(7, "신입생 충원율 97.7%", "2026-10-08")
  ];
  const decisions = [
    { id: "1", decision: "분류", group: "사랑의 마라톤" },
    { id: "2", decision: "분류", group: "사랑의 마라톤" },
    { id: "3", decision: "분류", group: "사랑의 마라톤" },
    { id: "4", decision: "분류", group: "한동대 칼럼" },
    { id: "5", decision: "분류", group: "한동대 칼럼" },
    { id: "6", decision: "제외", group: "대학 입시·학사 통계" },
    { id: "7", decision: "제외", group: "대학 입시·학사 통계" }
  ];
  const result = applyPreviousReport(rows, decisions, items);
  const byId = new Map(result.decisions.map(item => [item.id, item]));
  assert.equal(byId.get("1").decision, "기보고");
  assert.equal(byId.get("2").decision, "기보고", "제목을 다시 쓴 같은 사건 기사");
  assert.equal(byId.get("3").decision, "분류", "8일 뒤 후속 기사는 남김");
  assert.equal(byId.get("4").decision, "기보고");
  assert.equal(byId.get("5").decision, "분류", "보고하지 않은 다른 칼럼은 남김");
  assert.equal(byId.get("6").decision, "기보고");
  assert.equal(byId.get("7").decision, "제외");
  assert.equal(byId.get("2").previousDecision, "분류");
  assert.equal(byId.get("2").previousReportIndex, 0);
});

test("연도와 '개최'만 겹치는 다른 행사는 기보고 사건으로 잇지 않는다", () => {
  // 2026-12-07 주: 'IK인증 수여식' 보고 항목이 'ESG 컨설팅 수료식' 반복 보도 묶음 전체를 기보고로 끌어갔다.
  const items = parsePreviousReport("* [한동대학교 포항시 급식관리지원센터, 2026년 우수 급식소 인증 수여식 개최](https://www.handong.edu/news?id=1) - [지역방송](https://news.example.com/view?idx=8207)");
  const rows = [
    row(1, "한동대학교 포항시 급식관리지원센터, 2026년 우수 급식소 인증 수여식 개최", "2026-11-30", "https://news.example.com/view?idx=8207"),
    row(2, "포항시, 2026년 외식 경영 컨설팅 수료식 개최", "2026-12-03"),
    row(3, "포항시, 외식업소 경영 컨설팅 지원…미식도시 역량 강화", "2026-12-03"),
    row(4, "한동대·포항시, '2026 외식 경영 컨설팅' 수료식… 현장 리더 키운다", "2026-12-03")
  ];
  const decisions = [
    { id: "1", decision: "분류", group: "급식소 인증" },
    ...["2", "3", "4"].map(id => ({ id, decision: "분류", group: "외식 경영 컨설팅 수료식" }))
  ];
  const byId = new Map(applyPreviousReport(rows, decisions, items).decisions.map(item => [item.id, item]));
  assert.equal(byId.get("1").decision, "기보고");
  for (const id of ["2", "3", "4"]) assert.equal(byId.get(id).decision, "분류", `기사 ${id}는 다른 행사`);
});

test("'[제목](공식 뉴스) - [매체](기사)' 줄은 한 항목으로 읽고 두 링크로 모두 맞춘다", () => {
  const items = parsePreviousReport([
    "* [한동대, 글로벌 프로젝트 관리 포럼 개최… 에너지 인프라 인재 양성](https://www.handong.edu/news?id=52714) - [베리타스알파](http://www.veritas-a.com/news/articleView.html?idxno=639359)",
    "* [한동대 지역혁신 교과목 수강생들, 관광공사 대상 수상](https://www.handong.edu/news?id=52715)  - [대경일보](http://www.dkilbo.com/news/articleView.html?idxno=562370)"
  ].join("\n"));
  assert.equal(items.length, 2);
  assert.equal(items[0].media, "베리타스알파");
  assert.equal(items[1].media, "대경일보");
  const rows = [row(1, "한동대 프로젝트 관리 포럼, 에너지 인재 키운다", "2026-11-27", "https://veritas-a.com/news/articleView.html?idxno=639359")];
  const matched = matchPreviousReport(rows, items);
  assert.equal(matched.get("1")?.item.title, items[0].title);
  const [decision] = applyPreviousReport(rows, [{ id: "1", decision: "분류", group: "포럼" }], items).decisions;
  assert.equal(decision.group, items[0].title, "소제목은 매체 이름이 아니라 보고 제목");
});

test("목록이 비어 있으면 판정을 바꾸지 않는다", () => {
  const decisions = [{ id: "1", decision: "분류", group: "A" }];
  assert.equal(applyPreviousReport([row(1, "제목입니다 제목입니다", "2026-10-01")], decisions, parsePreviousReport("")).decisions, decisions);
});

test("실제 10-12 주간 파일에서 지난 보고 목록 기사를 찾는다", { skip: NO_FIXTURES }, async () => {
  const data = await readArticles(path.resolve(testDir, "../fixtures/검색기사_2026-10-12.xlsx"));
  const items = parsePreviousReport(await fs.readFile(path.resolve(testDir, "../fixtures/보고목록_2026-10-12.md"), "utf8"));
  assert.equal(items.length, 33);
  const matches = matchPreviousReport(data.articles, items);
  assert.ok(matches.size >= 100, `직접 일치 ${matches.size}건`);
  for (const id of ["26", "62", "79", "97", "112", "247", "289", "671"]) assert.ok(matches.has(id), `${id}번 기사는 목록에 있음`);
  for (const id of ["24", "45", "65", "90", "629", "669"]) assert.equal(matches.has(id), false, `${id}번 기사는 목록에 없음`);
});

test("업로드 본문 앞의 지난 보고 목록을 Excel과 분리한다", () => {
  const report = Buffer.from("* [제목](https://a.example)", "utf8");
  const workbook = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  const split = splitPreviousReport(Buffer.concat([report, workbook]), String(report.length));
  assert.equal(split.previousReport, "* [제목](https://a.example)");
  assert.deepEqual([...split.workbook], [...workbook]);
  assert.deepEqual([...splitPreviousReport(workbook, undefined).workbook], [...workbook]);
  assert.throws(() => splitPreviousReport(workbook, "99"));
});

test("동문 기사는 '한동 동문 소식'으로 묶이고 본문 근거가 있으면 제목 우선 원칙에서 유지된다", () => {
  assert.equal(preferredGroupForArticle({ title: "성인 웹툰 CEO의 변신" }, "분류", { handongRole: "동문" }), "한동 동문 소식");
  assert.deepEqual(lockAlumniGroup([{ id: "1", decision: "분류", group: "웹툰 CEO", handongRole: "동문" }])[0].group, "한동 동문 소식");
  const kept = enforceTitleFirstInclusion(
    { id: "1", decision: "분류", handongRole: "동문", bodyOverride: true, contentType: "일반기사", handongAuthorRole: "없음", reason: "중심 인물이 한동대 졸업생" },
    { row: row(1, "성인 웹툰 CEO의 변신 \"이번엔 어린이 콘텐츠로 승부\"", "2026-10-09"), context: {}, previous: { decision: "제외", handongRole: "단순언급" } }
  );
  assert.equal(kept.decision, "분류");
});

test("기보고 시트는 목록 순서로, 분류 시트는 공식 목록·발행일 순서 뒤에 칼럼·동문 소식을 둔다", { skip: NO_FIXTURES }, async () => {
  const data = await readArticles(path.resolve(testDir, "../fixtures/검색기사_2026-10-12.xlsx"));
  const pick = ids => ids.map(id => data.articles.find(item => String(item[0]) === String(id)));
  const articles = pick([1, 3, 45, 62, 112, 24, 90]);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "handong-news-previous-sheet-"));
  const outputPath = path.join(tempDir, "result.xlsx");
  try {
    await writeResult({
      ...data,
      articles,
      decisions: [
        { id: "1", decision: "기보고", group: "B 보고", previousReportIndex: 5 },
        { id: "3", decision: "기보고", group: "A 보고", previousReportIndex: 1 },
        { id: "62", decision: "분류", group: "한동대 칼럼" },
        { id: "112", decision: "분류", group: "한동 동문 소식" },
        { id: "24", decision: "분류", group: "뽱 페스티벌" },
        { id: "45", decision: "분류", group: "척추 AI", officialPublishedAt: "2026-09-29", officialId: "52400" },
        { id: "90", decision: "분류", group: "레드캡투어" }
      ],
      outputPath
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(outputPath);
    assert.deepEqual(workbook.worksheets.map(sheet => sheet.name).slice(0, 4), ["분류", "기보고", "제외", "기사 목록"]);
    const headings = sheet => {
      const names = [];
      sheet.eachRow(item => { if (item.getCell(1).value == null && item.getCell(3).value) names.push(item.getCell(3).value); });
      return names;
    };
    assert.deepEqual(headings(workbook.getWorksheet("기보고")), ["A 보고", "B 보고"]);
    // 공식 목록 사건 → 발행일 순(레드캡투어 09-28, 뽱 09-30) → 칼럼 → 동문
    assert.deepEqual(headings(workbook.getWorksheet("분류")), ["척추 AI", "레드캡투어", "뽱 페스티벌", "한동대 칼럼", "한동 동문 소식"]);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test("09-14 원본과 그 주 보고 목록: 영상 링크를 뺀 모든 항목이 원본 기사와 맞물린다", { skip: NO_FIXTURES }, async () => {
  const data = await readArticles(path.resolve(testDir, "../fixtures/검색기사_2026-09-14.xlsx"));
  const items = parsePreviousReport(await fs.readFile(path.resolve(testDir, "../fixtures/보고목록_2026-09-14.md"), "utf8"));
  assert.equal(items.length, 15);
  const matched = new Set([...matchPreviousReport(data.articles, items).values()].map(match => match.item.index));
  const missing = items.filter(item => !matched.has(item.index)).map(item => item.url);
  assert.deepEqual(missing, ["https://youtu.be/J5Vd023EFXY?si=vR8UGZT9D-zS16v0"]);
  // 동문 예시: 제목·부제목에 한동대가 없어 본문 확인으로만 찾을 수 있는 기사
  const alumni = data.articles.filter(row => ["29", "178"].includes(String(row[0])));
  assert.ok(alumni.every(row => !/한\s*동/.test(`${row[2]} ${row[10] ?? ""}`)));
});

test("09-14 보고 목록을 다음 주 09-21 원본에 적용한다", { skip: NO_FIXTURES }, async () => {
  const data = await readArticles(path.resolve(testDir, "../fixtures/검색기사_2026-09-21.xlsx"));
  const items = parsePreviousReport(await fs.readFile(path.resolve(testDir, "../fixtures/보고목록_2026-09-14.md"), "utf8"));
  const matches = matchPreviousReport(data.articles, items);
  assert.deepEqual([...matches.keys()].map(Number).sort((a, b) => a - b),
    [96, 213, 227, 352, 353, 354, 355, 356, 364, 378, 384, 385, 386, 390, 393, 395, 411, 412]);
  // 지난 목록과 일치한 기사는 모두 지난주(09-13·14) 송고분이다. 이번 주 새 기사는 남는다.
  for (const id of matches.keys()) {
    const row = data.articles.find(item => String(item[0]) === id);
    assert.match(String(row[4]), /^2026-09-1[34]/, `${id}번 기사 날짜`);
  }
  // 제목을 많이 바꾼 수시 경쟁률 기사는 1단계에서 빠진다. 같은 소제목 안에서도 사건 근거가 있는 기사만 옮긴다.
  // 395번은 보고 항목과 고유명사가 같고 같은 주에 나와 고유명사 연결 단계에서 바로 찾는다.
  for (const id of ["379", "380"]) assert.equal(matches.has(id), false);
  const decisions = data.articles.map(row => ({
    id: String(row[0]),
    decision: "분류",
    group: ["352", "353", "354", "355", "356", "378", "390", "379", "380", "395"].includes(String(row[0])) ? "2027학년도 수시 경쟁률" : `기사 ${row[0]}`
  }));
  const result = applyPreviousReport(data.articles, decisions, items);
  const byId = new Map(result.decisions.map(item => [item.id, item]));
  for (const id of ["379", "395"]) assert.equal(byId.get(id).decision, "기보고");
  // 모집률 하락을 별도로 해석한 기사는 같은 AI 소제목만으로 기보고로 옮기지 않는다.
  assert.equal(byId.get("380").decision, "분류");
  // 지난주 파일에 있었지만 보고하지 않은 RISE 세미나는 새로 분류할 대상으로 남는다.
  assert.equal(byId.get("362").decision, "분류");
});

test("같은 센터의 날짜가 가까운 서로 다른 특강은 기보고 사건으로 연결하지 않는다", () => {
  const title="한동대 대학일자리플러스센터, ‘AX Lead’ 직무 특강 개최";
  const rows=[row(1,title,"2026-10-12"),row(2,"한동대 대학일자리플러스센터, ‘커리어 관리’ 직무 특강 개최","2026-10-13")];
  const result=matchPreviousReport(rows,parsePreviousReport(title));
  assert.equal(result.has('1'),true);
  assert.equal(result.has('2'),false);
});

test("같은 기관 이름만 겹치는 다른 행사는 지난 보고 항목과 잇지 않는다", () => {
  const items = parsePreviousReport("* [포항시1어린이·사회복지급식관리지원센터, 대한노인회 포항시지회와 업무협약](https://example.com/mou) - 경북도민");
  const rows = [
    ["1", "온라인", "실제 주방을 온라인 교육장으로… 포항시1어린이·사회복지급식관리지원센터, 식약처 업무혁신 공모전 장려상", "대경일보", "2026-11-17 10:00", null, "한동대", null, "사회", null, "", "https://example.com/award"],
    ["2", "온라인", "포항시1어린이·사회복지급식관리지원센터, 대한노인회 포항시지회와 손잡고 어르신 급식 지원", "경북일보", "2026-11-17 10:00", null, "한동대", null, "사회", null, "", "https://example.com/mou2"]
  ];
  const matches = matchPreviousReport(rows, items);
  assert.equal(matches.has("1"), false);
  assert.equal(matches.get("2")?.item.index, 0);
});

test("연도와 'AI'만 겹치는 다른 행사는 같은 사건으로 이어 붙이지 않는다", () => {
  const items = parsePreviousReport("* [\"AI로 시대를 읽다\"… 한동대, 2026 경북도민행복대학서 시니어 도민과 'AI와 문화예술' 2차 특강](https://example.com/senior) - 대학IN");
  const rows = [
    ["1", "온라인", "구글·SAP·LG AI연구원 한자리에… 한동대 '2026 글로컬 포럼', 피지컬 AI 시대 기업가정신 조망", "골든타임즈", "2026-11-26 10:00", null, "한동대", null, "사회", null, "", "https://example.com/forum1"],
    ["2", "온라인", "한동대, '2026 글로컬 포럼' 개최… 피지컬 AI 시대 글로벌 기업가정신 논의", "글로컬타임스", "2026-11-27 10:00", null, "한동대", null, "사회", null, "", "https://example.com/forum2"]
  ];
  const decisions = rows.map(row => ({ id: row[0], decision: "분류", group: "2026 글로컬 포럼" }));
  const result = applyPreviousReport(rows, decisions, items);
  assert.deepEqual(result.decisions.map(item => item.decision), ["분류", "분류"]);
});

test("보고 항목과 이어진 기사와 다른 공식 뉴스에 연결된 기사는 같은 소제목이어도 기보고로 옮기지 않는다", () => {
  const items = parsePreviousReport("* [실제 주방을 온라인 교육장으로… 포항시1어린이/사회복지급식관리지원센터, 식약처 업무혁신 공모전 장려상](https://example.com/award) - 베리타스알파");
  const rows = [
    ["1", "온라인", "실제 주방을 온라인 교육장으로… 포항시1어린이/사회복지급식관리지원센터, 식약처 업무혁신 공모전 장려상", "베리타스알파", "2026-11-23 10:00", null, "한동대", null, "사회", null, "", "https://example.com/award"],
    ["2", "온라인", "포항시Ⅰ어린이·사회복지급식관리지원센터, 제2기 전문지역센터제 '힘찬 1인 1회 적정배식사업' 성과 발표 및 공로상", "골든타임즈", "2026-11-24 10:00", null, "한동대", null, "사회", null, "", "https://example.com/meal"]
  ];
  const decisions = [
    { id: "1", decision: "분류", group: "급식센터 소식", officialId: "52694" },
    { id: "2", decision: "분류", group: "급식센터 소식", officialId: "52709" }
  ];
  const result = applyPreviousReport(rows, decisions, items);
  assert.equal(result.decisions.find(item => item.id === "1").decision, "기보고");
  assert.equal(result.decisions.find(item => item.id === "2").decision, "분류");
});

test("부제목에만 있는 드문 행사 이름 하나로도 지난 보고 사건과 잇는다", () => {
  const items = parsePreviousReport([
    "* [한동대 '2026 별빛캠프', 휴가 내고 달려온 선배들과 찾은 '나만의 전공'](https://example.com/official/1) - [중도일보](https://example.com/news/1)",
    "* [한동대, 바다숲 해양 정화 활동 마무리](https://example.com/official/2) - [경북매일](https://example.com/news/2)"
  ].join("\n"));
  const rows = [
    ["1", "온라인", "한동대, 졸업 동문 멘토와 신입생 전공·진로 설계", "경북도민일보", "2026-12-06", null, "한동대", null, null, null, "1박 2일간 별빛캠프 개최 멘토 1·학생 4명 한 조", "https://example.com/a/1"],
    ["2", "온라인", "포항 청소년 진로 박람회 열려", "지역신문", "2026-12-06", null, "한동대", null, null, null, "캠프 형식으로 진행", "https://example.com/a/2"]
  ];
  const matches = matchPreviousReport(rows, items);
  assert.equal(matches.get("1")?.item.index, 0);
  assert.equal(matches.has("2"), false);
});

test("드문 단어 하나가 여러 보고 항목에 함께 나오면 그 단어만으로는 잇지 않는다", () => {
  const items = parsePreviousReport([
    "* [한동대 별빛캠프 1기 수료식 개최](https://example.com/official/1) - [중도일보](https://example.com/news/1)",
    "* [한동대 별빛캠프 2기 모집 시작](https://example.com/official/2) - [경북매일](https://example.com/news/2)"
  ].join("\n"));
  const rows = [["1", "온라인", "한동대, 신입생 진로 설계 행사", "경북도민일보", "2026-12-06", null, "한동대", null, null, null, "별빛캠프 개최", "https://example.com/a/1"]];
  assert.equal(matchPreviousReport(rows, items).has("1"), false);
});
