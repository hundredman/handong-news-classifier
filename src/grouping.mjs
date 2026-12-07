import { EVENT_FORMAT_TOKENS, FUNCTION_TOKENS, UMBRELLA_TOKENS } from "./generic-tokens.mjs";
import { applyTitleFirstPolicy, articleForPrompt, articlePromptsWithContext, deduplicateArticles, directlyMentionsHandong, isSubtitleOnlyFacultyAppearance, sameTitleEvent, titleMentionsHandong, titleSimilarity } from "./classifier.mjs";
import { packByTokenBudget, requestWithAdaptiveSplit } from "./batching.mjs";
import { universityNames } from "./official-news.mjs";
import { isQuotaError } from "./quota.mjs";

const groupingSchema = {
  type: "object", additionalProperties: false, properties: { groups: { type: "array", items: { type: "object", additionalProperties: false, properties: { name: { type: "string" }, ids: { type: "array", items: { type: "string" } } }, required: ["name", "ids"] } } }, required: ["groups"]
};
const assignmentSchema = {
  type: "object", additionalProperties: false, properties: { assignments: { type: "array", items: { type: "object", additionalProperties: false, properties: { id: { type: "string" }, group: { type: "string" } }, required: ["id", "group"] } } }, required: ["assignments"]
};
const BROAD_GROUP_TOKENS = new Set([
  "한동대", "한동대학교", "일반", "기타", "그외", "관련", "주요", "지역", "사회", "기술", "교육",
  "정치", "교회", "뉴스", "대학", "경제", "포항", "문화", "건강", "환경", "친환경", "스포츠",
  "혁신", "창업", "소셜벤처", "기사", "소식", "이슈", "행사", "사업", "활동", "프로그램", "보도"
]);

const broadGroupName = value => {
  const name = String(value ?? "").trim();
  if (/(?:^|\s)(?:기타|그\s*외)(?:\s|$)/i.test(name) || /^(?:한동대\s*)?(?:사회|기술|교육|정치|일반|교회|뉴스|대학|경제|포항|문화|건강|환경|스포츠)(?:\s*(?:기사|소식|뉴스|이슈))?$/i.test(name)) return true;
  const tokens = name.normalize("NFKC").toLowerCase().replace(/한\s*동\s*(?:대학교|대)/gu, " 한동대 ").match(/[0-9]+|[a-z]{2,}|[가-힣]{2,}/giu) ?? [];
  return tokens.length > 0 && tokens.every(token => BROAD_GROUP_TOKENS.has(token));
};

const ROUNDUP_ENTITY_PATTERN = /([0-9A-Za-z가-힣-]{2,24}(?:캠퍼스|사업단|센터|연구원|연구소|아카데미|프로젝트|리빙랩|임팩트|피스))/gu;

function hasBookSignal(value) {
  return /(?:신간|도서|저서|출간)|(?:^|[^0-9A-Za-z가-힣])책(?:을|이|의|과|은|는|에서)?(?=$|[^0-9A-Za-z가-힣])/u.test(String(value ?? ""));
}

export function multiTopicRoundupGroup(articleOrRow) {
  const title = String(Array.isArray(articleOrRow) ? articleOrRow?.[2] : articleOrRow?.title ?? "")
    .normalize("NFKC")
    .replace(/^\s*\[[^\]]+\]\s*/, "")
    .trim();
  if (!/(?:\s\/\s|｜)/u.test(title)) return "";
  const parts = title.split(/\s*(?:\/|｜)\s*/u).map(part => part.trim()).filter(Boolean);
  if (parts.length < 2 || parts.some(part => part.length < 5)) return "";
  const names = [];
  for (const part of parts.slice(0, 3)) {
    const matches = [...part.matchAll(ROUNDUP_ENTITY_PATTERN)].map(match => match[1])
      .map(value => value.replace(/^한동(?:대학교|대)\s*/u, ""));
    const name = matches.find(value => !/^(?:한동대|대학교|지역|고교생)/u.test(value));
    if (name && !names.includes(name)) names.push(name);
  }
  return names.length >= 2 ? `${names.join("·")} 주요 소식` : "한동대 복수 주제 소식";
}

export function exclusionTopic(value) {
  const text = String(value ?? "").normalize("NFKC");
  if (/(?:교회|교계|기독|성경|신앙|선교|복음|목회)/u.test(text)) return "교계·선교";
  if (/(?:노동|노조|노란봉투|파업|근로|고용|노동법)/u.test(text)) return "노동·법률";
  if (/(?:대입|입시|대학|학자금|교사|교육|연수|아카데미)/u.test(text)) return "교육·대학";
  if (/(?:부동산|아파트|경제|금융|증시|주식|기업)/u.test(text)) return "경제·부동산";
  if (/(?:AI|인공지능|로봇|과학|기술|연구|개발|데이터)/iu.test(text)) return "기술·연구";
  if (/(?:방송|미디어|뉴스투데이|언론)/u.test(text)) return "방송·미디어";
  if (/(?:청소년|도시|시민|공공기관|지역|포항|경북)/u.test(text)) return "지역·사회";
  if (/(?:건강|생활|문화|도서|출간|신간)/u.test(text)) return "사회·생활·문화";
  return "";
}

function broadExclusionGroupName(value) {
  const name = String(value ?? "").trim();
  if (broadGroupName(name) || /^(?:교계·선교|노동·법률|교육·대학|경제·부동산|기술·연구|방송·미디어|지역·사회|사회·생활·문화)$/u.test(name)) return true;
  return name.length <= 24 && Boolean(exclusionTopic(name)) && !/(?:대회|캠프|아카데미|포럼|간담회|세미나|토론회|설명회|특강|교육|워크숍|학술대회|장학금|선발|수상|출시|런칭|개원|성료|프로젝트|거점\s*구축)/u.test(name);
}

export function consolidateSingletonExclusionGroups(rows, decisions) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const originalExcluded = decisions.filter(item => item.decision === "제외");
  const originalCounts = new Map();
  for (const item of originalExcluded) originalCounts.set(String(item.group ?? "").trim(), (originalCounts.get(String(item.group ?? "").trim()) ?? 0) + 1);
  const reusableByTopic = new Map();
  for (const [group, count] of originalCounts) {
    if (count < 2 || !broadExclusionGroupName(group)) continue;
    const topic = exclusionTopic(group);
    const current = reusableByTopic.get(topic);
    if (topic && (!current || count > current.count)) reusableByTopic.set(topic, { group, count });
  }
  const topicalReplacementById = new Map();
  for (const item of originalExcluded) {
    const group = String(item.group ?? "").trim();
    if (!broadExclusionGroupName(group)) continue;
    const row = rowById.get(String(item.id));
    const articleTopic = exclusionTopic(`${row?.[2] ?? ""} ${row?.[10] ?? ""}`);
    const groupTopic = exclusionTopic(group);
    const target = reusableByTopic.get(articleTopic)?.group;
    if (articleTopic && groupTopic && articleTopic !== groupTopic && target && target !== group) topicalReplacementById.set(String(item.id), target);
  }
  const topicAdjusted = decisions.map(item => {
    const replacement = topicalReplacementById.get(String(item.id));
    return replacement ? { ...item, group: replacement, reason: `제외 기사의 실제 주제에 맞는 주간 공통 범주 '${replacement}'로 재배치함` } : item;
  });
  const excluded = topicAdjusted.filter(item => item.decision === "제외");
  const counts = new Map();
  for (const item of excluded) counts.set(String(item.group ?? "").trim(), (counts.get(String(item.group ?? "").trim()) ?? 0) + 1);
  const singletonByTopic = new Map();
  for (const item of excluded) {
    const group = String(item.group ?? "").trim();
    if (counts.get(group) !== 1) continue;
    const row = rowById.get(String(item.id));
    const topic = exclusionTopic(`${group} ${row?.[2] ?? ""} ${row?.[10] ?? ""}`);
    if (!topic) continue;
    if (!singletonByTopic.has(topic)) singletonByTopic.set(topic, []);
    singletonByTopic.get(topic).push(String(item.id));
  }
  const replacementById = new Map();
  for (const [topic, ids] of singletonByTopic) {
    const replacement = reusableByTopic.get(topic)?.group ?? (ids.length >= 2 ? topic : "");
    if (!replacement) continue;
    for (const id of ids) replacementById.set(id, replacement);
  }
  return topicAdjusted.map(item => {
    const replacement = replacementById.get(String(item.id));
    if (!replacement || replacement === item.group) return item;
    return { ...item, group: replacement, reason: `단독 제외 소제목을 주간 공통 범주 '${replacement}'로 통합함` };
  });
}

function comparableGroupName(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/초등생/g, "초등학생")
    .replace(/([가-힣]{2,})(?:특별자치|광역)?(?:시|군|도)(?=\s|$)/g, "$1")
    .replace(/한\s*동\s*(?:대학교|대)/g, "")
    .replace(/[^0-9a-z가-힣]/g, "");
}

export function groupNameSimilarity(left, right) {
  const a = comparableGroupName(left);
  const b = comparableGroupName(right);
  if (Math.min(a.length, b.length) < 6) return 0;
  if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) / Math.max(a.length, b.length);
  const grams = value => new Set(Array.from({ length: value.length - 1 }, (_, index) => value.slice(index, index + 2)));
  const aGrams = grams(a);
  const bGrams = grams(b);
  const shared = [...aGrams].filter(value => bGrams.has(value)).length;
  return (2 * shared) / (aGrams.size + bGrams.size);
}

const GENERIC_EVENT_TOKENS = new Set([
  ...FUNCTION_TOKENS, ...EVENT_FORMAT_TOKENS, ...UMBRELLA_TOKENS,
  "관련", "기사", "소식", "뉴스", "지역", "전국", "학생", "대상", "참가", "참여", "지원", "제공",
  "운영", "실시", "진행", "개최", "성료", "추진", "본격", "활용", "기반", "과정", "프로그램",
  "교육", "사업", "활동", "공동", "글로벌", "인재", "육성", "위한", "통해", "함께",
  // 여러 사건에 반복되는 사업·인물·연결어. 이것만 같으면 같은 사건으로 보지 않는다.
  "글로컬", "글로컬대학", "30", "alliance", "얼라이언스", "박성진", "총장", "스타트업", "연계", "네트워크", "협력", "환동해", "소셜벤처",
  "워크숍", "특강", "포럼", "세미나", "간담회", "캠프", "게임", "게이미피케이션", "현장"
]);

