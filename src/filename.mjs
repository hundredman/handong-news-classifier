import path from "node:path";

const DEFAULT_BASE_NAME = "뉴스기사";

function decodeFileName(value) {
  const source = String(value || `${DEFAULT_BASE_NAME}.xlsx`);
  try {
    return decodeURIComponent(source);
  } catch {
    return source;
  }
}

export function normalizeFileName(value) {
  return String(value ?? "").normalize("NFC").replace(/[\r\n]/g, "_");
}

export function safeBaseName(value) {
  const decoded = normalizeFileName(decodeFileName(value));
  const name = path.basename(decoded).replace(/[\\/:*?"<>|]/g, "_");
  const baseName = name.toLowerCase().endsWith(".xlsx") ? name.slice(0, -5) : name;
  return baseName || DEFAULT_BASE_NAME;
}

export function normalizeOutputPath(value) {
  const parsed = path.parse(String(value));
  return path.join(parsed.dir, normalizeFileName(parsed.base));
}

export function downloadContentDisposition(value) {
  return `attachment; filename*=UTF-8''${encodeURIComponent(normalizeFileName(value))}`;
}
