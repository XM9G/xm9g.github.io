'use strict';

const SERVER = 'https://maljoa.xm9g.net';
const API = SERVER + '/apis/mlj_1/';
const PAGE_SIZE = 5000;
const POLL_MS = 60 * 1000;
const FULL_RELOAD_MS = 7 * 24 * 3600 * 1000; // picks up edits and deletions made in Maloja

const $ = (s, el = document) => el.querySelector(s);
const main = $('#main');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = n => n.toLocaleString();
const plays = n => `${num(n)} ${n === 1 ? 'play' : 'plays'}`;

/* ---------- storage ---------- */

function idb() {
    return new Promise((ok, no) => {
        const r = indexedDB.open('listening', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => ok(r.result);
        r.onerror = () => no(r.error);
    });
}
async function kv(mode, fn) {
    const db = await idb();
    try {
        return await new Promise((ok, no) => {
            const tx = db.transaction('kv', mode);
            const req = fn(tx.objectStore('kv'));
            tx.oncomplete = () => ok(req.result);
            tx.onerror = tx.onabort = () => no(tx.error);
        });
    } finally { db.close(); }
}
const save = () => kv('readwrite', s => s.put({ tracks: DB.tracks, times: DB.times, refs: DB.refs, from: DB.from, ids: DB.ids, full: DB.full, checked: DB.checked }, 'plays')).catch(() => { });
const load = () => kv('readonly', s => s.get('plays')).catch(() => null);

/* ---------- data ----------
   times[i] is when play i happened (oldest first), refs[i] points into tracks,
   from[i] is the player that sent it. */

const emptyDB = () => ({ tracks: [], times: [], refs: [], from: [], ids: { artist: {}, album: {}, track: {}, parent: {} }, full: 0, checked: 0 });
let DB = emptyDB();
let trackIndex = new Map();

const SEP = '\u001f';
const player = s => (s.origin || '').replace(/^client:/, '');
const trackKey = t => [t.title, ...[...t.artists].sort()].join(SEP);
const albumKey = a => [a.albumtitle, ...[...(a.artists || [])].sort()].join(SEP);

function addTrack(db, index, t) {
    const slim = { title: t.title, artists: t.artists || [], length: t.length || 0, album: null };
    if (t.album) slim.album = { title: t.album.albumtitle, artists: t.album.artists || [], key: albumKey(t.album) };
    slim.key = trackKey(slim);
    let i = index.get(slim.key);
    if (i === undefined) {
        i = db.tracks.push(slim) - 1;
        index.set(slim.key, i);
    } else if (slim.album) db.tracks[i] = slim;
    return i;
}

// Maloja can credit one artist's plays to another (a member to their band, say)
const credited = t => [...new Set(t.artists.map(a => DB.ids.parent[a] || a))];

async function get(path) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45000);
    try {
        const res = await fetch(API + path, { signal: ctl.signal });
        if (!res.ok) throw new Error('Maloja answered with ' + res.status);
        return await res.json();
    } finally { clearTimeout(timer); }
}

async function fetchIds(db) {
    const ids = { artist: {}, album: {}, track: {}, parent: {} };
    const jobs = [
        get('charts/artists').then(d => d.list.forEach(e => {
            ids.artist[e.artist] = e.artist_id;
            (e.associated_artists || []).forEach(a => { ids.parent[a] = e.artist; });
        })),
        get('charts/albums').then(d => d.list.forEach(e => { ids.album[albumKey(e.album)] = e.album_id; }))
    ];
    // tracks borrow their album's cover, so this big list is only needed for loose tracks
    if (db.tracks.some(t => !t.album)) {
        jobs.push(get('charts/tracks').then(d => d.list.forEach(e => {
            if (!e.track.album) ids.track[trackKey(e.track)] = e.track_id;
        })));
    }
    await Promise.allSettled(jobs);
    // keep what we knew if one of the lists failed
    for (const k in ids) if (Object.keys(ids[k]).length) db.ids[k] = ids[k];
}

async function fetchAll(onProgress) {
    const db = emptyDB();
    const index = new Map();
    const seen = new Map();
    const total = (await get('numscrobbles')).amount;
    for (let page = 0; ; page++) {
        const { list } = await get(`scrobbles?perpage=${PAGE_SIZE}&page=${page}`);
        for (const s of list) seen.set(s.time, [addTrack(db, index, s.track), player(s)]);
        onProgress(seen.size, total);
        if (list.length < PAGE_SIZE) break;
    }
    db.times = [...seen.keys()].sort((a, b) => a - b);
    db.refs = db.times.map(t => seen.get(t)[0]);
    db.from = db.times.map(t => seen.get(t)[1]);
    db.ids = DB.ids;
    await fetchIds(db);
    db.full = db.checked = Date.now();
    DB = db;
    trackIndex = index;
}

async function fetchNew() {
    const last = DB.times[DB.times.length - 1] || 0;
    const fresh = [];
    for (let page = 0; ; page++) {
        const { list } = await get(`scrobbles?perpage=100&page=${page}`);
        const newer = list.filter(s => s.time > last);
        fresh.push(...newer);
        if (newer.length < list.length || list.length < 100) break;
    }
    DB.checked = Date.now();
    if (!fresh.length) return false;
    const got = new Map(fresh.map(s => [s.time, s]));
    for (const time of [...got.keys()].sort((a, b) => a - b)) {
        DB.times.push(time);
        DB.refs.push(addTrack(DB, trackIndex, got.get(time).track));
        DB.from.push(player(got.get(time)));
    }
    const unknown = fresh.some(({ track: t }) => t.album
        ? DB.ids.album[albumKey(t.album)] === undefined
        : DB.ids.track[trackKey(t)] === undefined);
    if (unknown) await fetchIds(DB);
    return true;
}

/* ---------- song lengths ----------
   Maloja rarely knows them, so lengths.json fills the gaps. A daily job keeps it up to date
   (.github/scripts/song-lengths.py). Maloja's time for a play is when it started. */

let LENGTHS = {};
const gotLengths = fetch('lengths.json').then(r => r.ok ? r.json() : {}).then(l => { LENGTHS = l; }).catch(() => { });
// Deezer's covers for songs Maloja has no album for, from the same job
let COVERS = {};
const gotCovers = fetch('covers.json').then(r => r.ok ? r.json() : {}).then(c => { COVERS = c; }).catch(() => { });
// every album's full track list from Deezer, as [title, seconds, 1 if it's on a bonus disc], from the same job
let ALBUMS = {};
const gotAlbums = fetch('albums.json').then(r => r.ok ? r.json() : {}).then(a => { ALBUMS = a; }).catch(() => { });
const songLength = t => t.length || LENGTHS[t.key] || 0;
const lengthOf = i => songLength(DB.tracks[DB.refs[i]]);
const minSec = sec => `${Math.floor(sec / 60)}:${pad(sec % 60)}`;
// quiet between play i and the one before it, from when that one ended
const silence = i => Math.max(0, DB.times[i] - DB.times[i - 1] - lengthOf(i - 1));
// how much of play i was heard: all of it, unless something else came on first
const heard = i => i + 1 < DB.times.length ? Math.min(lengthOf(i), DB.times[i + 1] - DB.times[i]) : lengthOf(i);
// over many plays, the ones with no known length count as an average one
const listened = (seconds, timed, n) => timed > n / 2 ? seconds / timed * n : 0;

/* ---------- dates and periods ---------- */

const DAY = 86400000;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']; // weeks start on Sunday, as in Maloja
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromYmd = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1); };
const midnight = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const plusDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const weekday = d => d.getDay();
const shortDate = d => `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}`;
const longDate = d => `${shortDate(d)} ${d.getFullYear()}`;
const clock = d => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const hourName = h => `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`;
const playDate = i => new Date(DB.times[i] * 1000);

function ago(d) {
    const m = Math.floor((Date.now() - d) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    if (m < 60 * 24) return `${Math.floor(m / 60)} hr ago`;
    const days = Math.round((midnight(new Date()) - midnight(d)) / DAY);
    return days === 1 ? 'yesterday' : days < 30 ? `${days} days ago` : longDate(d);
}

function duration(sec) {
    const mins = Math.round(sec / 60), h = Math.floor(mins / 60), m = mins % 60;
    return h >= 10 ? `${num(Math.round(sec / 3600))} hr` : h ? `${h} hr ${m} min` : `${m} min`;
}

function period(type, anchor = new Date()) {
    let from, to, label, prevName;
    const y = anchor.getFullYear(), m = anchor.getMonth();
    if (type === 'day') {
        from = anchor; to = plusDays(anchor, 1);
        const ago = Math.round((midnight(new Date()) - from) / DAY);
        label = ago === 0 ? 'Today' : ago === 1 ? 'Yesterday' : `${DAYS[weekday(from)].slice(0, 3)} ${longDate(from)}`;
        prevName = 'the day before';
    } else if (type === 'week') {
        from = plusDays(anchor, -weekday(anchor)); to = plusDays(from, 7);
        const end = plusDays(from, 6);
        label = `${from.getMonth() === end.getMonth() ? from.getDate() : shortDate(from)} to ${longDate(end)}`;
        prevName = 'the week before';
    } else if (type === 'month') {
        from = new Date(y, m, 1); to = new Date(y, m + 1, 1);
        label = `${MONTHS[m]} ${y}`; prevName = MONTHS[(m + 11) % 12];
    } else if (type === 'year') {
        from = new Date(y, 0, 1); to = new Date(y + 1, 0, 1);
        label = String(y); prevName = String(y - 1);
    } else {
        from = DB.times.length ? midnight(playDate(0)) : midnight(new Date());
        to = plusDays(midnight(new Date()), 1);
        label = `Since ${longDate(from)}`;
    }
    return { type, from, to, label, prevName };
}

function step(p, dir) {
    if (p.type === 'day') return plusDays(p.from, dir);
    if (p.type === 'week') return plusDays(p.from, 7 * dir);
    if (p.type === 'month') return new Date(p.from.getFullYear(), p.from.getMonth() + dir, 1);
    return new Date(p.from.getFullYear() + dir, 0, 1);
}

// first play at or after a date
function seek(date) {
    const t = date / 1000;
    let lo = 0, hi = DB.times.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (DB.times[mid] < t) lo = mid + 1; else hi = mid; }
    return lo;
}
const range = (from, to) => [seek(from), seek(to)];

// An unfinished month is compared with the same stretch of the one before it
function previousRange(p) {
    if (p.type === 'all') return null;
    const prev = period(p.type, step(p, -1));
    if (!DB.times.length || prev.to <= playDate(0)) return null;
    const now = new Date();
    const partial = now < p.to;
    const to = partial ? new Date(Math.min(+prev.to, +prev.from + (now - p.from))) : prev.to;
    return { range: range(prev.from, to), partial, name: p.prevName };
}

