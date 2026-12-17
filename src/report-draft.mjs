// 이번 주 분류 결과에서 보고 목록 초안을 만든다.
// 담당 선생님의 선택 방식(사건마다 기사 하나, 언론사 등급이 높은 기사 우선, 같은 언론사는 되도록 반복하지 않음)을 따른다.
// 언론사 등급 근거(2026-11 확인):
// 1등급 – 한국언론진흥재단 신문 열독률 조사 상위 구간의 전국 종합·경제지, 다음 뉴스 콘텐츠 제휴(CP)의 전국 매체·통신사·방송사.
// 2등급 – 다음 뉴스 콘텐츠 제휴의 '지역' 매체(매일신문·영남일보·대구일보·경북일보·경북매일·경북도민일보·TBC·대구MBC 등).
// 2.5등급 – 포털 콘텐츠 제휴가 아닌 대구·경북 지역 일간지(대경일보·경상매일신문·경북신문 등).
// 3등급 – 대학·교육·종교 전문지와 지난 보고에서 고른 적 있는 인터넷 매체. 그 밖은 4등급.
import { titleMentionsHandong } from "./classifier.mjs";
import { nameTokens, rareTokenCounter } from "./name-tokens.mjs";

export const OUTLET_TIERS = [
  [1, ["조선일보", "중앙일보", "동아일보", "한겨레", "경향신문", "한국일보", "국민일보", "서울신문", "세계일보", "문화일보",
    "매일경제", "한국경제", "서울경제", "머니투데이", "이데일리", "파이낸셜뉴스", "헤럴드경제", "아시아경제", "아주경제", "전자신문",
    "연합뉴스", "뉴시스", "뉴스1", "KBS", "MBC", "SBS", "YTN", "MBN", "JTBC", "연합뉴스TV", "노컷뉴스", "프레시안", "오마이뉴스", "한국경제TV"]],
  [2, ["매일신문", "영남일보", "대구일보", "경북일보", "경북매일", "경북도민일보", "중도일보", "국제신문", "부산일보", "강원일보",
    "경인일보", "대전일보", "광주일보", "경상일보", "TBC", "대구MBC", "안동MBC", "포항MBC"]],
  [2.5, ["대경일보", "경상매일신문", "경북신문", "영남경제신문", "일간경북신문", "포항노컷", "HCN 경북방송"]],
  [3, ["한국대학신문", "대학저널", "교수신문", "대학IN", "베리타스알파", "에듀동아", "크리스천투데이", "기독일보", "국민일보 미션라이프", "뉴스앤조이",
    "CTS", "GOODTV", "CBS", "이로운넷", "글로벌경제신문", "스마트투데이", "골든타임즈", "대구경북교육신문", "글로컬타임스", "K글로벌타임스"]]
];

const outletKey = value => String(value ?? "").normalize("NFKC").replace(/\s+/g, "").toLowerCase();
const tierByOutlet = new Map(OUTLET_TIERS.flatMap(([tier, names]) => names.map(name => [outletKey(name), tier])));
const OTHER_TIER = 4;

// 신앙·선교 주제는 기독교 매체를 1등급과 같게 본다(지난 보고에서 신학대학원 방문·신앙 기사는 기독일보·국민일보를 골랐다).
const CHRISTIAN_OUTLETS = new Set(["국민일보", "기독일보", "크리스천투데이", "크리스천노컷뉴스", "CTS", "GOODTV", "뉴스앤조이", "국민일보미션라이프", "기독교한국신문", "기독신문"].map(outletKey));
const CHRISTIAN_TOPIC = /신학|기독|선교|교회|목사|예배|신앙|복음|기도|성경|크리스천|미션/u;

export function outletTier(outlet, topic = "") {
  if (CHRISTIAN_TOPIC.test(String(topic)) && CHRISTIAN_OUTLETS.has(outletKey(outlet))) return 1;
  return tierByOutlet.get(outletKey(outlet)) ?? OTHER_TIER;
}

const TYPE_SECTIONS = new Map([
  ["한동대 칼럼", "column"],
  ["한동 동문 소식", "alumni"],
  ["한동대 교수 저서", "external"],
  ["한동대 교수 저서 출간", "external"],
  ["한동대 교수 연구·개발 성과", "external"],
  ["한동대 구성원 대외 성과", "external"]
]);

