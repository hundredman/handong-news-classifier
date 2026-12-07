import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  applyOfficialNewsEvidence,
  clearOfficialNewsMemoryCache,
  fetchOfficialNewsIndex,
  officialEvidenceForArticles,
  officialTitleMatch,
  parseOfficialNewsPage
} from "../src/official-news.mjs";

const pageHtml = `
<table class="list">
  <tr class="td">
    <td class="gong">2581</td>
    <td class="title al"><a href="javascript:onView('?mode=view&id=52187&group=0')">㈜포항연합기술지주 보육기업 '필드아이', '2026 G-Star Pitchday' 3차 예선 최우수상</a></td>
    <td class="dn3 row4">2026-08-05</td>
  </tr>
  <tr class="td">
    <td class="gong">2580</td>
    <td class="title al"><a href="javascript:onView('?mode=view&id=52185&group=0')">한동대 김준 석좌교수, 한국인 최초 유럽생화학연맹학술원 회원 위촉&hellip;</a></td>
    <td class="dn3 row4">2026-08-05</td>
  </tr>
</table>`;

test("한동대 공식 뉴스 HTML에서 제목·등록일·링크를 읽는다", () => {
  const items = parseOfficialNewsPage(pageHtml);
  assert.equal(items.length, 2);
  assert.equal(items[0].id, "52187");
  assert.equal(items[0].publishedAt, "2026-08-05");
  assert.match(items[0].url, /mode=view&id=52187&group=0/);
  assert.match(items[1].title, /회원 위촉…$/);
});

test("공식 목록 여러 페이지 중 성공한 페이지를 합치고 중복을 제거한다", async () => {
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url, method: options.method ?? "GET", body: String(options.body ?? "") });
    if (requests.length === 2) return { ok: false, status: 503, text: async () => "" };
    return { ok: true, status: 200, text: async () => pageHtml };
  };
  const result = await fetchOfficialNewsIndex({ fetchImpl, pages: 3, timeoutMs: 1000, useCache: false });
  assert.equal(result.items.length, 2);
  assert.equal(result.fetchedPages, 2);
  assert.equal(result.failedPages, 1);
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[1].method, "POST");
  assert.match(requests[1].body, /paging.page=2/);
});

test("공식 제목과 동일 사건인 기사는 AI 제외 판단보다 우선해 분류한다", () => {
  const officialItems = [
    { id: "52187", title: "㈜포항연합기술지주 보육기업 '필드아이', '2026 G-Star Pitchday' 3차 예선 최우수상", publishedAt: "2026-08-05", url: "https://www.handong.edu/news/52187" },
    { id: "52192", title: "한동대학교, 대학혁신지원사업 성과평가 A등급 획득", publishedAt: "2026-08-10", url: "https://www.handong.edu/news/52192" }
  ];
  const rows = [
    ["1", null, "㈜포항연합기술지주 보육기업 '필드아이', '2026 G-Star Pitchday' 3차 예선 최우수상", null, "2026-08-05 09:00"],
    ["2", null, "필드아이, 2026 G-Star Pitchday 3차 예선서 최우수상", null, "2026-08-06 09:00"],
    ["3", null, "한밭대, 대학혁신지원사업 성과평가 A등급 획득", null, "2026-08-10 09:00"],
    ["4", null, "포항시 여름철 폭염 대책 추진", null, "2026-08-05 09:00"]
  ];
  const evidence = officialEvidenceForArticles(rows, officialItems);
  assert.deepEqual([...evidence.keys()], ["1", "2"]);
  assert.equal(officialTitleMatch(rows[2][2], officialItems[1].title), false);

  const decisions = rows.map(row => ({ id: row[0], decision: "제외", confidence: 0.95, needsBody: true }));
  const result = applyOfficialNewsEvidence(decisions, evidence);
  assert.equal(result[0].decision, "분류");
  assert.equal(result[0].officialSource, true);
  assert.equal(result[0].officialPublishedAt, "2026-08-05");
  assert.equal(result[1].decision, "분류");
  assert.equal(result[2].decision, "제외");
});