// what the arrows on a chart compare with; all time looks a week back
const comparedWith = p => p.type !== 'all' ? previousRange(p) : { range: range(playDate(0), new Date(Date.now() - 7 * DAY)), name: 'a week ago' };

/* ---------- counting ---------- */

function tally([a, b]) {
    const out = { artist: new Map(), album: new Map(), track: new Map(), seconds: 0, timed: 0, plays: b - a, time: { artist: new Map(), album: new Map(), track: new Map() } };
    const perTrack = new Map(), perTime = new Map();
    for (let i = a; i < b; i++) {
        perTrack.set(DB.refs[i], (perTrack.get(DB.refs[i]) || 0) + 1);
        if (lengthOf(i)) {
            out.seconds += heard(i);
            out.timed++;
            perTime.set(DB.refs[i], (perTime.get(DB.refs[i]) || 0) + heard(i));
        }
    }
    const add = (map, k, n) => map.set(k, (map.get(k) || 0) + n);
    for (const [ref, n] of perTrack) {
        const t = DB.tracks[ref];
        add(out.track, t.key, n);
        if (t.album) add(out.album, t.album.key, n);
        credited(t).forEach(x => add(out.artist, x, n));
        if (!perTime.has(ref)) continue;
        const addTime = (kind, k) => {
            const e = out.time[kind].get(k) || [0, 0];
            out.time[kind].set(k, [e[0] + perTime.get(ref), e[1] + n]);
        };
        addTime('track', t.key);
        if (t.album) addTime('album', t.album.key);
        credited(t).forEach(x => addTime('artist', x));
    }
    return out;
}
const ranked = map => {
    const list = [...map].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([key, n]) => ({ key, n }));
    list.forEach((e, i) => { e.rank = i && list[i - 1].n === e.n ? list[i - 1].rank : i + 1; });
    return list;
};

// seconds spent on everything in a chart, for whatever has enough known song lengths
const timesIn = (counts, kind) => new Map([...counts[kind]].map(([k, n]) => [k, listened(...(counts.time[kind].get(k) || [0, 0]), n)]));

let firsts; // when each artist was first played
function firstPlays() {
    if (firsts && firsts.db === DB && firsts.len === DB.times.length) return firsts.map;
    const map = new Map(), done = new Set();
    DB.refs.forEach((ref, i) => {
        if (done.has(ref)) return;
        done.add(ref);
        credited(DB.tracks[ref]).forEach(a => { if (!map.has(a)) map.set(a, i); });
    });
    firsts = { db: DB, len: DB.times.length, map };
    return map;
}

let albumsByKey;
function albumInfo(key) {
    if (!albumsByKey || albumsByKey.db !== DB || albumsByKey.len !== DB.tracks.length) {
        const map = new Map();
        DB.tracks.forEach(t => { if (t.album) map.set(t.album.key, t.album); });
        albumsByKey = { db: DB, len: DB.tracks.length, map };
    }
    return albumsByKey.map.get(key);
}
const trackInfo = key => DB.tracks[trackIndex.get(key)];

/* ---------- gold, platinum and diamond ----------
   Maloja's own limits, always counted over all time. Artists wear the best one
   that any of their tracks or albums has earned. */

const CERTS = ['gold', 'platinum', 'diamond'];
const LIMITS = { track: [250, 500, 1000], album: [500, 750, 1500] };
const certLevel = (type, n) => LIMITS[type].filter(x => n >= x).length; // 0 for none, 3 for diamond

let certCache;
function certs() {
    if (certCache && certCache.db === DB && certCache.len === DB.times.length) return certCache;
    const all = tally([0, DB.times.length]), artist = new Map();
    const lift = (names, level) => { if (level) names.forEach(a => artist.set(a, Math.max(level, artist.get(a) || 0))); };
    all.track.forEach((n, key) => lift(credited(trackInfo(key)), certLevel('track', n)));
    all.album.forEach((n, key) => lift(albumInfo(key).artists.map(a => DB.ids.parent[a] || a), certLevel('album', n)));
    certCache = { db: DB, len: DB.times.length, track: all.track, album: all.album, artist };
    return certCache;
}
const certOf = (type, key) => CERTS[(type === 'artist' ? certs().artist.get(key) || 0 : certLevel(type, certs()[type].get(key) || 0)) - 1];
const capital = s => s[0].toUpperCase() + s.slice(1);
const disc = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11"/><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5"/></svg>';
function certMark(type, key) {
    const c = certOf(type, key);
    return c ? `<span class="cert ${c}" title="${capital(c)}">${disc}<span class="sr">${capital(c)}</span></span>` : '';
}

// on a track or album page: what it has, and how far off the next one is
function certProgress(type, key, n) {
    const have = certOf(type, key);
    const badge = have ? `<p class="award ${have}">${disc}${capital(have)}${type === 'artist' ? '' : ` ${type}`}</p>` : '';
    if (type === 'artist') return badge;
    const level = certLevel(type, n), next = LIMITS[type][level];
    return badge + (next ? `<div class="next ${CERTS[level]}"><span class="bar"><i style="width:${(n / next * 100).toFixed(1)}%"></i></span>${plays(next - n)} to ${CERTS[level]}</div>` : '');
}

/* ---------- yearly medals and weeks at number one ----------
   As in Maloja, only years and weeks that have finished count. */

const MEDALS = ['gold', 'silver', 'bronze'];
let honours = { upTo: 0 };
function honoursOf(type, key) {
    const week = +period('week').from;
    if (honours.db !== DB || honours.len !== DB.times.length || honours.upTo !== week) {
        honours = { db: DB, len: DB.times.length, upTo: week, medals: new Map(), weeks: new Map() };
        const each = (kind, give) => {
            for (let p = period(kind, midnight(playDate(0))); p.to <= new Date(); p = period(kind, p.to)) {
                const chart = tally(range(p.from, p.to));
                ['artist', 'album', 'track'].forEach(t => ranked(chart[t]).filter(e => e.rank <= 3).forEach(e => give(`${t}/${e.key}`, e.rank, p)));
            }
        };
        each('year', (id, rank, p) => honours.medals.set(id, [...(honours.medals.get(id) || []), [p.from.getFullYear(), rank]]));
        each('week', (id, rank) => { if (rank === 1) honours.weeks.set(id, (honours.weeks.get(id) || 0) + 1); });
    }
    return { medals: honours.medals.get(`${type}/${key}`) || [], weeks: honours.weeks.get(`${type}/${key}`) || 0 };
}
function honoursLine(type, key) {
    const { medals, weeks } = honoursOf(type, key);
    if (!medals.length && !weeks) return '';
    return `<p class="honours">${medals.map(([year, rank]) => `<a class="medal ${MEDALS[rank - 1]}" href="#/charts/${type}?p=year&d=${year}-01-01" title="No. ${rank} ${type} of ${year}" aria-label="No. ${rank} ${type} of ${year}">${year}</a>`).join('')}
        ${weeks ? `<span class="weeks"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5l2.9 6.3 6.8.8-5 4.7 1.3 6.8-6-3.4-6 3.4 1.3-6.8-5-4.7 6.8-.8z"/></svg>${many(weeks, 'week')} at No. 1</span>` : ''}</p>`;
}

/* ---------- small pieces of markup ---------- */

const initials = s => s.replace(/[^\p{L}\p{N} ]/gu, '').split(' ').filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
const imageUrl = (type, id) => id === undefined ? null : `${SERVER}/image?${type}_id=${id}`;

/* When there is no cover, draw a sleeve: flat inks, one bold pattern and the initials on a strip.
   The name picks the design, so an album looks the same everywhere and every time. */

