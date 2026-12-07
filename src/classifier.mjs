import { EVENT_FORMAT_TOKENS, FUNCTION_TOKENS } from "./generic-tokens.mjs";
import { classificationInstructions } from "./prompts.mjs";
import { packByTokenBudget, requestWithAdaptiveSplit } from "./batching.mjs";

const decisionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    decisions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          decision: { type: "string", enum: ["분류", "제외", "미분류"] },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          handongRole: { type: "string", enum: ["핵심주체", "공동주체", "직접활동", "동문", "참여", "단순언급", "없음", "불명확"] },
          contentType: { type: "string", enum: ["칼럼", "일반기사", "불명확"] },
          handongAuthorRole: { type: "string", enum: ["총장", "교수", "기타", "없음", "불명확"] },
          needsBody: { type: "boolean" },
          reason: { type: "string" }
        },
        required: ["id", "decision", "confidence", "handongRole", "contentType", "handongAuthorRole", "needsBody", "reason"]
      }
    }
  },
  required: ["decisions"]
};

function signature(row) {
  return [row[2] ?? "", row[10] ?? ""]
    .map(value => String(value).normalize("NFKC").replace(/[‘’“”"']/g, "").replace(/\s+/g, " ").trim().toLowerCase())
    .join("|");
}

export function deduplicateArticles(rows) {
  const representatives = [];
  const idsByRepresentative = new Map();
  const representativeBySignature = new Map();
  for (const row of rows) {
    const key = signature(row);
    let representative = representativeBySignature.get(key);
    if (!representative) {
      representative = row;
      representativeBySignature.set(key, representative);
      representatives.push(representative);
      idsByRepresentative.set(String(representative[0]), []);
    }
    idsByRepresentative.get(String(representative[0])).push(String(row[0]));
  }
  return { representatives, idsByRepresentative };
}

// Later grouping/review stages can separate copies that shared the initial AI decision.
// Reconcile only the same title AND subtitle, within three days; a later reprint is independent.
export function reconcileDuplicateDecisions(rows, decisions) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const byId = new Map(decisions.map(item => [String(item.id), item]));
  const replacements = new Map();
  const date = row => {
    const value = String(row?.[4] ?? "").match(/^\d{4}-\d{2}-\d{2}/)?.[0];
    return value ? Date.parse(`${value}T00:00:00Z`) : null;
  };
  const rank = item => (item.decision === "기보고" && Number.isInteger(item.previousReportIndex) ? 4 :
    item.officialSource ? 3 : item.bodyOverride ? 2 : 0);
  for (const ids of deduplicateArticles(rows).idsByRepresentative.values()) {
    const clusters = [];
    for (const id of ids) {
      const item = byId.get(id);
      if (!item || item.accessFailed) continue;
      const time = date(rowById.get(id));
      const cluster = clusters.find(group => group.every(peer => {
        const peerTime = date(rowById.get(peer.id));
        return time == null || peerTime == null || Math.abs(time - peerTime) <= 3 * 86400000;
      }));
      if (cluster) cluster.push(item);
      else clusters.push([item]);
    }
    for (const members of clusters) {
      if (members.length < 2) continue;
      // Unverified/stale 기보고 records are not allowed to seed other copies.
      const candidates = members.filter(item => item.decision !== "기보고" || Number.isInteger(item.previousReportIndex));
      if (!candidates.length) continue;
      const count = item => members.filter(peer => peer.decision === item.decision).length;
      const seed = [...candidates].sort((a, b) => rank(b) - rank(a) || count(b) - count(a) ||
        Number(b.confidence ?? 0) - Number(a.confidence ?? 0) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }))[0];
      for (const item of members) {
        if (item.decision === seed.decision && item.group === seed.group) continue;
        const next = { ...item, decision: seed.decision, confidence: seed.confidence,
          group: seed.group, handongRole: seed.handongRole, contentType: seed.contentType,
          handongAuthorRole: seed.handongAuthorRole, bodyOverride: seed.bodyOverride,
          reason: `제목·부제목이 같은 ${seed.id}번 기사와 판정·소제목을 통일함: ${seed.reason ?? ""}` };
        if (seed.decision === "기보고") {
          next.previousReportIndex = seed.previousReportIndex;
          next.previousReportSection = seed.previousReportSection;
        } else {
          delete next.previousReportIndex;
          delete next.previousReportSection;
        }
        replacements.set(String(item.id), next);
      }
    }
  }
  return decisions.map(item => replacements.get(String(item.id)) ?? item);
}