// 같은 동문을 다룬 기사(예: 대표 인터뷰와 회사 소식)는 한 줄로 합친다. 두 제목이 이번 주 파일에서 드문 고유명사
// (회사·인물 이름)를 공유하면 같은 동문으로 본다. 합친 뒤에는 기사 선택 규칙으로 하나를 고르고 나머지는 후보로 남는다.
function mergeSameAlumniUnits(units, rows) {
  const alumni = [...units.entries()].filter(([, unit]) => unit.typeSection === "alumni");
  if (alumni.length < 2) return;
  const rare = rareTokenCounter(rows.map(row => nameTokens(row[2])), 3);
  const tokensOf = unit => new Set(unit.members.flatMap(member => [...nameTokens(member.row[2])]).filter(rare));
  for (let left = 0; left < alumni.length; left++) {
    const [leftKey, leftUnit] = alumni[left];
    if (!units.has(leftKey)) continue;
    for (let right = left + 1; right < alumni.length; right++) {
      const [rightKey, rightUnit] = alumni[right];
      if (!units.has(rightKey)) continue;
      const leftTokens = tokensOf(leftUnit);
      if (![...tokensOf(rightUnit)].some(token => leftTokens.has(token))) continue;
      leftUnit.members.push(...rightUnit.members);
      units.delete(rightKey);
    }
  }
}

function dateValue(value) {
  const time = Date.parse(String(value ?? "").replace(" ", "T"));
  return Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER;
}

// 보고 목록 표기: 원문 기호(…, ‘ ’)는 그대로 두고, 이중 대괄호 '[[구자문 칼럼]]'만 '[구자문 칼럼]'으로 줄인다.
function cleanTitle(value) {
  return String(value ?? "").replace(/\s+/g, " ").replace(/\[\[([^\]]+)\]\]/gu, "[$1]").trim();
}

// 후보 순서: 제목이 한동대 중심인 기사를 먼저 보고, 그 안에서 '등급 + 반복 감점'이 낮은 기사를 고른다.
// 이미 쓴 언론사는 쓸 때마다 감점하고, 같은 3줄 묶음 안에서 겹치면 더 크게 감점해 한 등급 아래 매체를 고를 수 있게 한다.
const REPEAT_PENALTY = 0.6;
const SAME_BLOCK_PENALTY = 1.2;

function rankCandidates(candidates, usage, recent) {
  const score = candidate => candidate.tier + REPEAT_PENALTY * (usage.get(outletKey(candidate.outlet)) ?? 0) +
    (recent.includes(outletKey(candidate.outlet)) ? SAME_BLOCK_PENALTY : 0);
  return [...candidates].sort((left, right) =>
    Number(right.handongTitle) - Number(left.handongTitle) ||
    score(left) - score(right) ||
    left.tier - right.tier ||
    left.time - right.time);
}