// 같은 사건을 가리키는 표현 차이를 하나의 토큰으로 맞추는 일반 규칙이다.
// 특정 주의 기사만 억지로 합치는 규칙은 넣지 않고, 여러 주에 반복되는 표현만 추가한다.
const EVENT_TOKEN_NORMALIZERS = [
  [/해양\s*(?:쓰레기|폐기물)/g, " 해양 폐기물 "],
  [/바다\s*유리/g, " 바다유리 "],
  [/(오션피스|리빙랩|자율전공|장학금|신입생|수시|교수|저서|출간)/g, " $1 "],
  [/한\s*동\s*(?:대학교|대)(?:서|에서)?/g, " "],
  [/([가-힣]{2,})(?:서|에서)(?=\s|[,·'’‘“”"]|$)/g, "$1 "],
  [/([가-힣]{2,})(?:특별자치|광역)?(?:시|군|도)(?=\s|[,·'’‘“”"]|$)/g, "$1 "],
  [/([가-힣]{2,})초(?:등학교)?(?=\s|[,·'’‘“”"]|$)/g, "$1 초등 "],
  [/초등(?:학생|생|학교)?/g, " 초등 "],
  [/영어\s*(?:몰입\s*)?(?:체험\s*학습|교육)/g, " 영어체험학습 "],
  [/영어체험학습/g, " 영어체험학습 "],
  [/(?:원스톱|통합)?\s*학생\s*지원\s*체계|학생\s*(?:진로\s*[·ㆍ/]?\s*심리\s*)?(?:아우르는\s*)?통합\s*지원\s*체계|통합\s*지원\s*체계/g, " 학생지원체계 "],
  [/진로\s*상담/g, " 진로 진로상담 "]
];

export function eventTokens(value) {
  const normalized = EVENT_TOKEN_NORMALIZERS
    .reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), String(value ?? "").normalize("NFKC").toLowerCase())
    .replace(/[^0-9a-z가-힣]+/gi, " ");
  return new Set((normalized.match(/[0-9]+|[a-z]{2,}|[가-힣]{2,}/gi) ?? [])
    .filter(token => !GENERIC_EVENT_TOKENS.has(token)));
}

function eventTextForRow(row) {
  return `${row?.[2] ?? ""} ${row?.[10] ?? ""}`;
}

function distinctiveEventToken(token) {
  return token.length >= 5 || /^[0-9]{3,}$/.test(token) || /^[a-z][a-z0-9-]{2,}$/i.test(token);
}

export function buildEventProfile(groupName, members, rowById) {
  const counts = new Map();
  const available = members.map(item => rowById.get(String(item.id))).filter(Boolean);
  for (const row of available) {
    for (const token of eventTokens(eventTextForRow(row))) counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  const frequentThreshold = Math.max(1, Math.ceil(available.length * 0.35));
  const core = new Set([
    ...eventTokens(groupName),
    ...[...counts].filter(([, count]) => count >= frequentThreshold).map(([token]) => token)
  ]);
  return { core, hasDistinctive: [...core].some(distinctiveEventToken) };
}

function articleMatchesEventProfile(row, profile) {
  if (!row || !profile.hasDistinctive) return false;
  const tokens = eventTokens(eventTextForRow(row));
  const shared = [...profile.core].filter(token => tokens.has(token));
  return shared.length >= 2 && shared.some(distinctiveEventToken);
}

function titleMentionsOtherUniversity(row) {
  const title = String(row?.[2] ?? "").normalize("NFKC").replace(/한\s*동\s*(?:대학교|대)/giu, " ");
  return /(?:[가-힣A-Za-z]{2,}(?:대학교|대))(?:는|은|가|이|,|·|\s|$)/u.test(title);
}

function canonicalMixedGroupName(value) {
  return String(value ?? "").trim().replace(/\s+(?:실시|개최|성료|추진|운영)$/u, "").trim();
}

function stronglyRelatedTitles(left, right) {
  const similarity = titleSimilarity(left, right);
  return similarity >= 0.72 || (similarity >= 0.4 && sameTitleEvent(left, right));
}

function chooseClusterGroup(members, rowById) {
  const scores = new Map();
  for (const item of members) {
    const group = String(item.group ?? "").trim();
    if (!group) continue;
    const row = rowById.get(String(item.id));
    const titleEvidence = item.decision === "분류" && titleMentionsHandong(row);
    const subtitleEvidence = item.decision === "분류" && members.length <= 3 && directlyMentionsHandong(row);
    const current = scores.get(group) ?? { count: 0, evidence: 0, relevance: 0 };
    current.count++;
    current.relevance += groupNameSimilarity(group, eventTextForRow(row));
    if (titleEvidence || subtitleEvidence || item.bodyOverride === true || item.officialSource === true) current.evidence++;
    scores.set(group, current);
  }
  return [...scores]
    .sort((left, right) => right[1].evidence - left[1].evidence || (right[1].relevance / right[1].count) - (left[1].relevance / left[1].count) || right[1].count - left[1].count || right[0].length - left[0].length)
    .map(([group]) => group)[0] ?? "내용 확인 필요";
}

function titleCentersOtherUniversity(row) {
  const withoutHandong = String(row?.[2] ?? "")
    .normalize("NFKC")
    .replace(/한\s*동\s*(?:대학교|대)|handong/gi, " ");
  return /(?:^|[\s[(‘’“”"'])(?:[가-힣]{2,12})(?:대학교|대학|대)(?=\s|[,·:;)'’‘“”"\-]|$)/u.test(withoutHandong);
}

function reconcileStrongTitleClusters(rows, decisions) {
  if (rows.length < 2 || decisions.length < 2) return decisions;
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const available = decisions.filter(item => rowById.has(String(item.id)));
  const parent = new Map(available.map(item => [String(item.id), String(item.id)]));
  const find = id => {
    let current = id;
    while (parent.get(current) !== current) current = parent.get(current);
    let cursor = id;
    while (parent.get(cursor) !== current) {
      const next = parent.get(cursor);
      parent.set(cursor, current);
      cursor = next;
    }
    return current;
  };
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot);
  };
  for (let left = 0; left < available.length; left++) {
    const leftRow = rowById.get(String(available[left].id));
    for (let right = left + 1; right < available.length; right++) {
      const rightRow = rowById.get(String(available[right].id));
      if ((available[left].decision !== "분류" && titleCentersOtherUniversity(leftRow)) ||
        (available[right].decision !== "분류" && titleCentersOtherUniversity(rightRow))) continue;
      if (stronglyRelatedTitles(leftRow?.[2], rightRow?.[2])) union(String(available[left].id), String(available[right].id));
    }
  }
  const clusters = new Map();
  for (const item of available) {
    const root = find(String(item.id));
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(item);
  }
  const reconciledById = new Map();
  for (const members of clusters.values()) {
    if (members.length < 2) continue;
    const decisionsInCluster = new Set(members.map(item => item.decision));
    const groupsInCluster = new Set(members.map(item => String(item.group ?? "").trim()).filter(Boolean));
    if (decisionsInCluster.size === 1 && groupsInCluster.size <= 1) continue;
    // 같은 행사 기사 하나를 본문으로 확인해 '다른 기관 행사의 일회성 강연·패널'로 제외했다면,
    // 다른 기사의 본문 재검토 포함 판정만으로 묶음 전체를 다시 포함하지 않는다(제목·공식 근거는 그대로 인정).
    const oneOffAppearance = members.some(item => item.oneOffFacultyAppearance === true);
    const hasStrongIncludedEvidence = members.some(item => {
      if (item.decision !== "분류") return false;
      const row = rowById.get(String(item.id));
      return titleMentionsHandong(row) || item.officialSource === true ||
        (!oneOffAppearance && item.bodyOverride === true && ["핵심주체", "공동주체", "직접활동", "동문"].includes(item.handongRole)) ||
        (item.contentType === "칼럼" && ["총장", "교수"].includes(item.handongAuthorRole));
    });
    const hasSubtitleOnlyHandongEvidence = members.some(item => {
      if (item.decision !== "분류" || item.bodyOverride === true || item.officialSource === true) return false;
      const row = rowById.get(String(item.id));
      return !titleMentionsHandong(row) && directlyMentionsHandong(row);
    });
    const onlyExternalFacultyAppearance = hasSubtitleOnlyHandongEvidence && !hasStrongIncludedEvidence && members
      .filter(item => item.decision === "분류")
      .every(item => isSubtitleOnlyFacultyAppearance(articleForPrompt(rowById.get(String(item.id)))));
    const finalDecision = hasStrongIncludedEvidence
      ? "분류"
      : onlyExternalFacultyAppearance || oneOffAppearance ? "제외"
      : decisionsInCluster.size > 1 ? clusterDecision([{ members }], rowById) : members[0].decision;
    const finalGroup = chooseClusterGroup(members, rowById);
    const evidenceTitle = rowById.get(String(members.find(item => item.decision === "분류")?.id))?.[2];
    for (const item of members) {
      reconciledById.set(String(item.id), {
        ...item,
        decision: finalDecision,
        confidence: finalDecision === "분류"
          ? Math.max(Number(item.confidence ?? 0), 0.9)
          : finalDecision === "미분류" ? Math.min(Number(item.confidence ?? 0.79), 0.79) : item.confidence,
        group: finalGroup,
        reason: finalDecision === "제외" && (onlyExternalFacultyAppearance || oneOffAppearance)
          ? `다른 기관 행사에 한동대 교수·명예교수가 일회성 참여한 '${finalGroup}' 동일 사건을 제외함`
          : finalDecision === "미분류" && hasSubtitleOnlyHandongEvidence
          ? `제목상 다른 기관 행사이며 부제목의 한동대 교수 초청만으로 관련성을 확정하기 어려워 '${finalGroup}' 동일 사건을 미분류 처리함`
          : `부제목 차이보다 강한 제목 유사도를 우선해 '${finalGroup}' 동일 사건으로 통합${evidenceTitle ? ` ('${evidenceTitle}' 근거)` : ""}`
      });
    }
  }
  return decisions.map(item => reconciledById.get(String(item.id)) ?? item);
}

export function reconcileMixedEventGroups(rowsOrDecisions, decisionsOrThreshold, maybeThreshold = 0.82) {
  const articleAware = Array.isArray(decisionsOrThreshold);
  const rows = articleAware ? rowsOrDecisions : [];
  const decisions = articleAware ? decisionsOrThreshold : rowsOrDecisions;
  const threshold = articleAware ? maybeThreshold : (Number.isFinite(decisionsOrThreshold) ? decisionsOrThreshold : 0.82);
  const includedGroups = [...new Set(decisions.filter(item => item.decision === "분류" && item.group && !broadGroupName(item.group)).map(item => item.group))];
  const excludedGroups = [...new Set(decisions.filter(item => item.decision === "제외" && item.group && !broadGroupName(item.group)).map(item => item.group))];
  const matches = [];
  for (const included of includedGroups) {
    for (const excluded of excludedGroups) {
      const similarity = groupNameSimilarity(included, excluded);
      if (similarity >= threshold) matches.push({ included, excluded, similarity, canonical: included });
    }
  }
  if (rows.length) {
    const rowById = new Map(rows.map(row => [String(row[0]), row]));
    const membersByGroup = decisionName => new Map([...new Set(decisions.filter(item => item.decision === decisionName && item.group).map(item => item.group))]
      .map(group => [group, decisions.filter(item => item.decision === decisionName && item.group === group)]));
    const includedMembers = membersByGroup("분류");
    const excludedMembers = membersByGroup("제외");
    for (const excluded of excludedGroups) {
      if (matches.some(match => match.excluded === excluded)) continue;
      const profile = buildEventProfile(excluded, excludedMembers.get(excluded) ?? [], rowById);
      const otherUniversityEvent = (excludedMembers.get(excluded) ?? [])
        .some(item => titleMentionsOtherUniversity(rowById.get(String(item.id))));
      for (const included of includedGroups) {
        const nameSimilarity = groupNameSimilarity(included, excluded);
        if (nameSimilarity < 0.4) continue;
        const includedIds = (includedMembers.get(included) ?? [])
          .filter(item => {
            const row = rowById.get(String(item.id));
            if (otherUniversityEvent && titleMentionsHandong(row)) return false;
            return articleMatchesEventProfile(row, profile);
          })
          .map(item => String(item.id));
        if (!includedIds.length) continue;
        matches.push({
          included,
          excluded,
          includedIds: new Set(includedIds),
          similarity: includedIds.length + (nameSimilarity / 10),
          canonical: canonicalMixedGroupName(excluded) || excluded
        });
      }
    }
  }
  const bestByExcluded = new Map();
  for (const match of matches.sort((a, b) => b.similarity - a.similarity)) {
    if (!bestByExcluded.has(match.excluded)) bestByExcluded.set(match.excluded, match);
  }
  if (!bestByExcluded.size) return reconcileStrongTitleClusters(rows, decisions);
  const includedMatchById = new Map();
  for (const match of bestByExcluded.values()) {
    const candidates = decisions.filter(item => item.decision === "분류" && item.group === match.included &&
      (!match.includedIds || match.includedIds.has(String(item.id))));
    for (const item of candidates) if (!includedMatchById.has(String(item.id))) includedMatchById.set(String(item.id), match);
  }
  const groupReconciled = decisions.map(item => {
    if (item.decision === "분류" && item.officialSource === true) return item;
    const match = item.decision === "제외" ? bestByExcluded.get(item.group) : includedMatchById.get(String(item.id));
    if (!match) return item;
    return {
      ...item,
      decision: "미분류",
      confidence: Math.min(Number(item.confidence ?? 0.79), 0.79),
      group: match.canonical,
      reason: `분류·제외 양쪽에 '${match.canonical}'과 같은 사건 기사들이 있어 함께 최종 확인하도록 미분류 처리함`
    };
  });
  return reconcileStrongTitleClusters(rows, groupReconciled);
}

export function groupRecords(decisions) {
  const records = new Map();
  for (const item of decisions) {
    const name = String(item.group ?? "").trim();
    if (!name || broadGroupName(name)) continue;
    const key = `${item.decision}\t${name}`;
    if (!records.has(key)) records.set(key, { key, decision: item.decision, name, members: [] });
    records.get(key).members.push(item);
  }
  return [...records.values()];
}

export function sharedEventTokens(left, right) {
  const shared = new Set();
  for (const leftToken of left) {
    for (const rightToken of right) {
      if (leftToken === rightToken) shared.add(leftToken);
      else if (Math.min(leftToken.length, rightToken.length) >= 2 &&
        (leftToken.includes(rightToken) || rightToken.includes(leftToken))) {
        shared.add(leftToken.length >= rightToken.length ? leftToken : rightToken);
      }
    }
  }
  return [...shared];
}

const SERVICE_DESCRIPTOR = "(?:서비스|앱|애플리케이션|어플|플랫폼|프로그램|캠페인|시스템|챗봇)";
const QUOTE = "[‘’“”\"']";
const NAMED_SERVICE_PATTERNS = [
  new RegExp(`${QUOTE}\\s*([^‘’“”"']{1,20}?)\\s*${QUOTE}\\s*${SERVICE_DESCRIPTOR}`, "gu"),
  new RegExp(`${SERVICE_DESCRIPTOR}\\s*${QUOTE}\\s*([^‘’“”"']{1,20}?)\\s*${QUOTE}`, "gu"),
  new RegExp(`([가-힣A-Za-z0-9]{1,12})\\s*\\([A-Za-z0-9]{2,15}\\)\\s*${SERVICE_DESCRIPTOR}`, "gu")
];

// '집(zip) 서비스'와 "서비스 '집'"처럼 따옴표·영문 병기가 달라도 같은 이름의 서비스·앱·캠페인을 찾는다.
export function namedServices(value) {
  const text = String(value ?? "").normalize("NFKC");
  const names = new Set();
  for (const pattern of NAMED_SERVICE_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1].replace(/\([^)]*\)/gu, "").replace(/\s+/gu, "").toLowerCase();
      if (name) names.add(name);
    }
  }
  return names;
}

function recordText(record, rowById) {
  return record.members.map(item => eventTextForRow(rowById.get(String(item.id))));
}

function recordsShareNamedService(left, right, rowById) {
  const leftNames = new Set(recordText(left, rowById).flatMap(text => [...namedServices(text)]));
  const sharedNames = new Set(recordText(right, rowById).flatMap(text => [...namedServices(text)]).filter(name => leftNames.has(name)));
  if (!sharedNames.size) return false;
  const topicTokens = record => new Set(recordText(record, rowById).flatMap(text => [...eventTokens(text)])
    .filter(token => !sharedNames.has(token) && !new RegExp(`^${SERVICE_DESCRIPTOR}$`, "u").test(token)));
  const leftTokens = topicTokens(left);
  // 서비스 이름이 같고 주제어도 하나 이상 겹쳐야 같은 사건으로 본다.
  return [...topicTokens(right)].some(token => leftTokens.has(token) && !/^[0-9]+$/u.test(token));
}

function recordUniversities(record, rowById) {
  const names = new Set(universityNames(record.name));
  for (const item of record.members) for (const name of universityNames(rowById.get(String(item.id))?.[2])) names.add(name);
  return names;
}

export function recordsShareWeeklyTopic(left, right, rowById, profileByKey = new Map(), tokenFrequency = new Map()) {
  // 서로 다른 대학과의 협력(예: 바이올라대 방문과 아주사퍼시픽대 방문)은 형식이 같아도 다른 사건이다.
  const leftUniversities = recordUniversities(left, rowById);
  const rightUniversities = recordUniversities(right, rowById);
  if (leftUniversities.size && rightUniversities.size && ![...leftUniversities].some(name => rightUniversities.has(name))) return false;
  if (recordsShareNamedService(left, right, rowById)) return true;
  const leftQuoted = dominantQuotedEventName(left, rowById);
  const rightQuoted = dominantQuotedEventName(right, rowById);
  if (leftQuoted && rightQuoted && leftQuoted !== rightQuoted) {
    const crossEventMatch = left.members.some(leftItem => right.members.some(rightItem =>
      sameTitleEvent(rowById.get(String(leftItem.id))?.[2], rowById.get(String(rightItem.id))?.[2])));
    if (!crossEventMatch && groupNameSimilarity(leftQuoted, rightQuoted) < 0.72) return false;
  }
  const nameSimilarity = groupNameSimilarity(left.name, right.name);
  if (nameSimilarity >= 0.78) return true;
  const leftComparable = comparableGroupName(left.name);
  const rightComparable = comparableGroupName(right.name);
  const shortNameExtension = left.decision === right.decision && Math.min(leftComparable.length, rightComparable.length) >= 4 &&
    (leftComparable.includes(rightComparable) || rightComparable.includes(leftComparable)) &&
    Math.min(leftComparable.length, rightComparable.length) / Math.max(leftComparable.length, rightComparable.length) >= 0.65;
  if (shortNameExtension) return true;
  const leftProfile = profileByKey.get(left.key) ?? buildEventProfile(left.name, left.members, rowById);
  const rightProfile = profileByKey.get(right.key) ?? buildEventProfile(right.name, right.members, rowById);
  const shared = sharedEventTokens(leftProfile.core, rightProfile.core);
  const sharedAnchor = shared.some(token => token.length >= 4 || /^[0-9]{3,}$/u.test(token));
  const leftNameTokens = eventTokens(left.name);
  const rightNameTokens = eventTokens(right.name);
  const exactNameShared = [...leftNameTokens].filter(token => rightNameTokens.has(token));
  const exactTopicShared = [...leftProfile.core].filter(token => rightProfile.core.has(token));
  const rareNameAnchor = exactNameShared.some(token => token.length >= 4 && (tokenFrequency.get(token) ?? Infinity) <= 2);
  const rareTopicAnchor = exactTopicShared.some(token => token.length >= 4 && (tokenFrequency.get(token) ?? Infinity) <= 2);
  if (rareTopicAnchor && exactTopicShared.some(token => token.length >= 7)) return true;
  if (left.decision === right.decision && rareNameAnchor && (exactTopicShared.length >= 2 || exactNameShared.length === 1)) return true;
  if (left.decision === right.decision && rareTopicAnchor && exactTopicShared.length >= 2) return true;
  if (left.decision === right.decision && nameSimilarity >= 0.1 && exactTopicShared.length >= 2 && exactTopicShared.some(token => token.length >= 3)) return true;
  if (nameSimilarity >= 0.55 && shared.length >= 2 && sharedAnchor) return true;
  if (nameSimilarity < 0.4 || shared.length < 2 || !sharedAnchor) return false;
  return left.members.some(leftItem => {
    const leftTitle = rowById.get(String(leftItem.id))?.[2];
    return right.members.some(rightItem => sameTitleEvent(leftTitle, rowById.get(String(rightItem.id))?.[2]));
  });
}

function dominantQuotedEventName(record, rowById) {
  const counts = new Map();
  for (const item of record.members) {
    const row = rowById.get(String(item.id));
    for (const name of quotedEventNames(eventTextForRow(row))) {
      const normalized = name.normalize("NFKC").toLowerCase();
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
  }
  const threshold = Math.max(2, Math.ceil(record.members.length * 0.35));
  return [...counts].filter(([, count]) => count >= threshold)
    .sort((left, right) => right[1] - left[1] || right[0].length - left[0].length)[0]?.[0] ?? "";
}

function splitIncoherentSpecificExclusionGroups(rows, decisions) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const membersByGroup = new Map();
  for (const item of decisions) {
    const group = String(item.group ?? "").trim();
    if (item.decision !== "제외" || !group || broadGroupName(group) || !rowById.has(String(item.id))) continue;
    if (!membersByGroup.has(group)) membersByGroup.set(group, []);
    membersByGroup.get(group).push(item);
  }
  const replacementById = new Map();
  for (const [group, members] of membersByGroup) {
    if (members.length < 3) continue;
    const profile = buildEventProfile(group, members, rowById);
    const directMatches = members.filter(item => {
      const row = rowById.get(String(item.id));
      if (articleMatchesEventProfile(row, profile)) return true;
      const shared = sharedEventTokens(profile.core, eventTokens(eventTextForRow(row)));
      return shared.length >= 2 && shared.some(token => token.length >= 3);
    });
    if (directMatches.length < 2) continue;
    for (const item of members) {
      if (directMatches.includes(item)) continue;
      const row = rowById.get(String(item.id));
      const fallback = exclusionTopic(`${row?.[2] ?? ""} ${row?.[10] ?? ""}`) || "기타 제외 기사";
      replacementById.set(String(item.id), fallback);
    }
  }
  return decisions.map(item => {
    const replacement = replacementById.get(String(item.id));
    if (!replacement || replacement === item.group) return item;
    return {
      ...item,
      group: replacement,
      reason: `구체적 제외 소제목 '${item.group}'과 제목 사건이 달라 '${replacement}' 범주로 분리함`
    };
  });
}

// 한동대 공식 뉴스와 이어진 묶음이 있으면 그 공식 제목을 소제목으로 쓴다. 생성된 넓은 이름('한동대 멘토링 프로그램')이 기사 수로 이겨도 공식 제목을 덮지 않는다.
function canonicalClusterGroup(records) {
  const officialName = record => record.members.some(item => item.officialId != null && String(item.officialTitle ?? "").trim() === String(record.name ?? "").trim());
  return [...records]
    .sort((left, right) => Number(officialName(right)) - Number(officialName(left)) ||
      right.members.length - left.members.length ||
      Number(right.decision === "분류") - Number(left.decision === "분류") ||
      right.name.length - left.name.length)
    .map(record => record.name)[0] ?? "내용 확인 필요";
}

function clusterDecision(records, rowById) {
  const members = records.flatMap(record => record.members);
  const counts = members.reduce((map, item) => map.set(item.decision, (map.get(item.decision) ?? 0) + 1), new Map());
  // Uniform pending clusters still need the relevance check below. An early return
  // here used to keep every copy pending even when its role was explicitly absent.
  if (counts.size === 1 && !counts.has("미분류")) return members[0].decision;
  if (counts.size === 1 && members.some(item => item.bodyOverride === true &&
    ["핵심주체", "공동주체", "직접활동", "동문"].includes(item.handongRole))) return "미분류";
  const included = counts.get("분류") ?? 0;
  // 한동대 역할이 '없음·단순언급'으로 판단된 미분류는 한동대 관련성이 애매한 기사가 아니므로 제외 쪽으로 센다.
  const excluded = members.filter(item => item.decision === "제외" ||
    (item.decision === "미분류" && ["없음", "단순언급"].includes(item.handongRole))).length;
  const total = members.length;
  const strongIncluded = members.some(item => item.decision === "분류" &&
    (item.officialSource === true ||
      (item.bodyOverride === true && ["핵심주체", "공동주체"].includes(item.handongRole)) ||
      titleMentionsHandong(rowById.get(String(item.id)))));
  if (strongIncluded || (included >= 2 && included / total >= 0.6)) return "분류";
  if (excluded >= 2 && excluded / total >= 0.75) return "제외";
  return "미분류";
}

const EVENT_LABEL_DESCRIPTORS = [
  "해양폐기물", "영어체험학습", "소셜벤처", "리빙랩", "로컬캠퍼스", "캠퍼스", "장학사업", "장학금",
  "해외봉사", "국제봉사", "봉사", "칼럼", "기고", "저서", "연구", "특강", "포럼", "교육", "개원",
  "개발", "수상", "협약", "성과"
];

function quotedEventNames(value) {
  return [...String(value ?? "").matchAll(/[‘’“”"']([^‘’“”"']{2,30})[‘’“”"']/gu)]
    .map(match => match[1].trim())
    .filter(name => name && !/^[가-힣]{1,3}$/u.test(name));
}

function sharesQuotedEventName(left, right) {
  const leftNames = new Set(quotedEventNames(left).map(name => name.normalize("NFKC").toLowerCase()));
  return quotedEventNames(right).some(name => leftNames.has(name.normalize("NFKC").toLowerCase()));
}

function specificGroupForTitleCluster(members, rowById, fallback) {
  const texts = members.map(item => eventTextForRow(rowById.get(String(item.id))));
  const quotedCounts = new Map();
  for (const text of texts) {
    for (const name of quotedEventNames(text)) quotedCounts.set(name, (quotedCounts.get(name) ?? 0) + 1);
  }
  const quoted = [...quotedCounts]
    .filter(([, count]) => count >= Math.max(Math.min(2, members.length), Math.ceil(members.length * 0.35)))
    .sort((left, right) => right[1] - left[1] || right[0].length - left[0].length)[0]?.[0];
  const descriptorCounts = EVENT_LABEL_DESCRIPTORS.map(descriptor => ({
    descriptor,
    count: texts.filter(text => text.includes(descriptor)).length
  })).filter(item => item.count >= Math.min(2, members.length));
  descriptorCounts.sort((left, right) => right.count - left.count || EVENT_LABEL_DESCRIPTORS.indexOf(left.descriptor) - EVENT_LABEL_DESCRIPTORS.indexOf(right.descriptor));
  if (!quoted) return fallback;
  const descriptor = descriptorCounts.find(item => !quoted.includes(item.descriptor))?.descriptor;
  const label = `${quoted}${descriptor ? ` ${descriptor}` : ""}`.trim();
  return label.length <= 24 ? label : quoted;
}

function separateMixedDecisionGroups(rows, decisions) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const membersByGroup = new Map();
  for (const item of decisions) {
    const group = String(item.group ?? "").trim();
    if (!group || !rowById.has(String(item.id))) continue;
    if (!membersByGroup.has(group)) membersByGroup.set(group, []);
    membersByGroup.get(group).push(item);
  }
  const replacementById = new Map();
  for (const [group, members] of membersByGroup) {
    if (new Set(members.map(item => item.decision)).size < 2) continue;
    const parent = members.map((_, index) => index);
    const find = index => {
      while (parent[index] !== index) {
        parent[index] = parent[parent[index]];
        index = parent[index];
      }
      return index;
    };
    const union = (left, right) => {
      const leftRoot = find(left);
      const rightRoot = find(right);
      if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
    };
    for (let left = 0; left < members.length; left++) {
      for (let right = left + 1; right < members.length; right++) {
        const leftTitle = rowById.get(String(members[left].id))?.[2];
        const rightTitle = rowById.get(String(members[right].id))?.[2];
        if (stronglyRelatedTitles(leftTitle, rightTitle) || sharesQuotedEventName(leftTitle, rightTitle)) union(left, right);
      }
    }
    const clusters = new Map();
    for (let index = 0; index < members.length; index++) {
      const root = find(index);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(members[index]);
    }
    for (const cluster of clusters.values()) {
      if (cluster.length === members.length || new Set(cluster.map(item => item.decision)).size !== 1) continue;
      const decisionName = cluster[0].decision;
      if (decisionName === "분류") continue;
      const eventText = cluster.map(item => eventTextForRow(rowById.get(String(item.id)))).join(" ");
      const replacement = specificGroupForTitleCluster(cluster, rowById, "") || exclusionTopic(eventText) || "기타 제외 기사";
      if (!replacement || replacement === group) continue;
      for (const item of cluster) replacementById.set(String(item.id), replacement);
    }
  }
  return decisions.map(item => {
    const replacement = replacementById.get(String(item.id));
    if (!replacement) return item;
    return {
      ...item,
      group: replacement,
      reason: `최종 제목 우선 판정으로 '${item.group}' 안에서 판정이 달라져 실제 제목 사건 '${replacement}'로 분리함`
    };
  });
}

function representativeClusterGroup(members, rowById) {
  const specific = specificGroupForTitleCluster(members, rowById, "");
  if (specific) return specific;
  const titles = members
    .map(item => String(rowById.get(String(item.id))?.[2] ?? "").replace(/^\s*\[[^\]]+\]\s*/u, "").replace(/^한\s*동\s*(?:대학교|대)\s*[,·:-]?\s*/u, "").trim())
    .filter(Boolean)
    .sort((left, right) => left.length - right.length);
  const title = titles[0] ?? "한동대 관련 기사";
  return title.length <= 30 ? title : `${title.slice(0, 29).trim()}…`;
}

function splitIncoherentIncludedGroups(rows, decisions) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const membersByGroup = new Map();
  for (const item of decisions) {
    const group = String(item.group ?? "").trim();
    if (item.decision !== "분류" || !group || !rowById.has(String(item.id)) || multiTopicRoundupGroup(rowById.get(String(item.id)))) continue;
    if (!membersByGroup.has(group)) membersByGroup.set(group, []);
    membersByGroup.get(group).push(item);
  }
  const replacementById = new Map();
  for (const [group, members] of membersByGroup) {
    if (members.length < 6) continue;
    const parent = members.map((_, index) => index);
    const find = index => {
      while (parent[index] !== index) {
        parent[index] = parent[parent[index]];
        index = parent[index];
      }
      return index;
    };
    const union = (left, right) => {
      const leftRoot = find(left);
      const rightRoot = find(right);
      if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
    };
    for (let left = 0; left < members.length; left++) {
      for (let right = left + 1; right < members.length; right++) {
        const leftTitle = rowById.get(String(members[left].id))?.[2];
        const rightTitle = rowById.get(String(members[right].id))?.[2];
        if (stronglyRelatedTitles(leftTitle, rightTitle) || sharesQuotedEventName(leftTitle, rightTitle)) union(left, right);
      }
    }
    const rawClusters = new Map();
    for (let index = 0; index < members.length; index++) {
      const root = find(index);
      if (!rawClusters.has(root)) rawClusters.set(root, []);
      rawClusters.get(root).push(members[index]);
    }
    // 제목 표현만 다른 같은 사건은 나누지 않는다: 두 제목 군집이 4자 이상 고유 사건어를 포함해 2개 이상 겹치면 합친다.
    const initialClusters = [...rawClusters.values()];
    const initialProfiles = initialClusters.map(cluster => buildEventProfile("", cluster, rowById));
    const clusterParent = initialClusters.map((_, index) => index);
    const findCluster = index => {
      while (clusterParent[index] !== index) index = clusterParent[index];
      return index;
    };
    for (let left = 0; left < initialClusters.length; left++) {
      if (initialClusters[left].length < 2) continue;
      for (let right = left + 1; right < initialClusters.length; right++) {
        if (initialClusters[right].length < 2) continue;
        const shared = sharedEventTokens(initialProfiles[left].core, initialProfiles[right].core);
        if (shared.length >= 2 && shared.some(token => token.length >= 4)) clusterParent[findCluster(right)] = findCluster(left);
      }
    }
    const mergedClusters = new Map();
    initialClusters.forEach((cluster, index) => {
      const root = findCluster(index);
      if (!mergedClusters.has(root)) mergedClusters.set(root, []);
      mergedClusters.get(root).push(...cluster);
    });
    const sortedClusters = [...mergedClusters.values()].sort((left, right) => right.length - left.length);
    const substantialClusters = sortedClusters.filter(cluster => cluster.length >= 2);
    const dominantWithFewOutliers = substantialClusters.length === 1 && substantialClusters[0].length >= 4 &&
      substantialClusters[0].length / members.length >= 0.6 && sortedClusters.length - 1 <= Math.max(4, Math.ceil(members.length * 0.2));
    if ((!dominantWithFewOutliers && substantialClusters.length < 2) || substantialClusters.length > 5 ||
      substantialClusters.reduce((sum, cluster) => sum + cluster.length, 0) < members.length * 0.6) continue;
    // 한 기사짜리 군집은 큰 군집과 사건어가 충분히 겹치면 그 군집에 붙이고, 아니면 우세 군집이 있을 때만 따로 분리한다.
    const majorClusters = substantialClusters.map(cluster => [...cluster]);
    const profiles = majorClusters.map(cluster => buildEventProfile("", cluster, rowById));
    for (const cluster of sortedClusters) {
      if (cluster.length >= 2) continue;
      const item = cluster[0];
      const tokens = eventTokens(eventTextForRow(rowById.get(String(item.id))));
      const scores = profiles.map(profile => {
        const shared = sharedEventTokens(tokens, profile.core);
        return shared.length + shared.filter(token => token.length >= 4 || /^[a-z0-9-]{3,}$/i.test(token)).length * 2;
      });
      const bestScore = scores.length ? Math.max(...scores) : 0;
      if (bestScore >= 3) majorClusters[scores.indexOf(bestScore)].push(item);
      else if (dominantWithFewOutliers) majorClusters.push([item]);
    }
    if (majorClusters.length < 2) continue;
    const assigned = new Set(majorClusters.flatMap(cluster => cluster.map(item => String(item.id))));
    if (assigned.size < members.length * 0.75) continue;
    const labels = majorClusters.map(cluster => representativeClusterGroup(cluster, rowById));
    if (new Set(labels).size !== labels.length) continue;
    for (let index = 0; index < majorClusters.length; index++) {
      for (const item of majorClusters[index]) replacementById.set(String(item.id), labels[index]);
    }
  }
  return decisions.map(item => {
    const replacement = replacementById.get(String(item.id));
    if (!replacement || replacement === item.group) return item;
    return {
      ...item,
      group: replacement,
      reason: `한 소제목에 서로 다른 제목 사건이 섞여 주간 제목 군집 '${replacement}'로 분리함`
    };
  });
}

function applySpecialGroupGuardrails(rows, decisions) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const contextById = new Map(articlePromptsWithContext(rows).map(item => [String(item.id), item]));
  return decisions.map(item => {
    if (item.decision !== "분류" || item.officialSource === true) return item;
    // 본문에서 중심 인물이 한동대 동문으로 확인된 기사는 다른 대학·기관 이름이 제목에 있어도 유지한다.
    if (item.handongRole === "동문" && item.bodyOverride === true) return item;
    const row = rowById.get(String(item.id));
    const headline = String(row?.[2] ?? "").normalize("NFKC");
    const subtitle = String(row?.[10] ?? "").normalize("NFKC");
    const title = `${headline} ${subtitle}`;
    const context = contextById.get(String(item.id));
    const hasHandongTitlePeer = context?.relatedTitleEvidence?.some(candidate => candidate.eventMatch);
    const column = item.contentType === "칼럼" && ["총장", "교수"].includes(item.handongAuthorRole);
    // 본문 재판정에서 한동대 핵심 역할(공동 주최·수상 등)이 확인됐거나, 같은 사건의 한동대 제목 기사와 함께 공동 주체로 판정된
    // 기사는 다른 대학 이름이 제목 앞에 와도 유지한다(예: 4개 대학 공동 개최 컨퍼런스, 타 대학 대회의 한동대 팀 대상).
    const credibleBody = item.bodyOverride === true && ["핵심주체", "공동주체", "직접활동"].includes(item.handongRole) &&
      (item.bodyVerifiedRole === true || /한\s*동\s*(?:대학교|대)/u.test(subtitle));
    const coHostWithHandongPeer = Boolean(hasHandongTitlePeer) && item.handongRole === "공동주체";
    const centeredOnOtherUniversity = titleCentersOtherUniversity(row) && !titleMentionsHandong(row) && !credibleBody && !coHostWithHandongPeer;
    const invalidBookGroup = item.group === "한동대 교수 저서" && !hasBookSignal(title) && !column;
    const achievementTitle = /(?:육종|품종|논문|학술지|특허|발명|저술|수상|선정|표창|쾌거|성과|임명|취임|당선|위촉|선임)/u.test(headline) ||
      /대상(?:\s*(?:수상|영예|석권|선정)|·\s*최우수상)/u.test(headline) ||
      /(?:연구|개발)[^.!?\n]{0,28}(?:발표|성공|완료|주도|이끌|성과|쾌거)/u.test(headline);
    const invalidResearchGroup = item.group === "한동대 교수 연구·개발 성과" && !achievementTitle;
    const evidenceProtectedAchievement = /^본문에서 기사 중심 인물의 한동대 교수 관계/u.test(String(item.reason ?? ""));
    const institutionalSubtitle = /한\s*동\s*(?:대학교|대)[^.!?\n]{0,45}(?:연합팀|연구팀|사업단|센터|연구소|학부|학생팀|공동\s*(?:개발|운영|주최|주관)|주최|주관|운영|개발)/u.test(subtitle);
    // 제목의 '성과' 표현이 다른 학교(예: 고교 학생 탐구 성과)의 것이면 한동대 구성원 성과로 보지 않는다.
    const otherSchoolSubject = /^[^,…]{0,20}(?:고등학교|중학교|초등학교|고교|高)/u.test(headline) || /(?:고등학교|고교|[가-힣]{2,4}고)\s*학생/u.test(headline);
    const unsupportedGenericAchievement = item.group === "한동대 구성원 대외 성과" &&
      !titleMentionsHandong(row) && !hasHandongTitlePeer && !column && (!achievementTitle || otherSchoolSubject) && !evidenceProtectedAchievement && !institutionalSubtitle;
    const genericExternalEvent = /^(?:한동대 구성원 대외 성과|한동대 교수 저서|한동대 교수 연구·개발 성과)$/u.test(String(item.group ?? "")) &&
      /(?:포럼|세미나|심포지엄|토론회|간담회|설명회|특강|강연|교육|연수|워크숍|회의|컨퍼런스|행사)/u.test(String(row?.[2] ?? "")) &&
      !titleMentionsHandong(row) && !hasHandongTitlePeer;
    if (!centeredOnOtherUniversity && !invalidBookGroup && !invalidResearchGroup && !genericExternalEvent && !unsupportedGenericAchievement) return item;
    return {
      ...item,
      decision: "제외",
      confidence: Math.max(Number(item.confidence ?? 0), 0.96),
      group: exclusionTopic(title) || "타 기관 행사",
      handongRole: "단순언급",
      bodyOverride: false,
      needsBody: false,
      reason: centeredOnOtherUniversity
        ? "제목의 중심이 다른 대학이며 한동대 직접 관련 근거가 없어 제외함"
        : invalidBookGroup || invalidResearchGroup
          ? "교수 저서·연구 성과 소제목의 의미와 실제 제목 사건이 맞지 않고 한동대 직접 주체 근거가 없어 제외함"
          : "한동대 구성원의 성과로 묶였지만 제목·공식 목록·본문 보호 근거에서 한동대의 핵심 역할이 확인되지 않아 제외함"
    };
  });
}

function recordHasHandongSignal(record, rowById) {
  return record.members.some(item => titleMentionsHandong(rowById.get(String(item.id))) || item.officialSource === true ||
    (item.bodyOverride === true && ["핵심주체", "공동주체", "직접활동", "동문"].includes(item.handongRole)));
}

function refineBroadTitleGroups(rows, decisions) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const membersByGroup = new Map();
  for (const item of decisions) {
    const group = String(item.group ?? "").trim();
    if (!group || !broadGroupName(group) || !rowById.has(String(item.id))) continue;
    if (!membersByGroup.has(group)) membersByGroup.set(group, []);
    membersByGroup.get(group).push(item);
  }
  const refinedById = new Map();
  for (const [broadGroup, members] of membersByGroup) {
    if (members.length < 2) continue;
    const parent = members.map((_, index) => index);
    const find = index => {
      while (parent[index] !== index) {
        parent[index] = parent[parent[index]];
        index = parent[index];
      }
      return index;
    };
    const union = (left, right) => {
      const leftRoot = find(left);
      const rightRoot = find(right);
      if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
    };
    for (let left = 0; left < members.length; left++) {
      for (let right = left + 1; right < members.length; right++) {
        const leftTitle = rowById.get(String(members[left].id))?.[2];
        const rightTitle = rowById.get(String(members[right].id))?.[2];
        if (stronglyRelatedTitles(leftTitle, rightTitle) || sharesQuotedEventName(leftTitle, rightTitle)) union(left, right);
      }
    }
    const clusters = new Map();
    for (let index = 0; index < members.length; index++) {
      const root = find(index);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(members[index]);
    }
    for (const cluster of clusters.values()) {
      if (cluster.length < 2) continue;
      const group = specificGroupForTitleCluster(cluster, rowById, broadGroup);
      if (group === broadGroup) continue;
      const decision = clusterDecision([{ members: cluster }], rowById);
      for (const item of cluster) {
        refinedById.set(String(item.id), {
          ...item,
          decision,
          group,
          confidence: decision === "미분류" ? Math.min(Number(item.confidence ?? 0.79), 0.79) : Math.max(Number(item.confidence ?? 0), 0.9),
          reason: `넓은 소제목 '${broadGroup}' 안에서 제목의 고유 사건명에 따라 '${group}' ${decision}로 재정리함`
        });
      }
    }
  }
  return decisions.map(item => refinedById.get(String(item.id)) ?? item);
}