async function mapConcurrent(items, limit, run) {
  const results = new Array(items.length);
  let next = 0;
  const settled = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index], index);
    }
  }));
  const rejected = settled.find(item => item.status === "rejected");
  if (rejected) throw rejected.reason;
  return results;
}

function validateIds(expectedIds, actualIds, label) {
  const counts = actualIds.reduce((result, id) => result.set(String(id), (result.get(String(id)) ?? 0) + 1), new Map());
  if (counts.size !== expectedIds.size || [...expectedIds].some(id => counts.get(id) !== 1)) {
    throw new Error(`${label} 결과에 기사 ID 누락 또는 중복이 있습니다.`);
  }
}

function missingIdFallback(id) {
  return {
    id: String(id),
    decision: "미분류",
    confidence: 0,
    handongRole: "불명확",
    contentType: "불명확",
    handongAuthorRole: "불명확",
    needsBody: true,
    reason: "AI 분류 응답에서 기사 ID가 반복 누락되어 본문 재검토 대상으로 보정함"
  };
}

function usableDecisions(expectedIds, decisions, repairStats) {
  const byId = new Map();
  for (const item of Array.isArray(decisions) ? decisions : []) {
    const id = String(item?.id ?? "");
    if (!expectedIds.has(id)) {
      repairStats.ignoredDecisions++;
      continue;
    }
    const previous = byId.get(id);
    if (previous) {
      repairStats.duplicateDecisions++;
      if (Number(item?.confidence ?? 0) > Number(previous?.confidence ?? 0)) byId.set(id, item);
      continue;
    }
    byId.set(id, item);
  }
  return byId;
}

async function requestCompleteDecisions(rows, { ai, instructions, optionsFor, repairStats, repairAttempts = 1 }) {
  const expectedIds = new Set(rows.map(row => String(row[0])));
  const value = await ai.structuredResponse({
    instructions,
    input: optionsFor(rows).input,
    schema: decisionSchema,
    schemaName: "news_classification",
    validate: result => {
      if (!Array.isArray(result?.decisions)) throw new Error("기사 분류 결과 형식이 올바르지 않습니다.");
    }
  });
  const byId = usableDecisions(expectedIds, value.decisions, repairStats);
  const missingRows = rows.filter(row => !byId.has(String(row[0])));
  if (missingRows.length && repairAttempts > 0) {
    repairStats.supplementalRequests++;
    const supplements = await requestCompleteDecisions(missingRows, { ai, instructions, optionsFor, repairStats, repairAttempts: repairAttempts - 1 });
    for (const item of supplements) byId.set(String(item.id), item);
  }
  for (const row of missingRows) {
    const id = String(row[0]);
    if (byId.has(id)) continue;
    repairStats.fallbackDecisions++;
    byId.set(id, missingIdFallback(id));
  }
  return rows.map(row => byId.get(String(row[0])));
}

export function articleForPrompt(row) {
  return {
    id: String(row[0]),
    title: row[2] ?? "",
    publisher: row[3] ?? "",
    publishedAt: row[4] ?? "",
    searchTerm: row[6] ?? "",
    category: row[8] ?? "",
    subtitle: row[10] ?? "",
    possibleNamedColumn: looksLikeNamedColumn(row),
    possibleOpinionColumn: looksLikeOpinionTitle(row)
  };
}

export function looksLikeNamedColumn(row) {
  const title = String(row?.[2] ?? "").normalize("NFKC").trim();
  return /^\s*\[[가-힣]{2,4}의\s*[^\]]+\]/.test(title);
}

