import test from "node:test";
import assert from "node:assert/strict";
import { fetchRecentVideos, parseYoutubeFeed, videoWindowStart, youtubeFeedUrl } from "../src/youtube-videos.mjs";

const feed = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
 <title>Handong Global University (한동대학교)</title>
 <entry>
  <id>yt:video:B9GRisaz-hE</id>
  <yt:videoId>B9GRisaz-hE</yt:videoId>
  <title>북한을 향한 한동의 기도, 북한중보기도주간</title>
  <link rel="alternate" href="https://www.youtube.com/shorts/B9GRisaz-hE"/>
  <published>2026-12-11T08:00:00+00:00</published>
 </entry>
 <entry>
  <id>yt:video:old</id>
  <yt:videoId>old</yt:videoId>
  <title>지난달 영상 &amp; 소식</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=old"/>
  <published>2026-11-20T08:00:00+00:00</published>
 </entry>
 <entry>
  <yt:videoId>new2</yt:videoId>
  <title>한동 캠퍼스 크리스마스</title>
  <published>2026-12-09T08:00:00+00:00</published>
 </entry>
</feed>`;

test("유튜브 채널 피드에서 제목·링크·게시 시각을 읽는다", () => {
  const videos = parseYoutubeFeed(feed);
  assert.deepEqual(videos.map(video => video.title), ["북한을 향한 한동의 기도, 북한중보기도주간", "지난달 영상 & 소식", "한동 캠퍼스 크리스마스"]);
  assert.equal(videos[0].url, "https://www.youtube.com/shorts/B9GRisaz-hE");
  assert.equal(videos[2].url, "https://www.youtube.com/watch?v=new2");
  assert.match(youtubeFeedUrl(), /channel_id=UCqiLRaMzzSCme3gsMPszg8A$/u);
});

test("이번 주 기사 파일의 마지막 날짜 7일 전부터 올라온 영상만 오래된 순으로 고른다", async () => {
  const rows = [["1", "", "", "", "2026-12-08 10:00"], ["2", "", "", "", "2026-12-14 09:00"]];
  const since = videoWindowStart(rows);
  assert.equal(new Date(since).toISOString(), "2026-12-07T00:00:00.000Z");
  const result = await fetchRecentVideos({ since, feedUrl: "https://example.com/feed", fetchImpl: async () => new Response(feed) });
  assert.equal(result.available, true);
  assert.deepEqual(result.videos.map(video => video.title), ["한동 캠퍼스 크리스마스", "북한을 향한 한동의 기도, 북한중보기도주간"]);
});

test("피드를 못 가져와도 오류 없이 빈 목록을 돌려준다", async () => {
  const failed = await fetchRecentVideos({ feedUrl: "https://example.com/feed", fetchImpl: async () => { throw new Error("network"); } });
  assert.deepEqual(failed, { available: false, videos: [] });
  const notFound = await fetchRecentVideos({ feedUrl: "https://example.com/feed", fetchImpl: async () => new Response("", { status: 404 }) });
  assert.equal(notFound.available, false);
  assert.deepEqual(await fetchRecentVideos({ feedUrl: "off" }), { available: false, videos: [] });
});
