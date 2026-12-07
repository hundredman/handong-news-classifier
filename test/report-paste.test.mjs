import test from "node:test";
import assert from "node:assert/strict";
import { htmlToReportText, reportTextFromClipboard } from "../web/report-paste.js";

test("메일에서 복사한 보고 목록 HTML의 링크를 '* [제목](링크) - 매체' 텍스트로 바꾼다", () => {
  const html = `<div><ul><li><a href="https://www.kmib.co.kr/article/20261123500311">박성진 한동대 총장, '2026 한동 동역자의 밤'서 비전 선포</a>&nbsp; - 국민일보</li>
    <li><a href="https://www.joongang.co.kr/article/25481092">한동대, ‘2026 한동 에세이 공모전' 시상식</a> - 중앙일보</li></ul>
    <p>* 한동 구성원 기고글/인터뷰</p><ol><li><a href="https://www.viva100.com/article/20261122500411">[박성진 총장 브릿지 칼럼] R&amp;D 개념의 변화</a> - 브릿지경제</li></ol></div>`;
  const text = htmlToReportText(html);
  assert.equal(text, [
    "* [박성진 한동대 총장, '2026 한동 동역자의 밤'서 비전 선포](https://www.kmib.co.kr/article/20261123500311) - 국민일보",
    "* [한동대, ‘2026 한동 에세이 공모전' 시상식](https://www.joongang.co.kr/article/25481092) - 중앙일보",
    "",
    "* 한동 구성원 기고글/인터뷰",
    "",
    "* [[박성진 총장 브릿지 칼럼] R&D 개념의 변화](https://www.viva100.com/article/20261122500411) - 브릿지경제"
  ].join("\n"));
});

test("링크가 없는 클립보드는 브라우저 기본 붙여넣기에 맡긴다", () => {
  assert.equal(reportTextFromClipboard({ html: "<p>제목 - 매체</p>", text: "제목 - 매체" }), null);
  assert.equal(reportTextFromClipboard({ html: "", text: "제목" }), null);
  assert.match(reportTextFromClipboard({ html: '<p><a href="https://a.kr/1">제목</a> - 매체</p>' }), /^\[제목\]\(https:\/\/a\.kr\/1\) - 매체$/);
});

test("변환한 목록은 지난 보고 파서가 링크와 제목을 함께 읽는다", async () => {
  const { parsePreviousReport } = await import("../src/previous-report.mjs");
  const text = htmlToReportText('<ul><li><a href="https://www.kmib.co.kr/article/20261123500311">박성진 한동대 총장 비전 선포</a> - 국민일보</li></ul>');
  const [item] = parsePreviousReport(text);
  assert.equal(item.url, "https://www.kmib.co.kr/article/20261123500311");
  assert.equal(item.media, "국민일보");
});
