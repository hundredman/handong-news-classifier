import { applyOfficialNewsEvidence } from "./official-news.mjs";
import { matchPreviousReport, previousReportDecisions } from "./previous-report.mjs";

export function trustedDecisions(rows, officialEvidence, previousItems) {
  const seeds = rows.filter(row => officialEvidence.has(String(row[0]))).map(row => ({
    id: String(row[0]), decision: "분류", confidence: 1, handongRole: "핵심주체",
    contentType: "일반기사", handongAuthorRole: "없음", needsBody: false
  }));
  const official = applyOfficialNewsEvidence(seeds, officialEvidence).map(item => ({ ...item, group: item.officialTitle }));
  const canonicalRows = rows.filter(row => officialEvidence.has(String(row[0]))).map(row => {
    const official = officialEvidence.get(String(row[0]));
    const canonical = [...row];
    canonical[2] = official.title;
    canonical[10] = "";
    canonical[11] = official.url;
    return canonical;
  });
  const matches = new Map([...matchPreviousReport(canonicalRows, previousItems), ...matchPreviousReport(rows, previousItems)]);
  const previous = previousReportDecisions(matches);
  // Previous reporting wins, including delayed copies of the same release.
  return [...new Map([...official, ...previous].map(item => [item.id, item])).values()];
}

// Excluded items do not need an expensive second LLM pass just to label their tabs.
export function groupExcludedLocally(rows, decisions) {
  const byId = new Map(rows.map(row => [String(row[0]), row]));
  const categories = [
    [/낙화|축제|관광/u, "지역 축제·관광"],
    [/탄소중립|기후행동|에코백|잔반/u, "기후·환경 일반"],
    [/상담|정신건강|보건/u, "보건·상담 일반"],
    [/교회|목사|신앙|선교|예배|기독/u, "교회·종교 일반"],
    [/대학|고교|교육|학원|해커톤/u, "타 기관 교육·대학"],
    [/포항|시장|시정/u, "포항·지역 일반"]
  ];
  return decisions.map(item => item.decision !== "제외" ? item : {
    ...item,
    group: item.accessFailed ? "원문 접속 불가" : categories.find(([pattern]) => pattern.test(String(byId.get(String(item.id))?.[2] ?? "")))?.[1] ?? "기타 일반 보도"
  });
}

export function excludeInaccessible(decisions, evidence) {
  const failed = new Set(evidence.filter(item => item.bodyStatus === "접근 실패").map(item => String(item.id)));
  return decisions.map(item => (item.accessFailed || failed.has(String(item.id))) && !item.officialSource && item.decision !== "기보고"
    ? { ...item, decision: "제외", group: "원문 접속 불가", accessFailed: true, needsBody: false, reason: "원문 접속 실패로 제외 처리" }
    : item);
}
