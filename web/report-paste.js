// 메일·문서에서 복사한 보고 목록(HTML)을 '* [제목](링크) - 매체' 텍스트로 바꾼다.
// 입력 칸은 텍스트만 받으므로, 붙여 넣을 때 클립보드의 HTML에서 링크를 꺼내 함께 넣는다.
// 브라우저와 Node 테스트에서 같이 쓰도록 DOM 없이 태그를 직접 읽는다.

const BLOCK_TAGS = new Set(["p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "table", "blockquote", "section", "article"]);

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/gi, "&");
}

function attribute(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? "") : "";
}

export function htmlToReportText(html) {
  const source = String(html ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, "");
  let output = "";
  let link = null;
  const tagPattern = /<\/?([a-z0-9]+)\b[^>]*>/gi;
  let last = 0;
  const appendText = text => {
    const decoded = decodeEntities(text).replace(/[\t\r\n ]+/g, " ");
    if (link) link.text += decoded;
    else output += decoded;
  };
  for (const match of source.matchAll(tagPattern)) {
    appendText(source.slice(last, match.index));
    last = match.index + match[0].length;
    const tag = match[0];
    const name = match[1].toLowerCase();
    const closing = tag.startsWith("</");
    if (name === "a") {
      if (!closing) {
        const href = attribute(tag, "href");
        link = /^https?:\/\//i.test(href) ? { href, text: "" } : null;
      } else if (link) {
        const text = link.text.replace(/\s+/g, " ").trim();
        output += text ? `[${text}](${link.href})` : link.href;
        link = null;
      }
      continue;
    }
    if (!BLOCK_TAGS.has(name)) continue;
    if (link) continue;
    // 목록 항목은 여는 태그에서만 줄을 바꿔 항목 사이에 빈 줄이 생기지 않게 한다.
    if (name === "li") {
      if (!closing) output += "\n* ";
      continue;
    }
    output += "\n";
  }
  appendText(source.slice(last));
  if (link) output += link.text;
  return output
    .split("\n")
    .map(line => line.replace(/\s+/g, " ").trim().replace(/^\*\s+\*\s+/, "* "))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// 링크가 하나라도 들어 있으면 HTML 변환 결과를 쓴다. 링크가 없으면 브라우저 기본 붙여넣기(텍스트)를 그대로 둔다.
export function reportTextFromClipboard({ html = "", text = "" } = {}) {
  if (!/<a\s[^>]*href\s*=/i.test(String(html))) return null;
  const converted = htmlToReportText(html);
  return /\]\(https?:\/\//.test(converted) ? converted : null;
}
