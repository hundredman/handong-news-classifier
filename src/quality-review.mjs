import { packByTokenBudget, requestWithAdaptiveSplit } from "./batching.mjs";
import { isQuotaError } from "./quota.mjs";
import {
  articleForPrompt,
  articlePromptsWithContext,
  deduplicateArticles,
  looksLikeNamedColumn,
  looksLikeOpinionTitle,
  metadataConfirmedHandongColumn,
  sameTitleEvent,
  titleMentionsHandong,
  titleSimilarity
} from "./classifier.mjs";
import { bodyHasReviewEvidence, excerptArticleBody } from "./review.mjs";
import { exclusionTopic } from "./grouping.mjs";

const qualitySchema = {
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
          group: { type: "string" },
          handongRole: { type: "string", enum: ["핵심주체", "공동주체", "직접활동", "동문", "참여", "단순언급", "없음", "불명확"] },
          contentType: { type: "string", enum: ["칼럼", "일반기사", "불명확"] },
          handongAuthorRole: { type: "string", enum: ["총장", "교수", "기타", "없음", "불명확"] },
          bodyOverride: { type: "boolean" },
          reason: { type: "string" }
        },
        required: ["id", "decision", "confidence", "group", "handongRole", "contentType", "handongAuthorRole", "bodyOverride", "reason"]
      }
    }
  },
  required: ["decisions"]
};

function hasBookSignal(value) {
  return /(?:신간|도서|저서|출간)|(?:^|[^0-9A-Za-z가-힣])책(?:을|이|의|과|은|는|에서)?(?=$|[^0-9A-Za-z가-힣])/u.test(String(value ?? ""));
}

const COLUMN_GROUP = "한동대 칼럼";

function normalizedGroup(value, fallback = "내용 확인 필요") {
  const name = String(value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!name) return fallback;
  return name.replace(/\.{3,}$|…+$/u, "").trim() || fallback;
}

function suspiciousGroupName(value) {
  const name = String(value ?? "").trim();
  return !name || /…|\.{3,}/u.test(name) || name.length > 28 || /^(?:기타|한동대 관련 기사|내용 확인 필요)$/u.test(name);
}

function connectedComponents(items) {
  const parent = items.map((_, index) => index);
  const find = index => {
    let current = index;
    while (parent[current] !== current) current = parent[current];
    while (parent[index] !== current) {
      const next = parent[index];
      parent[index] = current;
      index = next;
    }
    return current;
  };
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
  };
  for (let left = 0; left < items.length; left++) {
    for (let right = left + 1; right < items.length; right++) {
      const similarity = titleSimilarity(items[left].title, items[right].title);
      if (similarity >= 0.55 || (similarity >= 0.35 && sameTitleEvent(items[left].title, items[right].title))) union(left, right);
    }
  }
  const components = new Map();
  for (let index = 0; index < items.length; index++) {
    const root = find(index);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(items[index]);
  }
  return [...components.values()];
}

function lowCohesionGroups(articles) {
  const grouped = new Map();
  for (const article of articles) {
    if (article.previousDecision !== "분류" || !article.previousGroup || article.previousGroup === COLUMN_GROUP) continue;
    if (!grouped.has(article.previousGroup)) grouped.set(article.previousGroup, []);
    grouped.get(article.previousGroup).push(article);
  }
  const suspicious = new Set();
  for (const [group, members] of grouped) {
    if (members.length < 4) continue;
    const components = connectedComponents(members).sort((left, right) => right.length - left.length);
    const substantial = components.filter(component => component.length >= 2);
    if (substantial.length >= 2 || (components.length >= 3 && components[0].length / members.length < 0.75)) suspicious.add(group);
  }
  return suspicious;
}

function peerScore(left, right) {
  const similarity = titleSimilarity(left.title, right.title);
  let score = similarity;
  if (sameTitleEvent(left.title, right.title)) score += 0.4;
  if (left.previousGroup && left.previousGroup === right.previousGroup) score += 0.2;
  return score;
}

function evidenceMap(evidence) {
  return new Map((Array.isArray(evidence) ? evidence : []).map(item => [String(item.id), item]));
}

function expandedEvidenceMap(rows, evidence) {
  const direct = evidenceMap(evidence);
  const expanded = new Map(direct);
  const { idsByRepresentative } = deduplicateArticles(rows);
  for (const [representativeId, ids] of idsByRepresentative) {
    const representativeEvidence = direct.get(String(representativeId));
    if (!representativeEvidence) continue;
    for (const id of ids) expanded.set(String(id), { ...representativeEvidence, id: String(id) });
  }
  return expanded;
}

export function selectQualityReviewCandidates(rows, decisions, { evidence = [], maxArticles = 60 } = {}) {
  return rankQualityReviewCandidates(rows, decisions, { evidence }).slice(0, Math.max(0, maxArticles));
}

