import test from "node:test";
import assert from "node:assert/strict";
import { decodeHtmlBytes } from "../src/content.mjs";

const eucKrHandong = Buffer.from([0xc7, 0xd1, 0xb5, 0xbf, 0xb4, 0xeb]);

test("응답 헤더의 EUC-KR 문자셋으로 본문을 해석한다", () => {
  const html = Buffer.concat([Buffer.from("<p>"), eucKrHandong, Buffer.from("</p>")]);
  assert.equal(decodeHtmlBytes(html, "text/html; charset=EUC-KR"), "<p>한동대</p>");
  assert.equal(decodeHtmlBytes(html, "text/html; charset=cp949"), "<p>한동대</p>");
});

test("헤더에 문자셋이 없으면 meta 태그를 확인하고 없으면 UTF-8로 읽는다", () => {
  const html = Buffer.concat([Buffer.from('<meta charset="euc-kr"><p>'), eucKrHandong, Buffer.from("</p>")]);
  assert.match(decodeHtmlBytes(html, "text/html"), /한동대/u);
  assert.equal(decodeHtmlBytes(Buffer.from("<p>한동대</p>"), "text/html"), "<p>한동대</p>");
  assert.equal(decodeHtmlBytes(Buffer.from("<p>한동대</p>"), "text/html; charset=unknown-label"), "<p>한동대</p>");
});