// dark, light, and two inks
const INKS = [
    ['#14213d', '#f4ead5', '#e4572e', '#f3a712'], ['#1f2a24', '#f1e9da', '#2a9d6f', '#e9c46a'],
    ['#2b1a33', '#f7e7ce', '#d1495b', '#edae49'], ['#0b3c5d', '#f2efe6', '#3aa6d0', '#d9b310'],
    ['#3b1c1a', '#f6ead7', '#c8553d', '#7fb7be'], ['#10312f', '#eef0e2', '#f26b5e', '#5fb49c'],
    ['#1b1b1b', '#efe6d2', '#d7263d', '#8d99ae'], ['#26234f', '#f5ecdc', '#f08a4b', '#6c8ae4'],
];
const span9 = f => Array.from({ length: 9 }, (_, i) => f(i % 3, Math.floor(i / 3), i)).join('');
// each gets the colours and a function giving the next number below n; drawn on 100 by 64
const SLEEVES = [
    ([, , a, b], pick) => { // rings
        const x = 20 + pick(60), y = 12 + pick(42);
        return [92, 74, 56, 38, 20].map((r, i) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${i % 2 ? b : a}"/>`).join('');
    },
    ([, , a, b], pick) => { // sunburst
        const x = 20 + pick(60), turn = pick(30);
        return Array.from({ length: 12 }, (_, i) => `<path fill="${a}" d="M${x} 64l-19-150h38z" transform="rotate(${turn + i * 30} ${x} 64)"/>`).join('') + `<circle cx="${x}" cy="64" r="22" fill="${b}"/>`;
    },
    ([, , a, b], pick) => { // diagonal stripes
        const lean = pick(2) ? 1 : -1;
        return `<g transform="rotate(${45 * lean} 50 32)">${[-40, -16, 8, 32, 56, 80, 104].map((x, i) => `<path fill="${i % 2 ? b : a}" d="M${x} -60h14v200h-14z"/>`).join('')}</g>`;
    },
    ([d, , a, b], pick) => `<g transform="scale(1.334 .854)">${span9((x, y) => { // quarter circles
        const c = [a, b, d][pick(3)], px = x * 25, py = y * 25;
        return `<path fill="${c}" transform="rotate(${pick(4) * 90} ${px + 12.5} ${py + 12.5})" d="M${px} ${py}h25a25 25 0 0 1-25 25z"/>`;
    })}</g>`,
    ([d, , a, b], pick) => { // dots that grow
        const odd = pick(5);
        return Array.from({ length: 20 }, (_, i) => `<circle cx="${10 + i % 5 * 20}" cy="${8 + Math.floor(i / 5) * 16}" r="${3 + (i % 5 + odd) % 5 * 1.5}" fill="${[a, b, d][(i + Math.floor(i / 5)) % 3]}"/>`).join('');
    },
    ([d, , a, b], pick) => Array.from({ length: 8 }, (_, i) => { // levels
        const h = 12 + pick(48);
        return `<path fill="${[a, b, d][i % 3]}" d="M${i * 12.5 + 1.5} ${64 - h}h9.5v${h}h-9.5z"/>`;
    }).join(''),
    ([d, , a, b], pick) => { // arches
        const x = 25 + pick(50);
        return [62, 48, 34, 20].map((r, i) => `<circle cx="${x}" cy="64" r="${r}" fill="${[a, b, d, a][i]}"/>`).join('');
    },
    ([d, , a, b], pick) => { // waves
        const off = pick(20);
        return [5, 21, 37, 53].map((y, i) => `<path fill="none" stroke="${[a, d, b][i % 3]}" stroke-width="9" d="M${-40 + off} ${y}q10-14 20 0t20 0 20 0 20 0 20 0 20 0 20 0 20 0"/>`).join('');
    },
];
const sleeves = new Map();
function sleeve(seed) {
    if (sleeves.has(seed)) return sleeves.get(seed);
    let h = 2166136261;
    for (const c of seed) h = Math.imul(h ^ c.codePointAt(0), 16777619);
    const pick = n => { // a small repeatable stand-in for Math.random
        h = Math.imul(h ^ h >>> 15, 2246822507) + 0x9e3779b9 | 0;
        return ((h ^ h >>> 13) >>> 0) % n;
    };
    const inks = INKS[pick(INKS.length)], draw = SLEEVES[pick(SLEEVES.length)];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path fill="${inks[1]}" d="M0 0h100v100H0z"/>${draw(inks, pick)}<path fill="${inks[0]}" d="M0 64h100v36H0z"/></svg>`;
    const css = `url("data:image/svg+xml,${encodeURIComponent(svg).replace(/'/g, '%27')}")`;
    sleeves.set(seed, css);
    return css;
}
const missing = new Set(); // covers that weren't there when last asked for

function art(type, key, cls = '') {
    let url, name, seed = key, spare = '';
    if (type === 'artist') { url = imageUrl('artist', DB.ids.artist[key]); name = key; }
    else if (type === 'album') { url = imageUrl('album', DB.ids.album[key]); name = key.split(SEP)[0]; }
    else {
        const t = trackInfo(key);
        name = t.album ? t.album.title : t.title;
        if (t.album) seed = t.album.key;
        url = t.album ? imageUrl('album', DB.ids.album[t.album.key]) : imageUrl('track', DB.ids.track[key]);
        if (!t.album && COVERS[key]) spare = `https://cdn-images.dzcdn.net/images/cover/${COVERS[key]}/${cls ? '500x500' : '250x250'}-000000-80-0-0.jpg`;
    }
    // go straight to the spare if Maloja's turned out to be missing
    if (spare && !missing.has(spare) && (!url || missing.has(url))) { url = spare; spare = ''; }
    const cert = certOf(type, key);
    const bare = !url || missing.has(url);
    return `<span class="art ${cls}${cert ? ` shiny ${cert}` : ''}${bare ? ' drawn' : ''}" data-seed="${esc(seed)}"${bare ? ` style="background-image:${esc(sleeve(seed))}"` : ''} aria-hidden="true"><b>${esc(initials(name))}</b>${url ? `<img src="${url}" ${spare ? `data-spare="${spare}" ` : ''}data-find="${esc(name)}" alt="" loading="lazy" decoding="async">` : ''}</span>`;
}

// Maloja's /image address only hands out covers it has already looked up, and answers with an
// empty one otherwise. A search makes it go and look, so do that once per name and then ask again.
const asked = new Set();
let asking = Promise.resolve();
function findCover(name) {
    if (asked.has(name) || name.length < 3) return;
    asked.add(name);
    asking = asking.then(() => get('search?max=1&query=' + encodeURIComponent(name))).catch(() => { });
}
// Once it has looked and found nothing, it sends its own music note instead, as if that were a cover.
const note = new Image();
const gotNote = new Promise(ok => { note.onload = () => ok(true); note.onerror = () => ok(false); });
note.src = `${SERVER}/static/svg/placeholder_track.svg`;
const isNote = async img => img.src.startsWith(SERVER) && await gotNote && img.naturalWidth === note.naturalWidth && img.naturalHeight === note.naturalHeight;

function noCover(img, again) {
    const box = img.closest('.art'), tries = Number(img.dataset.tries || 0) + 1;
    missing.add(img.src.split('#')[0]);
    img.hidden = true;
    box.classList.add('drawn');
    box.style.backgroundImage = sleeve(box.dataset.seed);
    if (again && img.src.startsWith(SERVER)) findCover(img.dataset.find);
    if (img.dataset.spare) {
        img.src = img.dataset.spare;
        delete img.dataset.spare;
        img.hidden = false;
        return;
    }
    if (!again || tries > 3 || !navigator.onLine || !img.src.startsWith(SERVER)) return img.remove();
    img.dataset.tries = tries;
    setTimeout(() => {
        if (!img.isConnected) return;
        img.loading = 'eager';
        img.hidden = false;
        img.src = img.src.split('#')[0] + '#' + tries;
    }, 3000 * tries);
}
document.addEventListener('error', e => {
    if (e.target.tagName === 'IMG' && e.target.closest('.art')) noCover(e.target, true);
}, true);
document.addEventListener('load', async e => {
    const img = e.target;
    if (img.tagName !== 'IMG' || !img.closest('.art')) return;
    if (await isNote(img)) return img.isConnected && noCover(img, false);
    img.classList.add('ok');
    missing.delete(img.src.split('#')[0]);
}, true);

// what a play was sent from, named by the API keys in Maloja
const SOURCES = {
    phone: 'M7 2.5h10v19H7zM11 18.5h2',
    pc: 'M3 4h18v12H3zM12 16v4M8 20h8',
    laptop: 'M5 5h14v10H5zM2 19h20',
    browser: 'M3 4h18v16H3zM3 9h18',
    minecraft: 'M12 2.5l8.5 4.8v9.4L12 21.5l-8.5-4.8V7.3zM3.5 7.3L12 12l8.5-4.7M12 12v9.5',
};
const sourceName = i => { const f = DB.from && DB.from[i]; return f ? capital(f) : ''; };
function source(i) {
    const name = sourceName(i);
    return name && `<span class="from"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${SOURCES[name.toLowerCase()] || 'M4 17V7M9 20V4M14 16V8M19 18V6'}"/></svg><span class="sr">Played from </span>${esc(name)}</span>`;
}

const link = (type, key) => `#/${type}/${encodeURIComponent(key)}`;
const nameOf = (type, key) => type === 'artist' ? key : key.split(SEP)[0];
const byline = (type, key) => type === 'track' ? trackInfo(key).artists.join(', ')
    : type === 'album' ? (albumInfo(key).artists.join(', ') || 'Various artists') : '';

function row(type, e, max, extra = '') {
    const by = byline(type, e.key);
    return `<li><a class="row" href="${link(type, e.key)}">
        <span class="rank">${e.rank}${extra}</span>${art(type, e.key)}
        <span class="what"><span class="title"><span class="name">${esc(nameOf(type, e.key))}</span>${certMark(type, e.key)}</span>${by ? `<span class="by">${esc(by)}</span>` : ''}
        <span class="bar"><i style="width:${(e.n / max * 100).toFixed(1)}%"></i></span></span>
        <span class="n">${e.show || num(e.n)}${e.also ? `<small>${e.also}</small>` : ''}</span></a></li>`;
}
const rows = (type, list, move = () => '') => list.length
    ? `<ol class="rows">${list.map(e => row(type, e, Math.max(...list.map(x => x.n)), move(e))).join('')}</ol>`
    : '<p class="quiet">Nothing here yet.</p>';

// without: an artist whose name would only repeat under each of their albums
const cards = (type, list, without) => `<ol class="cards">${list.map(e => {
    const by = type === 'album' && byline(type, e.key);
    return `<li><a href="${link(type, e.key)}"><span class="cover">${art(type, e.key)}${certMark(type, e.key)}</span>
    <span class="name">${esc(nameOf(type, e.key))}</span>${by && by !== without ? `<span class="by">${esc(by)}</span>` : ''}<span class="by">${plays(e.n)}</span></a></li>`;
}).join('')}</ol>`;

/* ---------- albums, as a grid of covers or a list ---------- */

const SOME = 12;
let albumLook = 'grid', albumSet = null;
try { albumLook = localStorage.getItem('albums') === 'list' ? 'list' : 'grid'; } catch { /* storage is off */ }

function albumBody() {
    const { list, all, without, move } = albumSet, some = all ? list : list.slice(0, SOME);
    return (albumLook === 'grid' ? cards('album', some, without) : rows('album', some, move))
        + (without && some.length < list.length ? `<button type="button" class="button more-albums">Show all ${num(list.length)}</button>` : '');
}
function albumSection(title, list, extra = '', without = '', move) {
    albumSet = { list, without, all: false, move };
    const pick = (look, label, path) => `<button type="button" data-look="${look}" aria-pressed="${albumLook === look}" aria-label="${label}" title="${label}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg></button>`;
    return `<section><h2>${title}<span class="tools">${extra}<span class="look">${pick('grid', 'Grid', 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z')}${pick('list', 'List', 'M9 6h12M9 12h12M9 18h12M4 6h1M4 12h1M4 18h1')}</span></span></h2><div id="albums">${albumBody()}</div></section>`;
}
main.addEventListener('click', e => {
    const look = e.target.closest('[data-look]');
    if (look) {
        albumLook = look.dataset.look;
        try { localStorage.setItem('albums', albumLook); } catch { /* storage is off */ }
        main.querySelectorAll('[data-look]').forEach(b => b.setAttribute('aria-pressed', b === look));
    } else if (e.target.closest('#albums .more-albums')) albumSet.all = true;
    else return;
    $('#albums').innerHTML = albumBody();
});

/* ---------- column chart ---------- */

const charts = [];
function niceTop(v) {
    if (v <= 4) return 4;
    const mag = 10 ** Math.floor(Math.log10(v));
    return [1, 1.2, 1.6, 2, 3, 4, 6, 8, 10].map(m => m * mag).find(m => m >= v);
}

// cols: [{ n, full, tick, href }]
function columns(cols, summary) {
    const id = charts.push({ cols, summary }) - 1;
    const top = niceTop(Math.max(...cols.map(c => c.n), 0));
    return `<figure class="chart" data-chart="${id}" tabindex="0" role="group" aria-label="Plays chart. Use the arrow keys to read each column.">
        <figcaption aria-live="polite">${summary}</figcaption>
        <div class="plot"><span class="grid" style="bottom:100%"><em>${num(top)}</em></span><span class="grid" style="bottom:50%"><em>${num(top / 2)}</em></span>
        <div class="cols${cols.length > 62 ? ' thin' : ''}">${cols.map((c, i) => `<span data-i="${i}"><i style="height:${c.n / top * 100}%"></i></span>`).join('')}</div></div>
        <div class="ticks${cols.length > 62 ? ' thin' : ''}" aria-hidden="true">${cols.map(c => `<span>${c.tick ? `<em>${c.tick}</em>` : ''}</span>`).join('')}</div>
    </figure>`;
}