function rankQualityReviewCandidates(rows, decisions, { evidence = [] } = {}) {
  const decisionById = new Map(decisions.map(item => [String(item.id), item]));
  const contextById = new Map(articlePromptsWithContext(rows).map(item => [String(item.id), item]));
  const { representatives } = deduplicateArticles(rows);
  const evidenceById = evidenceMap(evidence);
  const articles = representatives.map(row => {
    const id = String(row[0]);
    const decision = decisionById.get(id) ?? {};
    const context = contextById.get(id) ?? articleForPrompt(row);
    return {
      ...context,
      previousDecision: decision.decision ?? "미분류",
      previousConfidence: Number(decision.confidence ?? 0),
      previousGroup: String(decision.group ?? ""),
      previousRole: decision.handongRole ?? "불명확",
      previousContentType: decision.contentType ?? "불명확",
      previousAuthorRole: decision.handongAuthorRole ?? "불명확",
      previousBodyOverride: decision.bodyOverride === true,
      officialSource: decision.officialSource === true,
      accessFailed: decision.accessFailed === true,
      previousReason: decision.reason ?? "",
      bodyStatus: evidenceById.get(id)?.bodyStatus ?? "미확인",
      body: excerptArticleBody(evidenceById.get(id)?.body, 700, context)
    };
  });
  const groupSizes = new Map();
  for (const article of articles) {
    const key = `${article.previousDecision}\t${article.previousGroup}`;
    groupSizes.set(key, (groupSizes.get(key) ?? 0) + 1);
  }
  const incoherentGroups = lowCohesionGroups(articles);
  const peersFor = article => articles
    .filter(candidate => candidate.id !== article.id)
    .map(candidate => ({ candidate, score: peerScore(article, candidate) }))
    .filter(item => item.score >= 0.5)
    .sort((left, right) => right.score - left.score)
    .slice(0, 5);
  const reviewItem = (article, flags, priority) => ({
    ...article,
    riskFlags: flags,
    relatedArticles: peersFor(article).map(({ candidate, score }) => ({
      id: candidate.id,
      title: candidate.title,
      subtitle: candidate.subtitle,
      decision: candidate.previousDecision,
      group: candidate.previousGroup,
      similarity: Number(Math.min(score, 1).toFixed(3))
    })),
    _priority: priority
  });
  const candidates = [];
  for (const article of articles) {
    if (article.officialSource || article.accessFailed || article.previousDecision === "기보고") continue;
    const peers = peersFor(article);
    const conflictingPeer = peers.some(({ candidate, score }) => score >= 0.6 &&
      (candidate.previousDecision !== article.previousDecision || candidate.previousGroup !== article.previousGroup));
    const bodyEvidence = article.bodyStatus === "본문 확인 성공" && bodyHasReviewEvidence(article.body);
    const editorial = looksLikeNamedColumn([article.id, null, article.title, null, null, null, null, null, article.category, null, article.subtitle]) ||
      looksLikeOpinionTitle([article.id, null, article.title, null, null, null, null, null, article.category, null, article.subtitle]);
    const intellectualWork = article.previousDecision === "제외" && /(?:신간|도서|저서|출간|연구|개발|논문|특허|보고서|작품)/u.test(`${article.title} ${article.subtitle}`);
    const groupKey = `${article.previousDecision}\t${article.previousGroup}`;
    const singletonIncluded = article.previousDecision === "분류" && groupSizes.get(groupKey) === 1;
    const flags = [];
    let priority = Infinity;
    if (article.previousDecision === "미분류") { flags.push("미분류 최종 판정"); priority = 0; }
    if (conflictingPeer) { flags.push("유사 기사 판정·소제목 불일치"); priority = Math.min(priority, 1); }
    if (incoherentGroups.has(article.previousGroup)) { flags.push("소제목 내부 주제 혼합"); priority = Math.min(priority, 1); }
    if (article.previousDecision === "분류" && !article.titleHasHandongMention) { flags.push("제목에 한동대 없는 분류 기사"); priority = Math.min(priority, 2.5); }
    if (article.previousDecision === "제외" && bodyEvidence) { flags.push("본문에 한동대 실질 역할 후보"); priority = Math.min(priority, 2); }
    if (editorial) { flags.push("칼럼·기고 후보"); priority = Math.min(priority, 2); }
    if (intellectualWork) { flags.push("한동대 구성원 성과·저작물 후보"); priority = Math.min(priority, 1); }
    if (suspiciousGroupName(article.previousGroup)) { flags.push("소제목 품질 이상"); priority = Math.min(priority, 3); }
    if (singletonIncluded) {
      flags.push("단독 소제목 병합 후보");
      priority = Math.min(priority, article.titleHasHandongMention ? 1.5 : 0.5);
    }
    if (!Number.isFinite(priority)) continue;
    candidates.push(reviewItem(article, flags, priority));
  }
  const selectedIds = new Set(candidates.map(item => item.id));
  for (let pass = 0; pass < 2; pass++) {
    for (const source of [...candidates]) {
      for (const peer of source.relatedArticles.filter(item => item.similarity >= 0.55)) {
        if (selectedIds.has(peer.id)) continue;
        const article = articles.find(item => item.id === peer.id);
        if (!article || article.officialSource || article.accessFailed || article.previousDecision === "기보고") continue;
        selectedIds.add(peer.id);
        candidates.push(reviewItem(article, ["위험 기사와 동일 사건 후보"], source._priority + 0.5));
      }
    }
  }
  return candidates
    .sort((left, right) => left._priority - right._priority || Number(left.id) - Number(right.id))
    .map(({ _priority, ...article }) => article);
}

function repairedBatch(input, raw) {
  const rawById = new Map();
  for (const item of Array.isArray(raw) ? raw : []) {
    const id = String(item?.id ?? "");
    if (!input.some(article => article.id === id) || rawById.has(id)) continue;
    rawById.set(id, item);
  }
  return input.map(article => {
    const item = rawById.get(article.id);
    if (!item) return {
      id: article.id,
      decision: article.previousDecision,
      confidence: article.previousConfidence,
      group: normalizedGroup(article.previousGroup),
      handongRole: article.previousRole,
      contentType: article.previousContentType,
      handongAuthorRole: article.previousAuthorRole,
      bodyOverride: article.previousBodyOverride,
      reason: article.previousReason || "최종 검수 응답 누락으로 기존 판정을 유지함"
    };
    return { ...item, id: article.id, group: normalizedGroup(item.group, normalizedGroup(article.previousGroup)) };
  });
}