export function reconcileWeeklyGroups(rows, decisions) {
  if (!rows.length || !decisions.length) return decisions;
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const titleProtected = applySpecialGroupGuardrails(rows, applyTitleFirstPolicy(decisions, articlePromptsWithContext(rows)));
  const decisionSeparated = separateMixedDecisionGroups(rows, titleProtected);
  const coherenceRefined = splitIncoherentSpecificExclusionGroups(rows, decisionSeparated);
  const titleRefined = refineBroadTitleGroups(rows, coherenceRefined);
  const includedRefined = splitIncoherentIncludedGroups(rows, titleRefined);
  const initiallyReconciled = reconcileMixedEventGroups(rows, includedRefined);
  const records = groupRecords(initiallyReconciled).filter(record => !record.members.some(item => multiTopicRoundupGroup(rowById.get(String(item.id)))));
  const profileByKey = new Map(records.map(record => [record.key, buildEventProfile(record.name, record.members, rowById)]));
  const tokenFrequency = new Map();
  for (const profile of profileByKey.values()) {
    for (const token of profile.core) tokenFrequency.set(token, (tokenFrequency.get(token) ?? 0) + 1);
  }
  const parent = records.map((_, index) => index);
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
  // 서로 다른 한동대 공식 뉴스 사건은 비슷한 주제(예: 총장의 미국 대학 연속 방문)여도 합치지 않는다.
  // 공식 근거가 없는 묶음을 사이에 두고 이어지는 경우도 막기 위해 대표 묶음별 공식 ID 집합을 함께 관리한다.
  const officialIdsByRoot = records.map(record => new Set(record.members.map(item => item.officialId).filter(id => id != null).map(String)));
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot === rightRoot) return;
    // 칼럼·동문 소식 같은 유형 소제목은 사건 소제목과 합치지 않는다.
    const leftName = String(records[left].name ?? "").trim();
    const rightName = String(records[right].name ?? "").trim();
    const sameTypeFamily = leftName.startsWith(rightName) || rightName.startsWith(leftName);
    if ((TYPE_GROUP_NAMES.has(leftName) || TYPE_GROUP_NAMES.has(rightName)) && !sameTypeFamily) return;
    const leftIds = officialIdsByRoot[leftRoot];
    const rightIds = officialIdsByRoot[rightRoot];
    if (leftIds.size && rightIds.size && [...rightIds].some(id => !leftIds.has(id))) return;
    parent[rightRoot] = leftRoot;
    for (const id of rightIds) leftIds.add(id);
  };
  for (let left = 0; left < records.length; left++) {
    for (let right = left + 1; right < records.length; right++) {
      const leftComparable = comparableGroupName(records[left].name);
      const rightComparable = comparableGroupName(records[right].name);
      const exactName = leftComparable.length >= 6 && leftComparable === rightComparable;
      const sameWeeklyTopic = recordsShareWeeklyTopic(records[left], records[right], rowById, profileByKey, tokenFrequency);
      if (records[left].decision !== records[right].decision && !exactName && !sameWeeklyTopic) continue;
      // 주제가 비슷하다는 이유만으로 한동대 근거가 없는 제외 묶음을 분류 사건에 합치지 않는다(예: 같은 축제의 일반 현장 기사).
      if (records[left].decision !== records[right].decision && !exactName &&
        [records[left], records[right]].some(record => record.decision === "제외" && !recordHasHandongSignal(record, rowById))) continue;
      if (exactName || sameWeeklyTopic) union(left, right);
    }
  }
  const clusters = new Map();
  for (let index = 0; index < records.length; index++) {
    const root = find(index);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(records[index]);
  }
  const reconciledById = new Map();
  for (const cluster of clusters.values()) {
    const group = canonicalClusterGroup(cluster);
    const decision = clusterDecision(cluster, rowById);
    const members = cluster.flatMap(record => record.members);
    if (cluster.length === 1 && members.every(item => item.decision === decision && item.group === group)) continue;
    for (const item of members) {
      const changed = item.decision !== decision || item.group !== group;
      reconciledById.set(String(item.id), {
        ...item,
        decision,
        group,
        confidence: decision === "미분류"
          ? Math.min(Number(item.confidence ?? 0.79), 0.79)
          : Math.max(Number(item.confidence ?? 0), 0.9),
        reason: changed
          ? `주간 전체 기사에서 같은 사건 소제목을 전역 통합해 '${group}' ${decision}로 정리함`
          : item.reason
      });
    }
  }
  const reconciled = initiallyReconciled.map(item => reconciledById.get(String(item.id)) ?? item);
  const roundupProtected = reconciled.map(item => {
    if (item.decision !== "분류") return item;
    const group = multiTopicRoundupGroup(rowById.get(String(item.id)));
    if (!group || group === item.group) return item;
    return { ...item, group, reason: `서로 다른 소식을 함께 담은 기사라 특정 단일 사건과 분리해 '${group}'으로 유지함` };
  });
  return separateConflictingEventGroups(rows, consolidateSingletonExclusionGroups(rows, applySpecialGroupGuardrails(rows, roundupProtected)));
}

