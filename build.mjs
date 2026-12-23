// 전국 마라톤 대회 데이터 빌드 (GitHub Actions에서 매일 실행)
//
// 1) seed/ 의 기본 목록(data/past/overseas.json)을 읽고
// 2) 마라모아(maramoa.run) 캘린더 12개월치를 읽어
//    - 기본 목록의 대회는 상세 정보(장소·좌표·접수기간·주최·홈페이지·참가비·안내)를 보강하고
//    - 기본 목록에 없는 새 대회는 목록에 추가한 뒤
// 3) 앱이 내려받는 races.json 을 만든다.
//
// 실행: node build.mjs   (요청은 1초 간격, .cache 에 12시간 캐시)

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SEED = path.join(ROOT, 'seed');
const OUT = path.join(ROOT, 'races.json');
const CACHE = path.join(ROOT, '.cache');
const BASE = 'https://maramoa.run';
const UA = 'marathon-finder-databuild/1.1 (non-commercial; +https://github.com/ckdgus0301/marathon-finder-data)';
const DELAY_MS = 1000;
const CACHE_MAX_AGE_MS = 12 * 3600e3;
const MONTHS_AHEAD = 12;
const TIMEOUT_MS = 20_000; // 응답을 기다리는 시간
const TRIES = 2; // 접속 실패 때 시도 횟수
const DOWN_LIMIT = 6; // 연달아 이만큼 실패하면 사이트 장애로 본다
let downCount = 0;
const REGIONS = new Set([
  '서울', '경기', '인천', '강원', '충북', '충남', '대전', '세종', '전북',
  '전남', '광주', '경북', '경남', '대구', '울산', '부산', '제주',
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = async (f) => JSON.parse(await readFile(path.join(SEED, f), 'utf8'));

const decode = (s) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
const textOf = (html) => decode(html.replace(/<[^>]+>/g, '|')).replace(/\s*\|[\s|]*/g, '|');

async function fetchCached(url) {
  const file = path.join(CACHE, url.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '_') + '.html');
  if (existsSync(file) && Date.now() - (await stat(file)).mtimeMs < CACHE_MAX_AGE_MS)
    return readFile(file, 'utf8');
  let last;
  for (let i = 0; i < TRIES; i++) {
    // 사이트가 통째로 멈췄으면 남은 주소를 하나씩 기다리지 않는다 (작업 제한 시간 20분을 넘기지 않게)
    if (downCount >= DOWN_LIMIT) throw new Error(`접속 장애로 건너뜀 ${url}`);
    await sleep(DELAY_MS * (i * 3 + 1));
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.ok) {
        const html = await res.text();
        downCount = 0;
        await writeFile(file, html);
        return html;
      }
      last = new Error(`${res.status} ${url}`);
      if (res.status < 500 && res.status !== 429) {
        downCount = 0;
        throw Object.assign(last, { final: true }); // 없는 주소(404) 등은 다시 해도 같다
      }
    } catch (err) {
      if (err.final) throw err;
      last = err;
    }
    downCount++;
  }
  throw last;
}

// ---- 이름 유사도 ----
const norm = (s) =>
  s
    .replace(/제?\s*\d+\s*회/g, '')
    .replace(/20\d\d/g, '')
    .replace(/대회\s*취소|취소/g, '')
    .replace(/[^가-힣a-zA-Z0-9]/g, '')
    .toLowerCase();
function similarity(a, b) {
  const A = norm(a),
    B = norm(b);
  if (!A || !B) return 0;
  if (A === B || A.includes(B) || B.includes(A)) return 1;
  const grams = (s) => new Set([...Array(Math.max(s.length - 1, 1)).keys()].map((i) => s.slice(i, i + 2)));
  const ga = grams(A),
    gb = grams(B);
  let inter = 0;
  ga.forEach((g) => gb.has(g) && inter++);
  return inter / (ga.size + gb.size - inter);
}

