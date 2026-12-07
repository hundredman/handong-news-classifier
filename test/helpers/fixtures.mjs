import fs from "node:fs";

// fixtures/의 실제 주간 자료(검색기사 원본·선생님 보고 목록·검증 기준)는 업무 자료라 공개 저장소에 올리지 않는다.
// 담당자끼리 따로 전달받아 fixtures/에 넣으면 아래 시험이 함께 돌고, 없으면 건너뛴다.
const marker = new URL("../../fixtures/검색기사_2026-06-29.xlsx", import.meta.url);

export const FIXTURES_AVAILABLE = fs.existsSync(marker);
export const NO_FIXTURES = FIXTURES_AVAILABLE ? false : "fixtures/ 업무 자료가 없어 건너뜀 (docs/HANDOVER.md 참고)";
