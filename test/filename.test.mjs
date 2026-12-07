import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import {
  downloadContentDisposition,
  normalizeFileName,
  normalizeOutputPath,
  safeBaseName,
} from "../src/filename.mjs";

test("macOS 분해형 한글 입력 파일명을 Windows 호환 NFC로 정규화한다", () => {
  const composed = "검색기사_2026-08-03";
  const decomposedHeader = encodeURIComponent(`${composed.normalize("NFD")}.xlsx`);
  const result = safeBaseName(decomposedHeader);

  assert.equal(result, composed);
  assert.equal(result, result.normalize("NFC"));
  assert.notEqual(result, result.normalize("NFD"));
});

test("다운로드 헤더는 NFC 한글 파일명을 UTF-8로 전달한다", () => {
  const decomposed = "검색기사_2026-08-03 (자동분류).xlsx".normalize("NFD");
  const expected = "검색기사_2026-08-03 (자동분류).xlsx";

  assert.equal(
    downloadContentDisposition(decomposed),
    `attachment; filename*=UTF-8''${encodeURIComponent(expected)}`,
  );
  assert.equal(normalizeFileName(decomposed), expected);
});

test("CLI 출력 경로는 디렉터리를 유지하고 파일명만 NFC로 정규화한다", () => {
  const decomposed = "검색기사_2026-08-03 (자동분류).xlsx".normalize("NFD");

  assert.equal(
    normalizeOutputPath(path.join("outputs", decomposed)),
    path.join("outputs", "검색기사_2026-08-03 (자동분류).xlsx"),
  );
});

test("잘못 인코딩된 업로드 이름도 서버를 중단시키지 않고 안전하게 처리한다", () => {
  assert.equal(safeBaseName("bad%name.xlsx"), "bad%name");
  assert.equal(safeBaseName("%2E%2E%2F검색기사.xlsx".normalize("NFD")), "검색기사");
});