// ---- 종목 문자열 → 태그 ----
function distTags(dist) {
  const tags = new Set();
  for (const raw of dist.split(/[,·/]/).map((s) => s.trim()).filter(Boolean)) {
    const s = raw.toLowerCase().replace(/\s/g, '');
    if (/^풀|full|42\.195/.test(s)) tags.add('full');
    else if (/하프|half|21\.0975|21\.1/.test(s)) tags.add('half');
    else if (/^10(km|k)$/.test(s)) tags.add('10k');
    else if (/^5(km|k)$/.test(s)) tags.add('5k');
    else tags.add('etc');
  }
  return [...tags].sort((a, b) => DIST_ORDER.indexOf(a) - DIST_ORDER.indexOf(b));
}

// ---- 마라모아 캘린더(월별) → 대회 목록 ----
async function loadCalendar(ym) {
  const [y, m] = ym.split('-');
  const html = await fetchCached(`${BASE}/calendar/${y}/${m}`);
  const out = [];
  for (const [, id, inner] of html.matchAll(/<a[^>]+href="\/race\/(\d+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const parts = textOf(inner).split('|').map((s) => s.trim()).filter((s) => s && s !== '·');
    const dm = parts[0]?.match(/(\d+)월\s*(\d+)일/);
    if (!dm) continue;
    const date = `${y}-${String(dm[1]).padStart(2, '0')}-${String(dm[2]).padStart(2, '0')}`;
    const statusIdx = parts.findIndex((p) => /마감|접수|예정/.test(p));
    const name = parts[statusIdx + 1] ?? parts[parts.length - 2];
    const last = parts[parts.length - 1] ?? '';
    out.push({ id, date, region: parts[1], name, cancelled: /대회\s*취소/.test(last + name) });
  }
  return out;
}

// ---- 마라모아 대회 상세 ----
function parseRace(html) {
  const info = {};
  const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((m) => {
      try {
        return JSON.parse(m[1]);
      } catch {
        return null;
      }
    })
    .find((j) => j && j['@type'] === 'SportsEvent');
  if (ld) {
    if (ld.location?.name) info.location = ld.location.name;
    if (ld.location?.geo?.latitude)
      info.geo = { lat: ld.location.geo.latitude, lng: ld.location.geo.longitude };
    if (ld.organizer?.name) info.organizer = ld.organizer.name;
    if (/Cancelled/i.test(ld.eventStatus ?? '')) info.cancelled = true;
  }
  const body = textOf(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ''));
  const dist = body.match(/\|종목\|([^|]+)/);
  if (dist) info.distRaw = dist[1].trim();
  const region = body.match(/\|지역\|([^|]+)/);
  if (region) info.regionRaw = region[1].trim();
  const reg = body.match(/접수기간\|([0-9-]{10})\s*~\s*([0-9-]{10})/);
  if (reg) info.registration = { start: reg[1], end: reg[2] };
  const noteIdx = body.indexOf('공식 홈페이지 바로가기');
  const head = body.indexOf('주최|');
  if (head >= 0 && noteIdx > head) {
    const notes = body.slice(head, noteIdx).split('|').slice(2).join(' ').trim();
    if (notes) info.notes = notes.slice(0, 600);
  }
  // 대회 소개 글(창작 문장)은 저장·배포하지 않고 참가비만 뽑아 쓴다
  const notesText = info.notes ?? '';
  delete info.notes;
  const fee = notesText.match(
    /참가비\s*[:：]?\s*((?:(?!입금|계좌|예금주|접수|문의|※|기념품|환불)[\s\S]){0,90})/,
  );
  if (fee) {
    // 금액(원)이 들어간 마지막 위치까지만 남긴다
    const cut = fee[1].lastIndexOf('원');
    const v = cut > 0 ? fee[1].slice(0, cut + 1).replace(/[\s,/·-]+$/, '').trim() : '';
    if (/\d/.test(v)) info.fee = v;
  }
  const hp = html.match(
    /<a[^>]+href="(https?:\/\/(?!maramoa\.run)[^"]+)"[^>]*>(?:(?!<\/a>)[\s\S]){0,1500}?공식 홈페이지/,
  );
  if (hp) info.homepage = decode(hp[1]);
  return info;
}

