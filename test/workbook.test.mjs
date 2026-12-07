import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";
import { readArticles, repairEmptyAppliedAlignments, repairThemeSystemColors, writeResult } from "../src/workbook.mjs";
import { NO_FIXTURES } from "./helpers/fixtures.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));

test("테마 시스템 색상에 누락된 대체 RGB 값을 추가한다", () => {
  const xml = '<a:sysClr val="windowText" /><a:sysClr val="window"/><a:sysClr val="highlight" lastClr="123456"/>';
  assert.equal(
    repairThemeSystemColors(xml),
    '<a:sysClr val="windowText"  lastClr="000000"/><a:sysClr val="window" lastClr="FFFFFF"/><a:sysClr val="highlight" lastClr="123456"/>'
  );
});

test("실제 alignment 요소가 없는 빈 적용 정렬 스타일을 제거한다", () => {
  const xml = [
    '<xf fontId="1" applyAlignment="1"/>',
    '<xf fontId="2" applyAlignment="1"><protection locked="1"/></xf>',
    '<xf fontId="3" applyAlignment="1"><alignment horizontal="left"/></xf>',
  ].join("");
  assert.equal(
    repairEmptyAppliedAlignments(xml),
    [
      '<xf fontId="1"/>',
      '<xf fontId="2"><protection locked="1"/></xf>',
      '<xf fontId="3" applyAlignment="1"><alignment horizontal="left"/></xf>',
    ].join("")
  );
});

test("테마 대체 색상이 없는 실제 원본 Excel을 내부 보정해 읽는다", { skip: NO_FIXTURES }, async () => {
  const inputPath = path.resolve(testDir, "../fixtures/검색기사_2026-06-29.xlsx");
  const result = await readArticles(inputPath);
  assert.equal(result.sourceSheet.name, "기사 목록");
  assert.equal(result.header.length, 12);
  assert.ok(result.articles.length > 0);
});

