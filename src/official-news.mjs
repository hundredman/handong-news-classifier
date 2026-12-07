import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eventSpecificTitle, sameTitleEvent, titleSimilarity } from "./classifier.mjs";
import { MIN_SHARED_NAME_TOKENS, nameTokens, rareTokenCounter, sharedNameTokens } from "./name-tokens.mjs";

export const HANDONG_NEWS_URL = "https://www.handong.edu/kor/square/inform/news/";

let cacheEntry;

// 분류 작업은 매번 새 워커에서 실행되므로 메모리 캐시만으로는 공식 뉴스 요청을 줄일 수 없다.
// 같은 서버의 다음 작업이 재사용할 수 있도록 임시 폴더에 결과를 함께 저장한다.
function cacheFilePath() {
  return process.env.HANDONG_NEWS_CACHE_FILE || path.join(os.tmpdir(), "handong-news-official-index.json");
}

async function readCacheFile(pageCount, now) {
  try {
    const saved = JSON.parse(await fs.readFile(cacheFilePath(), "utf8"));
    if (saved?.pageCount !== pageCount || !(saved.expiresAt > now) || !Array.isArray(saved.value?.items) || !saved.value.items.length) return null;
    return saved.value;
  } catch {
    return null;
  }
}

async function writeCacheFile(pageCount, expiresAt, value) {
  const filePath = cacheFilePath();
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temporaryPath, JSON.stringify({ pageCount, expiresAt, value }));
    await fs.rename(temporaryPath, filePath);
  } catch {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
  }
}