const TYPE_GROUP_NAMES = new Set(["한동대 칼럼", "한동 동문 소식", "한동대 교수 저서", "한동대 교수 연구·개발 성과", "한동대 구성원 대외 성과"]);

function shortTitleGroupName(title) {
  const text = String(title ?? "").replace(/^\s*\[[^\]]+\]\s*/u, "").replace(/\s+/g, " ").trim();
  return text.length > 60 ? `${text.slice(0, 59).trim()}…` : text;
}

// 마지막 안전장치: 한 소제목 안에 서로 다른 공식 뉴스 사건이나 서로 다른 협력 대학 기사가 섞이면 나눈다.
// 공식 사건은 공식 제목을, 대학별 묶음은 대표 기사 제목을 소제목으로 쓴다. 근거가 없는 기사는 제목이 가장 비슷한 묶음에 붙인다.
export function separateConflictingEventGroups(rows, decisions) {
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const titleOf = item => String(rowById.get(String(item.id))?.[2] ?? "");
  const byGroup = new Map();
  for (const item of decisions) {
    const group = String(item.group ?? "").trim();
    if (item.decision !== "분류" || !group || TYPE_GROUP_NAMES.has(group)) continue;
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(item);
  }
  // 다른 소제목에 있는 공식 사건과 협력 대학이 같으면 그 공식 사건 소제목으로 옮긴다.
  const officialGroupByUniversity = new Map();
  for (const item of decisions) {
    if (item.decision !== "분류" || item.officialId == null) continue;
    for (const name of universityNames(item.officialTitle || titleOf(item))) {
      if (!officialGroupByUniversity.has(name)) officialGroupByUniversity.set(name, String(item.group ?? "").trim());
    }
  }
  const replacement = new Map();
  for (const [group, members] of byGroup) {
    const partitions = new Map();
    const partitionFor = (key, name) => {
      if (!partitions.has(key)) partitions.set(key, { name, members: [], universities: new Set() });
      return partitions.get(key);
    };
    for (const item of members) {
      if (item.officialId == null) continue;
      const partition = partitionFor(`o:${item.officialId}`, item.officialTitle || shortTitleGroupName(titleOf(item)));
      partition.members.push(item);
      for (const name of universityNames(titleOf(item))) partition.universities.add(name);
      for (const name of universityNames(item.officialTitle)) partition.universities.add(name);
    }
    const pending = [];
    for (const item of members) {
      if (item.officialId != null) continue;
      const universities = [...universityNames(titleOf(item))];
      const officialMatch = [...partitions.values()].find(partition => universities.some(name => partition.universities.has(name)));
      if (officialMatch) { officialMatch.members.push(item); continue; }
      // 공식 사건 제목에 대학 이름이 없으면(예: '포항시·지역 대학과 협의체') 참여 대학을 나열한 같은 사건 기사를 나누지 않는다.
      const itemTokens = eventTokens(titleOf(item));
      // 공동 주체로 판정된 기사(예: 4개 대학 공동 개최)는 다른 대학이 제목 앞에 와도 같은 공식 사건에 남긴다.
      const sameEventOfficial = universities.length && [...partitions.values()].find(partition => (!partition.universities.size || item.handongRole === "공동주체") &&
        partition.members.some(member => [...eventTokens(titleOf(member))].filter(token => itemTokens.has(token)).length >= 3));
      if (sameEventOfficial) { sameEventOfficial.members.push(item); continue; }
      if (universities.length) {
        const key = `u:${universities.sort().join("·")}`;
        const knownGroup = universities.map(name => officialGroupByUniversity.get(name)).find(Boolean);
        const partition = partitionFor(key, knownGroup || shortTitleGroupName(titleOf(item)));
        partition.members.push(item);
        for (const name of universities) partition.universities.add(name);
        continue;
      }
      pending.push(item);
    }
    if (partitions.size <= 1) continue;
    for (const item of pending) {
      const title = titleOf(item);
      let best = null;
      for (const partition of partitions.values()) {
        const similarity = Math.max(...partition.members.map(member => titleSimilarity(title, titleOf(member))));
        if (!best || similarity > best.similarity) best = { partition, similarity };
      }
      best.partition.members.push(item);
    }
    // 가장 큰 묶음은 원래 소제목이 그 사건의 공식 제목이 아니면 공식 제목으로 바꾼다.
    for (const partition of partitions.values()) {
      for (const item of partition.members) {
        if (partition.name === group) continue;
        replacement.set(String(item.id), { ...item, group: partition.name, reason: `서로 다른 사건이 한 소제목에 섞여 '${partition.name}'으로 나눔` });
      }
    }
  }
  return replacement.size ? decisions.map(item => replacement.get(String(item.id)) ?? item) : decisions;
}