export function looksLikeOpinionTitle(row) {
  const title = String(row?.[2] ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  const category = String(row?.[8] ?? "").normalize("NFKC").trim();
  if (!title || titleMentionsHandong(row)) return false;
  if (/(?:오피니언|칼럼|기고|시론|논단|에세이)/i.test(category)) return true;
  if (/^\s*\[(?!단독|속보|포토|인사|부고|알림|일반|여기는)[^\]]*(?:의|칼럼|기고|시론|논단|에세이|춘추|산책|사람학교|도시탐험|질문하는 삶)[^\]]*\]/.test(title)) return true;
  if (title.length < 7 || title.length > 45 || /\d/.test(title)) return false;
  const hardNewsAction = /개최|운영|선정|체결|지원|추진|완료|성료|발표|강화|출범|개소|모집|공모|교육|수료|기탁|기부|수상|협약|확대|도입|조성|실시|착수|예정|논의|방문|참여|개막|폐막|출시|개발|투자|유치|공급|대응|점검|단속|적발|검거|발생|사망|부상|급등|하락|증가|감소|승리|패배|확인|밝혀|나선다|나서|앞장서|열고|연다|한다|했다|된다|됐다/;
  return !hardNewsAction.test(title);
}

function handongColumnAuthorRole(row) {
  const text = `${row?.[2] ?? ""} ${row?.[10] ?? ""}`.normalize("NFKC").replace(/\s+/g, " ");
  const affiliation = /(?:한\s*동\s*(?:대(?:학교)?|대학교)|handong).{0,28}(?:총장|(?:석좌\s*|명예\s*|조\s*|초빙\s*|겸임\s*)?교수)|(?:총장|(?:석좌\s*|명예\s*|조\s*|초빙\s*|겸임\s*)?교수).{0,28}(?:한\s*동\s*(?:대(?:학교)?|대학교)|handong)/i.test(text);
  if (!affiliation) return "";
  return /총장/.test(text) ? "총장" : "교수";
}

export function metadataConfirmedHandongColumn(row) {
  if (!looksLikeNamedColumn(row) && !looksLikeOpinionTitle(row) && !/(?:교수|총장)\s*(?:칼럼|기고)|(?:칼럼|기고)\s*(?:문|글)?/u.test(String(row?.[10] ?? ""))) return "";
  const role = handongColumnAuthorRole(row);
  if (!role || isSubtitleOnlyFacultyAppearance(articleForPrompt(row))) return "";
  return role;
}

export function applyEditorialMetadataEvidence(decisions, rows) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  return decisions.map(item => {
    if (item.decision === "기보고" || item.accessFailed) return item;
    const row = rowById.get(String(item.id));
    const authorRole = metadataConfirmedHandongColumn(row);
    if (!authorRole) return item;
    return {
      ...item,
      decision: "분류",
      confidence: Math.max(Number(item.confidence ?? 0), 0.98),
      handongRole: "핵심주체",
      contentType: "칼럼",
      handongAuthorRole: authorRole,
      bodyOverride: true,
      needsBody: false,
      reason: `제목·부제목에서 한동대 ${authorRole}가 작성한 칼럼임을 확인함`
    };
  });
}