function qualityInstructions(config) {
  return [
    "한동대학교 주간 뉴스 자동분류의 최종 편집장 검수다. 최초 판정과 소제목을 그대로 믿지 말고 위험 표시와 관련 기사 전체를 대조한다.",
    config.relevanceRule,
    config.exclusionRule,
    "기사 제목을 가장 우선한다. 본문은 제목에서 드러나지 않는 한동대 총장·교수의 칼럼, 한동대의 연구·저서·교육·공동운영을 확인하는 예외 자료다.",
    "제목에 한동대가 없어도 relatedArticles의 한동대 직접 언급 기사와 같은 사건이면 같은 판정과 소제목을 사용한다.",
    "다른 기관 행사에 한동대 교수가 일회성 강연·좌장·패널로 참여한 기사와 포항 일반 행사는 제외한다.",
    "한동대 총장·교수의 칼럼·기고는 주제가 달라도 모두 '한동대 칼럼'으로 묶는다.",
    "기사의 중심 인물이 한동대 동문(졸업생)이고 previousRole이 동문이면 분류를 유지하고 handongRole=동문, 소제목은 '한동 동문 소식'으로 둔다.",
    "같은 사건이 여러 소제목으로 갈렸으면 하나로 합치고, 서로 다른 사건이 넓은 소제목에 섞였으면 구체적인 새 소제목으로 분리한다.",
    "소제목은 기사 제목을 잘라 붙이지 말고 10~22자 내외의 한국어 명사형으로 작성한다. 말줄임표를 사용하지 않는다.",
    "미분류는 본문과 관련 기사까지 보고도 양쪽 가능성이 실제로 남을 때만 사용한다.",
    "최상위 JSON 객체의 decisions 배열에 모든 입력 id의 판정을 정확히 한 번씩 넣는다. confidence는 0~1 숫자, reason은 구체적 근거 40자 이내다."
  ].join("\n");
}

function compactQualityCandidate(article) {
  const compact = {
    id: article.id,
    title: article.title,
    previousDecision: article.previousDecision,
    previousConfidence: Number(Number(article.previousConfidence ?? 0).toFixed(2)),
    previousGroup: article.previousGroup,
    previousRole: article.previousRole,
    previousContentType: article.previousContentType,
    previousAuthorRole: article.previousAuthorRole,
    previousBodyOverride: article.previousBodyOverride,
    riskFlags: article.riskFlags,
    relatedArticles: article.relatedArticles.slice(0, 3).map(item => ({
      id: item.id,
      title: item.title,
      decision: item.decision,
      group: item.group
    }))
  };
  if (article.subtitle) compact.subtitle = article.subtitle;
  if (article.category) compact.category = article.category;
  if (article.bodyStatus === "본문 확인 성공" && article.body) compact.body = excerptArticleBody(article.body, 500, article);
  return compact;
}

export function consolidateEditorialGroups(rows, decisions) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  return decisions.map(item => {
    if (item.decision !== "분류") return item;
    const row = rowById.get(String(item.id));
    const confirmed = item.contentType === "칼럼" && ["총장", "교수"].includes(item.handongAuthorRole);
    if (!confirmed && !looksLikeNamedColumn(row)) return item;
    return { ...item, group: COLUMN_GROUP };
  });
}

function evidenceConfirmsHandongFacultyBook(row, evidenceItem) {
  const title = `${row?.[2] ?? ""} ${row?.[10] ?? ""}`;
  const body = String(evidenceItem?.body ?? "").normalize("NFKC");
  if (evidenceItem?.bodyStatus !== "본문 확인 성공" || !hasBookSignal(title)) return false;
  // 저자 표현은 한동대 교수·총장 언급과 같은 문장 가까이에 있어야 한다. 추천사·감수만 쓴 경우는 저서가 아니다.
  const facultyMentions = [...body.matchAll(/한\s*동\s*(?:대학교|대)[^.!?\n]{0,40}(?:교수|총장)|(?:교수|총장)[^.!?\n]{0,40}한\s*동\s*(?:대학교|대)/gu)];
  return facultyMentions.some(match => {
    const nearby = body.slice(Math.max(0, match.index - 60), Math.min(body.length, match.index + match[0].length + 80));
    if (/추천(?:사|평|의\s*글)|감수/u.test(nearby)) return false;
    return /(?:저자|저서|지은이|집필|공저|번역|옮긴|펴낸|펴냈|출간|썼다|쓴\s)|(?:교수|총장)(?:의|가|이)\s*[‘'"“『「<]/u.test(nearby);
  });
}

// '박성진 총장(한동대)'처럼 이름·직함 뒤 괄호에 소속을 적은 필자 표기.
const PAREN_AFFILIATION_BYLINE = /[가-힣]{2,4}\s*(?:총장|(?:(?:전|명예|석좌|겸임|초빙|객원)\s*)?교수)\s*\(\s*(?:전\s*)?한\s*동\s*(?:대학교|대)\s*\)/u;
// 제목 머리의 연재명 '[강영안 교수의 질문하는 삶]'.
const TITLE_SERIES_AUTHOR = /^\s*\[\s*([가-힣]{2,4})\s*(?:총장|(?:명예|석좌)?\s*교수)의\s*[^\]]{2,30}\]/u;

// 사진 설명('▲김○○ 의원, 제○○ 한동대학교 교수, …')이나 참석자 나열 속 소속은 필자 표기가 아니다.
function listedAffiliation(body, index, length) {
  const before = body.slice(Math.max(0, index - 60), index);
  const after = body.slice(index + length, index + length + 4);
  return /[▲△]/u.test(before) || (/,\s*[가-힣]{0,4}\s*$/u.test(before) && /^\s*,/u.test(after));
}

// 기자 칸에 필자와 다른 사람 이름이 있으면 일반 기사다. 칼럼은 기자 칸이 비었거나 필자·매체 이름이다.
function reporterIsOtherPerson(row, authorName) {
  const reporter = String(row?.[7] ?? "").normalize("NFKC").replace(/\s*기자\s*$/u, "").trim();
  if (!/^[가-힣]{2,4}$/u.test(reporter) || !authorName) return false;
  return reporter !== authorName;
}