function validateIds(expected, actual, label) {
  const counts = actual.reduce((map, id) => map.set(String(id), (map.get(String(id)) ?? 0) + 1), new Map());
  if (counts.size !== expected.size || [...expected].some(id => counts.get(id) !== 1)) throw new Error(`${label} 결과에 ID 누락 또는 중복이 있습니다.`);
}

function groupingItemName(item, decisionName) {
  const preferred = item?.preferredGroup ?? item?.preferredGroups?.[0];
  if (String(preferred ?? "").trim()) return String(preferred).trim();
  if (String(item?.currentName ?? "").trim()) return String(item.currentName).trim();
  const title = String(item?.title ?? item?.sampleTitles?.[0] ?? "")
    .replace(/^\s*\[[^\]]+\]\s*/, "")
    .replace(/[‘’“”"']/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) return decisionName === "분류" ? "한동대 관련 기사" : "기타 제외 기사";
  return title.length > 22 ? `${title.slice(0, 22).trim()}…` : title;
}

function groupingItemSimilarity(left, right) {
  const leftPreferred = String(left?.preferredGroup ?? left?.preferredGroups?.[0] ?? "").trim();
  const rightPreferred = String(right?.preferredGroup ?? right?.preferredGroups?.[0] ?? "").trim();
  if (leftPreferred && leftPreferred === rightPreferred) return 2;
  const leftNames = [left?.title, left?.currentName, ...(left?.sampleTitles ?? [])].filter(Boolean);
  const rightNames = [right?.title, right?.currentName, ...(right?.sampleTitles ?? [])].filter(Boolean);
  let best = 0;
  for (const leftName of leftNames) {
    for (const rightName of rightNames) {
      const titleScore = titleSimilarity(leftName, rightName);
      const groupScore = groupNameSimilarity(leftName, rightName);
      const eventBonus = sameTitleEvent(leftName, rightName) ? 0.35 : 0;
      best = Math.max(best, titleScore + eventBonus, groupScore);
    }
  }
  return best;
}

function repairGroupingPartition(items, rawGroups, decisionName) {
  const itemById = new Map(items.map(item => [String(item.id), item]));
  const assignedNameById = new Map();
  const groupsByName = new Map();
  const add = (name, id) => {
    const normalizedName = String(name ?? "").trim() || groupingItemName(itemById.get(id), decisionName);
    if (!groupsByName.has(normalizedName)) groupsByName.set(normalizedName, []);
    groupsByName.get(normalizedName).push(id);
    assignedNameById.set(id, normalizedName);
  };

  for (const group of Array.isArray(rawGroups) ? rawGroups : []) {
    for (const value of Array.isArray(group?.ids) ? group.ids : []) {
      const id = String(value);
      if (!itemById.has(id) || assignedNameById.has(id)) continue;
      add(group?.name, id);
    }
  }

  for (const [id, item] of itemById) {
    if (assignedNameById.has(id)) continue;
    const preferredName = String(item?.preferredGroup ?? item?.preferredGroups?.[0] ?? "").trim();
    if (preferredName) {
      add(preferredName, id);
      continue;
    }
    let best;
    for (const [assignedId, assignedName] of assignedNameById) {
      const similarity = groupingItemSimilarity(item, itemById.get(assignedId));
      if (!best || similarity > best.similarity) best = { name: assignedName, similarity };
    }
    add(best?.similarity >= 0.72 ? best.name : groupingItemName(item, decisionName), id);
  }

  const repaired = [...groupsByName].map(([name, ids]) => ({ name, ids }));
  validateIds(new Set(itemById.keys()), repaired.flatMap(group => group.ids), `${decisionName} 보정 그룹화`);
  return repaired;
}

function repairAssignments(items, rawAssignments, allowedGroups) {
  const itemById = new Map(items.map(item => [String(item.id), item]));
  const allowed = new Set(allowedGroups);
  const assignments = new Map();
  const safeGroup = item => allowed.has(item?.currentGroup) ? item.currentGroup : allowedGroups[0];
  for (const assignment of Array.isArray(rawAssignments) ? rawAssignments : []) {
    const id = String(assignment?.id ?? "");
    if (!itemById.has(id) || assignments.has(id)) continue;
    assignments.set(id, allowed.has(assignment.group) ? assignment.group : safeGroup(itemById.get(id)));
  }
  for (const [id, item] of itemById) if (!assignments.has(id)) assignments.set(id, safeGroup(item));
  const repaired = [...assignments].map(([id, group]) => ({ id, group }));
  validateIds(new Set(itemById.keys()), repaired.map(item => item.id), "최종 소제목 보정 배치");
  return repaired;
}

export const ALUMNI_GROUP = "한동 동문 소식";

export function preferredGroupForArticle(article, decisionName, decision = {}) {
  if (decisionName !== "분류") return "";
  if (decision.handongRole === "동문") return ALUMNI_GROUP;
  const roundupGroup = multiTopicRoundupGroup(article);
  if (roundupGroup) return roundupGroup;
  const text = `${article.title ?? ""} ${article.subtitle ?? ""} ${article.category ?? ""} ${article.searchTerm ?? ""}`;
  const isEditorial = /(칼럼|기고|오피니언|시론|논단|에세이)/i.test(text);
  const hasHandongAuthor = /(?:한\s*동\s*(?:대|대학교)|handong)/i.test(text) && /(총장|교수)/i.test(text);
  const confirmedByReview = decision.contentType === "칼럼" && ["총장", "교수"].includes(decision.handongAuthorRole);
  return (isEditorial && hasHandongAuthor) || confirmedByReview ? "한동대 칼럼" : "";
}

// AI 없이 만드는 임시 소제목: 지정 소제목(공식 뉴스 제목 등)이 있으면 그것을, 없으면 기사 제목을 쓴다.
function quotaFallbackGroups(articles) {
  const groups = new Map();
  for (const article of articles) {
    const name = String(article.preferredGroup || article.title || "기타").replace(/\s+/g, " ").trim().slice(0, 40) || "기타";
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(article.id);
  }
  return [...groups].map(([name, ids]) => ({ name, ids }));
}

export async function groupDecisionArticles(rows, decisions, decisionName, { ai, batchSize = 25, requestTokenBudget = Infinity, resumeState, onCheckpoint = async () => {}, onPauseCheck = async () => {}, onProgress = () => {}, onQuotaFallback = () => {} }) {
  const selected = decisions.filter(item => item.decision === decisionName);
  if (!selected.length) return decisions;
  const rowById = new Map(rows.map(row => [String(row[0]), row]));
  const selectedRows = selected.map(item => rowById.get(String(item.id))).filter(Boolean);
  const decisionById = new Map(selected.map(item => [String(item.id), item]));
  const { representatives, idsByRepresentative } = deduplicateArticles(selectedRows);
  const representativeArticles = representatives.map(row => {
    const article = articleForPrompt(row);
    return { ...article, preferredGroup: preferredGroupForArticle(article, decisionName, decisionById.get(article.id)) };
  });
  const localInstructions = decisionName === "분류" ? [
    "이번 주 한동대학교 관련 기사에서 의미 있는 공통점을 찾아 소제목으로 묶는다.",
    "기사 제목을 가장 우선한다. 제목이 같거나 핵심 사건명이 강하게 겹치면 부제목이 없거나 표현이 달라도 같은 사건 그룹으로 묶고, 부제목은 보조 근거로만 사용한다.",
    "동일 사건·보도자료·사업은 우선 같은 그룹으로 묶는다.",
    "사건이 달라도 작성 주체와 콘텐츠 성격이 명확히 같은 연속 유형은 하나의 상위 그룹으로 묶는다. 예: 한동대 총장·교수의 서로 다른 주제 칼럼·기고는 모두 '한동대 칼럼'으로 묶는다.",
    "한 기사짜리 작은 그룹을 많이 만들지 말고, 2건 이상에서 구체적인 공통 기관·주체·활동 유형을 찾을 수 있으면 적절한 상위 소제목을 사용한다.",
    "공통점이 없는 고유하고 중요한 기사라면 기사 1개만 있는 독립 소제목을 유지해도 된다. 단순히 그룹 수를 줄이기 위해 억지로 합치지 않는다.",
    "preferredGroup이 있으면 같은 값의 기사들은 주제가 달라도 반드시 그 소제목으로 묶는다.",
    "단, 한동대 소식·교육·AI처럼 지나치게 넓은 분야만 같거나 서로 무관한 일회성 사건은 억지로 합치지 않는다.",
    "소제목은 구체적인 기관·사건을 담은 10~22자 내외의 한국어 명사형으로 작성한다.",
    "입력 id를 정확히 한 그룹에 한 번만 포함한다."
  ].join("\n") : [
    "이번 주 제외 기사들을 파일 안에서 발견되는 실제 공통 사건·기관·주제별로 묶는다.",
    "기사 제목을 가장 우선한다. 제목이 같거나 핵심 사건명이 강하게 겹치면 부제목이 없거나 표현이 달라도 같은 사건 그룹으로 묶고, 부제목은 보조 근거로만 사용한다.",
    "같은 사건·기관·보도자료가 3건 이상 반복되면 그 사건을 나타내는 구체적인 소제목을 새로 만든다.",
    "1~2건뿐인 단독·소수 제외 기사는 기사마다 독립 소제목을 만들지 말고, 이번 파일에서 드러나는 넓은 주제 범주로 묶는다. 예: 교회, 기술, 교육, 사회, 뉴스, 대학, 경제, 포항. 이 예시는 고정 허용 목록이 아니며 파일 내용에 맞는 범주를 새로 만들 수 있다.",
    "서로 다른 사건을 하나의 구체적 사건명으로 가장하지 않는다. 반복 사건은 구체적으로, 나머지 잡음 기사는 넓은 주제별로 정리한다.",
    "반복 사건 소제목은 10~22자 내외의 한국어 명사형으로, 넓은 주제 범주는 간결한 한국어 명사로 작성하고 입력 id를 정확히 한 번 포함한다."
  ].join("\n");
  const batches = packByTokenBudget(representativeArticles, { maxItems: batchSize, tokenBudget: requestTokenBudget, optionsFor: input => ({ instructions: localInstructions, input: JSON.stringify(input), schema: groupingSchema }) });
  const articleIds = representativeArticles.map(article => article.id);
  const canResume = JSON.stringify(resumeState?.articleIds) === JSON.stringify(articleIds);
  const state = canResume ? { ...resumeState } : { articleIds };
  state.localBatchIds = batches.map(batch => batch.map(item => item.id));
  state.localResults = Array.from({ length: batches.length }, (_, index) => {
    const saved = canResume && JSON.stringify(resumeState?.localBatchIds?.[index]) === JSON.stringify(state.localBatchIds[index]) ? resumeState?.localResults?.[index] : null;
    if (!Array.isArray(saved)) return null;
    try {
      validateIds(new Set(state.localBatchIds[index]), saved.flatMap(group => group.ids), `${decisionName} 저장 그룹화`);
      return saved;
    } catch {
      return null;
    }
  });
  const representativeGroup = new Map();
  for (const groups of state.localResults.filter(Boolean)) for (const group of groups) for (const id of group.ids) representativeGroup.set(String(id), group.name.trim());
  let localCompleted = state.localResults.filter(Boolean).length;
  onProgress({ phase: "local", completed: localCompleted, total: batches.length });
  for (let index = 0; index < batches.length; index++) {
    if (state.localResults[index]) continue;
    await onPauseCheck();
    const input = batches[index];
    let groups;
    try {
      groups = await requestWithAdaptiveSplit(input, {
        request: async current => {
          return (await ai.structuredResponse({
            instructions: localInstructions,
            input: JSON.stringify(current), schema: groupingSchema, schemaName: `${decisionName === "분류" ? "included" : "excluded"}_weekly_groups`,
            validate: value => { if (!Array.isArray(value?.groups)) throw new Error(`${decisionName} 그룹화 결과 형식이 올바르지 않습니다.`); }
          })).groups;
        },
        merge: (left, right) => [...left, ...right]
      });
    } catch (error) {
      // 일일 한도에 막히면 지정 소제목이나 기사 제목으로 임시 소제목을 만든다. 이후 규칙 기반 정리가 같은 사건을 다시 모은다.
      if (!isQuotaError(error)) throw error;
      groups = quotaFallbackGroups(input);
      state.quotaFallbackBatches = (state.quotaFallbackBatches ?? 0) + 1;
      onQuotaFallback();
    }
    const repairedGroups = repairGroupingPartition(input, groups, decisionName);
    state.localResults[index] = repairedGroups;
    for (const group of repairedGroups) for (const id of group.ids) representativeGroup.set(String(id), group.name.trim());
    for (const article of input) if (article.preferredGroup) representativeGroup.set(article.id, article.preferredGroup);
    await onCheckpoint(state);
    localCompleted++;
    onProgress({ phase: "local", completed: localCompleted, total: batches.length });
  }

  for (const article of representativeArticles) if (article.preferredGroup) representativeGroup.set(article.id, article.preferredGroup);

  const localGroups = [...new Set(representativeGroup.values())];
  let canonicalByLocal = new Map(localGroups.map(name => [name, name]));
  if (localGroups.length > 1) {
    const summaries = localGroups.map((name, index) => {
      const articles = representativeArticles.filter(article => representativeGroup.get(article.id) === name);
      return { id: `g${index + 1}`, currentName: name, articleCount: articles.length, preferredGroups: [...new Set(articles.map(article => article.preferredGroup).filter(Boolean))], sampleTitles: articles.slice(0, 4).map(article => article.title), sampleSubtitles: articles.slice(0, 4).map(article => article.subtitle).filter(Boolean) };
    });
    const expected = new Set(summaries.map(item => item.id));
    const canonicalInstructions = decisionName === "분류"
        ? "배치별 소제목을 최종 통합한다. 기사 제목을 가장 우선하며 제목이 같거나 핵심 사건명이 강하게 겹치면 부제목 차이로 나누지 않는다. 동일 사건뿐 아니라 작성 주체와 콘텐츠 성격이 같은 반복 유형도 하나로 합친다. 한동대 총장·교수의 칼럼·기고 그룹은 주제가 달라도 모두 '한동대 칼럼'으로 통합한다. 한 기사짜리 소제목이 많으면 2건 이상의 구체적인 공통 주체·기관·활동 유형을 찾아 적절한 상위 소제목으로 합치되, '한동대 소식'처럼 지나치게 넓게 합치지는 않는다. 공통점이 없는 고유한 기사는 1개짜리 소제목으로 유지한다. preferredGroups는 반드시 유지한다. 입력 id를 정확히 한 번 포함하고 최종 이름은 구체적인 10~22자 한국어 명사형으로 작성한다."
        : "배치별 제외 소제목을 최종 통합한다. 기사 제목을 가장 우선하며 제목이 같거나 핵심 사건명이 강하게 겹치면 부제목 차이로 나누지 않는다. articleCount를 합쳐 같은 사건·기관·보도자료가 3건 이상이면 구체적인 사건 소제목을 유지한다. 전체가 1~2건뿐인 단독·소수 그룹은 기사별 소제목을 남기지 말고 교회·기술·교육·사회·뉴스·대학·경제·포항처럼 파일에서 발견되는 넓은 주제 범주로 합친다. 예시는 고정 허용 목록이 아니며 입력 내용에 맞는 범주를 만들 수 있다. 반복 사건은 구체적으로, 나머지 잡음 기사는 넓은 주제별로 정리한다. 입력 id를 정확히 한 번 포함한다.";
    let canonicalGroups = canResume ? state.canonicalGroups : null;
    try {
      if (!Array.isArray(canonicalGroups)) throw new Error("저장 결과 없음");
      validateIds(expected, canonicalGroups.flatMap(group => group.ids), `${decisionName} 저장 최종 통합`);
    } catch {
      await onPauseCheck();
      try {
        canonicalGroups = await requestWithAdaptiveSplit(summaries, {
          request: async current => {
            const response = await ai.structuredResponse({
              instructions: canonicalInstructions,
              input: JSON.stringify(current), schema: groupingSchema, schemaName: `${decisionName === "분류" ? "included" : "excluded"}_canonical_groups`,
              validate: value => { if (!Array.isArray(value?.groups)) throw new Error(`${decisionName} 최종 그룹 통합 결과 형식이 올바르지 않습니다.`); }
            });
            return repairGroupingPartition(current, response.groups, decisionName);
          },
          merge: (left, right) => [...left, ...right]
        });
      } catch (error) {
        // 한도에 막히면 배치별 소제목을 그대로 쓴다.
        if (!isQuotaError(error)) throw error;
        canonicalGroups = summaries.map(item => ({ name: item.currentName, ids: [item.id] }));
        state.quotaFallbackBatches = (state.quotaFallbackBatches ?? 0) + 1;
        onQuotaFallback();
      onQuotaFallback();
      }
      state.canonicalGroups = canonicalGroups;
      await onCheckpoint(state);
    }
    canonicalByLocal = new Map();
    for (const group of canonicalGroups) {
      const included = group.ids.map(id => summaries.find(item => item.id === id)).filter(Boolean);
      const preferredNames = [...new Set(included.flatMap(item => item.preferredGroups))];
      const finalName = preferredNames[0] ?? group.name.trim();
      for (const item of included) canonicalByLocal.set(item.currentName, finalName);
    }
  }
  const canonicalNameFor = id => canonicalByLocal.get(representativeGroup.get(id)) ?? representativeGroup.get(id) ?? "기타";
  const canonicalNames = [...new Set(representativeArticles.map(article => canonicalNameFor(article.id)))];
  const assignedRepresentative = new Map(representativeArticles.map(article => [article.id, canonicalNameFor(article.id)]));
  const reviewArticles = decisionName === "분류" && canonicalNames.length > 1
    ? representativeArticles
      .filter(article => !article.preferredGroup && broadGroupName(canonicalNameFor(article.id)))
      .map(article => ({ ...article, currentGroup: canonicalNameFor(article.id) }))
    : [];
  const assignmentInstructions = `너무 넓거나 기타로 묶인 기사만 다시 검토한다. 각 기사를 최종 소제목 중 정확히 하나에 배치한다. 허용 소제목: ${JSON.stringify(canonicalNames)}. 구체적으로 맞는 기존 소제목이 있으면 이동하고, 맞는 소제목이 없으면 currentGroup을 유지한다. 새 소제목은 만들지 않는다.`;
  const assignmentBatches = packByTokenBudget(reviewArticles, { maxItems: batchSize, tokenBudget: requestTokenBudget, optionsFor: input => ({ instructions: assignmentInstructions, input: JSON.stringify(input), schema: assignmentSchema }) });
  const assignmentBatchIds = assignmentBatches.map(batch => batch.map(item => item.id));
  const canResumeAssignments = canResume && JSON.stringify(state.assignmentBatchIds) === JSON.stringify(assignmentBatchIds);
  state.assignmentBatchIds = assignmentBatchIds;
  state.assignmentResults = Array.from({ length: assignmentBatches.length }, (_, index) => {
    const saved = canResumeAssignments ? resumeState?.assignmentResults?.[index] : null;
    if (!Array.isArray(saved)) return null;
    try {
      validateIds(new Set(assignmentBatchIds[index]), saved.map(item => item.id), `${decisionName} 저장 최종 배치`);
      return saved;
    } catch {
      return null;
    }
  });
  for (const assignments of state.assignmentResults.filter(Boolean)) for (const item of assignments) assignedRepresentative.set(String(item.id), item.group);
  let assignmentCompleted = state.assignmentResults.filter(Boolean).length;
  onProgress({ phase: "assign", completed: assignmentCompleted, total: assignmentBatches.length });
  for (let index = 0; index < assignmentBatches.length; index++) {
    if (state.assignmentResults[index]) continue;
    await onPauseCheck();
    const input = assignmentBatches[index];
    let assignments;
    try {
      assignments = await requestWithAdaptiveSplit(input, {
        request: async current => {
          const response = await ai.structuredResponse({
            instructions: assignmentInstructions,
            input: JSON.stringify(current), schema: assignmentSchema, schemaName: `${decisionName === "분류" ? "included" : "excluded"}_final_assignment`,
            validate: value => { if (!Array.isArray(value?.assignments)) throw new Error(`${decisionName} 최종 배치 결과 형식이 올바르지 않습니다.`); }
          });
          return repairAssignments(current, response.assignments, canonicalNames);
        },
        merge: (left, right) => [...left, ...right]
      });
    } catch (error) {
      // 한도에 막히면 지금 소제목을 유지한다.
      if (!isQuotaError(error)) throw error;
      assignments = input.map(item => ({ id: item.id, group: item.currentGroup }));
      state.quotaFallbackBatches = (state.quotaFallbackBatches ?? 0) + 1;
      onQuotaFallback();
    }
    state.assignmentResults[index] = assignments;
    for (const item of assignments) {
      assignedRepresentative.set(String(item.id), item.group);
    }
    await onCheckpoint(state);
    assignmentCompleted++;
    onProgress({ phase: "assign", completed: assignmentCompleted, total: assignmentBatches.length });
  }
  const groupById = new Map();
  for (const [representativeId, ids] of idsByRepresentative) for (const id of ids) groupById.set(id, assignedRepresentative.get(representativeId));
  return decisions.map(item => item.decision === decisionName ? { ...item, group: groupById.get(String(item.id)) ?? "기타" } : item);
}