test("공식 뉴스 목록은 워커가 바뀌어도 재사용할 수 있게 파일 캐시에 저장한다", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "handong-official-cache-"));
  const previous = process.env.HANDONG_NEWS_CACHE_FILE;
  process.env.HANDONG_NEWS_CACHE_FILE = path.join(directory, "official.json");
  let requests = 0;
  const fetchImpl = async () => {
    requests++;
    return { ok: true, status: 200, text: async () => pageHtml };
  };
  try {
    clearOfficialNewsMemoryCache();
    const first = await fetchOfficialNewsIndex({ fetchImpl, pages: 2, useCache: true });
    clearOfficialNewsMemoryCache();
    const second = await fetchOfficialNewsIndex({ fetchImpl, pages: 2, useCache: true });
    assert.equal(requests, 2);
    assert.deepEqual(second.items, first.items);
  } finally {
    clearOfficialNewsMemoryCache();
    if (previous === undefined) delete process.env.HANDONG_NEWS_CACHE_FILE;
    else process.env.HANDONG_NEWS_CACHE_FILE = previous;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("일부 실패한 공식 목록은 메모리에 고정하지 않고 다음 실행에서 다시 조회한다", async () => {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'handong-partial-index-'));
  const oldPath=process.env.HANDONG_NEWS_CACHE_FILE;
  process.env.HANDONG_NEWS_CACHE_FILE=path.join(directory,'official.json');
  clearOfficialNewsMemoryCache();
  let requests=0;
  const fetchImpl=async()=>{
    requests++;
    return {ok:requests!==2,status:requests===2?503:200,text:async()=>pageHtml};
  };
  try {
    const first=await fetchOfficialNewsIndex({fetchImpl,pages:2,useCache:true});
    assert.equal(first.failedPages,1);
    const second=await fetchOfficialNewsIndex({fetchImpl,pages:2,useCache:true});
    assert.equal(second.failedPages,0);
    assert.equal(requests,4);
    await fetchOfficialNewsIndex({fetchImpl,pages:2,useCache:true});
    assert.equal(requests,4);
  } finally {
    clearOfficialNewsMemoryCache();
    if(oldPath===undefined)delete process.env.HANDONG_NEWS_CACHE_FILE;else process.env.HANDONG_NEWS_CACHE_FILE=oldPath;
    await fs.rm(directory,{recursive:true,force:true});
  }
});

test("센터 이름이 같아도 다른 강좌를 같은 공식 사건으로 인정하지 않는다", () => {
  const previous="한동대 대학일자리플러스센터, ‘AX Lead’ 직무 특강 개최";
  const fresh="한동대 대학일자리플러스센터, ‘커리어 관리’ 직무 특강 개최";
  assert.equal(officialTitleMatch(fresh,previous),false);
  assert.equal(officialTitleMatch(previous,previous),true);
  const evidence=officialEvidenceForArticles([["1",null,previous,null,"2026-10-12"],["2",null,fresh,null,"2026-10-13"]],[{id:'news',title:previous,publishedAt:'2026-10-12'}]);
  assert.equal(evidence.has('1'),true);
  assert.equal(evidence.has('2'),false);
});

test("표현이 다른 동일 대학 협약은 공식 기사와 연결한다", () => {
  const reference='한동대, 美 존브라운대와 ‘HI Alliance’ MOU 체결';
  const rows=[['1',null,reference,null,'2026-10-19'],['3',null,'한동대, 美 존브라운대와 글로벌 교육협력···‘HI Alliance’ 확대',null,'2026-10-19'],['2',null,"한동대, 미 존브라운대와 ‘글로벌 교육 전인 지능' 협약",null,'2026-10-19']];
  const evidence=officialEvidenceForArticles(rows,[{id:'news',title:reference,publishedAt:'2026-10-19'}]);
  assert.equal(evidence.has('1'),true);
  assert.equal(evidence.has('2'),true);
});