test("세 결과 시트의 원본 헤더 서식과 클릭 가능한 기사 URL을 보존한다", { skip: NO_FIXTURES }, async () => {
  const inputPath = path.resolve(testDir, "../fixtures/검색기사_2026-06-29.xlsx");
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "handong-news-link-test-"));
  const outputPath = path.join(tempDir, "result.xlsx");
  try {
    const data = await readArticles(inputPath);
    const classifiedArticle = data.articles.find(row => String(row[11]).includes("&"));
    assert.ok(classifiedArticle, "쿼리 매개변수가 여러 개인 링크 시험 기사가 필요합니다.");
    const otherArticles = data.articles.filter(row => row !== classifiedArticle).slice(0, 5);
    const articles = [classifiedArticle, ...otherArticles];
    const writtenWorkbook = await writeResult({
      ...data,
      articles,
      decisions: [
        { id: String(articles[0][0]), decision: "분류", group: "링크 시험" },
        { id: String(articles[1][0]), decision: "미분류", group: "링크 시험" },
        { id: String(articles[2][0]), decision: "제외", group: "링크 시험" },
        { id: String(articles[3][0]), decision: "분류", group: "두 번째 묶음" },
        { id: String(articles[4][0]), decision: "미분류", group: "두 번째 묶음" },
        { id: String(articles[5][0]), decision: "제외", group: "두 번째 묶음" },
      ],
      outputPath,
    });
    assert.notEqual(writtenWorkbook, data.workbook);
    assert.deepEqual(data.workbook.worksheets.map(sheet => sheet.name), ["기사 목록", "통계"]);

    const result = new ExcelJS.Workbook();
    await result.xlsx.readFile(outputPath);
    assert.deepEqual(result.worksheets.map(sheet => sheet.name).slice(0, 5), ["분류", "미분류", "제외", "기사 목록", "통계"]);
    // 분류 시트는 발행일 순으로 소제목이 정렬되므로 위치 대신 기사 번호로 행을 찾는다.
    const includedSheet = result.getWorksheet("분류");
    let includedRow = 0;
    includedSheet.eachRow((row, rowNumber) => { if (String(row.getCell(1).value) === String(articles[0][0])) includedRow = rowNumber; });
    assert.ok(includedRow > 1);
    assert.equal(includedSheet.getCell(`L${includedRow}`).value.hyperlink, articles[0][11]);
    assert.equal(result.getWorksheet("미분류").getCell("L3").value.hyperlink, articles[1][11]);
    assert.equal(result.getWorksheet("제외").getCell("L3").value.hyperlink, articles[2][11]);
    for (const name of ["분류", "미분류", "제외"]) {
      const sheet = result.getWorksheet(name);
      for (let column = 1; column <= 12; column++) {
        assert.deepEqual(sheet.getCell(1, column).style, result.getWorksheet("기사 목록").getCell(1, column).style);
      }
      for (let rowNumber = 1; rowNumber <= sheet.rowCount; rowNumber++) {
        assert.equal(sheet.getRow(rowNumber).height, 16.5);
        for (let column = 1; column <= 12; column++) assert.notEqual(sheet.getCell(rowNumber, column).alignment.wrapText, true);
      }
      assert.equal(sheet.getColumn(3).width, 80);
      assert.equal(sheet.getColumn(11).width, 40);
      assert.equal(sheet.getColumn(12).width, 50);
      assert.ok(sheet.getRow(4).values.slice(1).every(value => value == null));
      assert.ok(sheet.getRow(5).values.slice(1).every(value => value == null));
    }

    const unpackedDir = path.join(tempDir, "unpacked");
    await fs.mkdir(unpackedDir);
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    await promisify(execFile)("unzip", ["-q", outputPath, "-d", unpackedDir]);
    for (const sheetNumber of [1, 2, 3]) {
      const sheetXml = await fs.readFile(path.join(unpackedDir, "xl", "worksheets", `sheet${sheetNumber}.xml`), "utf8");
      const relsXml = await fs.readFile(path.join(unpackedDir, "xl", "worksheets", "_rels", `sheet${sheetNumber}.xml.rels`), "utf8");
      assert.match(sheetXml, /<hyperlink ref="L3" r:id="rId1"\/>/);
      assert.match(relsXml, /Type="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships\/hyperlink"/);
      assert.doesNotMatch(sheetXml, /HYPERLINK\(/);
    }
    const classifiedRels = await fs.readFile(path.join(unpackedDir, "xl", "worksheets", "_rels", "sheet1.xml.rels"), "utf8");
    assert.match(classifiedRels, /Target="https:\/\/www\.nspna\.com\/country\/\?mode=view&amp;newsid=817686"/);
    const workbookXml = await fs.readFile(path.join(unpackedDir, "xl", "workbook.xml"), "utf8");
    const workbookOrder = [...workbookXml.matchAll(/<sheet\b[^>]*name="([^"]+)"/g)].map(match => match[1]);
    const appXml = await fs.readFile(path.join(unpackedDir, "docProps", "app.xml"), "utf8");
    const titleOrder = [...appXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?lpstr>([^<]*)<\/(?:[A-Za-z_][\w.-]*:)?lpstr>/g)]
      .map(match => match[1])
      .filter(value => value !== "Worksheets");
    assert.deepEqual(titleOrder, workbookOrder);
    const themeXml = await fs.readFile(path.join(unpackedDir, "xl", "theme", "theme1.xml"), "utf8");
    assert.ok([...themeXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?sysClr\b([^>]*)\/>/g)].every(match => /\blastClr="[0-9A-F]{6}"/.test(match[1])));
    const stylesXml = await fs.readFile(path.join(unpackedDir, "xl", "styles.xml"), "utf8");
    const appliedAlignments = [...stylesXml.matchAll(/<(?<name>(?:[A-Za-z_][\w.-]*:)?xf)\b(?<attributes>[^>]*\bapplyAlignment="1"[^>]*)(?<tail>\/>|>(?<body>[\s\S]*?)<\/\k<name>>)/g)];
    assert.ok(appliedAlignments.every(match => /<(?:[A-Za-z_][\w.-]*:)?alignment\b/.test(match.groups?.body ?? "")));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test("미분류 기사가 없으면 미분류 시트를 만들지 않는다", { skip: NO_FIXTURES }, async () => {
  const inputPath = path.resolve(testDir, "../fixtures/검색기사_2026-06-29.xlsx");
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "handong-news-no-unclassified-test-"));
  const outputPath = path.join(tempDir, "result.xlsx");
  try {
    const data = await readArticles(inputPath);
    const articles = data.articles.slice(0, 2);
    await writeResult({
      ...data,
      articles,
      decisions: [
        { id: String(articles[0][0]), decision: "분류", group: "관련 기사" },
        { id: String(articles[1][0]), decision: "제외", group: "제외 기사" },
      ],
      outputPath,
    });

    const result = new ExcelJS.Workbook();
    await result.xlsx.readFile(outputPath);
    assert.deepEqual(result.worksheets.map(sheet => sheet.name).slice(0, 4), ["분류", "제외", "기사 목록", "통계"]);
    assert.equal(result.getWorksheet("미분류"), undefined);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test("분류 소제목과 기사를 공식 뉴스 등록일의 오래된 순서로 나열한다", { skip: NO_FIXTURES }, async () => {
  const inputPath = path.resolve(testDir, "../fixtures/검색기사_2026-06-29.xlsx");
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "handong-news-official-order-test-"));
  const outputPath = path.join(tempDir, "result.xlsx");
  try {
    const data = await readArticles(inputPath);
    const articles = data.articles.slice(0, 4);
    await writeResult({
      ...data,
      articles,
      decisions: [
        { id: String(articles[0][0]), decision: "분류", group: "최근 사건", officialPublishedAt: "2026-08-05" },
        { id: String(articles[1][0]), decision: "분류", group: "오래된 사건", officialPublishedAt: "2026-07-20" },
        { id: String(articles[2][0]), decision: "분류", group: "최근 사건", officialPublishedAt: "2026-08-01" },
        { id: String(articles[3][0]), decision: "분류", group: "공식 목록 없음" },
      ],
      outputPath,
    });

    const result = new ExcelJS.Workbook();
    await result.xlsx.readFile(outputPath);
    const sheet = result.getWorksheet("분류");
    assert.equal(sheet.getCell("C2").value, "오래된 사건");
    assert.equal(String(sheet.getCell("A3").value), String(articles[1][0]));
    assert.equal(sheet.getCell("C6").value, "최근 사건");
    assert.equal(String(sheet.getCell("A7").value), String(articles[2][0]));
    assert.equal(String(sheet.getCell("A8").value), String(articles[0][0]));
    assert.equal(sheet.getCell("C11").value, "공식 목록 없음");
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