function decodeHtml(value) {
  const named = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    hellip: "…", middot: "·", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’"
  };
  return String(value ?? "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, key) => {
      if (key.startsWith("#x") || key.startsWith("#X")) return String.fromCodePoint(Number.parseInt(key.slice(2), 16));
      if (key.startsWith("#")) return String.fromCodePoint(Number.parseInt(key.slice(1), 10));
      return named[key.toLowerCase()] ?? entity;
    })
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseOfficialNewsPage(html) {
  const items = [];
  for (const match of String(html ?? "").matchAll(/<tr\b[^>]*class=["'][^"']*\btd\b[^"']*["'][^>]*>([\s\S]*?)<\/tr>/gi)) {
    const row = match[1];
    const title = decodeHtml(row.match(/<td\b[^>]*class=["'][^"']*\btitle\b[^"']*["'][^>]*>[\s\S]*?<a\b[^>]*>([\s\S]*?)<\/a>/i)?.[1]);
    const date = decodeHtml(row.match(/<td\b[^>]*class=["'][^"']*\brow4\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i)?.[1]);
    const id = row.match(/[?&]id=(\d+)/i)?.[1];
    if (!title || !id) continue;
    items.push({
      id,
      title,
      publishedAt: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "",
      url: new URL(`?mode=view&id=${id}&group=0`, HANDONG_NEWS_URL).toString()
    });
  }
  return items;
}

async function fetchPage(page, fetchImpl, timeoutMs) {
  const options = {
    headers: { "user-agent": "handong-news-classifier/0.1" },
    signal: AbortSignal.timeout(timeoutMs)
  };
  if (page > 1) {
    options.method = "POST";
    options.headers["content-type"] = "application/x-www-form-urlencoded;charset=UTF-8";
    options.body = new URLSearchParams({ group: "0", "paging.page": String(page), "paging.size": "10" });
  }
  const response = await fetchImpl(`${HANDONG_NEWS_URL}?mode=list`, options);
  if (!response.ok) throw new Error(`한동대 뉴스 목록 ${page}페이지 HTTP ${response.status}`);
  return parseOfficialNewsPage(await response.text());
}

export function clearOfficialNewsMemoryCache() {
  cacheEntry = undefined;
}

export async function fetchOfficialNewsIndex({
  fetchImpl = globalThis.fetch,
  pages = Number(process.env.HANDONG_NEWS_PAGES ?? "8"),
  timeoutMs = Number(process.env.HANDONG_NEWS_TIMEOUT_MS ?? "10000"),
  cacheTtlMs = Number(process.env.HANDONG_NEWS_CACHE_MS ?? String(6 * 60 * 60 * 1000)),
  useCache = fetchImpl === globalThis.fetch
} = {}) {
  const pageCount = Math.min(30, Math.max(1, Number.isFinite(pages) ? Math.floor(pages) : 8));
  const now = Date.now();
  if (useCache && cacheEntry?.expiresAt > now && cacheEntry.pageCount === pageCount) return cacheEntry.promise;
  const expiresAt = now + Math.max(60_000, cacheTtlMs);
  const promise = (async () => {
    if (useCache) {
      const cached = await readCacheFile(pageCount, now);
      if (cached) return cached;
    }
    const results = await Promise.allSettled(Array.from({ length: pageCount }, (_, index) => fetchPage(index + 1, fetchImpl, timeoutMs)));
    const items = results.flatMap(result => result.status === "fulfilled" ? result.value : []);
    if (!items.length) throw new Error("한동대 공식 뉴스 목록을 불러오지 못했습니다.");
    const unique = [...new Map(items.map(item => [item.id, item])).values()];
    const value = {
      items: unique,
      fetchedPages: results.filter(result => result.status === "fulfilled").length,
      failedPages: results.filter(result => result.status === "rejected").length,
      sourceUrl: HANDONG_NEWS_URL
    };
    // 일부 페이지가 실패한 결과는 다음 작업에서 다시 받아오도록 파일에 저장하지 않는다.
    if (useCache && value.failedPages === 0) await writeCacheFile(pageCount, expiresAt, value);
    return value;
  })();
  if (useCache) cacheEntry = { expiresAt, pageCount, promise };
  try {
    const value = await promise;
    if (useCache && value.failedPages > 0 && cacheEntry?.promise === promise) cacheEntry = undefined;
    return value;
  } catch (error) {
    if (useCache && cacheEntry?.promise === promise) cacheEntry = undefined;
    throw error;
  }
}

const YEAR_TOKEN = /^(?:19|20)\d{2}(?:년도?|학년도)?$/u;

function strictTitle(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase().replace(/[^0-9a-z가-힣]/gi, "");
}

function titleTokens(value) {
  const generic = new Set(["관련", "지역", "대상", "지원", "운영", "진행", "개최", "성료", "사업", "교육", "프로그램", "한동대", "한동대학교"]);
  return new Set((String(value ?? "").normalize("NFKC").toLowerCase().match(/[0-9a-z가-힣]{2,}/gi) ?? []).filter(token => !generic.has(token)));
}

export function sharedDistinctiveToken(left, right) {
  const leftTokens = titleTokens(left);
  // 회차·기수(제6회, 2차)처럼 숫자가 붙은 말은 사건을 가리키지만, 연도(2026, 2026년, 2026학년도)만으로는 같은 사건이 아니다.
  return [...titleTokens(right)].some(token => leftTokens.has(token) && !YEAR_TOKEN.test(token) && (token.length >= 5 || /\d/.test(token)));
}

// '미래세대', '시대', '확대'처럼 '대'로 끝나는 일반어는 대학 이름이 아니다.
const NON_UNIVERSITY_DAE = /(?:세|시|확|반|기|최|증|극|거|막|절|상|현|근|무|부|군|지)$/u;

export function universityNames(value) {
  const names = new Set();
  for (const match of String(value ?? "").normalize("NFKC").matchAll(/([가-힣]{2,12})(대학교|대학|대)(?=\s|[,·:;)'’‘“”"\-…]|$|(?:와|과|의|에|은|는|을|를|이|가|도|로|서)(?![가-힣])|(?:와의|에서|과의|와도|로부터)(?![가-힣]))/gu)) {
    if (match[2] === "대" && NON_UNIVERSITY_DAE.test(match[1])) continue;
    // '국립한밭대'와 '한밭대'처럼 '국립' 접두어만 다른 표기는 같은 대학이다.
    const name = match[1].replace(/^국립(?=[가-힣]{2,})/u, "");
    if (!/^한동/.test(name)) names.add(name);
  }
  return names;
}

export function conflictingUniversity(inputTitle, officialTitle) {
  const officialNames = universityNames(officialTitle);
  return [...universityNames(inputTitle)].some(name => !officialNames.has(name));
}

function parsedDate(value) {
  const match = String(value ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

function dateCompatible(articleDate, officialDate) {
  const left = parsedDate(articleDate);
  const right = parsedDate(officialDate);
  return left == null || right == null || Math.abs(left - right) <= 45 * 24 * 60 * 60 * 1000;
}

export function officialTitleMatch(inputTitle, officialTitle, minimumSimilarity = 0.52) {
  if (!inputTitle || !officialTitle) return false;
  if (strictTitle(inputTitle) === strictTitle(officialTitle)) return true;
  if (conflictingUniversity(inputTitle, officialTitle)) return false;
  const left = eventSpecificTitle(inputTitle);
  const right = eventSpecificTitle(officialTitle);
  const similarity = titleSimilarity(left, right);
  if (similarity >= 0.72) return true;
  return similarity >= minimumSimilarity && sameTitleEvent(left, right) && sharedDistinctiveToken(left, right);
}

export function officialEvidenceForArticles(rows, officialItems) {
  const evidence = new Map();
  for (const row of rows) {
    const title = String(row?.[2] ?? "");
    const matches = officialItems
      .filter(item => dateCompatible(row?.[4], item.publishedAt) && officialTitleMatch(title, item.title))
      .map(item => ({ item, similarity: titleSimilarity(title, item.title) }))
      .sort((left, right) => right.similarity - left.similarity);
    if (matches[0]) evidence.set(String(row[0]), matches[0].item);
  }

  const direct = rows.filter(row => evidence.has(String(row[0])));
  for (const row of rows) {
    const id = String(row[0]);
    if (evidence.has(id)) continue;
    const title = String(row?.[2] ?? "");
    const related = direct
      .map(peer => ({
        peer,
        item: evidence.get(String(peer[0])),
        similarity: titleSimilarity(title, peer?.[2])
      }))
      .filter(candidate => dateCompatible(row?.[4], candidate.item?.publishedAt) && !conflictingUniversity(title, candidate.item?.title) &&
        candidate.similarity >= 0.5 && officialTitleMatch(title, candidate.peer?.[2], 0.5))
      .sort((left, right) => right.similarity - left.similarity)[0];
    if (related) evidence.set(id, related.item);
  }

  // 제목을 새로 쓴 기사도 공식 제목과 고유명사(행사·기관·사업명)를 두 개 이상 공유하고 날짜가 가까우면 같은 사건으로 본다.
  // 여러 공식 기사와 똑같이 겹치면 어느 사건인지 알 수 없으므로 연결하지 않는다.
  const tokenSets = rows.map(row => nameTokens(`${row?.[2] ?? ""} ${row?.[10] ?? ""}`));
  const rare = rareTokenCounter(tokenSets);
  const officialTokens = new Map(officialItems.map(item => [item, nameTokens(item.title)]));
  rows.forEach((row, index) => {
    const id = String(row[0]);
    if (evidence.has(id) || !tokenSets[index].size) return;
    const title = String(row?.[2] ?? "");
    const candidates = officialItems
      .filter(item => nearOfficialDate(row?.[4], item.publishedAt) && !conflictingUniversity(title, item.title))
      .map(item => ({ item, shared: sharedNameTokens(tokenSets[index], officialTokens.get(item), rare) }))
      .filter(candidate => candidate.shared.length >= MIN_SHARED_NAME_TOKENS)
      .sort((left, right) => right.shared.length - left.shared.length);
    if (candidates[0] && (!candidates[1] || candidates[0].shared.length > candidates[1].shared.length)) evidence.set(id, candidates[0].item);
  });
  return evidence;
}

function nearOfficialDate(articleDate, officialDate) {
  const left = parsedDate(articleDate);
  const right = parsedDate(officialDate);
  return left == null || right == null || Math.abs(left - right) <= 7 * 24 * 60 * 60 * 1000;
}

export function applyOfficialNewsEvidence(decisions, evidenceById) {
  return decisions.map(item => {
    const evidence = evidenceById.get(String(item.id));
    if (!evidence) return item;
    return {
      ...item,
      decision: "분류",
      confidence: 1,
      handongRole: "핵심주체",
      needsBody: false,
      officialSource: true,
      officialTitle: evidence.title,
      officialPublishedAt: evidence.publishedAt,
      officialId: evidence.id,
      officialUrl: evidence.url,
      reason: `한동대학교 공식 뉴스 목록의 '${evidence.title}' 기사와 동일 사건으로 확인됨`
    };
  });
}
