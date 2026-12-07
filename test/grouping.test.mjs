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