function evidenceConfirmsHandongColumn(row, evidenceItem) {
  const confirmed = metadataConfirmedHandongColumn(row);
  if (confirmed) return confirmed;
  const body = String(evidenceItem?.body ?? "").normalize("NFKC");
  const title = String(row?.[2] ?? "").normalize("NFKC");
  const hardNewsAction = /개최|운영|선정|체결|지원|추진|완료|성료|발표|강화|출범|개소|모집|공모|교육|수료|기탁|기부|수상|협약|확대|도입|조성|실시|착수|방문|참여|출시|개발/u;
  if (evidenceItem?.bodyStatus !== "본문 확인 성공" || (!looksLikeOpinionTitle(row) && hardNewsAction.test(title))) return "";
  // 사진 설명·인사·시상 기사는 칼럼이 아니다.
  if (/^\s*\[(?:포토|사진|화보|인사|부고)\]/u.test(title) || /(?:선임|임명|취임|내정|선출|부임|시상)/u.test(title)) return "";
  // 페이지 머리말 때문에 필자 표기가 본문 앞부분에 없을 수 있어, '이름 (전)한동대 (학부) 교수' 형태의 필자 표기도 함께 찾는다.
  const affiliation = /(?:한\s*동\s*(?:대학교|대)[^.!?\n]{0,55}(?:총장|(?:(?:겸임|석좌|명예|초빙|조)\s*)?교수)|(?:총장|(?:(?:겸임|석좌|명예|초빙|조)\s*)?교수)[^.!?\n]{0,55}한\s*동\s*(?:대학교|대))/u.exec(body.slice(0, 650)) ??
    /[가-힣]{2,4}\s+(?:전\s*)?한\s*동\s*(?:대학교|대)\s*(?:[가-힣]{2,15}(?:학부|학과|대학원)\s*)?(?:(?:전|명예|석좌|겸임|초빙|객원)\s*)?(?:총장|교수)(?![가-힣])/u.exec(body);
  if (!affiliation || evidenceShowsOneOffFacultyAppearance(row, evidenceItem)) return "";
  if (listedAffiliation(body, affiliation.index, affiliation[0].length)) return "";
  // Evidence excerpts are reordered. A faculty list near the start is not a byline.
  const namedMatch = /([가-힣]{2,4})\s+(?:전\s*)?한\s*동\s*(?:대학교|대)\s*(?:[가-힣]{2,15}(?:학부|학과|대학원)\s*)?(?:(?:전|명예|석좌|겸임|초빙|객원)\s*)?(?:총장|교수)(?![가-힣])/u.exec(body);
  const namedByline = Boolean(namedMatch && !listedAffiliation(body, namedMatch.index, namedMatch[0].length)) || PAREN_AFFILIATION_BYLINE.test(body);
  if (!looksLikeOpinionTitle(row) && !looksLikeNamedColumn(row) && reporterIsOtherPerson(row, namedMatch?.[1])) return "";
  const authorContext = body.slice(Math.max(0, affiliation.index - 80), affiliation.index + affiliation[0].length + 120);
  if (/^\s*(?:진|들|단)/u.test(body.slice(affiliation.index + affiliation[0].length))) return "";
  if (!namedByline && !looksLikeNamedColumn(row) && !/(?:오피니언|칼럼|기고|시론|논단|에세이)/u.test(String(row?.[8] ?? "")) && !/(?:칼럼|기고|필자)/u.test(authorContext)) return "";
  // '한동대 겸임교수를 거쳐'처럼 경력 소개에 나온 소속은 필자 표기가 아니다.
  const afterAffiliation = body.slice(affiliation.index + affiliation[0].length, affiliation.index + affiliation[0].length + 12);
  if (/^\s*(?:를|을|로|으로)?\s*(?:거쳐|거친|역임|지낸|지냈|출신)/u.test(afterAffiliation)) return "";
  return /총장/u.test(affiliation[0]) ? "총장" : "교수";
}

function evidenceShowsOneOffFacultyAppearance(row, evidenceItem) {
  const body = String(evidenceItem?.body ?? "").normalize("NFKC");
  if (evidenceItem?.bodyStatus !== "본문 확인 성공" || titleMentionsHandong(row)) return false;
  const hasFacultyAppearance = /(?:한\s*동\s*(?:대학교|대)[^.!?\n]{0,100}(?:교수|총장)[^.!?\n]{0,100}(?:좌장|패널|강연|특강|발표|초청|참석|토론)|(?:교수|총장)[^.!?\n]{0,80}한\s*동\s*(?:대학교|대)[^.!?\n]{0,100}(?:좌장|패널|강연|특강|발표|초청|참석|토론))/u.test(body);
  const hasInstitutionalRole = /한\s*동\s*(?:대학교|대)[^.!?\n]{0,100}(?:주관|주최|공동\s*(?:주최|운영|연구|개발)|사업단|센터가?\s*(?:운영|개최|주관)|직접\s*운영)/u.test(body) ||
    // '한동대학교 환경지역혁신센터는 … 보고회를 개최했다'처럼 한동대 기관이 문장의 주어로 행사를 연 경우.
    /한\s*동\s*(?:대학교|대)\s*[가-힣]{0,20}(?:센터|연구소|연구원|사업단|대학원|학부)(?:는|가|에서)\s[^.!?\n]{0,100}(?:개최|열었|주최|주관|운영)/u.test(body);
  return hasFacultyAppearance && !hasInstitutionalRole;
}