function readColumn(fig, i) {
    const { cols, summary } = charts[fig.dataset.chart];
    fig.querySelectorAll('.cols .on').forEach(x => x.classList.remove('on'));
    const c = cols[i];
    fig.dataset.at = c ? i : '';
    fig.classList.toggle('reading', !!c);
    if (c) $(`[data-i="${i}"]`, fig).classList.add('on');
    $('figcaption', fig).innerHTML = c
        ? `<b>${c.say || plays(c.n)}</b> ${esc(c.full)}${c.href && c.n ? ` <a href="${c.href}">${c.go}</a>` : ''}`
        : summary;
}
main.addEventListener('pointerover', e => {
    const col = e.target.closest('.cols > span');
    if (col) readColumn(col.closest('.chart'), +col.dataset.i);
});
// a finger can slide along the chart
main.addEventListener('pointermove', e => {
    const cols = e.pointerType === 'touch' && e.target.closest('.cols');
    if (!cols) return;
    const col = document.elementsFromPoint(e.clientX, e.clientY).find(x => x.matches('.cols > span'));
    if (col && col.parentNode === cols && !col.classList.contains('on')) readColumn(cols.closest('.chart'), +col.dataset.i);
});
main.addEventListener('click', e => {
    const col = e.target.closest('.cols > span');
    if (col) readColumn(col.closest('.chart'), +col.dataset.i);
    const cell = e.target.closest('[data-say]');
    if (cell) say(cell);
});
main.addEventListener('pointerover', e => { const c = e.target.closest('[data-say]'); if (c) say(c); });
main.addEventListener('keydown', e => {
    const fig = e.target.closest('[data-chart]');
    if (!fig || e.target !== fig) return;
    const last = charts[fig.dataset.chart].cols.length - 1;
    const at = fig.dataset.at;
    if (e.key === 'ArrowRight') readColumn(fig, at ? Math.min(last, +at + 1) : 0);
    else if (e.key === 'ArrowLeft') readColumn(fig, at ? Math.max(0, +at - 1) : last);
    else if (e.key === 'Escape') readColumn(fig, -1);
    else return;
    e.preventDefault();
});
function say(cell) {
    const box = cell.closest('[data-readout]');
    box.querySelectorAll('.on').forEach(x => x.classList.remove('on'));
    cell.classList.add('on');
    $('.readout', box).textContent = cell.dataset.say;
}

// Split a stretch of time into days, months or years depending on how long it is
function buckets(from, to, indexes, mostDays = 62) {
    const days = Math.round((to - from) / DAY);
    const unit = days <= mostDays ? 'day' : days <= 366 * 3 + 31 ? 'month' : 'year';
    const cols = [], at = new Map();
    let d = unit === 'day' ? midnight(from) : new Date(from.getFullYear(), unit === 'month' ? from.getMonth() : 0, 1);
    const keyOf = x => unit === 'day' ? ymd(x) : unit === 'month' ? ymd(x).slice(0, 7) : ymd(x).slice(0, 4);
    const count = days === 7 ? 7 : 0;
    while (d < to) {
        const key = keyOf(d), dd = d.getDate(), mm = d.getMonth(), yy = d.getFullYear();
        const c = { n: 0 };
        if (unit === 'day') {
            c.full = `on ${DAYS[weekday(d)]} ${longDate(d)}`;
            // over a few months, only name the months
            if (days > 62) c.tick = dd === 1 || !cols.length && plusDays(d, 10).getMonth() === mm ? MONTHS[mm].slice(0, 3) : '';
            else c.tick = count ? DAYS[weekday(d)].slice(0, 3) : dd === 1 || dd % 5 === 0 && dd < 30 ? dd : '';
            c.href = `#/plays?day=${key}`; c.go = 'See them';
        } else if (unit === 'month') {
            c.full = `in ${MONTHS[mm]} ${yy}`;
            c.tick = days > 370 ? (mm === 0 ? yy : '') : MONTHS[mm][0];
            c.href = `#/overview?p=month&d=${key}-01`; c.go = 'Open month';
        } else {
            c.full = `in ${yy}`; c.tick = yy;
            c.href = `#/overview?p=year&d=${key}-01-01`; c.go = 'Open year';
        }
        at.set(key, c); cols.push(c);
        d = unit === 'day' ? plusDays(d, 1) : unit === 'month' ? new Date(yy, mm + 1, 1) : new Date(yy + 1, 0, 1);
    }
    for (const i of indexes) { const c = at.get(keyOf(playDate(i))); if (c) c.n++; }
    return { cols, unit };
}
function hourCols(day, indexes) {
    const cols = Array.from({ length: 24 }, (_, h) => ({
        n: 0, full: `from ${hourName(h)} to ${hourName((h + 1) % 24)}`, tick: h % 6 ? '' : hourName(h), href: `#/plays?day=${ymd(day)}`, go: 'See the day'
    }));
    for (const i of indexes) cols[playDate(i).getHours()].n++;
    return { cols };
}
function* span(a, b) { for (let i = a; i < b; i++) yield i; }

/* ---------- views ---------- */

const state = { p: 'all', d: null, kind: 'artist', shown: 50, find: '', by: 'plays' };
const current = () => period(state.p, state.d ? fromYmd(state.d) : midnight(new Date()));
const TYPES = [['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year'], ['all', 'All time']];

function periodBar(p, view) {
    const url = (type, d) => `#/${view}?p=${type}${d ? `&d=${ymd(d)}` : ''}`;
    const now = new Date();
    // switching from a past year to months lands inside that year, not back at today
    const anchor = p.type !== 'all' && now >= p.to ? plusDays(p.to, -1) : null;
    const arrow = (dir, ok, name, path) => ok
        ? `<a class="step" href="${url(p.type, step(p, dir))}" aria-label="${name}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg></a>`
        : `<span class="step off" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="${path}"/></svg></span>`;
    return `<div class="period">
        <div class="when">${p.type === 'all' ? '' : arrow(-1, p.from > playDate(0), 'Earlier', 'M15 5l-7 7 7 7')}
        <h1>${p.label}</h1>
        ${p.type === 'all' ? '' : arrow(1, p.to <= now, 'Later', 'M9 5l7 7-7 7')}</div>
        <div class="seg" role="group" aria-label="Time period">${TYPES.map(([t, n]) => `<a href="${url(t, t === 'all' ? null : anchor)}" ${t === p.type ? 'aria-current="true"' : ''}>${n}</a>`).join('')}</div>
    </div>`;
}

function delta(now, before, show = num) {
    if (!before) return '';
    const diff = now - before;
    if (!diff) return '<span class="delta">same</span>';
    return `<span class="delta ${diff > 0 ? 'up' : 'down'}">${diff > 0 ? '▲' : '▼'} ${show(Math.abs(diff))}<span class="sr"> ${diff > 0 ? 'more' : 'fewer'}</span></span>`;
}

// Maloja only says when a song started, so it counts as playing until its length runs out
const sinceLast = () => Date.now() / 1000 - DB.times[DB.times.length - 1];
const nowPlaying = () => sinceLast() < lengthOf(DB.times.length - 1);
const played = () => Math.min(100, Math.max(0, sinceLast()) / (lengthOf(DB.times.length - 1) || 1) * 100).toFixed(1);
const lastPlayed = () => nowPlaying() ? `<b>Playing now</b>, ${minSec(Math.max(0, Math.floor(sinceLast())))} in` : `Last played, ${ago(playDate(DB.times.length - 1))}`;
function tick() {
    const el = $('#ago');
    if (!el || document.hidden) return;
    const text = lastPlayed();
    if (el.innerHTML !== text) el.innerHTML = text;
    $('#gone').hidden = !nowPlaying();
    $('#gone i').style.width = `${played()}%`;
}

/* ---------- forgotten favourites: played a lot once, but not for a while ---------- */

const FORGOTTEN = { plays: 8, weeks: 3 };
let allForgotten = false;
function forgotten() {
    const last = new Map(), cut = Date.now() / 1000 - FORGOTTEN.weeks * 7 * 86400;
    DB.refs.forEach((ref, i) => last.set(DB.tracks[ref].key, DB.times[i]));
    return ranked(tally([0, DB.times.length]).track).filter(e => e.n >= FORGOTTEN.plays && last.get(e.key) < cut)
        .map((e, i) => ({ ...e, rank: i + 1, also: `${Math.round((midnight(new Date()) - midnight(new Date(last.get(e.key) * 1000))) / DAY)} days ago` }));
}
function forgottenBody(list = forgotten()) {
    return rows('track', allForgotten ? list : list.slice(0, 5))
        + (!allForgotten && list.length > 5 ? `<button type="button" class="button more-albums" id="remember">Show all ${num(list.length)}</button>` : '');
}
main.addEventListener('click', e => {
    if (e.target.id !== 'remember') return;
    allForgotten = true;
    $('#forgotten').innerHTML = forgottenBody();
});

/* ---------- on this day: the same date one to three months back, and in every year before ---------- */

function sameDays(now = new Date()) {
    const first = midnight(playDate(0)), out = [];
    const add = (months, label) => {
        const d = new Date(now.getFullYear(), now.getMonth() - months, now.getDate());
        if (d.getDate() !== now.getDate() || d < first) return; // there is no 31 November
        const r = range(d, plusDays(d, 1));
        if (r[1] > r[0]) out.push({ d, r, label });
    };
    for (let y = 1; now.getFullYear() - y >= first.getFullYear(); y++) add(12 * y, y === 1 ? 'A year ago' : `${y} years ago`);
    add(1, 'A month ago'); add(2, '2 months ago'); add(3, '3 months ago');
    return out;
}
function onThisDay() {
    const days = sameDays();
    if (!days.length) return '';
    return `<section><h2>On this day</h2><ol class="rows">${days.map(({ d, r, label }) => {
        const t = tally(r), song = ranked(t.track)[0], artist = ranked(t.artist)[0];
        const found = ranked(new Map([...firstPlays()].filter(([, i]) => i >= r[0] && i < r[1]).map(([name]) => [name, t.artist.get(name) || 0])))[0];
        // one play each says nothing about what the day was like
        const top = song.n > 1 ? `Most played ${nameOf('track', song.key)}, ${num(song.n)} times` : `Including ${nameOf('track', song.key)}`;
        return `<li><a class="row day-row" href="#/overview?p=day&d=${ymd(d)}">${art('track', song.key)}
            <span class="what"><span class="by">${label}, ${longDate(d)}</span><span class="name">${artist.n * 2 > r[1] - r[0] ? 'Mostly ' : ''}${esc(artist.key)}</span><span class="by">${esc(top)}</span>${found ? `<span class="by">First heard ${esc(found.key)}</span>` : ''}</span>
            <span class="n">${num(r[1] - r[0])}<small>${r[1] - r[0] === 1 ? 'play' : 'plays'}</small></span></a></li>`;
    }).join('')}</ol></section>`;
}

