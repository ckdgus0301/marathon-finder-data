// 웹앱(아이폰 홈 화면 앱)용 새 영상 목록: 브라우저는 유튜브 피드를 직접 받을 수 없어서(CORS)
// 지정 채널 5개의 공개 RSS를 받아 videos.json으로 저장한다. 안드로이드 앱은 피드를 직접 받는다.
import { readFileSync, writeFileSync } from 'node:fs';

// 앱의 src/data/youtubers.ts와 같은 채널 (사용자가 고른 채널만)
const CHANNELS = [
  'UCtDBpcdvB2TZ-zymCKAbz2A', // 262wave
  'UCJj0vLOkrs9IOkEjC-MBZrw', // Sub3 TV
  'UC9nsYqPt7Yrs1xmTYqzgsxw', // 러너임바
  'UCxgJX3W0WJy3UjL9Vplj6YA', // 아빠달려
  'UCOcUbvoHnmJh-u0GudSmjKA', // 러닝크루학박사
];

const decode = (s) =>
  s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

async function channel(channelId) {
  const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
  if (!res.ok) throw new Error(`${channelId} ${res.status}`);
  const xml = await res.text();
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
    const id = e.match(/<yt:videoId>([^<]+)/)?.[1] ?? '';
    const link = e.match(/<link rel="alternate" href="([^"]+)"/)?.[1] ?? '';
    return {
      id,
      channelId,
      title: decode(e.match(/<title>([^<]*)/)?.[1] ?? ''),
      published: e.match(/<published>([^<]+)/)?.[1] ?? '',
      views: Number(e.match(/<media:statistics views="(\d+)"/)?.[1] ?? 0),
      thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      short: link.includes('/shorts/'),
    };
  });
}

const results = await Promise.allSettled(CHANNELS.map(channel));
const ok = results.filter((r) => r.status === 'fulfilled');
if (ok.length < 3) {
  console.error('피드를 거의 받지 못해 저장하지 않음', results.map((r) => r.reason?.message).filter(Boolean));
  process.exit(0);
}

let prev = null;
try {
  prev = JSON.parse(readFileSync('videos.json', 'utf8'));
} catch {
  prev = null;
}
// 실패한 채널은 지난 목록을 유지
const failed = CHANNELS.filter((_, i) => results[i].status !== 'fulfilled');
const kept = (prev?.videos ?? []).filter((v) => failed.includes(v.channelId));
const videos = [...ok.flatMap((r) => r.value), ...kept].sort((a, b) => b.published.localeCompare(a.published));

// 새 영상이 없으면 6시간에 한 번만 저장(조회수 갱신) — 저장소 기록이 너무 늘지 않게
const sameIds = prev && prev.videos.map((v) => v.id).sort().join() === videos.map((v) => v.id).sort().join();
if (sameIds && Date.now() - Date.parse(prev.updated) < 6 * 3600e3) {
  console.log('새 영상 없음');
  process.exit(0);
}
writeFileSync('videos.json', JSON.stringify({ updated: new Date().toISOString(), videos }) + '\n');
console.log(`저장: ${videos.length}개`);