function evidenceConfirmsFacultyCenteredAchievement(row, evidenceItem) {
  if (evidenceItem?.bodyStatus !== "본문 확인 성공" || evidenceShowsOneOffFacultyAppearance(row, evidenceItem)) return false;
  const headline = String(row?.[2] ?? "").normalize("NFKC");
  // 사진 설명 기사와 다른 기관 인사 기사는 기사 중심 인물의 성과 기사로 보지 않는다.
  if (/^\s*\[(?:포토|사진|화보|인사)\]/u.test(headline) || /(?:선임|임명|취임|내정|선출|부임)/u.test(headline)) return false;
  const body = String(evidenceItem?.body ?? "").normalize("NFKC");
  // 성과 여부는 부제목이 아닌 제목으로 판단하고, '연구소·연구원' 같은 기관명은 성과 표현으로 보지 않는다.
  const achievementTitle = /(?:연구(?!소|원)|개발|육종|품종|논문|학술지|특허|발명|저술|수상|대상|선정|표창|쾌거|성과)/u.test(headline);
  if (!achievementTitle) return false;
  const facultyAffiliation = /(?:한\s*동\s*(?:대학교|대)[^.!?\n]{0,90}(?:(?:겸임|석좌|명예|초빙|조)?\s*교수|총장)|(?:(?:겸임|석좌|명예|초빙|조)?\s*교수|총장)[^.!?\n]{0,90}한\s*동\s*(?:대학교|대))/u.test(body);
  const formerFaculty = /한\s*동\s*(?:대학교|대)[^.!?\n]{0,80}(?:(?:겸임|석좌|명예|초빙|조)?\s*교수|총장)(?:를|을)?\s*(?:역임|지낸)/u.test(body);
  const activeRole = /(?:재직|이끌|주도|개발|연구|육종|수상|선정|대상|성과|발명|집필|저술)/u.test(body);
  return (facultyAffiliation || formerFaculty) && activeRole;
}

function facultyAchievementGroup(row) {
  const title = `${row?.[2] ?? ""} ${row?.[10] ?? ""}`;
  return /(?:연구|개발|육종|품종|논문|학술지|특허|발명)/u.test(title)
    ? "한동대 교수 연구·개발 성과"
    : "한동대 구성원 대외 성과";
}

const ALUMNI_GROUP_NAME = "한동 동문 소식";
const NEWS_ROUNDUP_TITLE = /모닝\s*브리핑|뉴스\s*브리핑|주요\s*신문\s*톱뉴스|톱뉴스|헤드라인\s*뉴스|뉴스\s*모음|조간\s*브리핑|석간\s*브리핑/u;
const BOOK_GROUP_NAME = "한동대 교수 저서";
const HARD_NEWS_TITLE = /개최|운영|선정|체결|지원|추진|완료|성료|발표|강화|출범|개소|모집|공모|수료|기탁|기부|수상|협약|확대|도입|조성|실시|착수|방문|참여|출시|개발|협의회|워크숍/u;

function excludedByEvidence(item, row, reason) {
  const title = `${row?.[2] ?? ""} ${row?.[10] ?? ""}`;
  return {
    ...item,
    decision: "제외",
    confidence: Math.max(Number(item.confidence ?? 0), 0.95),
    group: exclusionTopic(title) || "타 기관 행사",
    handongRole: "단순언급",
    bodyOverride: false,
    needsBody: false,
    reason
  };
}

export const FACULTY_INTERVIEW_GROUP = "한동대 구성원 인터뷰";

// '강영안 한동대 석좌교수'처럼 한동대 교수·총장으로 소개된 사람이 본문에 이름 또는 '강 교수'로 세 번 이상 나오면 기사의 중심 인물로 본다.
export function centralHandongFaculty(body) {
  const text = String(body ?? "").normalize("NFKC");
  const pattern = /([가-힣]{2,4})\s*(?:\(?전\)?\s*)?한\s*동\s*(?:대학교|대)\s*(?:[가-힣]{2,15}(?:학부|학과|대학원)\s*)?(?:(?:명예|석좌|겸임|초빙|객원)\s*)?(?:총장|교수)(?:[이가은는의도와을를]|에게|께서)?(?![가-힣])/gu;
  for (const match of text.matchAll(pattern)) {
    const name = match[1];
    if (/^(?:기독|철학자|소속|출신|전임|현직|당시)$/u.test(name)) continue;
    // 기사는 처음에 이름을 쓰고 이후 '강 교수'처럼 성과 직함으로 부른다.
    const surnameMentions = (text.match(new RegExp(`${name[0]}\\s*(?:석좌|명예)?\\s*(?:교수|총장)(?:[이가은는의도와을를]|에게|께서)?(?![가-힣])`, "gu")) ?? []).length;
    if (text.split(name).length - 1 + surnameMentions >= 3) return name;
  }
  return null;
}

function bodyShowsAlumni(body) {
  return /한\s*동\s*(?:대학교|대)[^.!?\n]{0,40}(?:졸업|동문|출신|나온|학번|졸)|(?:졸업|동문|출신)[^.!?\n]{0,20}한\s*동\s*(?:대학교|대)/u.test(body);
}

