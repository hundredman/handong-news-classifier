import test from "node:test";
import assert from "node:assert/strict";
test("같은 행사 기사 하나가 일회성 교수 강연으로 확인돼 제외되면 다른 기사의 본문 포함 판정으로 묶음 전체를 되살리지 않는다", async () => {
  const { reconcileMixedEventGroups } = await import("../src/grouping.mjs");
  const rows = [
    ["1", "온라인", "“AI 시대 기독교 교육, 하나님의 형상 세우는 일”", "기독일보", "2026-11-24", null, "한동대", null, "종교", null, "2026 사학미션콘퍼런스, ‘AX시대, 기독교학교·교육’ 주제로 열려", "https://a"],
    ["2", "온라인", "AI 시대 기독교 교육의 본질, 사학미션콘퍼런스가 꼽은 \"하나님의 형상 세우기\"", "교육의 소리", "2026-11-24", null, "한동대", null, "종교", null, "사학법인미션네트워크, 11월 23일 대전 새로남교회에서", "https://b"]
  ];
  const decisions = [
    { id: "1", decision: "제외", group: "타 기관 행사", handongRole: "단순언급", oneOffFacultyAppearance: true },
    { id: "2", decision: "분류", group: "사학미션 콘퍼런스", handongRole: "직접활동", bodyOverride: true }
  ];
  const result = reconcileMixedEventGroups(rows, decisions);
  assert.deepEqual(result.map(item => item.decision), ["제외", "제외"]);
});

test("전역 통합 때 공식 뉴스 제목 소제목을 생성된 넓은 이름이 덮지 않는다", async () => {
  const { reconcileWeeklyGroups } = await import("../src/grouping.mjs");
  // 2026-12-07 주: 공식 '2026 메이저리그' 소제목이 기사 수가 더 많은 '한동대 멘토링 프로그램'으로 바뀌었다.
  const row = (id, title) => [String(id), "온라인", title, "테스트신문", "2026-12-03", null, "한동대", null, "사회", null, "", `https://example.com/${id}`];
  const official = "한동대 '2026 메이저리그', 휴가 내고 달려온 현직 선배들과 함께 찾은 '나만의 전공'";
  const rows = [row(1, official), row(2, official), row(3, "한동대 '2026 메이저리그'.. 동문 멘토 39명과 신입생 141명 소그룹 멘토링"),
    row(4, "한동대, 졸업 동문 멘토와 신입생 전공·진로 설계"), row(5, "한동대 전통 '2026 메이저리그'… 선배에 묻고 포트폴리오로 진로 설계")];
  const base = { decision: "분류", confidence: 0.95, handongRole: "핵심주체", contentType: "일반기사", handongAuthorRole: "없음", bodyOverride: false };
  const linked = { group: official, officialSource: true, officialId: 2756, officialTitle: official, officialPublishedAt: "2026-12-03" };
  const decisions = [{ id: "1", ...base, ...linked }, { id: "2", ...base, ...linked },
    ...["3", "4", "5"].map(id => ({ id, ...base, group: "한동대 멘토링 프로그램" }))];
  for (const item of reconcileWeeklyGroups(rows, decisions)) assert.equal(item.group, official, `기사 ${item.id}`);
});
