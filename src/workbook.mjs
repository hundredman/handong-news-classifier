import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import ExcelJS from "exceljs";

const execFileAsync = promisify(execFile);
const TARGET_SHEETS = ["분류", "미분류", "기보고", "제외"];
const SHEET_ORDER = ["분류", "미분류", "기보고", "제외", "기사 목록", "통계"];
const REQUIRED_OUTPUT_SHEETS = ["분류", "제외", "기사 목록", "통계"];
const SYSTEM_COLOR_FALLBACKS = {
  windowText: "000000",
  window: "FFFFFF"
};

export function repairThemeSystemColors(xml) {
  return xml.replace(/<([A-Za-z_][\w.-]*:)?sysClr\b([^>]*?)(\/?)>/g, (tag, prefix = "", attributes, closing) => {
    if (/\blastClr\s*=/.test(attributes)) return tag;
    const systemColor = attributes.match(/\bval\s*=\s*["']([^"']+)["']/)?.[1];
    const fallback = SYSTEM_COLOR_FALLBACKS[systemColor] ?? "000000";
    return `<${prefix}sysClr${attributes} lastClr="${fallback}"${closing}>`;
  });
}

export function repairEmptyAppliedAlignments(xml) {
  const removeAppliedAlignment = tag => tag.replace(/\s+applyAlignment\s*=\s*["']1["']/, "");
  const repairedSelfClosing = xml.replace(
    /<(?:[A-Za-z_][\w.-]*:)?xf\b[^>]*\bapplyAlignment\s*=\s*["']1["'][^>]*\/>/g,
    removeAppliedAlignment
  );
  return repairedSelfClosing.replace(
    /<(?<name>(?:[A-Za-z_][\w.-]*:)?xf)\b[^>]*\bapplyAlignment\s*=\s*["']1["'][^>]*>(?<body>[\s\S]*?)<\/\k<name>>/g,
    (tag, ...args) => {
      const groups = args.at(-1);
      return /<(?:[A-Za-z_][\w.-]*:)?alignment\b/.test(groups.body) ? tag : removeAppliedAlignment(tag);
    }
  );
}

async function createThemeRepairedCopy(inputPath, tempDir) {
  const unpackedDir = path.join(tempDir, "unpacked");
  const normalizedPath = path.join(tempDir, "theme-repaired.xlsx");
  await fs.mkdir(unpackedDir, { recursive: true });
  await execFileAsync("unzip", ["-q", inputPath, "-d", unpackedDir]);

  const themeDir = path.join(unpackedDir, "xl", "theme");
  const themeFiles = (await fs.readdir(themeDir)).filter(name => name.endsWith(".xml"));
  let repairedCount = 0;
  for (const themeFile of themeFiles) {
    const themePath = path.join(themeDir, themeFile);
    const xml = await fs.readFile(themePath, "utf8");
    const repaired = repairThemeSystemColors(xml);
    if (repaired !== xml) {
      await fs.writeFile(themePath, repaired);
      repairedCount++;
    }
  }
  if (repairedCount === 0) throw new Error("보정할 테마 시스템 색상을 찾지 못했습니다.");

  await execFileAsync("zip", ["-q", "-r", normalizedPath, "."], { cwd: unpackedDir });
  return normalizedPath;
}

export async function finalizeWorkbookPackage(outputPath) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "handong-news-order-"));
  try {
    await execFileAsync("unzip", ["-q", outputPath, "-d", tempDir]);
    const themeDir = path.join(tempDir, "xl", "theme");
    try {
      for (const themeFile of (await fs.readdir(themeDir)).filter(name => name.endsWith(".xml"))) {
        const themePath = path.join(themeDir, themeFile);
        const themeXml = await fs.readFile(themePath, "utf8");
        await fs.writeFile(themePath, repairThemeSystemColors(themeXml));
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    const stylesPath = path.join(tempDir, "xl", "styles.xml");
    try {
      const stylesXml = await fs.readFile(stylesPath, "utf8");
      await fs.writeFile(stylesPath, repairEmptyAppliedAlignments(stylesXml));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    await fs.rm(outputPath, { force: true });
    await execFileAsync("zip", ["-q", "-r", outputPath, "."], { cwd: tempDir });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function importWorkbook(inputPath) {
  const load = async filePath => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(filePath);
    return workbook;
  };
  try {
    return await load(inputPath);
  } catch (firstError) {
    let repairError;
    const repairTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "handong-news-theme-"));
    try {
      const repairedPath = await createThemeRepairedCopy(inputPath, repairTempDir);
      return await load(repairedPath);
    } catch (error) {
      repairError = error;
    } finally {
      await fs.rm(repairTempDir, { recursive: true, force: true });
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "handong-news-"));
    const normalized = path.join(tempDir, path.basename(inputPath));
    try {
      await execFileAsync("soffice", ["--headless", "--convert-to", "xlsx", "--outdir", tempDir, inputPath]);
      return await load(normalized);
    } catch (normalizeError) {
      // 배포 이미지에는 LibreOffice가 없으므로 이 단계는 로컬에 설치된 경우에만 의미가 있다.
      const normalizeMessage = normalizeError.code === "ENOENT" ? "LibreOffice가 설치되어 있지 않아 건너뜀" : normalizeError.message;
      throw new Error(`Excel 파일을 읽지 못했습니다. 직접 읽기: ${firstError.message}; 내부 호환성 보정: ${repairError.message}; LibreOffice 표준화: ${normalizeMessage}`);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
}

function cellScalar(value) {
  if (value == null) return null;
  if (value instanceof Date) return value;
  if (typeof value !== "object") return value;
  if ("text" in value && "hyperlink" in value) return value.text ?? value.hyperlink;
  if (Array.isArray(value.richText)) return value.richText.map(part => part.text ?? "").join("");
  if ("result" in value) return value.result ?? null;
  if ("text" in value) return value.text;
  return String(value);
}

function worksheetValues(sheet, width = 12) {
  return Array.from({ length: sheet.rowCount }, (_, rowIndex) => (
    Array.from({ length: width }, (_, columnIndex) => cellScalar(sheet.getCell(rowIndex + 1, columnIndex + 1).value))
  ));
}

function normalizeRow(row, width = 12) {
  return Array.from({ length: width }, (_, index) => row[index] ?? null);
}

function webUrl(value) {
  const url = String(value ?? "").trim();
  return /^https?:\/\//i.test(url) ? url : null;
}

function unclassifiedGroupName(row) {
  const title = String(row?.[2] ?? "")
    .replace(/^\s*\[[^\]]+\]\s*/, "")
    .replace(/[‘’“”"']/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) return "내용 확인 필요";
  return title.length > 30 ? `${title.slice(0, 30).trim()}…` : title;
}

// 분류 탭 맨 아래에 고정으로 두는 유형 소제목. 주간 보고의 '기고글', '동문 소식' 구역 순서를 따른다.
const TRAILING_INCLUDED_GROUPS = ["한동대 칼럼", "한동 동문 소식"];

function publishedKey(row) {
  const match = String(row?.[4] ?? "").match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  return match ? `${match[1]}-${match[2]}-${match[3]} ${match[4] ?? "99"}:${match[5] ?? "99"}` : "9999-99-99 99:99";
}

function officialKey(decision) {
  const date = String(decision?.officialPublishedAt ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const id = Number(decision?.officialId);
  return `${date} ${String(Number.isFinite(id) ? id : 0).padStart(12, "0")}`;
}

function compareKeys(left, right) {
  if (left && right) return left.localeCompare(right);
  if (left) return -1;
  if (right) return 1;
  return 0;
}

// 분류: 한동대 공식 뉴스 목록에 있는 사건은 공식 등록일·게시 번호의 오래된 순, 목록에 없는 사건은 그 뒤에 기사 발행일의 오래된 순,
// 칼럼·동문 소식은 맨 아래에 둔다. 소제목 안 기사도 공식 등록 순, 그다음 발행일 순이다.
// 기보고: 사람이 붙여 넣은 지난 보고 목록의 순서를 따른다.
function orderedGroupEntries(groups, decisionName) {
  const entries = [...groups.entries()].map(([group, items], index) => ({ group, items, index }));
  if (decisionName === "분류") {
    for (const entry of entries) {
      entry.items = entry.items.toSorted((left, right) =>
        compareKeys(officialKey(left.decision), officialKey(right.decision)) ||
        publishedKey(left.row).localeCompare(publishedKey(right.row)) ||
        left.sourceIndex - right.sourceIndex);
      entry.official = entry.items.map(item => officialKey(item.decision)).filter(Boolean).sort()[0] ?? null;
      entry.published = entry.items.map(item => publishedKey(item.row)).sort()[0];
      entry.trailing = TRAILING_INCLUDED_GROUPS.indexOf(entry.group);
    }
    return entries.toSorted((left, right) => {
      if (left.trailing !== right.trailing) {
        if (left.trailing < 0) return -1;
        if (right.trailing < 0) return 1;
        return left.trailing - right.trailing;
      }
      return compareKeys(left.official, right.official) || left.published.localeCompare(right.published) || left.index - right.index;
    });
  }
  if (decisionName === "기보고") {
    for (const entry of entries) {
      entry.items = entry.items.toSorted((left, right) => publishedKey(left.row).localeCompare(publishedKey(right.row)) || left.sourceIndex - right.sourceIndex);
      entry.reportIndex = Math.min(...entry.items.map(item => Number(item.decision.previousReportIndex ?? Infinity)));
    }
    return entries.toSorted((left, right) => left.reportIndex - right.reportIndex || left.index - right.index);
  }
  return entries;
}

function groupRows(header, articles, decisions, decisionName) {
  const byId = new Map(articles.map(row => [String(row[0]), row]));
  const groups = new Map();
  let sourceIndex = 0;
  for (const decision of decisions.filter(x => x.decision === decisionName)) {
    const row = byId.get(String(decision.id));
    const group = decisionName === "미분류"
      ? (decision.group?.trim() || unclassifiedGroupName(row))
      : (String(decision.group ?? "").trim() || (decisionName === "분류" ? "기타 관련" : "기타"));
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ row, decision, sourceIndex: sourceIndex++ });
  }

  const rows = [normalizeRow(header)];
  const entries = orderedGroupEntries(groups, decisionName);
  for (let groupIndex = 0; groupIndex < entries.length; groupIndex++) {
    const { group, items } = entries[groupIndex];
    if (group) rows.push(normalizeRow([null, null, group]));
    rows.push(...items.map(item => item.row).filter(Boolean).map(row => normalizeRow(row)));
    if (group && groupIndex < entries.length - 1) {
      rows.push(normalizeRow([]), normalizeRow([]));
    }
  }
  return rows;
}

const REPORT_SECTION_LABELS = { video: "최근 업로드된 한동대 동영상/Shorts", main: "본문 목록", external: "외부 發 한동기사", column: "한동 구성원 기고글/인터뷰", alumni: "한동 동문 소식/근황" };

// 보고 목록 초안: 사건마다 고른 기사와 다른 후보를 함께 보여 준다. 선생님이 링크만 바꿔 쓸 수 있게 후보 링크도 둔다.
function writeReportDraftSheet(workbook, reportDraft) {
  const sheet = workbook.addWorksheet("보고 초안");
  sheet.columns = [
    { header: "구역", key: "section", width: 18 },
    { header: "보고 제목", key: "title", width: 60 },
    { header: "언론사", key: "outlet", width: 14 },
    { header: "링크", key: "url", width: 40 },
    { header: "한동대 공식 뉴스 링크", key: "officialUrl", width: 40 },
    { header: "고른 이유", key: "reason", width: 26 },
    { header: "소제목", key: "group", width: 30 },
    { header: "다른 후보 1", key: "alt1", width: 40 },
    { header: "다른 후보 2", key: "alt2", width: 40 },
    { header: "다른 후보 3", key: "alt3", width: 40 }
  ];
  sheet.getRow(1).font = { bold: true };
  for (const entry of reportDraft.entries) {
    const alternative = index => entry.alternatives?.[index] ? `${entry.alternatives[index].outlet} ${entry.alternatives[index].url}` : "";
    sheet.addRow({ section: REPORT_SECTION_LABELS[entry.section] ?? entry.section, title: entry.title, outlet: entry.outlet, url: entry.url, officialUrl: entry.officialUrl ?? "",
      reason: entry.reason, group: entry.group, alt1: alternative(0), alt2: alternative(1), alt3: alternative(2) });
  }
  // 영상은 초안 글에는 제목만 쓰지만, 시트에는 찾기 쉽게 링크도 둔다.
  for (const video of reportDraft.videos ?? []) {
    sheet.addRow({ section: REPORT_SECTION_LABELS.video, title: video.title, outlet: "유튜브", url: video.url, reason: video.published ? `게시 ${video.published.slice(0, 10)}` : "" });
  }
  sheet.views = [{ state: "frozen", ySplit: 1 }];
}

function writeClassificationSheet(workbook, name, rows, sourceSheet) {
  const existing = workbook.getWorksheet(name);
  if (existing) workbook.removeWorksheet(existing.id);
  const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
  rows.forEach(row => sheet.addRow(row));
  const sourceRows = worksheetValues(sourceSheet);
  const sourceRowById = new Map(sourceRows.slice(1).map((row, index) => [String(row[0]), index + 1]));
  for (let column = 1; column <= 12; column++) {
    sheet.getCell(1, column).style = structuredClone(sourceSheet.getCell(1, column).style);
  }
  sheet.getRow(1).height = sourceSheet.getRow(1).height;
  for (let index = 1; index < rows.length; index++) {
    if (rows[index][0] == null) continue;
    const sourceRow = sourceRowById.get(String(rows[index][0]));
    if (sourceRow != null) {
      for (let column = 1; column <= 12; column++) {
        sheet.getCell(index + 1, column).style = structuredClone(sourceSheet.getCell(sourceRow + 1, column).style);
      }
      sheet.getRow(index + 1).height = sourceSheet.getRow(sourceRow + 1).height;
    }
    const target = webUrl(rows[index][11]);
    if (target) sheet.getCell(index + 1, 12).value = { text: String(rows[index][11]), hyperlink: target };
  }
  const widths = { A: 10, B: 10, C: 80, D: 10, E: 10, F: 10, G: 10, H: 10, I: 10, J: 10, K: 40, L: 50 };
  for (const [column, width] of Object.entries(widths)) {
    sheet.getColumn(column).width = width;
  }
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] == null && rows[i][2]) {
      for (let column = 1; column <= 3; column++) {
        const cell = sheet.getCell(i + 1, column);
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDDEBF7" } };
        cell.font = { ...cell.font, color: { argb: "FF1F2937" } };
      }
    }
  }
  sheet.properties.defaultRowHeight = 16.5;
  for (let row = 1; row <= rows.length; row++) {
    sheet.getRow(row).height = 16.5;
    for (let column = 1; column <= 12; column++) {
      const cell = sheet.getCell(row, column);
      cell.alignment = { ...cell.alignment, vertical: "middle", wrapText: false };
    }
  }
  return sheet;
}

function cloneWorksheet(sourceSheet, targetWorkbook) {
  const sheet = targetWorkbook.addWorksheet(sourceSheet.name, {
    views: structuredClone(sourceSheet.views ?? [])
  });
  sheet.state = sourceSheet.state;

  for (let columnNumber = 1; columnNumber <= sourceSheet.columnCount; columnNumber++) {
    const sourceColumn = sourceSheet.getColumn(columnNumber);
    const targetColumn = sheet.getColumn(columnNumber);
    if (sourceColumn.width != null) targetColumn.width = sourceColumn.width;
    targetColumn.hidden = sourceColumn.hidden;
    targetColumn.outlineLevel = sourceColumn.outlineLevel;
  }

  for (let rowNumber = 1; rowNumber <= sourceSheet.rowCount; rowNumber++) {
    const sourceRow = sourceSheet.getRow(rowNumber);
    const targetRow = sheet.getRow(rowNumber);
    if (sourceRow.height != null) targetRow.height = sourceRow.height;
    targetRow.hidden = sourceRow.hidden;
    targetRow.outlineLevel = sourceRow.outlineLevel;
    for (let columnNumber = 1; columnNumber <= sourceSheet.columnCount; columnNumber++) {
      const sourceCell = sourceSheet.getCell(rowNumber, columnNumber);
      const targetCell = sheet.getCell(rowNumber, columnNumber);
      if (sourceCell.value != null) targetCell.value = structuredClone(sourceCell.value);
      targetCell.style = structuredClone(sourceCell.style);
    }
  }

  for (const range of sourceSheet.model.merges ?? []) sheet.mergeCells(range);
  if (sourceSheet.autoFilter) sheet.autoFilter = structuredClone(sourceSheet.autoFilter);
  return sheet;
}

export async function readArticles(inputPath) {
  const workbook = await importWorkbook(inputPath);
  if (workbook.worksheets.some(s => TARGET_SHEETS.includes(s.name))) {
    throw new Error("입력 파일에 이미 분류/미분류/기보고/제외 시트가 있습니다. 원본 파일을 사용해 주세요.");
  }
  const sourceSheet = workbook.getWorksheet("기사 목록");
  if (!sourceSheet) throw new Error("'기사 목록' 시트를 찾지 못했습니다.");
  const values = worksheetValues(sourceSheet).map(row => normalizeRow(row));
  const [header, ...articles] = values;
  if (header.length !== 12 || header[0] !== "연번") throw new Error("예상한 12열 기사 목록 형식이 아닙니다.");
  return { workbook, sourceSheet, header, articles: articles.filter(row => row[0] != null) };
}

export async function writeResult({ workbook, sourceSheet, header, articles, decisions, outputPath, reportDraft }) {
  const resultWorkbook = new ExcelJS.Workbook();
  // 미분류·기보고 시트는 해당 기사가 있을 때만 만든다.
  const optionalSheets = new Set(["미분류", "기보고"]);
  const resultSheets = TARGET_SHEETS.filter(name => !optionalSheets.has(name) || decisions.some(item => item.decision === name));
  for (const name of resultSheets) {
    const rows = groupRows(header, articles, decisions, name);
    writeClassificationSheet(resultWorkbook, name, rows, sourceSheet);
  }

  const sourceSheets = workbook.worksheets.filter(sheet => !TARGET_SHEETS.includes(sheet.name));
  const orderedSourceSheets = [
    ...SHEET_ORDER.map(name => sourceSheets.find(sheet => sheet.name === name)).filter(Boolean),
    ...sourceSheets.filter(sheet => !SHEET_ORDER.includes(sheet.name))
  ];
  for (const sheet of orderedSourceSheets) cloneWorksheet(sheet, resultWorkbook);

  if (reportDraft?.entries?.length || reportDraft?.videos?.length) writeReportDraftSheet(resultWorkbook, reportDraft);

  if (REQUIRED_OUTPUT_SHEETS.some(name => !resultWorkbook.getWorksheet(name))) {
    throw new Error("결과 Excel의 필수 시트가 누락되었습니다.");
  }
  resultWorkbook.views = [{ activeTab: 0, firstSheet: 0 }];
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await resultWorkbook.xlsx.writeFile(outputPath);
  await finalizeWorkbookPackage(outputPath);
  return resultWorkbook;
}

// 사람이 수정한 정답 파일이나 자동분류 결과 파일에서 기사별 시트·소제목을 읽는다.
export async function readClassificationResult(inputPath) {
  const workbook = await importWorkbook(path.resolve(inputPath));
  const entries = new Map();
  for (const sheetName of TARGET_SHEETS) {
    const sheet = workbook.getWorksheet(sheetName);
    if (!sheet) continue;
    let group = "";
    for (const row of worksheetValues(sheet).slice(1)) {
      const id = row[0] == null ? "" : String(row[0]).trim();
      if (!id) {
        if (String(row[2] ?? "").trim()) group = String(row[2]).trim();
        continue;
      }
      if (entries.has(id)) {
        entries.get(id).duplicateSheets.push(sheetName);
        continue;
      }
      entries.set(id, { id, decision: sheetName, group, title: String(row[2] ?? ""), duplicateSheets: [] });
    }
  }
  if (!entries.size) throw new Error(`${path.basename(inputPath)}의 분류·미분류·제외 시트에서 기사를 찾지 못했습니다.`);
  return entries;
}

export function validateCoverage(articles, decisions) {
  const articleIds = new Set(articles.map(row => String(row[0])));
  const counts = new Map();
  for (const item of decisions) counts.set(String(item.id), (counts.get(String(item.id)) ?? 0) + 1);
  const missing = [...articleIds].filter(id => !counts.has(id));
  const duplicates = [...counts].filter(([, count]) => count !== 1).map(([id]) => id);
  const unknown = [...counts.keys()].filter(id => !articleIds.has(id));
  if (missing.length || duplicates.length || unknown.length) {
    throw new Error(`분류 검증 실패: 누락=${missing.join(",") || "없음"}, 중복=${duplicates.join(",") || "없음"}, 알 수 없는 ID=${unknown.join(",") || "없음"}`);
  }
}