// 최종 정리 뒤에 남은 판정을 확인된 본문으로 한 번 더 점검한다. AI 검수가 소제목을 바꾼 경우에도 적용된다.
// 1) 본문을 읽었는데 한동대가 전혀 나오지 않는 미분류는 제외한다.
// 2) 칼럼·저서·동문 소제목은 각각 필자·저자·졸업 이력 근거가 있어야 한다. 근거가 없고 제목에도 한동대가 없으면 제외한다.
// 칼럼 필자 표기: 본문 끝의 '이름 한동대 (학부) 교수', 본문 첫머리의 필자 소개, '필자·글쓴이·기고' 옆의 한동대 소속.
// 본문 중간에 다른 사람을 소개하며 나온 '○○○ 한동대 교수'(인터뷰 대상 소개 등)는 필자 근거가 아니다.
function bodyShowsHandongByline(body) {
  const byline = /[가-힣]{2,4}\s*(?:\(?전\)?\s*)?한\s*동\s*(?:대학교|대)\s*(?:[가-힣]{2,15}(?:학부|학과|대학원)\s*)?(?:(?:전|명예|석좌|겸임|초빙|객원|조)\s*)?(?:총장|교수)(?![가-힣])/u;
  const text = String(body ?? "").normalize("NFKC");
  // 기사 끝 서명('/이름 한동대 교수')은 사이트 하단 문구 때문에 끝 400자 밖에 있을 수 있다.
  const signature = /[/／]\s*[가-힣]{2,4}\s*(?:\(?전\)?\s*)?한\s*동\s*(?:대학교|대)[^.\n]{0,25}?(?:총장|교수)(?![가-힣])/u;
  // 필자 소개 상자 '손화철 / 한동대학교 교수'처럼 이름과 소속 사이에 빗금을 둔 표기.
  const slashByline = /(?:^|[\s>])[가-힣]{2,4}\s*[/／|]\s*(?:\(?전\)?\s*)?한\s*동\s*(?:대학교|대)\s*(?:[가-힣]{2,15}(?:학부|학과|대학원)\s*)?(?:(?:전|명예|석좌|겸임|초빙|객원|조)\s*)?(?:총장|교수)(?![가-힣])/u;
  // 첫 문장이 끝나기 전에 나오는 필자 소개는 사이트 메뉴 문구가 앞에 길게 붙어도 머리말로 본다.
  const firstSentenceEnd = text.search(/[가-힣](?:다|요)\.(?:\s|$)/u);
  const leading = byline.exec(text);
  const headerByline = leading && (firstSentenceEnd < 0 || leading.index < firstSentenceEnd);
  // 연재 머리말 '[박성진 총장의 기독대학의 소명]'처럼 필자 직함이 연재명에 있고 가까이에 한동대가 나오는 경우.
  const series = /\[\s*[가-힣]{2,4}\s*(?:총장|교수|명예교수)의\s*[^\]]{2,30}\]/u.exec(text);
  const seriesByline = series && /한\s*동\s*(?:대학교|대)/u.test(text.slice(Math.max(0, series.index - 300), series.index + series[0].length + 300));
  return signature.test(text) || slashByline.test(text) || PAREN_AFFILIATION_BYLINE.test(text) || headerByline || seriesByline || byline.test(text.slice(-400)) || byline.test(text.slice(0, 160)) ||
    /(?:필자|글쓴이|기고자?|칼럼니스트)[^.!?\n]{0,30}한\s*동\s*(?:대학교|대)/u.test(text);
}

const CREDIBLE_BODY_ROLES = new Set(["핵심주체", "공동주체", "직접활동", "동문"]);

export function applyBodyEvidenceGuards(rows, decisions, evidence = []) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const evidenceById = expandedEvidenceMap(rows, evidence);
  // 같은 미분류 소제목에 4건 이상 모였는데 어느 제목에도 한동대가 없고 본문으로 확인된 한동대 역할도 없으면 다른 기관 소식의 반복 보도로 보고 제외한다.
  const unclassifiedGroups = new Map();
  for (const item of decisions) {
    if (item.decision !== "미분류") continue;
    const key = String(item.group ?? "").trim();
    if (!key) continue;
    if (!unclassifiedGroups.has(key)) unclassifiedGroups.set(key, []);
    unclassifiedGroups.get(key).push(item);
  }
  const massUnclassified = new Set();
  for (const members of unclassifiedGroups.values()) {
    if (members.length < 4) continue;
    if (members.some(item => titleMentionsHandong(rowById.get(String(item.id))) || item.officialSource === true ||
      (item.bodyOverride === true && CREDIBLE_BODY_ROLES.has(item.handongRole)))) continue;
    for (const item of members) massUnclassified.add(String(item.id));
  }
  return decisions.map(item => {
    if (item.officialSource === true || !["분류", "미분류"].includes(item.decision)) return item;
    const row = rowById.get(String(item.id));
    if (!row || titleMentionsHandong(row)) return item;
    if (massUnclassified.has(String(item.id))) {
      return excludedByEvidence(item, row, "제목에 한동대가 없는 같은 사건 보도가 반복되고 본문에서 한동대 역할이 확인되지 않아 제외함");
    }
    const evidenceItem = evidenceById.get(String(item.id));
    const bodyRead = evidenceItem?.bodyStatus === "본문 확인 성공";
    const body = String(evidenceItem?.body ?? "").normalize("NFKC");
    if (item.decision === "미분류" && bodyRead && !/한\s*동|handong/iu.test(body)) {
      return excludedByEvidence(item, row, "본문을 확인했지만 한동대 언급이 없어 제외함");
    }
    if (item.decision !== "분류") return item;
    const group = String(item.group ?? "").trim();
    // 외부 필자 칼럼(예: 시의원 기고)에 한동대가 사례로만 나오면 제외한다. 사건 소제목으로 묶여도 같은 기준을 쓴다.
    if (group !== COLUMN_GROUP && item.contentType === "칼럼" && !["총장", "교수", "기타"].includes(item.handongAuthorRole) &&
      bodyRead && !bodyShowsHandongByline(body) && !metadataConfirmedHandongColumn(row) && !looksLikeNamedColumn(row)) {
      return excludedByEvidence(item, row, "한동대 구성원이 아닌 필자의 칼럼에서 한동대가 사례로만 나와 제외함");
    }
    if (group === COLUMN_GROUP) {
      // 언론사 브리핑·주요 뉴스 모음은 다른 기사 제목(예: 총장 인터뷰)을 나열할 뿐 칼럼이 아니다.
      if (NEWS_ROUNDUP_TITLE.test(String(row?.[2] ?? ""))) {
        return excludedByEvidence(item, row, "뉴스 브리핑·모음 기사로, 한동대 기사 제목이 목록에 있을 뿐 칼럼이 아니라 제외함");
      }
      const seriesAuthor = TITLE_SERIES_AUTHOR.exec(String(row?.[2] ?? "").normalize("NFKC"))?.[1];
      // 제목 연재명의 필자 이름이 본문에서 한동대 소속과 함께 나오면 필자 표기로 본다(예: '강영안 한동대 석좌교수').
      const seriesConfirmed = Boolean(seriesAuthor && bodyRead && new RegExp(`${seriesAuthor}[^.!?\\n]{0,20}한\\s*동\\s*(?:대학교|대)`, "u").test(body));
      const metadataConfirmed = metadataConfirmedHandongColumn(row) || looksLikeNamedColumn(row) || seriesConfirmed || Boolean(evidenceConfirmsHandongColumn(row, evidenceItem));
      if (!metadataConfirmed && bodyRead && !bodyShowsHandongByline(body)) {
        return excludedByEvidence(item, row, "칼럼으로 묶였지만 본문에서 한동대 교수·총장의 필자 표기가 확인되지 않아 제외함");
      }
      if (!metadataConfirmed && !looksLikeOpinionTitle(row) && HARD_NEWS_TITLE.test(String(row[2] ?? ""))) {
        return excludedByEvidence(item, row, "칼럼으로 묶였지만 제목이 일반 기사이고 한동대 필자 근거가 없어 제외함");
      }
    }
    if (group === BOOK_GROUP_NAME && bodyRead && !evidenceConfirmsHandongFacultyBook(row, evidenceItem)) {
      return excludedByEvidence(item, row, "교수 저서로 묶였지만 본문에서 한동대 교수의 저자 역할이 확인되지 않아 제외함");
    }
    if (group === ALUMNI_GROUP_NAME && bodyRead && !bodyShowsAlumni(body)) {
      // 동문이 아니라 한동대 교수·총장이 기사의 중심 인물(인터뷰·발언)이면 제외하지 않고 구성원 인터뷰로 옮긴다.
      const interviewee = centralHandongFaculty(body);
      if (interviewee) return { ...item, group: FACULTY_INTERVIEW_GROUP, handongRole: "직접활동", needsBody: false,
        reason: `본문의 중심 인물(${interviewee})이 한동대 교수·총장이라 구성원 인터뷰로 옮김` };
      return excludedByEvidence(item, row, "동문 소식으로 묶였지만 본문에서 한동대 졸업·동문 이력이 확인되지 않아 제외함");
    }
    return item;
  });
}