function overview() {
    const p = current(), r = range(p.from, p.to), now = tally(r);
    const pr = previousRange(p), before = pr && tally(pr.range);
    const last = DB.times.length - 1, t = DB.tracks[DB.refs[last]];
    const discovered = [...firstPlays().values()].filter(i => i >= r[0] && i < r[1]).length;
    const discoveredBefore = pr ? [...firstPlays().values()].filter(i => i >= pr.range[0] && i < pr.range[1]).length : 0;
    const time = listened(now.seconds, now.timed, now.plays);

    const latest = `<a class="latest" href="${link('track', t.key)}">${art('track', t.key, 'big')}
        <span><span class="label" id="ago">${lastPlayed()}</span>
        <strong>${esc(t.title)}</strong><span>${esc(t.artists.join(', '))}</span>
        ${t.album ? `<span class="quiet">${esc(t.album.title)}</span>` : ''}${lengthOf(last) ? `<span class="quiet">${minSec(lengthOf(last))} long</span>` : ''}${source(last)}<span class="gone" id="gone" ${nowPlaying() ? '' : 'hidden'}><i style="width:${played()}%"></i></span></span></a>`;
    if (!now.plays) return latest + periodBar(p, 'overview') + '<p class="quiet">Nothing played in this stretch.</p>';

    const { cols } = p.type === 'day' ? hourCols(p.from, span(...r)) : buckets(p.from, p.to, span(...r), p.type === 'all' ? 366 : 62);
    const days = Math.max(1, Math.round((Math.min(p.to, plusDays(midnight(new Date()), 1)) - Math.max(p.from, midnight(playDate(0)))) / DAY));
    const best = cols.reduce((a, b) => b.n > a.n ? b : a);
    const timeBefore = before && listened(before.seconds, before.timed, before.plays);
    const [, big, unit] = duration(time).match(/^([\d,]+(?: hr \d+)?) (.+)$/);
    const summary = `Busiest: ${best.full.replace(/^(on|in|from) /, '')}, ${plays(best.n)}`;
    const fig = (n, label, b) => `<div><dt>${label}</dt><dd>${num(n)}${pr ? delta(n, b) : ''}</dd></div>`;
    const base = comparedWith(p), then = base && tally(base.range), moved = kind => mover(base, then, kind);
    const lost = p.type === 'all' ? forgotten() : [];
    const albums = ranked(now.album), more = kind => `<a class="more" href="#/charts/${kind}">All ${num(now[kind].size)}</a>`;

    return `${latest}${periodBar(p, 'overview')}
    <section><h2>Plays over time</h2>
        <div class="totals"><p class="total"><strong>${num(now.plays)}</strong> plays${p.type === 'day' ? '' : `<small>${num(Math.round(now.plays / days))} a day</small>`}${before && before.plays ? delta(now.plays, before.plays) : ''}</p>
        ${time ? `<p class="total"><strong>${big}</strong> ${unit}${p.type === 'day' ? '' : `<small>${duration(time / days)} a day</small>`}${timeBefore ? delta(time, timeBefore, duration) : ''}</p>` : ''}</div>
        ${columns(cols, summary)}
        <dl class="figures">${fig(now.artist.size, 'Artists', before && before.artist.size)}${fig(now.album.size, 'Albums', before && before.album.size)}${fig(now.track.size, 'Tracks', before && before.track.size)}${p.type === 'all' ? fig(days, 'Days') : fig(discovered, 'New artists', discoveredBefore)}</dl>
        ${then && then.plays ? `<p class="quiet small">Arrows compare with ${base.partial ? 'the same point in ' : ''}${base.name}.</p>` : ''}
    </section>
    <section><h2>Top artists ${more('artist')}</h2>${cards('artist', ranked(now.artist).slice(0, 6))}</section>
    ${albums.length ? albumSection('Top albums', albums, more('album'), '', moved('album')) : ''}
    <section><h2>Top tracks ${more('track')}</h2>${rows('track', ranked(now.track).slice(0, 10), moved('track'))}</section>
    ${p.type === 'all' && lost.length ? `<section><h2>Forgotten favourites</h2><p class="quiet small lead">Played at least ${FORGOTTEN.plays} times, but not in the last ${FORGOTTEN.weeks} weeks.</p><div id="forgotten">${forgottenBody(lost)}</div></section>` : ''}`;
}

const KINDS = [['artist', 'Artists'], ['album', 'Albums'], ['track', 'Tracks']];
// places gained or lost since the chart before
function mover(pr, then, kind, byTime) {
    if (!pr || !then.plays) return () => '';
    const old = new Map(ranked(byTime ? timesIn(then, kind) : then[kind]).map(e => [e.key, e.rank]));
    return e => {
        const was = old.get(e.key), d = was - e.rank;
        if (!was) return '<small>new</small>';
        return d ? `<small class="${d > 0 ? 'up' : 'down'}"><span aria-hidden="true">${d > 0 ? '▲' : '▼'}${Math.abs(d)}</span><span class="sr">${d > 0 ? 'up' : 'down'} ${Math.abs(d)}</span></small>` : '<small>–</small>';
    };
}
function chartRows() {
    const p = current(), k = state.kind;
    const now = tally(range(p.from, p.to)), time = timesIn(now, k), byTime = state.by === 'time';
    const all = ranked(byTime ? time : now[k]).map(e => {
        const long = time.get(e.key) ? duration(time.get(e.key)) : '';
        return byTime ? { ...e, show: long || 'Unknown', also: plays(now[k].get(e.key)) } : { ...e, also: long };
    });
    const pr = comparedWith(p), move = mover(pr, pr && tally(pr.range), k, byTime);
    const q = state.find.trim().toLowerCase();
    const list = q ? all.filter(e => e.key.toLowerCase().includes(q)) : all;
    if (!list.length) return `<p class="quiet">${q ? 'No match in this period.' : 'Nothing played in this stretch.'}</p>`;
    return `<ol class="rows">${list.slice(0, state.shown).map(e => row(k, e, all[0].n || 1, move(e))).join('')}</ol>
        ${list.length > state.shown ? `<button type="button" class="button" id="more">Show more (${num(list.length - state.shown)} left)</button>` : ''}
        ${pr && pr.range[1] > pr.range[0] ? `<p class="quiet small">Arrows compare with ${pr.partial ? 'the same point in ' : ''}${pr.name}.</p>` : ''}`;
}
function chartsView() {
    const p = current();
    return `${periodBar(p, 'charts/' + state.kind)}
    <div class="controls"><div class="seg" role="group" aria-label="Chart">${KINDS.map(([k, n]) => `<a href="#/charts/${k}" ${k === state.kind ? 'aria-current="true"' : ''}>${n}</a>`).join('')}</div>
    <input type="search" id="find" placeholder="Search ${state.kind}s" aria-label="Search ${state.kind}s" value="${esc(state.find)}" autocomplete="off">
    <select id="by" aria-label="Sort by"><option value="plays">Most plays</option><option value="time" ${state.by === 'time' ? 'selected' : ''}>Most listening time</option></select></div>
    <div id="list">${chartRows()}</div>`;
}