// ---- 메인 ----
const DIST_ORDER = ['full', 'half', '10k', '5k', 'etc'];
const slim = (e) => ({
  date: e.date,
  name: e.name,
  dist: e.dist,
  region: e.region,
  tags: [...(e.tags ?? [])].sort((a, b) => DIST_ORDER.indexOf(a) - DIST_ORDER.indexOf(b)),
  ...(e.src?.length ? { src: e.src } : {}),
  ...(e.timing?.length ? { timing: e.timing } : {}),
  ...(e.cancelled ? { cancelled: true } : {}),
});
const kstNow = () => new Date(Date.now() + 9 * 3600e3).toISOString();

await mkdir(CACHE, { recursive: true });
const data = await readJson('data.json');
const past = await readJson('past.json');
const overseas = await readJson('overseas.json');
const today = kstNow().slice(0, 10);

const domestic = data.events.filter((e) => e.region !== '해외').map(slim);
const upcoming = domestic.filter((e) => e.date >= today);

const months = [];
for (let i = 0, d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`); i < MONTHS_AHEAD; i++) {
  months.push(d.toISOString().slice(0, 7));
  d.setUTCMonth(d.getUTCMonth() + 1);
}
const calendar = [];
let calendarFail = 0;
const failedMonths = new Set();
for (const ym of months) {
  try {
    calendar.push(...(await loadCalendar(ym)));
  } catch (err) {
    calendarFail++;
    failedMonths.add(ym);
    console.warn('캘린더 실패', ym, err.message);
  }
}
console.log(`마라모아 캘린더 ${months.length}개월, 대회 ${calendar.length}개`);
if (calendarFail === months.length) {
  console.error('마라모아에 접속하지 못해 갱신을 중단합니다 (기존 races.json 유지).');
  process.exit(1);
}

// 일부만 읽지 못한 날에도 어제까지 있던 대회·상세 정보가 사라지지 않게, 지난 races.json의 내용을 이어 쓴다
let prev = [];
try {
  prev = JSON.parse(await readFile(OUT, 'utf8')).domestic ?? [];
} catch (err) {
  console.warn('지난 races.json 읽기 실패', err.message);
}
const prevByRef = new Map(prev.filter((e) => e.ref).map((e) => [e.ref, e]));
const KEEP = ['location', 'geo', 'organizer', 'registration', 'homepage', 'fee', 'ref'];
let kept = 0;
/** 지난 상세 정보를 이 대회에 채운다 */
function keepInfo(e, old) {
  for (const k of KEEP) if (old[k] !== undefined && e[k] === undefined) e[k] = old[k];
  if (old.cancelled) e.cancelled = true;
  if (!e.src?.includes('M')) e.src = [...(e.src ?? []), 'M'];
  kept++;
}

// 기본 목록 대회 ↔ 마라모아 대회 연결
const used = new Set();
let matched = 0;
for (const e of upcoming) {
  const best = calendar
    .filter((c) => c.date === e.date && !used.has(c.id))
    .map((c) => ({ c, score: similarity(e.name, c.name) + (c.region === e.region ? 0.15 : 0) }))
    .sort((a, b) => b.score - a.score)[0];
  if (!best || best.score < 0.45) continue;
  used.add(best.c.id);
  try {
    const { distRaw, regionRaw, cancelled, ...info } = parseRace(await fetchCached(`${BASE}/race/${best.c.id}`));
    Object.assign(e, info, { ref: `${BASE}/race/${best.c.id}` });
    if ((cancelled || best.c.cancelled) && !e.cancelled) e.cancelled = true;
    if (!e.src?.includes('M')) e.src = [...(e.src ?? []), 'M'];
    matched++;
  } catch (err) {
    console.warn('상세 실패', e.name, err.message);
    const old = prevByRef.get(`${BASE}/race/${best.c.id}`);
    if (old && old.date === e.date) keepInfo(e, old);
    if (best.c.cancelled) e.cancelled = true;
  }
}
// 캘린더를 못 읽은 달: 기본 목록 대회의 지난 상세 정보를 그대로 둔다
for (const e of upcoming) {
  if (e.ref || !failedMonths.has(e.date.slice(0, 7))) continue;
  const old = prev.find((p) => p.ref && p.date === e.date && p.name === e.name);
  if (!old) continue;
  keepInfo(e, old);
  used.add(old.ref.split('/').pop());
}

// 기본 목록에 없는 새 대회 추가
let added = 0;
for (const c of calendar) {
  if (used.has(c.id) || c.date < today) continue;
  // 이미 같은 날 비슷한 이름이 있으면 건너뜀
  if (domestic.some((e) => e.date === c.date && similarity(e.name, c.name) >= 0.45)) continue;
  try {
    const { distRaw, regionRaw, cancelled, ...info } = parseRace(await fetchCached(`${BASE}/race/${c.id}`));
    const region = REGIONS.has(regionRaw) ? regionRaw : REGIONS.has(c.region) ? c.region : null;
    if (!region) continue; // 해외 등
    const dist = (distRaw ?? '').split(',').map((s) => s.trim()).filter(Boolean).join(' · ') || '종목 미확인';
    domestic.push({
      date: c.date,
      name: c.name,
      dist,
      region,
      tags: distRaw ? distTags(distRaw) : [],
      src: ['M'],
      ...(cancelled || c.cancelled ? { cancelled: true } : {}),
      ...info,
      ref: `${BASE}/race/${c.id}`,
    });
    used.add(c.id);
    added++;
  } catch (err) {
    console.warn('상세 실패', c.name, err.message);
    const old = prevByRef.get(`${BASE}/race/${c.id}`);
    if (old && old.date === c.date) {
      domestic.push({ ...old, ...(c.cancelled ? { cancelled: true } : {}) });
      used.add(c.id);
      kept++;
    }
  }
}
// 캘린더를 못 읽은 달: 마라모아에서 추가했던 대회도 그대로 둔다
for (const p of prev) {
  if (!p.ref || p.date < today || !failedMonths.has(p.date.slice(0, 7)) || used.has(p.ref.split('/').pop())) continue;
  if (domestic.some((e) => e.date === p.date && similarity(e.name, p.name) >= 0.45)) continue;
  domestic.push(p);
  kept++;
}
if (kept) console.log(`접속 실패로 지난 자료를 이어 쓴 대회 ${kept}개`);
domestic.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, 'ko'));

// 접수 시각·추가 접수: seed/regtimes.json 의 항목을 대회 이름(일부)·날짜로 찾아 덮어쓴다
//   { "items": [ { "name": "서울마라톤", "date": "2027-03-15", "time": "10:00", "start": "...", "end": "..." } ] }
//   time: 접수 시작 시각(앱의 10분 전·정각 알림), start/end: 추가 접수 기간(앱이 '추가 접수 열림'으로 알림)
let regFixed = 0;
try {
  const { items = [] } = JSON.parse(await readFile(path.join(SEED, 'regtimes.json'), 'utf8'));
  for (const it of items) {
    if (!it?.name) continue;
    for (const e of domestic) {
      if (!e.name.includes(it.name) || (it.date && e.date !== it.date)) continue;
      const reg = { ...(e.registration ?? {}) };
      if (/^\d{4}-\d{2}-\d{2}$/.test(it.start ?? '')) reg.start = it.start;
      if (/^\d{4}-\d{2}-\d{2}$/.test(it.end ?? '')) reg.end = it.end;
      if (/^([01]\d|2[0-3]):[0-5]\d$/.test(it.time ?? '')) reg.time = it.time;
      if (reg.start && reg.end) {
        e.registration = reg;
        regFixed++;
      }
    }
  }
} catch (err) {
  if (err.code !== 'ENOENT') console.warn('regtimes.json 읽기 실패', err.message);
}

const out = {
  updated: kstNow().slice(0, 16).replace('T', ' '),
  sources: [...(data.sources ?? [])],
  domestic,
  past: past.events.filter((e) => e.region !== '해외').map(slim),
  overseas: overseas.events.map((e) => ({ ...e, tags: e.tags ?? [] })),
};
await writeFile(OUT, JSON.stringify(out));
const up = domestic.filter((e) => e.date >= today);
const s = (k) => up.filter((e) => e[k]).length;
console.log(
  `다가오는 국내 ${up.length}개 (기존 보강 ${matched} · 새로 추가 ${added}) · 장소 ${s('location')} · 접수기간 ${s('registration')} · 홈페이지 ${s('homepage')} · 참가비 ${s('fee')} · 접수시각 보정 ${regFixed}`,
);
