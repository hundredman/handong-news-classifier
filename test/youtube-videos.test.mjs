import test from "node:test";
import assert from "node:assert/strict";
import { fetchRecentVideos, parseYoutubeFeed, videoWindow, youtubeFeedUrls } from "../src/youtube-videos.mjs";

const entry = (id, title, published, shorts = false) => `<entry><id>yt:video:${id}</id><yt:videoId>${id}</yt:videoId><title>${title}</title>` +
  `<link rel="alternate" href="https://www.youtube.com/${shorts ? `shorts/${id}` : `watch?v=${id}`}"/><published>${published}</published></entry>`;
const feedOf = entries => `<?xml version="1.0" encoding="UTF-8"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">${entries.join("")}</feed>`;

// 2026-12-17에 본 공식 채널 피드 일부(게시 시각 UTC). 일반 영상 피드(UULF)와 Shorts 피드(UUSH)에는 생중계가 없다.
// 채널 전체 피드에 있던 생중계 녹화본 '2026 한동대학교 글로컬대학사업 성과공유회 (3차년도)'(11/10)와
// '2026 한동대학교 학부합창대회 [HANFLIX]'(11/25)는 선생님 목록에도 없었다.
const LONG_FORM = feedOf([
  entry("YOs56VmQ9jE", "단돈 100원으로 시작하는 특별한 아침 [한동만나 10주년]", "2026-12-16T09:35:21+00:00"),
  entry("B9GRisaz-hE", "북한을 향한 한동의 기도, 북한중보기도주간", "2026-12-10T12:32:18+00:00"),
  entry("SgqXxQiCcYk", "전 세계 유학생들이 한동대에 모이면 벌어지는 일｜2026 Festival of Nations", "2026-12-04T09:36:40+00:00"),
  entry("qOml9sJBfOk", "2026년 11월, 한동소식 - 한동엔 무슨 일들이?!", "2026-12-01T12:00:04+00:00"),
  entry("edFvlaifDfc", "한동에서 보낸 시간, 133편의 이야기로 남다｜2026 한동 에세이 공모전", "2026-11-27T12:58:54+00:00"),
  entry("ow2-LwaSYXo", "🍿 HANFLIX | 2026 학부합창대회 [메인 홍보영상]", "2026-11-23T08:01:06+00:00"),
  entry("Nfu0edI9XqE", "The Autumn of Handong.", "2026-11-20T06:34:00+00:00"),
  entry("9o61VyXUjfI", "&apos;안티 한동&apos;에서 한동인으로, 세계 3대 컴퓨터 비전 학회에 서기까지 [한동iN vol.120 | 한동인]", "2026-11-06T08:32:17+00:00"),
  entry("rzbhxsVpKbs", "2026년 10월, 한동소식 - 한동엔 무슨 일들이?!", "2026-10-30T10:40:45+00:00")
]);
const SHORTS = feedOf([
  entry("REl9uiXI2DE", "상담심리사회복지학부 김주왕 [I Have a Dream 146] #shorts", "2026-11-13T09:03:45+00:00", true),
  entry("m2C3ay_EHVY", "창의융합교육원 이하늘 [I Have a Dream 145] #shorts", "2026-10-21T07:37:38+00:00", true)
]);
const fakeFetch = async url => new Response(url.includes("UUSH") ? SHORTS : LONG_FORM);
const lastArticle = date => [["1", "", "", "", `${date} 09:00`]];

test("일반 영상·Shorts 피드 주소는 채널 ID에서 만든다", () => {
  assert.deepEqual(youtubeFeedUrls(), [
    "https://www.youtube.com/feeds/videos.xml?playlist_id=UULFqiLRaMzzSCme3gsMPszg8A",
    "https://www.youtube.com/feeds/videos.xml?playlist_id=UUSHqiLRaMzzSCme3gsMPszg8A"
  ]);
  const [short] = parseYoutubeFeed(SHORTS);
  assert.equal(short.title, "상담심리사회복지학부 김주왕 [I Have a Dream 146]");
  assert.equal(short.url, "https://www.youtube.com/shorts/REl9uiXI2DE");
});

test("기간은 한국 시간으로 지난 화요일 0시부터 파일 날짜(월) 24시까지", () => {
  const window = videoWindow(lastArticle("2026-12-14"));
  assert.equal(new Date(window.since).toISOString(), "2026-12-07T15:00:00.000Z");
  assert.equal(new Date(window.until).toISOString(), "2026-12-14T15:00:00.000Z");
});

test("선생님 메일(11/3·11/17·11/24·12/1·12/15)의 공식 채널 영상과 같은 목록을 만든다", async () => {
  const weeks = [
    ["2026-11-02", ["2026년 10월, 한동소식 - 한동엔 무슨 일들이?!"]],
    ["2026-11-16", ["상담심리사회복지학부 김주왕 [I Have a Dream 146]"]],
    ["2026-11-23", ["The Autumn of Handong.", "🍿 HANFLIX | 2026 학부합창대회 [메인 홍보영상]"]],
    ["2026-11-30", ["한동에서 보낸 시간, 133편의 이야기로 남다｜2026 한동 에세이 공모전"]],
    ["2026-12-14", ["북한을 향한 한동의 기도, 북한중보기도주간"]]
  ];
  for (const [fileDate, expected] of weeks) {
    const result = await fetchRecentVideos({ ...videoWindow(lastArticle(fileDate)), feedUrl: undefined, feedUrls: youtubeFeedUrls(), fetchImpl: fakeFetch });
    assert.deepEqual(result.videos.map(video => video.title), expected, fileDate);
  }
});

test("피드 하나가 실패해도 나머지로 만들고, 모두 실패하면 빈 목록", async () => {
  const shortsOnly = await fetchRecentVideos({ ...videoWindow(lastArticle("2026-11-16")), feedUrls: youtubeFeedUrls(),
    fetchImpl: async url => url.includes("UUSH") ? new Response(SHORTS) : new Response("", { status: 500 }) });
  assert.equal(shortsOnly.available, true);
  assert.equal(shortsOnly.partial, true);
  assert.equal(shortsOnly.videos.length, 1);
  const failed = await fetchRecentVideos({ feedUrls: youtubeFeedUrls(), fetchImpl: async () => { throw new Error("network"); } });
  assert.deepEqual(failed, { available: false, videos: [] });
  assert.deepEqual(await fetchRecentVideos({ feedUrl: "off" }), { available: false, videos: [] });
});