/* Plays, drawn like a line diagram: every track is a stop, and a break in the line is a break in listening. */
const GAP = 30 * 60;
let playsEnd = 0, playsAt = []; // which plays are listed, oldest first
const playedFrom = i => sourceName(i) || 'Unknown';
// does the listening that reached play i carry on from the one before it?
const carriesOn = i => i > 0 && i < DB.times.length && silence(i) <= GAP;
const CLOCK = 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 7.5V12l3 2.5';
const HOURGLASS = 'M6 3h12M6 21h12M7.5 3v4L12 12l4.5-5V3M7.5 21v-4L12 12l4.5 5v4';
const mark = (path, name) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg><span class="sr">${name} </span>`;
// end is a place in playsAt; more: there are already newer plays on the page above these
function playList(end, count, more = false) {
    const start = Math.max(0, end - count);
    // plays hidden by a filter still hold a session together
    const joined = n => { for (let i = playsAt[n - 1] + 1; i <= playsAt[n]; i++) if (!carriesOn(i)) return false; return n > 0 && n < playsAt.length; };
    let html = '', day = '';
    for (let n = end - 1; n >= start; n--) {
        const i = playsAt[n], d = playDate(i), k = ymd(d), t = DB.tracks[DB.refs[i]];
        if (k !== day) {
            if (day) html += '</ol>';
            const [a, b] = range(midnight(d), plusDays(midnight(d), 1));
            // a day that carries on from the previous batch already has its heading
            const carried = n === end - 1 && playsAt[end] < b;
            html += `${carried ? '' : `<h2 class="day">${DAYS[weekday(d)]} ${longDate(d)} <span>${plays(playsAt.filter(x => x >= a && x < b).length)}</span></h2>`}<ol class="line${!carried && (more || n < end - 1) && joined(n + 1) ? ' on' : ''}">`;
            day = k;
        }
        // the line runs on behind the heading when a session goes past midnight
        const stop = !joined(n) ? 'end' : ymd(playDate(playsAt[n - 1])) === k ? '' : 'over';
        html += `<li class="${stop}"><a class="row" href="${link('track', t.key)}">${art('track', t.key)}
            <span class="what"><span class="name">${esc(t.title)}</span><span class="by">${esc(t.artists.join(', '))}</span>${source(i)}</span><span class="at"><time>${mark(CLOCK, 'Played at')}${clock(d)}</time>${lengthOf(i) ? `<small>${mark(HOURGLASS, 'Length')}${minSec(lengthOf(i))}</small>` : ''}</span></a></li>`;
    }
    playsEnd = start;
    return html + (day ? '</ol>' : '');
}
let watcher;
function playsView(q) {
    const day = q.get('day');
    const counts = new Map();
    for (const i of DB.times.keys()) counts.set(playedFrom(i), (counts.get(playedFrom(i)) || 0) + 1);
    const only = counts.has(q.get('from')) ? q.get('from') : '';
    playsAt = [...DB.times.keys()].filter(i => !only || playedFrom(i) === only);
    const last = day ? seek(plusDays(fromYmd(day), 1)) : DB.times.length;
    const end = playsAt.filter(i => i < last).length;
    setTimeout(() => {
        const foot = $('#older');
        if (!foot) return;
        watcher = new IntersectionObserver(es => {
            if (!es[0].isIntersecting) return;
            if (!playsEnd) return foot.remove();
            foot.insertAdjacentHTML('beforebegin', playList(playsEnd, 100, true));
            watcher.unobserve(foot); watcher.observe(foot);
        }, { rootMargin: '800px' });
        watcher.observe(foot);
    });
    return `<div class="bar-head"><h1>${day ? `Up to ${longDate(fromYmd(day))}` : 'Every play'}</h1>
        <label>Jump to <input type="date" id="jump" value="${day || ''}" min="${ymd(playDate(0))}" max="${ymd(new Date())}"></label>
        ${counts.size > 1 ? `<label>Played from <select id="only"><option value="">Everything</option>${[...counts].sort((a, b) => b[1] - a[1]).map(([name, n]) => `<option value="${esc(name)}" ${name === only ? 'selected' : ''}>${esc(name)} (${num(n)})</option>`).join('')}</select></label>` : ''}</div>
        ${playList(end, 100) || `<p class="quiet">Nothing ${only ? `from ${esc(only)} ` : ''}before this date.</p>`}<div id="older"></div>`;
}

function streaks([a, b]) {
    const days = new Map();
    for (let i = a; i < b; i++) { const k = ymd(playDate(i)); days.set(k, (days.get(k) || 0) + 1); }
    let best = 0, run = 0, prev = null, bestEnd = null;
    for (const k of days.keys()) {
        const d = fromYmd(k);
        run = prev && ymd(plusDays(prev, 1)) === k ? run + 1 : 1;
        if (run > best) { best = run; bestEnd = d; }
        prev = d;
    }
    return { days, best, bestEnd };
}

const level = (v, max) => v ? Math.max(1, Math.ceil(v / max * 5)) : 0;

// grid: seven days of 24 hours
function heatmap(grid, label = 'Plays by weekday and hour') {
    const peak = Math.max(...grid.flat());
    return `<div class="heat" role="img" aria-label="${label}">${grid.map((hrs, w) => `<b style="grid-area:${w + 1}/1">${DAYS[w].slice(0, 3)}</b>${hrs.map((v, h) => `<i class="l${level(v, peak)}" data-say="${plays(v)} on ${DAYS[w]}s between ${hourName(h)} and ${hourName((h + 1) % 24)}"></i>`).join('')}`).join('')}
        ${[0, 6, 12, 18].map(h => `<em style="grid-area:8/${h + 2}/9/span 4">${hourName(h)}</em>`).join('')}</div>`;
}

function calendar(p) {
    // calendar for the year this period ends in
    const calYear = new Date(Math.min(p.to - 1, Date.now())).getFullYear();
    const y = streaks(range(new Date(calYear, 0, 1), new Date(calYear + 1, 0, 1)));
    const yMax = Math.max(...y.days.values());
    let cells = '', months = '';
    const first = weekday(new Date(calYear, 0, 1));
    for (let c = new Date(calYear, 0, 1), i = 0; c.getFullYear() === calYear; c = plusDays(c, 1), i++) {
        const v = y.days.get(ymd(c)) || 0, wk = Math.floor((i + first) / 7) + 1;
        cells += `<i class="l${level(v, yMax)}" style="grid-area:${weekday(c) + 2}/${wk}" data-say="${plays(v)} on ${longDate(c)}"></i>`;
        if (c.getDate() === 1) months += `<span style="grid-area:1/${wk}/2/span 4">${MONTHS[c.getMonth()].slice(0, 3)}</span>`;
    }
    return `<section data-readout><h2>${calYear}, day by day</h2><p class="readout" aria-live="polite">Stronger colour means more plays. The most in one day was ${num(yMax)}.</p>
        <div class="scroll"><div class="cal">${months}${cells}</div></div></section>`;
}

function habits() {
    const p = current(), r = range(p.from, p.to), n = r[1] - r[0];
    if (!n) return periodBar(p, 'habits') + '<p class="quiet">Nothing played in this stretch.</p>';

    const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
    const repeat = { n: 0 }, sit = { n: 0 };
    let rep = 0, from = r[0];
    for (let i = r[0]; i < r[1]; i++) {
        const d = playDate(i);
        grid[weekday(d)][d.getHours()]++;
        rep = i > r[0] && DB.refs[i] === DB.refs[i - 1] ? rep + 1 : 1;
        if (rep > repeat.n) { repeat.n = rep; repeat.ref = DB.refs[i]; }
        if (i > r[0] && !carriesOn(i)) from = i;
        if (i - from + 1 > sit.n) { sit.n = i - from + 1; sit.from = from; sit.to = i; }
    }
    const byDay = grid.map(h => h.reduce((a, b) => a + b)), byHour = Array.from({ length: 24 }, (_, h) => grid.reduce((a, g) => a + g[h], 0));
    const topDay = byDay.indexOf(Math.max(...byDay)), topHour = byHour.indexOf(Math.max(...byHour));
    const oneDay = p.type === 'day';
    const intro = oneDay ? `${hourName(topHour)} was the busiest hour.` : `${DAYS[topDay]} is the busiest day, and ${hourName(topHour)} the busiest hour.`;

    const st = streaks(r), busiest = [...st.days].reduce((a, b) => b[1] > a[1] ? b : a);
    const all = streaks([Math.max(0, seek(plusDays(midnight(new Date()), -1500))), DB.times.length]);
    let live = 0, d = midnight(new Date());
    if (!all.days.has(ymd(d))) d = plusDays(d, -1);
    while (all.days.has(ymd(d))) { live++; d = plusDays(d, -1); }
    const possible = Math.max(1, Math.round((Math.min(p.to, plusDays(midnight(new Date()), 1)) - Math.max(p.from, midnight(playDate(0)))) / DAY));

    const now = tally(r), artists = ranked(now.artist);
    const rt = DB.tracks[repeat.ref];
    const share = Math.round(artists.slice(0, 10).reduce((a, e) => a + e.n, 0) / artists.reduce((a, e) => a + e.n, 0) * 100);
    const fact = (label, value, note = '') => `<div><dt>${label}</dt><dd>${value}${note ? `<span>${note}</span>` : ''}</dd></div>`;
    const day = k => `<a href="#/plays?day=${k}">${longDate(fromYmd(k))}</a>`;

    const fresh = [...firstPlays()].filter(([, i]) => i >= r[0] && i < r[1]).map(([key]) => ({ key, n: now.artist.get(key) || 0 }))
        .sort((a, b) => b.n - a.n).slice(0, 6).map((e, i) => ({ ...e, rank: i + 1 }));

    const total = DB.times.length, gap = [100, 500, 1000, 2500, 5000, 10000, 25000, 50000].find(g => total / g <= 8) || 100000;
    const marks = [0];
    for (let m = gap; m <= total; m += gap) marks.push(m - 1);

    return `${periodBar(p, 'habits')}
    ${oneDay ? `<section><h2>Time of day</h2>${columns(hourCols(p.from, span(...r)).cols, intro)}</section>` : `<section data-readout><h2>Time of day</h2><p class="readout" aria-live="polite">${intro}</p>
        ${heatmap(grid, intro)}</section>`}
    <section><h2>Records</h2><dl class="facts">
        ${oneDay ? '' : fact('Days with music', `${num(st.days.size)} of ${num(possible)}`)}
        ${oneDay ? '' : fact('Longest streak', `${st.best} ${st.best === 1 ? 'day' : 'days'}`, `up to ${longDate(st.bestEnd)}`)}
        ${fact('Streak right now', live ? `${live} ${live === 1 ? 'day' : 'days'}` : 'None')}
        ${oneDay ? '' : fact('Busiest day', plays(busiest[1]), day(busiest[0]))}
        ${fact('Longest sitting', duration(DB.times[sit.to] - DB.times[sit.from] + lengthOf(sit.to)), `${plays(sit.n)}, ${day(ymd(playDate(sit.from)))}`)}
        ${repeat.n > 1 ? fact('Most repeats in a row', `${repeat.n} times`, `<a href="${link('track', rt.key)}">${esc(rt.title)}</a>`) : ''}
        ${artists.length > 10 ? fact('Top 10 artists', `${share}%`, 'of everything played') : ''}
    </dl></section>
    ${calendar(p)}
    <div class="two">
    <section><h2>New artists</h2>${fresh.length ? rows('artist', fresh) : '<p class="quiet">Nobody new this time.</p>'}</section>
    <section><h2>Milestones</h2><ol class="rows">${marks.reverse().slice(0, 7).map(i => {
        const t = DB.tracks[DB.refs[i]];
        return `<li><a class="row" href="${link('track', t.key)}">${art('track', t.key)}<span class="what"><span class="name">${i ? `Play ${num(i + 1)}` : 'The first play'}</span><span class="by">${esc(t.title)}, ${esc(t.artists.join(', '))}</span></span><time>${longDate(playDate(i))}</time></a></li>`;
    }).join('')}</ol></section></div>`;
}

function detail(type, key) {
    const match = new Set();
    DB.tracks.forEach((t, i) => {
        if (type === 'track' ? t.key === key : type === 'album' ? t.album && t.album.key === key : credited(t).includes(key) || t.artists.includes(key)) match.add(i);
    });
    const at = [];
    DB.refs.forEach((ref, i) => { if (match.has(ref)) at.push(i); });
    if (!at.length) return '<h1>Not found</h1><p>There are no plays for this. <a href="#/charts">Back to the charts</a></p>';

    const counts = { track: new Map(), album: new Map() };
    at.forEach(i => {
        const t = DB.tracks[DB.refs[i]];
        counts.track.set(t.key, (counts.track.get(t.key) || 0) + 1);
        if (t.album) counts.album.set(t.album.key, (counts.album.get(t.album.key) || 0) + 1);
    });
    const place = ranked(tally([0, DB.times.length])[type]).find(e => e.key === key);
    const first = playDate(at[0]), last = playDate(at[at.length - 1]);
    const { cols } = buckets(first, plusDays(midnight(new Date()), 1), at);
    const best = cols.reduce((a, b) => b.n > a.n ? b : a);
    cols.forEach(c => { delete c.href; });

    const who = a => `<a href="${link('artist', a)}">${esc(a)}</a>`;
    let sub = 'Artist';
    if (type === 'album') {
        const a = albumInfo(key);
        sub = `Album by ${a.artists.map(who).join(', ') || 'various artists'}`;
    } else if (type === 'track') {
        const t = trackInfo(key);
        sub = `${t.artists.map(who).join(', ')}${t.album ? `<br>on <a href="${link('album', t.album.key)}">${esc(t.album.title)}</a>` : ''}`;
    }
    const timed = at.filter(lengthOf), time = listened(timed.reduce((a, i) => a + heard(i), 0), timed.length, at.length);
    const long = type === 'track' && timed.length ? lengthOf(timed[0]) : 0;
    const word = { artist: 'artists', album: 'albums', track: 'tracks' }[type];
    return `<a class="back" href="#/charts/${type}">All ${word}</a>
    <div class="hero ${certOf(type, key) || ''}">${art(type, key, 'huge')}<div><h1>${esc(nameOf(type, key))}</h1><p>${sub}</p>
        <p class="total"><strong>${num(at.length)}</strong> ${at.length === 1 ? 'play' : 'plays'}</p>
        ${long ? `<p>${minSec(long)} long</p>` : ''}${time ? `<p>About ${duration(time)} of listening</p>` : ''}
        ${place ? `<p>No. ${num(place.rank)} of all ${word}</p>` : ''}${type === 'album' ? throughLine(key) : ''}${honoursLine(type, key)}${certProgress(type, key, at.length)}
        <a class="button" href="${esc(appleMusic(type, key))}" target="_blank" rel="noopener">Find in Apple Music</a></div></div>
    <dl class="figures dates"><div><dt>First played</dt><dd>${longDate(first)}</dd></div><div><dt>Last played</dt><dd>${longDate(last)}</dd></div></dl>
    <section><h2>Plays over time</h2>${columns(cols, `Most plays ${best.full} (${num(best.n)}).`)}</section>
    ${type === 'artist' && counts.album.size ? albumSection('Albums', ranked(counts.album), '', key) : ''}
    ${type === 'album' ? albumTracks(key, ranked(counts.track)) : type === 'artist' ? `<section><h2>Tracks</h2>${rows('track', ranked(counts.track).slice(0, 10))}</section>` : ''}
    <p><a href="${esc(inMaloja(type, key))}">See this in Maloja</a></p>`;
}

/* ---------- whole albums ---------- */

// a title without credits and remaster notes, the same way the daily job compares them
const EXTRA = /\b(remaster(ed)?|album version|original mix|explicit|mono|stereo|feat|ft|featuring|with)\b/i;
const bares = new Map();
function bare(title) {
    if (!bares.has(title)) {
        const drop = m => EXTRA.test(m) ? ' ' : m;
        const s = title.replace(/[([][^)\]]*[)\]]/g, drop).replace(/\s-\s[^-]*$/, drop).replace(/\s(feat\.|ft\.|featuring)\s.*$/i, '');
        bares.set(title, plain(s.replace(/&/g, ' and ').replace(/\$/g, 's')).replace(/[^\p{L}\p{N}]/gu, '') || title);
    }
    return bares.get(title);
}
const loose = title => bare(title.replace(/[([][^)\]]*[)\]]/g, ' ').replace(/^the /i, ''));
/* Which of the album's songs each track in Maloja is, by its place in DB.tracks.
   The same song by the same artist counts wherever it was played from. */
function onAlbum(key) {
    const names = new Set(ALBUMS[key].map(x => bare(x[0]))), by = new Set((albumInfo(key) || { artists: [] }).artists);
    const out = new Map(), odd = [];
    DB.tracks.forEach((t, i) => {
        const here = !!t.album && t.album.key === key;
        if (!here && !t.artists.some(a => by.has(a))) return;
        if (names.has(bare(t.title))) out.set(i, bare(t.title));
        else if (here) odd.push(i);
    });
    // (Live) for (Live 2007), or a missing The, as long as only one song it could be is left
    const taken = new Set(out.values());
    odd.forEach(i => {
        const like = ALBUMS[key].filter(x => loose(x[0]) === loose(DB.tracks[i].title) && !taken.has(bare(x[0])));
        const could = new Set((like.some(x => !x[2]) ? like.filter(x => !x[2]) : like).map(x => bare(x[0])));
        if (could.size === 1) out.set(i, [...could][0]);
    });
    return out;
}

const SKIPPED = 31; // seconds; players don't send songs this short, so they can't count against a listen
/* How many times an album was played from first song to last with nothing else in between,
   and the most of it played in order in one go. Playing a song again before moving on is fine. */
function rightThrough(key) {
    const list = (ALBUMS[key] || []).filter(x => !x[2]).map(([title, sec]) => [bare(title), sec]);
    if (list.length < 3) return null;
    const fits = onAlbum(key);
    const from = (start, at) => { // follows the album on from play start, which is song at
        let next = at + 1, i = start + 1, songs = 1;
        for (; next < list.length; i++) {
            const name = i < DB.refs.length && carriesOn(i) ? fits.get(DB.refs[i]) : undefined;
            if (name === undefined) break;
            let to = next;
            while (to < list.length && list[to][0] !== name && list[to][1] < SKIPPED) to++;
            if (to < list.length && list[to][0] === name) { songs += to - next + 1; next = to + 1; }
            else if (name !== list[next - 1][0]) break;
        }
        const done = list.slice(next).every(x => x[1] < SKIPPED);
        return { done, end: i, songs };
    };
    let first = 0, most = 0;
    while (first < list.length - 1 && list[first][1] < SKIPPED) first++;
    const ends = new Map(); // where each listen ended, and where it began
    for (let i = 0; i < DB.refs.length; i++) {
        const name = fits.get(DB.refs[i]);
        if (name === undefined) continue;
        for (let at = 0; at < list.length; at++) {
            if (list[at][0] !== name) continue;
            const run = from(i, at), whole = at <= first && run.done;
            most = Math.max(most, whole ? list.length : run.songs);
            // starting the first song twice is still one listen
            if (whole && !ends.has(run.end)) ends.set(run.end, i);
        }
    }
    return { times: ends.size, starts: [...ends.values()], most, of: list.length };
}

// the whole album in order, with the songs that haven't been played yet
function albumTracks(key, played) {
    const list = ALBUMS[key];
    if (!list || !list.length) return `<section><h2>Tracks</h2>${rows('track', played.slice(0, 40))}</section>`;
    const all = tally([0, DB.times.length]).track, found = new Map(), used = new Set();
    onAlbum(key).forEach((name, i) => found.set(name, [...(found.get(name) || []), DB.tracks[i].key].filter(k => all.has(k))));
    const songs = list.map(([title, sec, bonus], i) => {
        const keys = found.get(bare(title)) || [];
        keys.forEach(k => used.add(k));
        return { title, sec, bonus, no: i + 1, key: keys.sort((a, b) => all.get(b) - all.get(a))[0], n: keys.reduce((a, k) => a + all.get(k), 0) };
    });
    const max = Math.max(1, ...songs.map(x => x.n)), rest = played.filter(e => !used.has(e.key));
    const line = x => {
        const inside = `<span class="rank">${x.no}</span><span class="what"><span class="name">${esc(x.title.replace(/\s*([([][^)\]]*remaster[^)\]]*[)\]]|- [^-]*remaster[^-]*$)/i, ''))}</span>${x.n ? `<span class="bar"><i style="width:${(x.n / max * 100).toFixed(1)}%"></i></span>` : ''}</span>
            <span class="n">${x.n ? num(x.n) : 'Not played'}${x.sec ? `<small>${minSec(x.sec)}</small>` : ''}</span>`;
        return `<li>${x.n ? `<a class="row" href="${link('track', x.key)}">${inside}</a>` : `<span class="row unplayed">${inside}</span>`}</li>`;
    };
    const part = some => {
        const left = some.filter(x => !x.n).length;
        return `<p class="quiet small lead">${left ? `${num(some.length - left)} of ${num(some.length)} played, ${num(left)} still to hear.` : `All ${num(some.length)} played.`}</p><ol class="rows">${some.map(line).join('')}</ol>`;
    };
    const bonus = songs.filter(x => x.bonus);
    return `<section><h2>Tracks</h2>${part(songs.filter(x => !x.bonus))}
        ${bonus.length ? `<h3>Bonus songs</h3>${part(bonus)}` : ''}
        ${rest.length ? `<h3>Also played</h3><p class="quiet small lead">Not in this album's track list on Deezer.</p>${rows('track', rest)}` : ''}</section>`;
}
function throughLine(key) {
    const r = rightThrough(key);
    if (!r) return '';
    return `<p>${r.times ? `Played right through ${r.times === 1 ? 'once' : r.times === 2 ? 'twice' : `${num(r.times)} times`}` : `Not played right through yet, most in a row ${r.most} of ${r.of}`}</p>`;
}

// albums played from start to finish in a stretch of plays, most times first
function wholeAlbums([a, b]) {
    return ranked(new Map([...tally([0, DB.times.length]).album.keys()].map(key => {
        const r = rightThrough(key);
        return [key, r ? r.starts.filter(i => i >= a && i < b).length : 0];
    }).filter(e => e[1])));
}

const appleMusic = (type, key) => {
    const by = type === 'track' ? trackInfo(key).artists[0] : type === 'album' ? albumInfo(key).artists[0] : '';
    return `https://music.apple.com/au/search?term=${encodeURIComponent([nameOf(type, key), by].filter(Boolean).join(' '))}`;
};