export function titleMentionsHandong(row) {
  return /한\s*동(?:\s*대(?:학교)?|\s*대학교|(?=\s|[‘’“”"'·:,\-]))|handong/i.test(String(row?.[2] ?? ""));
}

function comparableTitle(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/한\s*동\s*(?:대학교|대)|handong/gi, "")
    .replace(/[^0-9a-z가-힣]/gi, "");
}

// Institution names establish who is involved, but do not identify a particular event.
export function eventSpecificTitle(value) {
  return String(value ?? "").normalize("NFKC").replace(/[가-힣A-Za-z0-9·]+(?:센터|사업단|학부|대학원|연구소|산학협력단)/gu, "");
}

export function titleSimilarity(left, right) {
  const a = comparableTitle(left);
  const b = comparableTitle(right);
  if (Math.min(a.length, b.length) < 4) return 0;
  if (a === b || a.includes(b) || b.includes(a)) return 1;
  const grams = value => new Set(Array.from({ length: value.length - 1 }, (_, index) => value.slice(index, index + 2)));
  const aGrams = grams(a);
  const bGrams = grams(b);
  const shared = [...aGrams].filter(value => bGrams.has(value)).length;
  return (2 * shared) / (aGrams.size + bGrams.size);
}

function sameTitleTopic(left, right) {
  if (titleSimilarity(left, right) >= 0.58) return true;
  const tokens = value => new Set(String(value ?? "").normalize("NFKC").toLowerCase().match(/[0-9a-z가-힣]{2,}/gi) ?? []);
  const leftTokens = tokens(left);
  const rightTokens = tokens(right);
  return [...leftTokens].filter(token => rightTokens.has(token)).length >= 4;
}

const GENERIC_PHRASE_TOKENS = new Set([...FUNCTION_TOKENS, ...EVENT_FORMAT_TOKENS, "시민", "양성", "행사", "연속", "마무리", "개막"]);

function hasSharedDistinctivePhrase(left, right) {
  // 행사 형식 명사는 어떤 기관의 행사에도 붙으므로 그것만으로는 같은 사건의 근거가 아니다.
  const generic = GENERIC_PHRASE_TOKENS;
  const pairs = value => {
    const tokens = String(value ?? "").normalize("NFKC").toLowerCase().match(/[0-9a-z가-힣]{2,}/gi) ?? [];
    // 연도·회차 같은 숫자도 어느 행사에나 붙으므로 형식 명사와 짝지어 근거로 쓰지 않는다.
    // '2026년'처럼 연도만 있는 말도 마찬가지다.
    const isGeneric = word => generic.has(word) || /^\d+$/.test(word) || /^(?:19|20)\d{2}(?:년도?|학년도)?$/u.test(word);
    return new Set(tokens.slice(0, -1).map((token, index) => [token, tokens[index + 1]]).filter(pair => pair.some(word => !isGeneric(word))).map(pair => pair.join(" ")));
  };
  const leftPairs = pairs(left);
  const rightPairs = pairs(right);
  return [...leftPairs].some(pair => rightPairs.has(pair));
}

export function sameTitleEvent(left, right) {
  return sameTitleTopic(left, right) || hasSharedDistinctivePhrase(left, right);
}

const titleContextCache = new WeakMap();

export function articlePromptsWithContext(rows) {
  const fingerprint = JSON.stringify(rows);
  const cached = titleContextCache.get(rows);
  if (cached?.fingerprint === fingerprint) return structuredClone(cached.articles);
  const articles = rows.map(articleForPrompt);
  const indexedArticles = rows.map((row, index) => ({ row, article: articles[index] }));
  const handongTitleArticles = indexedArticles.filter(item => titleMentionsHandong(item.row));
  const contextualArticles = articles.map((article, articleIndex) => {
    const similarTitleArticleCount = indexedArticles.filter((item, index) => index === articleIndex || sameTitleTopic(article.title, item.article.title)).length;
    const relatedTitleEvidence = handongTitleArticles
      .filter(item => item.article.id !== article.id)
      .map(item => ({ id: item.article.id, title: item.article.title, subtitle: item.article.subtitle, similarity: titleSimilarity(article.title, item.article.title), eventMatch: sameTitleEvent(article.title, item.article.title) }))
      .filter(item => item.eventMatch)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);
    return { ...article, titleHasHandongMention: titleMentionsHandong(rows[articleIndex]), similarTitleArticleCount, relatedTitleEvidence };
  });
  titleContextCache.set(rows, { fingerprint, articles: contextualArticles });
  return structuredClone(contextualArticles);
}

// 제목에 한동대가 없는 유사 제목 보도가 4건 이상 반복되는 묶음(대량 보도). 같은 묶음은 같은 판정을 받으므로
// 대표 1건만 AI로 판정하고, 대표 본문에 한동대 역할 근거가 있을 때만 본문 재판정으로 보낸다.
const massClusterCache = new WeakMap();

export function massCoverageClusters(rows, massCoverageThreshold = 4) {
  const cached = massClusterCache.get(rows);
  if (cached) return cached;
  const contextById = new Map(articlePromptsWithContext(rows).map(article => [article.id, article]));
  const clusters = [];
  const clusterOf = new Map();
  for (const row of rows) {
    const id = String(row[0]);
    const article = contextById.get(id);
    if (!article || article.titleHasHandongMention || directlyMentionsHandong(row)) continue;
    if (article.relatedTitleEvidence?.some(candidate => candidate.eventMatch)) continue;
    if ((article.similarTitleArticleCount ?? 0) < massCoverageThreshold) continue;
    // '[○○○의 ...]' 연재 칼럼은 같은 필자의 글이 여러 매체에 실려도 묶지 않는다.
    if (looksLikeNamedColumn(row)) continue;
    let index = clusters.findIndex(cluster => sameTitleTopic(cluster.title, article.title));
    if (index < 0) {
      index = clusters.length;
      clusters.push({ title: article.title, ids: [] });
    }
    clusters[index].ids.push(id);
    clusterOf.set(id, index);
  }
  const result = { clusters: clusters.map(cluster => cluster.ids), clusterOf };
  massClusterCache.set(rows, result);
  return result;
}

export function isSubtitleOnlyFacultyAppearance(article) {
  if (article?.titleHasHandongMention) return false;
  return /한\s*동\s*(?:대|대학교).*?(?:명예\s*)?교수.*?(?:초청|강연|강의|특강|발표|좌장|패널|참석|참여)|(?:명예\s*)?교수.*?한\s*동\s*(?:대|대학교).*?(?:초청|강연|강의|특강|발표|좌장|패널|참석|참여)/i.test(String(article?.subtitle ?? ""));
}

function isExternalHostedEventParticipation(article, decision) {
  if (article?.titleHasHandongMention || decision?.officialSource === true) return false;
  if (article?.relatedTitleEvidence?.some(candidate => candidate.eventMatch)) return false;
  if (["핵심주체", "공동주체", "동문"].includes(decision?.handongRole)) return false;
  if (/한\s*동\s*(?:대|대학교).*?(?:단독|공동|주최|주관|운영|개발|추진|수행|설립|개원)/iu.test(String(article?.subtitle ?? ""))) return false;
  const title = String(article?.title ?? "").normalize("NFKC");
  const externalEvent = /(?:포럼|세미나|심포지엄|토론회|간담회|설명회|특강|강연|교육|연수|워크숍|회의|컨퍼런스|대회|행사)(?:\s|$|[.…·,:])/u.test(title);
  return externalEvent && ["분류", "미분류"].includes(decision?.decision);
}

export function applyTitleFirstPolicy(decisions, articles, massCoverageThreshold = 4) {
  const articleById = new Map(articles.map(item => [String(item.id), item]));
  // 같은 제목 묶음에 본문으로 한동대 핵심·공동 역할이 확인된 기사가 있으면 미분류를 일괄 제외하지 않는다.
  const credibleTitles = decisions
    .filter(item => item.bodyOverride === true && ["핵심주체", "공동주체", "직접활동", "동문"].includes(item.handongRole))
    .map(item => articleById.get(String(item.id))?.title)
    .filter(Boolean);
  const hasCredibleTitlePeer = article => credibleTitles.some(title => sameTitleTopic(article.title, title));
  return decisions.map(item => {
    const article = articleById.get(String(item.id));
    if (item.officialSource === true) return item;
    if (!article || item.decision === "제외" || article.titleHasHandongMention) return item;
    if (item.contentType === "칼럼" && ["총장", "교수"].includes(item.handongAuthorRole)) return item;
    const hasStrongHandongTitlePeer = article.relatedTitleEvidence?.some(candidate => candidate.eventMatch);
    if (isExternalHostedEventParticipation(article, item)) {
      return {
        ...item,
        decision: "제외",
        confidence: Math.max(Number(item.confidence ?? 0), 0.95),
        handongRole: "단순언급",
        bodyOverride: false,
        needsBody: false,
        reason: "제목상 다른 기관·지역의 행사이며 한동대가 핵심·공동 주체라는 근거가 없어 일회성 참여 기사로 제외함"
      };
    }
    if (item.bodyOverride === true) return item;
    if (!hasStrongHandongTitlePeer && isSubtitleOnlyFacultyAppearance(article)) {
      return {
        ...item,
        decision: "제외",
        confidence: Math.max(Number(item.confidence ?? 0), 0.95),
        handongRole: "단순언급",
        needsBody: false,
        reason: "다른 기관이 주최한 행사에서 한동대 교수·명예교수가 일회성 강연자로 참여한 기사이므로 제외함"
      };
    }
    // 미분류도 같은 기준을 적용한다. 판정을 미루었다는 이유로 대량 반복 보도가 검토 목록에 남지 않게 한다.
    if (!["분류", "미분류"].includes(item.decision)) return item;
    if (item.decision === "미분류" && hasCredibleTitlePeer(article)) return item;
    if (!hasStrongHandongTitlePeer && article.similarTitleArticleCount >= massCoverageThreshold) {
      return {
        ...item,
        decision: "제외",
        confidence: Math.max(item.confidence ?? 0, 0.95),
        handongRole: "단순언급",
        needsBody: false,
        reason: `한동대 없는 유사 제목 보도가 ${article.similarTitleArticleCount}건 반복되어 다른 기관·지역 소식이 중심인 기사로 제외함`
      };
    }
    return item;
  });
}

export function applyRelatedTitleEvidence(decisions, articles) {
  const decisionById = new Map(decisions.map(item => [String(item.id), item]));
  const articleById = new Map(articles.map(item => [String(item.id), item]));
  return decisions.map(item => {
    if (item.decision === "분류" || item.decision === "기보고" || item.accessFailed) return item;
    const evidence = articleById.get(String(item.id))?.relatedTitleEvidence?.find(candidate => candidate.eventMatch && decisionById.get(String(candidate.id))?.decision === "분류");
    if (!evidence) return item;
    return {
      ...item,
      decision: "분류",
      confidence: Math.max(item.confidence ?? 0, 0.9),
      handongRole: item.handongRole === "없음" || item.handongRole === "단순언급" ? "직접활동" : item.handongRole,
      needsBody: true,
      reason: `한동대 직접 언급 기사 '${evidence.title}'와 동일 행사명으로 연결됨`
    };
  });
}

export function directlyMentionsHandong(row) {
  return titleMentionsHandong(row) || /한\s*동\s*(?:대|대학교)|handong/i.test(String(row?.[10] ?? ""));
}

export async function classifyWithAi(rows, { ai, config, preclassified = [], batchSize = Number(process.env.CLASSIFICATION_BATCH_SIZE ?? "20"), requestTokenBudget = Infinity, concurrency = 2, resumeState, onCheckpoint = async () => {}, onPauseCheck = async () => {}, onProgress = () => {} }) {
  const instructions = classificationInstructions(config);

  const { representatives, idsByRepresentative } = deduplicateArticles(rows);
  const seededById = new Map(preclassified.map(item => [String(item.id), item]));
  const seeds = representatives.flatMap(row => {
    const candidates = idsByRepresentative.get(String(row[0])).map(id => seededById.get(String(id))).filter(Boolean);
    const seed = candidates.find(item => item.decision === "기보고") ?? candidates[0];
    return seed ? [{ ...seed, id: String(row[0]) }] : [];
  });
  const seededIds = new Set(seeds.map(item => item.id));
  const contextualById = new Map(articlePromptsWithContext(rows).map(article => [article.id, article]));
  const contextualArticles = representatives.map(row => contextualById.get(String(row[0])));
  const articleById = new Map(contextualArticles.map(article => [article.id, article]));
  const optionsFor = batch => ({ instructions, input: JSON.stringify(batch.map(row => articleById.get(String(row[0])))), schema: decisionSchema });
  // 대량 보도 묶음은 대표 1건만 AI로 보낸다. 나머지는 대표 판정을 그대로 받는다(이후 규칙이 묶음 전체에 같은 판정을 낸다).
  const { clusterOf } = massCoverageClusters(rows);
  const leaderByCluster = new Map();
  const leaderOf = new Map();
  for (const row of representatives) {
    const id = String(row[0]);
    if (seededIds.has(id) || !clusterOf.has(id)) continue;
    const cluster = clusterOf.get(id);
    if (!leaderByCluster.has(cluster)) leaderByCluster.set(cluster, id);
    else leaderOf.set(id, leaderByCluster.get(cluster));
  }
  const batches = packByTokenBudget(representatives.filter(row => !seededIds.has(String(row[0])) && !leaderOf.has(String(row[0]))), { maxItems: batchSize, tokenBudget: requestTokenBudget, optionsFor });
  const batchIds = batches.map(batch => batch.map(row => String(row[0])));
  const repairStats = { supplementalRequests: 0, fallbackDecisions: 0, ignoredDecisions: 0, duplicateDecisions: 0 };
  const canResume = JSON.stringify(resumeState?.batchIds) === JSON.stringify(batchIds);
  const savedById = new Map((resumeState?.decisions ?? (resumeState?.results ?? []).filter(Array.isArray).flat())
    .filter(item => item && ["분류", "제외", "미분류"].includes(item.decision))
    .map(item => [String(item.id), item]));
  const classifiedBatches = Array.from({ length: batches.length }, (_, index) => {
    const saved = canResume ? resumeState?.results?.[index] : batchIds[index].map(id => savedById.get(id));
    if (!Array.isArray(saved)) return null;
    if (saved.some(item => !item)) return null;
    try {
      validateIds(new Set(batchIds[index]), saved.map(item => item.id), "저장된 기사 분류");
      return saved;
    } catch {
      return null;
    }
  });
  let completed = classifiedBatches.filter(Boolean).length;
  onProgress({ completed, total: batches.length, uniqueArticles: representatives.length, candidates: batches.reduce((sum, batch) => sum + batch.length, 0) });
  const pending = batches.map((batch, index) => ({ batch, index })).filter(item => !classifiedBatches[item.index]);
  await mapConcurrent(pending, concurrency, async ({ batch, index }) => {
    await onPauseCheck();
    const missing = batch.filter(row => !savedById.has(String(row[0])));
    const fresh = missing.length ? await requestWithAdaptiveSplit(missing, {
      request: current => requestCompleteDecisions(current, { ai, instructions, optionsFor, repairStats }),
      merge: (left, right) => [...left, ...right]
    }) : [];
    for (const item of fresh) savedById.set(String(item.id), item);
    const decisions = batch.map(row => savedById.get(String(row[0])));
    classifiedBatches[index] = decisions;
    completed++;
    await onCheckpoint({ batchIds, results: classifiedBatches, decisions: [...savedById.values()] });
    onProgress({ completed, total: batches.length, uniqueArticles: representatives.length, candidates: batches.reduce((sum, batch) => sum + batch.length, 0) });
  });
  const aiDecisions = classifiedBatches.flat();
  const aiById = new Map(aiDecisions.map(item => [String(item.id), item]));
  const followerDecisions = [...leaderOf].map(([id, leaderId]) => ({
    ...aiById.get(leaderId),
    id,
    reason: `대량 반복 보도 묶음의 대표 기사(${leaderId}) 판정을 함께 적용함`
  }));
  const representativeDecisions = applyTitleFirstPolicy(
    applyEditorialMetadataEvidence(applyRelatedTitleEvidence([...aiDecisions, ...followerDecisions], contextualArticles), representatives),
    contextualArticles
  );
  const expanded = [...representativeDecisions, ...seeds].flatMap(item => idsByRepresentative.get(String(item.id)).map(id => ({ ...item, id })));
  return { decisions: expanded, metrics: { inputArticles: rows.length, uniqueArticles: representatives.length, ruleResolved: seeds.length, aiCandidates: representatives.length - seeds.length - leaderOf.size, massCoverageShared: leaderOf.size, apiBatches: batches.length, idRepair: repairStats } };
}

export function applyConfidence(decisions, threshold) {
  return decisions.map(item => {
    if (item.decision === "미분류") return { ...item, group: "" };
    if (item.decision === "제외" || item.confidence >= threshold) return item;
    return { ...item, decision: "미분류", group: "" };
  });
}