export function applyEvidenceProtectedIntellectualWorks(rows, decisions, evidence = [], fallbackDecisions = decisions) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const evidenceById = expandedEvidenceMap(rows, evidence);
  const fallbackById = new Map(fallbackDecisions.map(item => [String(item.id), item]));
  return decisions.map(item => {
    const id = String(item.id);
    const row = rowById.get(id);
    const evidenceItem = evidenceById.get(id);
    if (evidenceConfirmsHandongFacultyBook(row, evidenceItem)) {
      return {
        ...item,
        decision: "분류",
        confidence: Math.max(Number(item.confidence ?? 0), 0.96),
        group: "한동대 교수 저서",
        handongRole: "핵심주체",
        bodyOverride: true,
        needsBody: false,
        reason: "본문에서 한동대 교수·총장의 저자 참여가 확인되어 관련 저서로 포함함"
      };
    }
    const columnAuthorRole = evidenceConfirmsHandongColumn(row, evidenceItem);
    if (columnAuthorRole && (metadataConfirmedHandongColumn(row) || !evidenceConfirmsFacultyCenteredAchievement(row, evidenceItem))) {
      return {
        ...item,
        decision: "분류",
        confidence: Math.max(Number(item.confidence ?? 0), 0.96),
        group: COLUMN_GROUP,
        handongRole: "직접활동",
        contentType: "칼럼",
        handongAuthorRole: columnAuthorRole,
        bodyOverride: true,
        needsBody: false,
        reason: `제목·부제목 또는 본문에서 한동대 ${columnAuthorRole} 필자임이 확인되어 한동대 칼럼으로 포함함`
      };
    }
    if (evidenceConfirmsFacultyCenteredAchievement(row, evidenceItem)) {
      return {
        ...item,
        decision: "분류",
        confidence: Math.max(Number(item.confidence ?? 0), 0.96),
        group: facultyAchievementGroup(row),
        handongRole: "직접활동",
        bodyOverride: true,
        needsBody: false,
        reason: "본문에서 기사 중심 인물의 한동대 교수 관계와 연구·수상 등 직접 성과가 확인되어 포함함"
      };
    }
    const body = String(evidenceItem?.body ?? "");
    const institutionalOperation = evidenceItem?.bodyStatus === "본문 확인 성공" &&
      /(?:위탁|수탁|공모|운영기관|운영주체)/u.test(String(row?.[2] ?? "")) &&
      /한\s*동\s*(?:대학교|대)\s*(?:산학협력단|[^.!?]{0,15}(?:사업단|센터))[^.!?]{0,80}(?:운영하고|운영해|위탁\s*운영|수탁|운영기관)/u.test(body);
    if (institutionalOperation) return { ...item, decision: "분류", confidence: Math.max(Number(item.confidence ?? 0), 0.96), group: "한동대 위탁기관 운영·점검", handongRole: "핵심주체", bodyOverride: true, needsBody: false, reason: "본문에서 한동대 기관의 실제 운영과 위탁·공모 점검이 기사의 직접 대상임을 확인함" };
    let corrected = item;
    const fallback = fallbackById.get(id);
    if (evidenceItem?.bodyStatus === "본문 확인 성공" && item.contentType === "칼럼" && !columnAuthorRole && fallback?.contentType !== "칼럼" && fallback) {
      corrected = { ...fallback, reason: "한동대 교수 필자 근거가 없는 칼럼 판정을 이전 판정으로 복원함" };
    }
    const title = `${row?.[2] ?? ""} ${row?.[10] ?? ""}`;
    if (item.group === "한동대 교수 저서" && !hasBookSignal(title)) {
      corrected = { ...(fallbackById.get(id) ?? item), reason: "저서와 무관한 제목이 교수 저서 소제목으로 오염되어 이전 판정을 복원함" };
    }
    if (corrected.contentType !== "칼럼" && evidenceShowsOneOffFacultyAppearance(row, evidenceItem)) {
      return {
        ...corrected,
        decision: "제외",
        confidence: Math.max(Number(corrected.confidence ?? 0), 0.96),
        group: /포항/u.test(title) ? "포항·지역 일반" : "타 기관 행사",
        handongRole: "단순언급",
        bodyOverride: false,
        needsBody: false,
        oneOffFacultyAppearance: true,
        reason: "다른 기관 행사에서 한동대 교수가 일회성 좌장·패널·강연 역할만 맡아 제외함"
      };
    }
    return corrected;
  });
}

