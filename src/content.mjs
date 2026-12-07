import dns from "node:dns/promises";
import net from "node:net";

function privateAddress(address) {
  if (net.isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const value = address.toLowerCase();
  return value === "::1" || value.startsWith("::ffff:") || value.startsWith("fe80:") || value.startsWith("fc") || value.startsWith("fd");
}

async function validateUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("지원하지 않는 URL 형식");
  if (["localhost", "localhost.localdomain"].includes(url.hostname.toLowerCase())) throw new Error("로컬 주소 접근 차단");
  const addresses = await dns.lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some(item => privateAddress(item.address))) throw new Error("사설 주소 접근 차단");
  return url;
}

const CHARSET_ALIASES = new Map([
  ["cp949", "euc-kr"],
  ["x-windows-949", "euc-kr"],
  ["ms949", "euc-kr"],
  ["uhc", "euc-kr"]
]);

function charsetFrom(value) {
  const label = String(value ?? "").match(/charset\s*=\s*["']?\s*([\w.:-]+)/i)?.[1]?.toLowerCase();
  return label ? (CHARSET_ALIASES.get(label) ?? label) : "";
}

// 한국 언론사 중에는 아직 EUC-KR 페이지가 있어 응답 헤더나 meta 태그의 문자셋으로 본문을 해석한다.
export function decodeHtmlBytes(bytes, contentType = "") {
  const head = Buffer.from(bytes.subarray(0, 4096)).toString("latin1");
  const metaCharset = charsetFrom(head.match(/<meta\b[^>]*charset[^>]*>/i)?.[0]);
  for (const label of [charsetFrom(contentType), metaCharset, "utf-8"]) {
    if (!label) continue;
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {}
  }
  return new TextDecoder().decode(bytes);
}

function textFromHtml(html) {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<nav\b[\s\S]*?<\/nav>/gi, " ")
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x([0-9a-f]+);/gi, (entity, code) => safeCodePoint(Number.parseInt(code, 16), entity))
    .replace(/&#(\d+);/g, (entity, code) => safeCodePoint(Number(code), entity))
    .replace(/\s+/g, " ")
    .trim();
}

function safeCodePoint(code, fallback) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

export async function fetchArticleText(value, { fetchImpl = fetch, timeoutMs = 8000, maxBytes = 1_500_000, maxChars = 12000 } = {}) {
  let url = await validateUrl(value);
  for (let redirect = 0; redirect <= 3; redirect++) {
    const response = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers: { "User-Agent": "Mozilla/5.0 HandongNewsClassifier/1.0", Accept: "text/html,application/xhtml+xml" } });
    if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
      url = await validateUrl(new URL(response.headers.get("location"), url).href);
      continue;
    }
    if (!response.ok) throw new Error(`본문 HTTP ${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) throw new Error("HTML 기사가 아님");
    const length = Number(response.headers.get("content-length") ?? "0");
    if (length > maxBytes) throw new Error("본문 응답 크기 초과");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("본문 응답 없음");
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value: bytes } = await reader.read();
      if (done) break;
      total += bytes.byteLength;
      if (total > maxBytes) { await reader.cancel(); throw new Error("본문 응답 크기 초과"); }
      chunks.push(bytes);
    }
    const html = decodeHtmlBytes(Buffer.concat(chunks), contentType);
    const text = textFromHtml(html).slice(0, maxChars);
    if (text.length < 120) throw new Error("본문 텍스트 부족");
    return { text, finalUrl: url.href };
  }
  throw new Error("리디렉션 횟수 초과");
}