/* ---------- the same page in Maloja ---------- */

function inMaloja(view, key, p) {
    const qs = new URLSearchParams();
    if (key && view === 'artist') qs.append('artist', key);
    else if (key && view === 'album') {
        const a = albumInfo(key);
        a.artists.forEach(x => qs.append('albumartist', x)); qs.append('albumtitle', a.title);
    } else if (key && view === 'track') {
        const t = trackInfo(key);
        t.artists.forEach(x => qs.append('trackartist', x)); qs.append('title', t.title);
    }
    if (key && view !== 'charts') return `${SERVER}/${view}?${qs}`;
    const day = d => ymd(d).replace(/-/g, '/');
    const when = p.type === 'all' ? 'in=alltime' : p.type === 'week' ? `since=${day(p.from)}&until=${day(plusDays(p.to, -1))}`
        : `in=${day(p.from).slice(0, { day: 10, month: 7, year: 4 }[p.type])}`;
    if (view === 'charts') return `${SERVER}/charts_${key}s?${when}`;
    // Maloja has nothing like Habits or Advanced, so those get the plays they are about
    return view === 'overview' && p.type === 'all' ? SERVER + '/' : `${SERVER}/scrobbles?${when}`;
}

/* ---------- routing ---------- */

function render(keepScroll) {
    if (!DB.times.length) return;
    if (watcher) watcher.disconnect();
    charts.length = 0;
    const [path, query] = location.hash.slice(2).split('?');
    const [view, ...rest] = path.split('/');
    const arg = decodeURIComponent(rest.join('/')), q = new URLSearchParams(query);
    if (TYPES.some(([t]) => t === q.get('p'))) {
        state.p = q.get('p');
        state.d = /^\d{4}-\d\d-\d\d$/.test(q.get('d') || '') ? q.get('d') : null;
    }
    let tab = view, html;
    if (view === 'charts') {
        if (KINDS.some(([k]) => k === arg) && arg !== state.kind) { state.kind = arg; state.find = ''; }
        if (!keepScroll) state.shown = 50;
        html = chartsView();
    } else if (view === 'plays') html = playsView(q);
    else if (view === 'habits') html = habits();
    // starts on all time, whatever the other tabs are showing
    else if (view === 'advanced') html = advanced(q.get('p') ? current() : period('all'));
    else if (['artist', 'album', 'track'].includes(view)) { html = detail(view, arg); tab = 'charts'; }
    else { html = overview(); tab = 'overview'; }
    main.innerHTML = html;
    const known = { artist: () => arg, album: () => albumInfo(arg), track: () => trackInfo(arg) }[view];
    $('#maloja').href = known ? (known() ? inMaloja(view, arg) : SERVER + '/')
        : view === 'charts' ? inMaloja(view, state.kind, current())
        : view === 'plays' ? inMaloja(view, '', q.get('day') ? period('day', fromYmd(q.get('day'))) : period('all'))
        : inMaloja(tab, '', view === 'advanced' && !q.get('p') ? period('all') : current());
    document.querySelectorAll('.tabs a').forEach(a => a.dataset.tab === tab ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
    const cal = ($('.cal', main) || {}).parentElement;
    if (cal) cal.scrollLeft = cal.scrollWidth * (new Date().getMonth() / 12) - cal.clientWidth / 2;
}

const scrolls = new Map(); // so going back lands where you were
let lastHash = location.hash, popping = false;
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
let swiped = false; // the browser already animated a back swipe
addEventListener('popstate', e => { popping = true; swiped = !!e.hasUAVisualTransition; });
let clicked = null;
document.addEventListener('click', e => { const a = e.target.closest('a[href^="#"]'); if (a) clicked = a; });
addEventListener('scroll', () => { if (location.hash === lastHash) scrolls.set(lastHash, scrollY); }, { passive: true });
const viewOf = h => h.slice(2).split('?')[0].split('/')[0] || 'overview';

/* ---------- moving between views ----------
   Artwork grows from the list into the page it opens and shrinks back again;
   tabs slide the way they are laid out. Browsers without view transitions just switch. */

const TABS = ['overview', 'charts', 'plays', 'habits', 'advanced'];
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const onScreen = el => { const b = el.getBoundingClientRect(); return b.width && b.bottom > 0 && b.top < innerHeight; };
const artLinkTo = hash => [...main.querySelectorAll('a[href^="#"]')].filter(a => a.getAttribute('href') === hash).map(a => $('.art', a)).find(a => a && onScreen(a));

function direction(from, to, back) {
    const a = TABS.indexOf(from), b = TABS.indexOf(to);
    if (a >= 0 && b >= 0) return a === b ? 'same' : b > a ? 'forward' : 'back';
    return back ? 'back' : 'forward';
}

// a moment for the big cover to be ready, so it doesn't pop in halfway
const coverReady = () => {
    const img = $('.hero .art img');
    if (!img) return;
    img.loading = 'eager';
    return Promise.race([img.decode().catch(() => { }), new Promise(ok => setTimeout(ok, 250))]);
};

function move(update, { from, to, back, tapped }) {
    if (!document.startViewTransition || calm.matches || swiped || document.hidden) return update();
    const cover = tapped && $('.art', tapped), hero = $('.hero .art');
    if (cover && onScreen(cover)) {
        if (hero) hero.style.viewTransitionName = 'none'; // only one element may be the cover
        cover.style.viewTransitionName = 'cover';
    }
    document.documentElement.dataset.move = direction(viewOf(from), viewOf(to), back);
    let small;
    const t = document.startViewTransition(() => {
        update();
        small = back && hero && !$('.hero') && artLinkTo(from);
        if (small) small.style.viewTransitionName = 'cover';
        return coverReady();
    });
    t.ready.catch(() => { }); // skipped, because another tap came first
    t.finished.finally(() => { if (small) small.style.viewTransitionName = ''; });
}

addEventListener('hashchange', () => {
    const back = popping && !clicked, from = lastHash, to = location.hash;
    const same = viewOf(from) === viewOf(to) && ['overview', 'charts', 'habits', 'advanced'].includes(viewOf(from));
    const y = scrollY, saved = scrolls.get(to) || 0;
    move(() => {
        lastHash = to;
        if (location.hash !== to) return; // a newer tap is about to take over
        render();
        // changing the period keeps your place, opening something new starts at the top
        scrollTo(0, back ? saved : same ? y : 0);
    }, { from, to, back, tapped: clicked });
    popping = swiped = false;
    clicked = null;
});

main.addEventListener('input', e => {
    if (e.target.id === 'find') { state.find = e.target.value; state.shown = 50; $('#list').innerHTML = chartRows(); }
});
main.addEventListener('change', e => {
    if (e.target.id === 'by') { state.by = e.target.value; state.shown = 50; $('#list').innerHTML = chartRows(); }
    if (e.target.id === 'jump' || e.target.id === 'only') {
        const qs = new URLSearchParams(), only = $('#only');
        if ($('#jump').value) qs.set('day', $('#jump').value);
        if (only && only.value) qs.set('from', only.value);
        location.hash = `#/plays${String(qs) && '?' + qs}`;
    }
});
main.addEventListener('click', e => {
    if (e.target.id === 'more') { state.shown += 100; $('#list').innerHTML = chartRows(); }
    if (e.target.id === 'retry') sync(true);
});

advancedEvents(main);

/* ---------- search, from any page ---------- */

const finder = $('#finder'), query = $('#query'), results = $('#results');
const plain = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
let everything = { len: -1 }; // all-time charts, with their names made easy to match
function searchable() {
    if (everything.db !== DB || everything.len !== DB.times.length) {
        const all = tally([0, DB.times.length]);
        everything = { db: DB, len: DB.times.length, kinds: KINDS.map(([k, name]) => [k, name, ranked(all[k]).map(e => ({ ...e, name: plain(nameOf(k, e.key)), text: plain(`${nameOf(k, e.key)} ${byline(k, e.key)}`) }))]) };
    }
    return everything.kinds;
}
function searchResults() {
    const q = plain(query.value.trim()), words = q.split(/\s+/);
    if (!q) return '<p class="quiet">Any artist, album or track that has been played.</p>';
    // names that start with it come first, then names with those words, then whatever is by someone with them
    const has = (text, w) => text.startsWith(w) || text.includes(' ' + w) || text.includes('(' + w);
    const fit = e => e.name.startsWith(q) ? 0 : words.every(w => has(e.name, w)) ? 1 : words.every(w => has(e.text, w)) ? 2 : 3;
    return searchable().map(([kind, name, list]) => {
        const found = list.filter(e => words.every(w => e.text.includes(w))).sort((a, b) => fit(a) - fit(b) || b.n - a.n).slice(0, kind === 'track' ? 8 : 4);
        return found.length ? `<h3>${name}</h3>${rows(kind, found)}` : '';
    }).join('') || '<p class="quiet">Nothing found.</p>';
}
function openSearch() {
    if (finder.open) return;
    results.innerHTML = searchResults();
    finder.showModal();
    query.select();
}
$('#search').onclick = openSearch;
$('#shut').onclick = () => finder.close();
query.oninput = () => { results.innerHTML = searchResults(); finder.scrollTop = 0; };
query.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); finder.close(); } }; // it would only clear the box
$('form', finder).onsubmit = e => { e.preventDefault(); const a = $('a', results); if (a) a.click(); };
finder.onclick = e => { if (e.target === finder || e.target.closest('a')) finder.close(); };
addEventListener('hashchange', () => finder.close());
addEventListener('keydown', e => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    e.preventDefault();
    openSearch();
});