// 'GOODTV·한동대 맞손', '포스텍·한동대, 연합 창업 캠프', 'OCI 포항공장·한동대학교'처럼 제목 첫머리에 공동 주체로 나오는 경우.
// 여러 대학을 나열한 제목('한림대·한동대·울산대')은 한동대가 주어가 아니므로 제외한다.
const HANDONG_PARTNER_TITLE = /^(?![^,…:]*?(?:대학교|[가-힣]대)\s*[·ㆍ\-–]\s*한\s*동)[^,…:]{1,24}?[·ㆍ\-–]\s*한\s*동\s*(?:대학교|대)(?![·ㆍ][가-힣]{1,8}(?:대학교|대))(?=[\s,·ㆍ\-–'"’”]|$)/u;
const HANDONG_LED_TITLE = /^[\["'“‘(]?\s*한\s*동\s*(?:대학교|대)/u;
// 한동대가 위탁 운영하거나 설립한 기관. 기사 제목이 기관 이름으로 시작해도 한동대 소식이다.
const HANDONG_RUN_ORGANIZATION = /어린이[·ㆍ/\s]*사회복지\s*급식관리지원센터|포항연합기술지주|한동글로벌학교|경북도박문제예방치유센터|한동\s*글로벌평생교육원/u;

const NOT_HANDONG_PRESS = /불만|불편|논란|비판|의혹|갈등|사고|피해|동문회/u;

const COLUMN_TITLE = /칼럼|기고|시론|기자수첩|도시탐험|사람학교|^\s*\[포럼\]|\[[^\]]{1,12}의\s*[^\]]{1,20}\]/u;
// 사건이 아니라 구성원의 글을 모은 소제목(예: '한동대 교수 칼럼', '한동대 교목 기도').
const COLUMN_GROUP = /칼럼|기고|시론|기도문|교목\s*기도|교수\s*포럼|구성원\s*인터뷰/u;

// decisions: 최종 판정(분류만 사용). 공식 뉴스 사건은 공식 제목을, 칼럼·동문·성과 같은 유형 소제목은 기사마다 한 줄을 만든다.
// videos: 한동대 공식 유튜브 채널에서 가져온 이번 주 영상({ title, url }). 초안에는 제목만 쓴다.
export function buildReportDraft(rows, decisions, { alternatives = 3, evidence = [], videos = [] } = {}) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const bodyById = new Map(evidence.filter(item => item?.bodyStatus === "본문 확인 성공").map(item => [String(item.id), String(item.body ?? "")]));
  const units = new Map();
  for (const item of decisions) {
    if (item.decision !== "분류") continue;
    const row = rowById.get(String(item.id));
    if (!row) continue;
    const group = String(item.group ?? "").trim();
    const typeSection = TYPE_SECTIONS.get(group) ?? (item.contentType === "칼럼" || COLUMN_GROUP.test(group) || COLUMN_TITLE.test(String(row[2] ?? "")) ? "column" : undefined);
    // 유형 소제목은 같은 제목(같은 칼럼의 다른 매체 게재)끼리만 묶는다.
    const key = typeSection ? `${group}\u0000${cleanTitle(row[2]).replace(/[^0-9a-z가-힣]/giu, "")}` : group;
    if (!units.has(key)) units.set(key, { group, typeSection, members: [] });
    units.get(key).members.push({ item, row });
  }
  mergeSameAlumniUnits(units, rows);
  const prepared = [...units.values()].map(unit => {
    const official = unit.members.find(member => member.item.officialSource === true && member.item.officialTitle);
    const time = official?.item.officialPublishedAt ? dateValue(official.item.officialPublishedAt) : Math.min(...unit.members.map(member => dateValue(member.row[4])));
    // 본문 목록: 공식 뉴스 사건, 한동대가 주어인 보도(제목이 '한동대'로 시작), 한동대가 운영하는 기관 소식.
    // 외부 發: 다른 기관·언론이 주체인 기사에 한동대가 나오는 경우(예: 재단의 한동대 장학생 탐방, 언론 기획 특집).
    const handongLed = unit.members.some(member => HANDONG_LED_TITLE.test(cleanTitle(member.row[2])) || HANDONG_PARTNER_TITLE.test(cleanTitle(member.row[2])));
    const handongRun = unit.members.some(member => HANDONG_RUN_ORGANIZATION.test(`${member.row[2] ?? ""} ${member.row[10] ?? ""}`));
    // 한동대가 주어여도 학교 홍보가 아닌 기사(불만·논란 보도, 동문회 행사)는 외부 發로 둔다.
    const notHandongPress = unit.members.every(member => NOT_HANDONG_PRESS.test(`${member.row[2] ?? ""}`));
    const section = unit.typeSection ?? (official || handongRun || (handongLed && !notHandongPress) ? "main" : "external");
    return { ...unit, official, time, section };
  }).sort((left, right) => left.time - right.time || left.group.localeCompare(right.group));

  const usage = new Map();
  const entries = [];
  const seenUrls = new Set();
  for (const unit of prepared) {
    const candidates = unit.members
      .filter(member => member.row[11] && !seenUrls.has(String(member.row[11])))
      .map(member => ({
        id: String(member.row[0]), outlet: String(member.row[3] ?? ""), title: cleanTitle(member.row[2]), url: String(member.row[11]),
        published: String(member.row[4] ?? ""), time: dateValue(member.row[4]), tier: outletTier(member.row[3], `${unit.group} ${unit.official?.item.officialTitle ?? ""} ${member.row[2]}`), handongTitle: titleMentionsHandong(member.row)
      }));
    if (!candidates.length) continue;
    const sectionEntries = entries.filter(entry => entry.section === unit.section);
    const blockStart = sectionEntries.length - (sectionEntries.length % 3);
    const recent = sectionEntries.slice(blockStart).map(entry => outletKey(entry.outlet));
    const ranked = rankCandidates(candidates, usage, recent);
    const chosen = ranked[0];
    seenUrls.add(chosen.url);
    usage.set(outletKey(chosen.outlet), (usage.get(outletKey(chosen.outlet)) ?? 0) + 1);
    const title = unit.official ? cleanTitle(unit.official.item.officialTitle)
      : unit.section === "column" ? withSeriesHeader(chosen.title, bodyById.get(chosen.id)) : chosen.title;
    const reasons = [
      chosen.handongTitle ? "제목이 한동대 중심" : "",
      `${chosen.tier < OTHER_TIER ? `${chosen.tier}등급 언론사` : "기타 매체"}`,
      (usage.get(outletKey(chosen.outlet)) ?? 0) > 1 ? "앞에서 쓴 언론사지만 더 나은 후보 없음" : ""
    ].filter(Boolean);
    entries.push({
      section: unit.section, group: unit.group, title, outlet: chosen.outlet, url: chosen.url, officialUrl: unit.official?.item.officialUrl ?? "", articleId: chosen.id,
      articleTitle: chosen.title, published: chosen.published, reason: reasons.join(" · "),
      alternatives: ranked.slice(1, 1 + alternatives).map(candidate => ({ outlet: candidate.outlet, title: candidate.title, url: candidate.url, articleId: candidate.id }))
    });
  }
  const videoEntries = videos.filter(video => video?.title).map(video => ({ title: cleanTitle(video.title), url: String(video.url ?? ""), published: String(video.published ?? "") }));
  return { entries, videos: videoEntries, markdown: formatReportDraft(entries, videoEntries) };
}

const markdownTitle = value => value;

// 칼럼 제목에 연재명이 없으면 본문 머리의 연재명 '[박성진 총장의 기독대학의 소명]'을 앞에 붙인다(선생님 보고 목록 표기).
function withSeriesHeader(title, body) {
  if (/^\s*\[/u.test(title) || !body) return title;
  const text = String(body).replace(/\s+/g, " ");
  const firstSentenceEnd = text.search(/[가-힣](?:다|요)\.(?:\s|$)/u);
  const series = /\[\s*([가-힣]{2,4}\s*(?:총장|교수|명예교수)?의\s*[^\]]{2,24})\]/u.exec(text);
  if (!series || (firstSentenceEnd >= 0 && series.index > firstSentenceEnd)) return title;
  return `[${series[1].trim()}]${title}`;
}

// 본문 목록은 '[공식 뉴스 제목](한동대 공식 뉴스 링크) - [언론사](기사 링크)'로 쓴다(2026-12부터 선생님 목록 형식).
// 공식 뉴스에 없는 사건은 제목에도 기사 링크를 건다. 나머지 구역은 '[제목](기사 링크) - 언론사' 그대로다.
export function formatReportDraft(entries, videos = []) {
  const lines = [];
  const mainLine = entry => `* [${markdownTitle(entry.title)}](${entry.officialUrl || entry.url}) - [${entry.outlet}](${entry.url})`;
  const plainLine = entry => `* [${markdownTitle(entry.title)}](${entry.url}) - ${entry.outlet}`;
  const block = (list, line = plainLine) => list.forEach((entry, index) => {
    if (index && index % 3 === 0) lines.push("");
    lines.push(line(entry));
  });
  block(entries.filter(entry => entry.section === "main"), mainLine);
  const external = entries.filter(entry => entry.section === "external");
  // 구역 제목은 기사 줄(* […])과 섞이지 않게 ■ 표시로 따로 세운다. 붙여 넣으면 지난 보고 목록 입력에서도 구역 제목으로 읽힌다.
  const heading = title => lines.push("", "", `■ ${title}`, "");
  if (external.length) {
    heading("외부 發 한동기사");
    block(external);
  }
  const columns = entries.filter(entry => entry.section === "column");
  if (columns.length) {
    heading("한동 구성원 기고글/인터뷰");
    columns.forEach((entry, index) => lines.push(`${index + 1}. [${markdownTitle(entry.title)}](${entry.url}) - ${entry.outlet}`));
  }
  const alumni = entries.filter(entry => entry.section === "alumni");
  if (alumni.length) {
    heading("한동 동문 소식/근황");
    block(alumni);
  }
  // 영상은 선생님이 직접 찾아 넣으므로 제목만 쓴다.
  if (videos.length) {
    heading("최근 업로드된 한동대 동영상/Shorts");
    videos.forEach(video => lines.push(`* 🎬 ${video.title}`));
  }
  return lines.join("\n").trim();
}