export async function finalQualityReview(rows, decisions, {
  ai,
  config,
  evidence = [],
  maxArticles = Number(process.env.FINAL_REVIEW_MAX ?? "120"),
  batchSize = Number(process.env.GROQ_FINAL_REVIEW_BATCH_SIZE ?? "6"),
  requestTokenBudget = Number(process.env.GROQ_FINAL_REVIEW_REQUEST_BUDGET ?? "5000"),
  resumeState,
  onCheckpoint = async () => {},
  onPauseCheck = async () => {},
  onProgress = () => {}
} = {}) {
  const ranked = rankQualityReviewCandidates(rows, decisions, { evidence });
  const candidates = ranked.slice(0, Math.max(0, maxArticles));
  // 상한 때문에 검수하지 못한 위험 기사 수를 결과 화면에 알린다.
  const skippedCandidates = ranked.length - candidates.length;
  if (!candidates.length) return { decisions: applyEvidenceProtectedIntellectualWorks(rows, consolidateEditorialGroups(rows, decisions), evidence, decisions), metrics: { candidates: 0, skippedCandidates, apiBatches: 0 } };
  const instructions = qualityInstructions(config);
  const promptCandidates = candidates.map(compactQualityCandidate);
  const batches = packByTokenBudget(promptCandidates, {
    maxItems: batchSize,
    tokenBudget: requestTokenBudget,
    optionsFor: input => ({ instructions, input: JSON.stringify(input), schema: qualitySchema })
  });
  const batchIds = batches.map(batch => batch.map(item => item.id));
  const savedById = new Map((resumeState?.results ?? []).filter(Array.isArray).flat().filter(Boolean).map(item => [String(item.id), item]));
  const results = batches.map((batch, index) => {
    const saved = batch.map(item => savedById.get(String(item.id)));
    return Array.isArray(saved) && saved.length === batch.length && saved.every(Boolean) ? repairedBatch(batch, saved) : null;
  });
  const candidateIdSet = new Set(promptCandidates.map(item => String(item.id)));
  const formatFailureIds = new Set((resumeState?.formatFailureIds ?? []).map(String).filter(id => candidateIdSet.has(id)));
  const incompleteResponseIds = new Set((resumeState?.incompleteResponseIds ?? []).map(String).filter(id => candidateIdSet.has(id)));
  const quotaSkippedIds = new Set((resumeState?.quotaSkippedIds ?? []).map(String).filter(id => candidateIdSet.has(id)));
  let completed = results.filter(Boolean).length;
  onProgress({ completed, total: batches.length });
  for (let index = 0; index < batches.length; index++) {
    if (results[index]) continue;
    await onPauseCheck();
    const batch = batches[index];
    const input = batch.filter(item => !savedById.has(String(item.id)));
    const fresh = input.length ? await requestWithAdaptiveSplit(input, {
      request: async current => {
        let response;
        try { response = await ai.structuredResponse({
          instructions,
          input: JSON.stringify(current),
          schema: qualitySchema,
          schemaName: "final_quality_review",
          reasoningEffort: "medium",
          validate: value => { if (!Array.isArray(value?.decisions)) throw new Error("최종 품질 검수 결과 형식이 올바르지 않습니다."); }
        }); } catch (error) {
          // 모든 검수 모델이 일일 한도에 막히면 남은 기사는 검수 전 판정을 유지한다.
          if (isQuotaError(error)) {
            for (const article of current) quotaSkippedIds.add(String(article.id));
            return repairedBatch(current, []);
          }
          if (!error?.outputFormat || current.length !== 1) throw error;
          formatFailureIds.add(String(current[0].id));
          return repairedBatch(current, []);
        }
        const returnedIds = new Set(response.decisions.map(item => String(item?.id)));
        for (const article of current) if (!returnedIds.has(String(article.id))) incompleteResponseIds.add(String(article.id));
        return repairedBatch(current, response.decisions);
      },
      merge: (left, right) => [...left, ...right]
    }) : [];
    for (const item of fresh) savedById.set(String(item.id), item);
    results[index] = repairedBatch(batch, batch.map(item => savedById.get(String(item.id))));
    completed++;
    await onCheckpoint({ candidateIds: promptCandidates.map(item => item.id), batchIds, results, formatFailureIds: [...formatFailureIds], incompleteResponseIds: [...incompleteResponseIds], quotaSkippedIds: [...quotaSkippedIds] });
    onProgress({ completed, total: batches.length });
  }
  const reviewedByRepresentative = new Map(results.flat().map(item => [String(item.id), { ...item, needsBody: false }]));
  const { idsByRepresentative } = deduplicateArticles(rows);
  const reviewedById = new Map();
  for (const [representativeId, ids] of idsByRepresentative) {
    const reviewed = reviewedByRepresentative.get(representativeId);
    if (!reviewed) continue;
    for (const id of ids) reviewedById.set(String(id), { ...reviewed, id: String(id) });
  }
  const updated = decisions.map(item => reviewedById.has(String(item.id)) ? { ...item, ...reviewedById.get(String(item.id)) } : item);
  const editorialConsolidated = consolidateEditorialGroups(rows, updated);
  return { decisions: applyEvidenceProtectedIntellectualWorks(rows, editorialConsolidated, evidence, decisions), metrics: { candidates: candidates.length, skippedCandidates, apiBatches: batches.length, formatFailures: formatFailureIds.size, formatFailureIds: [...formatFailureIds], incompleteResponses: incompleteResponseIds.size, incompleteResponseIds: [...incompleteResponseIds], quotaSkipped: quotaSkippedIds.size, quotaSkippedIds: [...quotaSkippedIds] } };
}
