import { conflictingUniversity, sharedDistinctiveToken } from "./official-news.mjs";
import { eventSpecificTitle, sameTitleEvent, titleSimilarity } from "./classifier.mjs";
import { eventTokens } from "./grouping.mjs";
import { MIN_SHARED_NAME_TOKENS, NO_ANCHOR_WINDOW_MS, isGenericNameToken, nameTokens, rareTokenCounter, sharedNameTokens, tokenMatches } from "./name-tokens.mjs";
export { nameTokens } from "./name-tokens.mjs";

export const PREVIOUS_REPORT_DECISION = "기보고";

// 지난 보고 목록과 같은 송고 기사로 볼 제목 유사도. 매체별 보도자료 사본은 대부분 이 값을 넘는다.
const DIRECT_TITLE_SIMILARITY = 0.72;
// 직접 일치한 기사와 제목 사건이 같은 다른 매체 기사는 이 기간 안에 나온 것만 이미 보고한 것으로 본다.
// 행사 예고 뒤의 결과 보도처럼 며칠 뒤 새로 나온 기사는 새 소식으로 남긴다.
const PEER_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const MIN_TITLE_CHARS = 12;
// 고유명사 하나만으로 지난 보고와 잇는 조건: 4글자 이상, 이번 파일에서 이 정도 기사 수 이하.
const SINGLE_NAME_MIN_CHARS = 4;
const SINGLE_NAME_MAX_ROWS = 6;
// 고유명사처럼 보이지만 여러 사건에 두루 쓰는 말. 둘 이상 겹칠 때는 근거가 되지만 하나만으로는 잇지 않는다.
const GENERIC_SINGLE_TOKENS = new Set(["지역기업", "인공지능", "대구경북", "대경권", "경상북도", "울릉캠퍼스", "영덕캠퍼스", "외국인", "유학생", "신입생", "졸업생", "재학생", "지역사회", "국제개발협력", "페스티벌", "지역재생", "자율전공형"]);
const YEAR_TOKEN = /^(?:19|20)\d{2}(?:년도?|학년도)?$/u;

const LINK_PATTERN = /\[((?:[^\[\]]|\[[^\[\]]*\])+)\]\((https?:\/\/[^\s)]+)\)/g;
const BARE_URL_PATTERN = /https?:\/\/[^\s)<>"']+/;
// 기사 번호 매개변수 이름은 매체마다 다르므로(idxno, number, key …) 모두 남기고, 공유·유입 추적용 매개변수만 버린다.
const TRACKING_QUERY_KEY = /^(?:utm_.*|ref|ref_src|si|fbclid|gclid|igshid|share|sc|from|cmpid|rc|ndsrc|sns|t)$/i;

function meaningfulLength(value) {
  return String(value ?? "").replace(/[^0-9A-Za-z가-힣]/g, "").length;
}