/* ---------- keeping up to date ---------- */

const status = $('#sync');
let busy = false;
function stamp() {
    status.textContent = `Up to date as of ${clock(new Date(DB.checked))}${new Date() - DB.checked > DAY ? ' on ' + longDate(new Date(DB.checked)) : ''}`;
}

async function sync(full) {
    if (busy) return;
    busy = true;
    const first = !DB.times.length;
    try {
        let changed = true;
        // plays saved by an older version of this page don't say where they came from
        if (first || full || !DB.from || Date.now() - DB.full > FULL_RELOAD_MS) {
            if (first) main.innerHTML = '<div class="loading"><p>Getting every play from Maloja. This only happens the first time.</p><progress></progress></div>';
            await fetchAll((n, total) => {
                const bar = $('progress', main);
                if (bar) { bar.max = total || 1; bar.value = n; }
                status.textContent = `${num(n)} of ${num(total)} plays`;
            });
        } else changed = await fetchNew();
        if (changed) {
            await save();
            if (!DB.times.length) main.innerHTML = '<p>Maloja is up, but it has no plays yet.</p>';
            // don't pull the page out from under someone reading or typing
            else if (first || full || (scrollY < 200 && !main.contains(document.activeElement) && viewOf(location.hash) !== 'plays')) render(true);
        }
        stamp();
    } catch (err) {
        console.error(err);
        if (first) {
            main.innerHTML = `<h1>Can't reach Maloja</h1><p>${navigator.onLine ? 'The server might be down, or it might be refusing requests from this site.' : 'You look to be offline.'}</p><p><button type="button" class="button" id="retry">Try again</button></p>`;
            status.textContent = '';
        } else status.textContent = `Can't reach Maloja. Showing plays up to ${longDate(playDate(DB.times.length - 1))}, ${clock(playDate(DB.times.length - 1))}.`;
    } finally { busy = false; }
}

$('#reload').onclick = () => sync(true);
setInterval(() => {
    if (!document.hidden && DB.times.length) sync();
}, POLL_MS);
setInterval(tick, 1000);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && DB.times.length && Date.now() - DB.checked > POLL_MS) sync();
});

let installer;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installer = e; $('#install').hidden = false; });
$('#install').onclick = async () => { installer.prompt(); await installer.userChoice; $('#install').hidden = true; };
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });

(async () => {
    const kept = await load();
    // worth a moment's wait, but not a slow connection's
    await Promise.race([Promise.all([gotLengths, gotCovers]), new Promise(ok => setTimeout(ok, 400))]);
    if (kept && kept.times.length) {
        DB = kept;
        trackIndex = new Map(DB.tracks.map((t, i) => [t.key, i]));
        render();
        stamp();
        const early = Object.keys(LENGTHS).length;
        gotAlbums.then(() => { if (['album', 'advanced'].includes(viewOf(location.hash))) render(true); });
        gotLengths.then(() => { if (!early && scrollY < 200 && viewOf(location.hash) !== 'plays') render(true); });
    }
    sync();
})();
