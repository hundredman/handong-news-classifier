// 보고 목록의 '최근 업로드된 한동대 동영상/Shorts' 구역에 넣을 영상 제목을 한동대 공식 유튜브 채널에서 가져온다.
// 선생님이 영상은 직접 찾아 넣으므로 초안에는 제목만 쓴다(2026-12 요청). RSS를 쓰므로 API 키가 필요 없다.
// 한동대학교 공식 채널: https://www.youtube.com/@official_hgu
// 선생님 목록(11/3~12/15)은 지난 화요일~이번 월요일에 올라온 일반 영상·Shorts를 모두 넣고, 몇 시간짜리 행사 생중계 녹화본은 넣지 않았다.
// 채널 전체 피드(channel_id)에는 생중계가 섞이므로, 유튜브가 채널마다 만드는 재생목록 중
// 일반 영상만 모은 UULF…와 Shorts만 모은 UUSH… 피드를 합쳐 쓴다(둘 다 생중계를 뺀다. 최근 15개씩).
export const HANDONG_YOUTUBE_CHANNEL_ID = "UCqiLRaMzzSCme3gsMPszg8A";
const DAY_MS = 24 * 60 * 60 * 1000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function youtubeFeedUrl(channelId = HANDONG_YOUTUBE_CHANNEL_ID) {
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
}

export function youtubeFeedUrls(channelId = HANDONG_YOUTUBE_CHANNEL_ID) {
  const suffix = String(channelId).replace(/^UC/u, "");
  return ["UULF", "UUSH"].map(prefix => `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(prefix + suffix)}`);
}

function decodeXml(value) {
  return String(value ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, key) => {
      if (/^#x/i.test(key)) return String.fromCodePoint(Number.parseInt(key.slice(2), 16));
      if (key.startsWith("#")) return String.fromCodePoint(Number.parseInt(key.slice(1), 10));
      return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[key.toLowerCase()] ?? entity;
    })
    .replace(/\s+/g, " ")
    .trim();
}

// 유튜브 채널 Atom 피드에서 영상 제목·링크·게시 시각을 읽는다.
export function parseYoutubeFeed(xml) {
  const videos = [];
  for (const match of String(xml ?? "").matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const entry = match[1];
    const title = decodeXml(entry.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
    const videoId = decodeXml(entry.match(/<yt:videoId>([\s\S]*?)<\/yt:videoId>/i)?.[1]);
    const href = decodeXml(entry.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)?.[1] ?? entry.match(/<link\b[^>]*href=["']([^"']+)["']/i)?.[1]);
    const published = decodeXml(entry.match(/<published>([\s\S]*?)<\/published>/i)?.[1]);
    if (!title) continue;
    videos.push({ videoId, title: title.replace(/\s*#shorts\s*$/iu, "").trim(), url: href || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : ""), published, time: Date.parse(published) });
  }
  return videos;
}

function articleTime(value) {
  const match = String(value ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

// 이번 주 영상: 기사 파일의 마지막 날짜(보통 월요일, 선생님 메일은 다음 날 화요일)까지 7일, 한국 시간 기준.
// 예) 12/14(월) 파일 → 12/8(화) 0시 ~ 12/14(월) 24시. 지난주 메일에 실린 월요일 영상은 다시 넣지 않는다.
// 끝을 지금이 아니라 파일 날짜로 정해, 지난 파일을 나중에 다시 돌려도 그 뒤에 올라온 영상이 섞이지 않게 한다.
export function videoWindow(rows, now = Date.now()) {
  const times = rows.map(row => articleTime(row?.[4])).filter(Number.isFinite);
  const latest = times.length ? Math.max(...times) : now;
  return { since: latest - 6 * DAY_MS - KST_OFFSET_MS, until: latest + DAY_MS - KST_OFFSET_MS };
}

export function videoWindowStart(rows, now = Date.now()) {
  return videoWindow(rows, now).since;
}

// 실패해도 분류는 계속해야 하므로 오류를 던지지 않고 { available: false }를 돌려준다.
export async function fetchRecentVideos({
  since,
  until,
  fetchImpl = globalThis.fetch,
  feedUrl = process.env.HANDONG_YOUTUBE_FEED_URL,
  feedUrls = feedUrl ? String(feedUrl).split(",").map(url => url.trim()).filter(Boolean) : youtubeFeedUrls(),
  timeoutMs = Number(process.env.HANDONG_YOUTUBE_TIMEOUT_MS ?? "10000")
} = {}) {
  if (!feedUrls.length || feedUrls.includes("off")) return { available: false, videos: [] };
  const results = await Promise.allSettled(feedUrls.map(async url => {
    const response = await fetchImpl(url, { headers: { "user-agent": "handong-news-classifier/0.1" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return parseYoutubeFeed(await response.text());
  }));
  const fetched = results.filter(result => result.status === "fulfilled").flatMap(result => result.value);
  if (results.every(result => result.status === "rejected")) return { available: false, videos: [] };
  const unique = [...new Map(fetched.map(video => [video.videoId || video.url || video.title, video])).values()];
  const videos = unique
    .filter(video => !Number.isFinite(video.time) || ((since == null || video.time >= since) && (until == null || video.time < until)))
    .sort((left, right) => (left.time || 0) - (right.time || 0));
  return { available: true, partial: results.some(result => result.status === "rejected"), videos };
}