function cleanTitle(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .replace(/^['"‘’“”]+|['"‘’“”]+$/g, "")
    .trim();
}

// 사람이 덧붙인 꼬리 설명, 예: "(문동진 대표, 기계 06)", "(최근 5년, 출신 학부 한동대 5명)".
function withoutTrailingNote(title) {
  const stripped = title.replace(/\s*\([^()]{1,40}\)\s*$/u, "").trim();
  return meaningfulLength(stripped) >= MIN_TITLE_CHARS ? stripped : title;
}

function stripListMarker(line) {
  return line.replace(/^\s*(?:[*\-•·▶▷■□◆◇]+|\d{1,3}[.)])\s*/u, "").trim();
}

export function normalizeArticleUrl(value) {
  try {
    const url = new URL(String(value ?? "").trim());
    const host = url.hostname.toLowerCase().replace(/^(?:www|m|mobile)\./, "");
    const pathname = url.pathname.replace(/\/+$/, "").toLowerCase();
    const query = [...url.searchParams.entries()]
      .filter(([key]) => !TRACKING_QUERY_KEY.test(key))
      .map(([key, entry]) => `${key.toLowerCase()}=${entry}`)
      .sort()
      .join("&");
    return `${host}${pathname}${query ? `?${query}` : ""}`;
  } catch {
    return "";
  }
}

// 사람이 쓰는 주간 보고 목록(마크다운 링크, 링크 없는 제목 줄, 맨 URL 줄)을 항목으로 읽는다.
// 짧은 링크 없는 줄은 '외부 發 한동기사' 같은 구역 제목으로 보고 이어지는 항목에 붙인다.
export function parsePreviousReport(text) {
  const items = [];
  let section = "";
  for (const rawLine of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const links = [...line.matchAll(LINK_PATTERN)];
    if (links.length) {
      let lineItem = null;
      for (const [index, match] of links.entries()) {
        const nextStart = links[index + 1]?.index ?? line.length;
        const tail = line.slice(match.index + match[0].length, nextStart);
        const media = tail.replace(/^\s*[-–—]\s*/, "").trim();
        const title = cleanTitle(match[1]);
        // "[제목](공식 뉴스) - [매체](기사 링크)" 형식: 뒤 링크는 별도 항목이 아니라 앞 항목의 매체와 실제 기사 링크다.
        const previousEnd = index ? links[index - 1].index + links[index - 1][0].length : 0;
        if (lineItem && meaningfulLength(title) < MIN_TITLE_CHARS && /^\s*[-–—]\s*$/u.test(line.slice(previousEnd, match.index))) {
          lineItem.media = title;
          lineItem.urls.push(match[2]);
          continue;
        }
        lineItem = { index: items.length, title, matchTitle: withoutTrailingNote(title), url: match[2], urls: [match[2]], media: meaningfulLength(media) ? media : "", section };
        items.push(lineItem);
      }
      continue;
    }
    const content = stripListMarker(line);
    const bareUrl = content.match(BARE_URL_PATTERN)?.[0];
    if (bareUrl) {
      const title = cleanTitle(content.replace(bareUrl, "").replace(/\s*[-–—]\s*$/, ""));
      items.push({ index: items.length, title, matchTitle: withoutTrailingNote(title), url: bareUrl, media: "", section });
      continue;
    }
    if (meaningfulLength(content) < MIN_TITLE_CHARS) {
      if (meaningfulLength(content)) section = content.replace(/\s+/g, " ");
      continue;
    }
    const mediaMatch = content.match(/^(.*\S)\s+[-–—]\s+([^-–—]{1,20})$/u);
    const title = cleanTitle(mediaMatch ? mediaMatch[1] : content);
    items.push({ index: items.length, title, matchTitle: withoutTrailingNote(title), url: "", media: mediaMatch ? mediaMatch[2].trim() : "", section });
  }
  return items;
}

function publishedTime(row) {
  const match = String(row?.[4] ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

function bestTitleMatch(title, items) {
  let best = null;
  for (const item of items) {
    if (!item.matchTitle || conflictingUniversity(title, item.matchTitle)) continue;
    const similarity = Math.max(titleSimilarity(title, item.matchTitle), titleSimilarity(title, item.title));
    if (similarity >= DIRECT_TITLE_SIMILARITY && eventLinked(title, item.matchTitle) && (!best || similarity > best.similarity)) best = { item, similarity };
  }
  return best;
}


// 입력 기사 중 지난 보고 목록에 이미 실린 기사를 찾는다.
// 1) URL이 같거나 제목이 사실상 같으면 직접 일치, 2) 직접 일치 기사와 같은 사건 제목이고 3일 안에 나온 다른 매체 기사는 같은 보고로 본다.
export function matchPreviousReport(rows, items) {
  const matches = new Map();
  if (!items?.length) return matches;
  const itemByUrl = new Map(items.flatMap(item => (item.urls ?? [item.url]).filter(Boolean).map(url => [normalizeArticleUrl(url), item])).filter(([key]) => key));
  for (const row of rows) {
    const id = String(row[0]);
    const byUrl = itemByUrl.get(normalizeArticleUrl(row[11]));
    if (byUrl) {
      matches.set(id, { item: byUrl, how: "url" });
      continue;
    }
    const byTitle = bestTitleMatch(String(row[2] ?? ""), items);
    if (byTitle) matches.set(id, { item: byTitle.item, how: "title" });
  }
  const direct = rows.filter(row => matches.has(String(row[0])));
  for (const row of rows) {
    const id = String(row[0]);
    if (matches.has(id)) continue;
    const title = String(row[2] ?? "");
    const time = publishedTime(row);
    const peer = direct
      .map(candidate => ({ candidate, similarity: titleSimilarity(title, candidate[2]) }))
      .filter(({ candidate, similarity }) => {
        const peerTime = publishedTime(candidate);
        const withinWindow = time == null || peerTime == null || Math.abs(time - peerTime) <= PEER_WINDOW_MS;
        return withinWindow && similarity >= 0.5 && !conflictingUniversity(title, candidate[2]) &&
          eventLinked(title, candidate[2]);
      })
      .sort((left, right) => right.similarity - left.similarity)[0];
    if (peer) matches.set(id, { item: matches.get(String(peer.candidate[0])).item, how: "event" });
  }
  // 3) 제목 표현이 달라도 보고 항목과 고유명사를 두 개 이상 공유하고, 그 항목의 일치 기사(없으면 이번 파일 시작일)에서
  //    가까운 기간 안에 나온 기사는 같은 보고로 본다. 예: 인명·기관명만 같고 제목을 새로 쓴 매체 기사.
  const tokenRows = rows.map(row => ({ row, tokens: nameTokens(`${row[2] ?? ""} ${row[10] ?? ""}`) }));
  const rare = rareTokenCounter(tokenRows.map(item => item.tokens));
  const times = rows.map(publishedTime).filter(time => time != null);
  const fileStart = times.length ? Math.min(...times) : null;
  const latestDirectByItem = new Map();
  for (const [id, match] of matches) {
    const time = publishedTime(rows.find(row => String(row[0]) === id));
    if (time != null) latestDirectByItem.set(match.item, Math.max(latestDirectByItem.get(match.item) ?? time, time));
  }
  const veryRare = rareTokenCounter(tokenRows.map(item => item.tokens), SINGLE_NAME_MAX_ROWS);
  const itemTokens = items.map(item => ({ item, tokens: nameTokens(item.matchTitle || item.title) }));
  // '[구자문칼럼]'처럼 연재명으로 시작하는 칼럼은 회차마다 다른 글이므로 연재명 하나로 잇지 않는다.
  // 보고 항목 제목에서 따옴표로 묶인 행사 이름('2026 메이저리그') 안의 단어만 쓴다.
  const quotedInItem = (token, item) => [...String(item.matchTitle || item.title).normalize("NFKC").matchAll(/['‘’"“”「『]([^'‘’"“”」』]{2,40})['‘’"“”」』]/gu)]
    .some(match => [...nameTokens(match[1])].some(candidate => tokenMatches(candidate, token)));
  // 한동대가 제목에 나오는 기사만 대상으로 하고, '지역기업'·'인공지능' 같은 일반어나 그것으로 시작하는 단어는 쓰지 않는다.
  const singleNameEvidence = (token, item, row) => /한\s*동\s*(?:대학교|대)/u.test(String(row?.[2] ?? "")) && !GENERIC_SINGLE_TOKENS.has(token) && !isGenericNameToken(token) &&
    !/^\s*\[/u.test(item.matchTitle || item.title) && token.length >= SINGLE_NAME_MIN_CHARS && veryRare(token) && quotedInItem(token, item) &&
    itemTokens.every(other => other.item === item || ![...other.tokens].some(candidate => tokenMatches(candidate, token)));
  for (const { row, tokens } of tokenRows) {
    const id = String(row[0]);
    if (matches.has(id) || !tokens.size) continue;
    const time = publishedTime(row);
    let best = null;
    for (const item of items) {
      const reference = item.matchTitle || item.title;
      if (!reference || conflictingUniversity(String(row[2] ?? ""), reference)) continue;
      const anchorTime = latestDirectByItem.get(item);
      const limit = anchorTime != null ? anchorTime + PEER_WINDOW_MS : fileStart != null ? fileStart + NO_ANCHOR_WINDOW_MS : null;
      if (time != null && limit != null && time > limit) continue;
      const shared = sharedNameTokens(tokens, nameTokens(reference), rare);
      // 행사 이름 하나(예: '메이저리그')가 부제목에만 나오는 기사도 있다. 이 파일에서 거의 안 나오고 한 보고 항목에만 있는
      // 긴 고유명사 하나는 같은 사건의 근거로 본다.
      if (shared.length < MIN_SHARED_NAME_TOKENS && !(shared.length === 1 && singleNameEvidence(shared[0], item, row))) continue;
      // 기관 이름(…센터·사업단 등)만 겹치면 같은 기관의 다른 행사일 수 있다. 기관 이름을 뺀 제목에서도 겹치는 고유명사가 있어야 한다.
      if (!sharedNameTokens(eventNameTokens(`${row[2] ?? ""} ${row[10] ?? ""}`), eventNameTokens(reference), rare).length) continue;
      if (!best || shared.length > best.shared.length) best = { item, shared };
    }
    if (best) matches.set(id, { item: best.item, how: "name" });
  }
  return matches;
}

function eventNameTokens(value) {
  return nameTokens(eventSpecificTitle(value));
}

function sharedEventTokenCount(left, right) {
  const rightTokens = eventTokens(right);
  return [...eventTokens(left)].filter(token => rightTokens.has(token)).length;
}

function groupNameFor(item) {
  const title = item.matchTitle || item.title || item.url;
  return title.length > 60 ? `${title.slice(0, 59).trim()}…` : title;
}

export function previousReportDecisions(matches) {
  return [...matches].map(([id, { item, how }]) => ({
    id,
    decision: PREVIOUS_REPORT_DECISION,
    confidence: 1,
    group: groupNameFor(item),
    previousReportIndex: item.index,
    previousReportSection: item.section,
    reason: how === "url"
      ? "지난 보고 목록의 기사 링크와 같은 기사"
      : how === "title"
        ? `지난 보고 목록의 '${item.title}'과 같은 제목의 기사`
        : how === "group"
          ? `같은 사건으로 묶인 기사 중 지난 보고 목록의 '${item.title}'과 이어지는 기사가 있어 함께 옮김`
          : how === "name"
            ? `지난 보고 목록의 '${item.title}'과 고유명사가 같고 가까운 날짜에 나온 같은 사건 기사`
            : `지난 보고 목록의 '${item.title}'과 같은 사건을 다룬 다른 매체 기사`
  }));
}

function eventLinked(title, reference) {
  if (!title || !reference || conflictingUniversity(title, reference)) return false;
  const exactTitle = value => String(value).normalize("NFKC").toLowerCase().replace(/[^0-9a-z가-힣]/gu, "");
  if (exactTitle(title) === exactTitle(reference)) return true;
  // An institution name alone is not an event (e.g. different lectures by the same center).
  const specific = value => eventSpecificTitle(value).replace(/글로컬\s*대학(?:30)?|hi\s*alliance/giu, " ");
  const left = specific(title);
  const right = specific(reference);
  return titleSimilarity(left, right) >= 0.72 || (sameTitleEvent(left, right) && sharedDistinctiveToken(left, right));
}

// Match an event name within a rewritten headline, including a short headline or subtitle.
// Remove institutions and umbrella programmes first: those identify a publisher, not an event.
function eventPhraseLinked(title, reference) {
  if (!title || !reference || conflictingUniversity(title, reference)) return false;
  const compact = value => eventSpecificTitle(value).normalize("NFKC").toLowerCase()
    .replace(/한\s*동\s*(?:대학교|대)|글로컬\s*대학(?:30)?|hi\s*alliance/giu, " ")
    .replace(/교수|총장|학생|청년|시민|지역|교육|협력|사업|지원|개최|운영|논의|참여|방문|확대|성과|공유|대학/gu, " ");
  // '2026년'처럼 연도만으로 된 말은 어느 행사에나 붙으므로 같은 사건의 근거로 쓰지 않는다.
  const phrases = value => compact(value).split(/[^0-9a-z가-힣]+/u).filter(token => token.length >= 5 && !YEAR_TOKEN.test(token));
  const left = compact(title).replace(/[^0-9a-z가-힣]/gu, "");
  const right = compact(reference).replace(/[^0-9a-z가-힣]/gu, "");
  const quoted = value => [...String(value).matchAll(/‘([^‘’]+)’|“([^“”]+)”|'([^']+)'|"([^"]+)"/gu)]
    .map(match => compact(match.slice(1).find(Boolean)).replace(/[^0-9a-z가-힣]/gu, "")).filter(value => value.length >= 5);
  if (quoted(reference).some(phrase => left.includes(phrase)) || quoted(title).some(phrase => right.includes(phrase))) return true;
  const sharedPhrase = [...Array(Math.max(0, left.length - 6)).keys()]
    .some(index => right.includes(left.slice(index, index + 7)));
  return sharedPhrase || phrases(reference).some(phrase => left.includes(phrase)) || phrases(title).some(phrase => right.includes(phrase));
}

// 1) 지난 보고 목록과 URL·제목이 같은 기사(와 3일 안의 같은 제목 사건 기사)는 판정과 관계없이 옮긴다.
// 2) 같은 분류·미분류 소제목 안에서도 각 기사의 제목·부제목이 보고 항목의 사건과 연결되는지 확인한다.
//    소제목 자체만으로 전파하지 않으며 일치 기사보다 3일 넘게 늦게 나온 후속 보도는 새 소식으로 남긴다.
// 제외 소제목은 넓은 주제 묶음일 수 있으므로 1)에서 직접 일치한 기사만 옮긴다.
// 사건이 아니라 작성자·인물 유형으로 묶는 소제목. 서로 다른 기사가 모여 있으므로 소제목 전체를 옮기지 않는다.
export const TYPE_GROUPS = new Set(["한동대 칼럼", "한동 동문 소식", "한동대 교수 저서", "한동대 교수 저서 출간", "한동대 교수 연구·개발 성과", "한동대 구성원 대외 성과", "한동대 구성원 인터뷰"]);

export function applyPreviousReport(rows, decisions, items, { groupDecisionNames = ["분류", "미분류"] } = {}) {
  if (!items?.length) return { decisions, matched: 0, direct: 0 };
  const direct = matchPreviousReport(rows, items);
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const fileTimes = rows.map(publishedTime).filter(time => time != null);
  const fileStart = fileTimes.length ? Math.min(...fileTimes) : null;
  const anchors = items.map(item => ({ item, titles: [item.matchTitle, item.title].filter(Boolean) }));
  const membersByGroup = new Map();
  for (const item of decisions) {
    if (!groupDecisionNames.includes(item.decision) || TYPE_GROUPS.has(String(item.group ?? "").trim())) continue;
    const key = `${item.decision}\u0000${String(item.group ?? "").trim()}`;
    if (!membersByGroup.has(key)) membersByGroup.set(key, []);
    membersByGroup.get(key).push(item);
  }
  const moved = new Map(direct);
  for (const members of membersByGroup.values()) {
    const directMembers = members.filter(member => direct.has(String(member.id)));
    let anchorItem = null;
    let latest = null;
    if (directMembers.length) {
      const counts = new Map();
      for (const member of directMembers) {
        const match = direct.get(String(member.id));
        counts.set(match.item, (counts.get(match.item) ?? 0) + 1);
        // 기간 기준은 보고 기사와 링크·제목이 같은 기사만 쓴다. 고유명사로 이어 붙인 기사를 기준으로 삼으면 기간이 계속 늘어난다.
        if (!["url", "title"].includes(match.how)) continue;
        const time = publishedTime(rowById.get(String(member.id)));
        if (time != null) latest = Math.max(latest ?? time, time);
      }
      anchorItem = [...counts].sort((left, right) => right[1] - left[1] || left[0].index - right[0].index)[0][0];
      // 링크·제목이 같은 기사가 이번 파일에 없으면 보고 기사는 지난 파일에 있었으므로 이번 파일 시작 무렵까지만 같은 보도로 본다.
      if (latest == null && fileStart != null) latest = fileStart + NO_ANCHOR_WINDOW_MS - PEER_WINDOW_MS;
    } else {
      let best = null;
      for (const member of members) {
        const row = rowById.get(String(member.id));
        const title = String(row?.[2] ?? "");
        for (const anchor of anchors) {
          const linked = anchor.titles.find(reference => eventLinked(title, reference));
          if (!linked) continue;
          const similarity = titleSimilarity(title, linked);
          if (!best || similarity > best.similarity) best = { item: anchor.item, row, similarity };
        }
      }
      if (!best) continue;
      anchorItem = best.item;
      latest = publishedTime(best.row);
    }
    const officialCounts = new Map();
    for (const member of members) if (member.officialId != null) officialCounts.set(String(member.officialId), (officialCounts.get(String(member.officialId)) ?? 0) + 1);
    const topOfficial = [...officialCounts].sort((left, right) => right[1] - left[1])[0];
    const anchoredOfficialId = topOfficial && topOfficial[1] >= 2 && directMembers.some(candidate => direct.get(String(candidate.id)).item === anchorItem)
      ? topOfficial[0] : null;
    // 보고 항목과 직접 이어진 기사가 공식 뉴스에 연결돼 있으면, 다른 공식 뉴스에 연결된 기사는 다른 사건이다.
    const anchorOfficialIds = new Set(directMembers.filter(candidate => direct.get(String(candidate.id)).item === anchorItem)
      .map(candidate => candidate.officialId).filter(value => value != null).map(String));
    for (const member of members) {
      const id = String(member.id);
      if (moved.has(id)) continue;
      if (member.officialId != null && anchorOfficialIds.size && !anchorOfficialIds.has(String(member.officialId))) continue;
      const row = rowById.get(id);
      const time = publishedTime(row);
      if (latest != null && time != null && time > latest + PEER_WINDOW_MS) continue;
      // 공식 뉴스 사건으로 확인된 소제목에 보고 항목과 직접 이어진 기사가 있으면, 같은 공식 사건에 연결된 기사는
      // 제목을 새로 썼더라도 같은 보도다. 공식 연결이 없는 기사는 아래 제목 근거를 따로 확인한다.
      if (member.officialId != null && String(member.officialId) === anchoredOfficialId) {
        moved.set(id, { item: anchorItem, how: "group" });
        continue;
      }
      // 공식 연결이 없어도(예: 공동 주최 대학이 앞에 나온 제목) 같은 소제목의 공식 사건 기사와 제목이 거의 같으면 같은 보도다.
      if (anchoredOfficialId && member.officialId == null && members.some(candidate => String(candidate.officialId) === anchoredOfficialId &&
        (titleSimilarity(String(row?.[2] ?? ""), String(rowById.get(String(candidate.id))?.[2] ?? "")) >= 0.6 ||
          sharedEventTokenCount(String(row?.[2] ?? ""), String(rowById.get(String(candidate.id))?.[2] ?? "")) >= 3))) {
        moved.set(id, { item: anchorItem, how: "group" });
        continue;
      }
      // A generated group may contain unrelated events. It is never evidence by itself.
      const references = [anchorItem.matchTitle, anchorItem.title,
        ...directMembers.filter(candidate => direct.get(String(candidate.id)).item === anchorItem)
          .map(candidate => rowById.get(String(candidate.id))?.[2])].filter(Boolean);
      const text = `${row?.[2] ?? ""} ${row?.[10] ?? ""}`;
      if (!references.some(reference => eventLinked(text, reference) ||
        eventPhraseLinked(text, reference))) continue;
      moved.set(id, { item: anchorItem, how: "group" });
    }
  }
  // 여러 대학 공동 주최 행사는 다른 대학 이름을 앞세운 기사도 같은 사건이다. 공동 주체로 판정됐고 보고 제목과
  // 제목이 거의 같은 기사만 대학 이름 차이를 무시하고 옮긴다.
  for (const item of decisions) {
    const id = String(item.id);
    if (moved.has(id) || item.handongRole !== "공동주체" || !groupDecisionNames.includes(item.decision)) continue;
    const row = rowById.get(id);
    const time = publishedTime(row);
    if (time != null && fileStart != null && time > fileStart + NO_ANCHOR_WINDOW_MS + PEER_WINDOW_MS) continue;
    const title = String(row?.[2] ?? "");
    const best = items
      .map(reportItem => ({ reportItem, similarity: Math.max(...[reportItem.matchTitle, reportItem.title].filter(Boolean).map(reference => titleSimilarity(title, reference))) }))
      .filter(candidate => candidate.similarity >= 0.55)
      .sort((left, right) => right.similarity - left.similarity)[0];
    if (best) moved.set(id, { item: best.reportItem, how: "event" });
  }
  if (!moved.size) return { decisions, matched: 0, direct: 0 };
  const replacement = new Map(previousReportDecisions(moved).map(item => [item.id, item]));
  return {
    decisions: decisions.map(item => replacement.has(String(item.id))
      ? { ...item, ...replacement.get(String(item.id)), previousDecision: item.decision, previousGroup: item.group }
      : item),
    matched: moved.size,
    direct: direct.size
  };
}

// 웹 업로드는 지난 보고 목록을 Excel 앞에 붙여 한 요청으로 보낸다. X-Previous-Report-Bytes가 앞부분 UTF-8 바이트 수다.
export const PREVIOUS_REPORT_MAX_BYTES = 256 * 1024;

export function splitPreviousReport(body, headerValue) {
  const reportBytes = headerValue == null || headerValue === "" ? 0 : Number(headerValue);
  if (!Number.isInteger(reportBytes) || reportBytes < 0 || reportBytes > body.length) throw new Error("지난 보고 목록 길이 정보가 올바르지 않습니다.");
  if (reportBytes > PREVIOUS_REPORT_MAX_BYTES) throw new Error("지난 보고 목록은 256KB 이하여야 합니다.");
  return { previousReport: body.subarray(0, reportBytes).toString("utf8"), workbook: body.subarray(reportBytes) };
}
