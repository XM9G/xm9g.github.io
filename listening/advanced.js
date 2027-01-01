'use strict';

/* The Advanced tab: everything from the old Fun Stats page (music.html), for any period.
   Loaded before app.js and uses its helpers when called. */

const LINES = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23']; // checked for colour blindness in this order
const REST = '#8b8f96';
const GUESS = 210; // seconds, for tracks with no known length
const LETTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '#'];
const adv = { gap: 30, by: 'n', open: 0, find: '' };
let advData = null, lineCharts = [];

const percent = (n, of, dp = 0) => `${(of ? n / of * 100 : 0).toFixed(dp)}%`;
const many = (n, one, more = one + 's') => `${num(n)} ${n === 1 ? one : more}`;
const mostOf = list => {
    const m = new Map();
    for (const k of list) if (k !== null && k !== undefined) m.set(k, (m.get(k) || 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
};
const asRanks = list => ranked(new Map(list));
const factRow = (label, value, note = '') => `<div><dt>${label}</dt><dd>${value}${note ? `<span>${note}</span>` : ''}</dd></div>`;
const facts = list => `<dl class="facts">${list.filter(Boolean).map(f => factRow(...f)).join('')}</dl>`;
const box = (title, body, note = '') => `<section><h2>${title}</h2>${note ? `<p class="quiet small note">${note}</p>` : ''}${body}</section>`;
const dayLink = k => `<a href="#/plays?day=${k}">${longDate(fromYmd(k))}</a>`;
const trackLink = t => `<a href="${link('track', t.key)}">${esc(t.title)}</a>`;
const artistLink = a => `<a href="${link('artist', a)}">${esc(a)}</a>`;
const when = i => `${longDate(playDate(i))}, ${clock(playDate(i))}`;

function gapText(sec) {
    if (sec < 90) return `${Math.round(sec)} sec`;
    if (sec < 5400) return `${Math.round(sec / 60)} min`;
    if (sec < 172800) return `${(sec / 3600).toFixed(1)} hours`;
    return `${(sec / 86400).toFixed(1)} days`;
}

// bars without artwork: [[label, number, shown as]]
function plainBars(list, n = 10) {
    if (!list.length) return '<p class="quiet">Nothing here yet.</p>';
    const max = Math.max(...list.map(x => x[1]), 1);
    return `<ol class="rows plain">${list.slice(0, n).map(([k, v, shown]) => `<li><div class="row"><span class="what"><span class="name">${esc(k)}</span>
        <span class="bar"><i style="width:${(v / max * 100).toFixed(1)}%"></i></span></span><span class="n">${shown || num(v)}</span></div></li>`).join('')}</ol>`;
}

function donut(list) {
    list = list.filter(x => x[1] > 0);
    const total = list.reduce((a, x) => a + x[1], 0);
    let at = 0;
    const colour = (x, i) => x[0] === 'Everything else' ? REST : LINES[i % LINES.length];
    const stops = list.map((x, i) => {
        const from = at / total * 100; at += x[1];
        return `${colour(x, i)} ${from.toFixed(2)}% ${(at / total * 100).toFixed(2)}%`;
    });
    return `<div class="share"><span class="donut" style="background:conic-gradient(${stops.join(',')})" aria-hidden="true"></span>
        <ul>${list.map((x, i) => `<li><i style="background:${colour(x, i)}"></i><span>${esc(x[0])}</span><b>${percent(x[1], total)}</b><em>${num(x[1])}</em></li>`).join('')}</ul></div>`;
}
const topAndRest = (list, n) => {
    const rest = list.slice(n).reduce((a, x) => a + x[1], 0);
    return rest ? [...list.slice(0, n), ['Everything else', rest]] : list.slice(0, n);
};

const table = (heads, body, cls = '') => `<div class="scroll ${cls}" tabindex="0"><table><thead><tr>${heads.map(h => `<th scope="col">${h}</th>`).join('')}</tr></thead>
    <tbody>${body.map(r => `<tr>${r.map(c => typeof c === 'number' ? `<td class="n">${num(c)}</td>` : `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

/* ---------- line charts you can drag along ---------- */

// series: [{ name, vals }], one value per day
function lineChart(series, days, summary, read) {
    const id = lineCharts.push({ series, days, summary, read }) - 1;
    const top = niceTop(Math.max(...series.map(s => s.vals[s.vals.length - 1])));
    const last = Math.max(1, days.length - 1);
    return `<figure class="chart trend" data-line="${id}" tabindex="0" role="group" aria-label="Line chart. Use the arrow keys to move through the days.">
        <figcaption aria-live="polite">${summary}</figcaption>
        <div class="plot"><span class="grid" style="bottom:100%"><em>${num(top)}</em></span><span class="grid" style="bottom:50%"><em>${num(top / 2)}</em></span>
        <div class="lines"><svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">${series.map((s, k) => `<polyline style="stroke:${LINES[k]}" points="${s.vals.map((v, i) => `${(i / last * 1000).toFixed(1)},${(100 - v / top * 100).toFixed(2)}`).join(' ')}"/>`).join('')}</svg><span class="cursor" hidden></span></div></div>
        <div class="ends"><span>${longDate(days[0])}</span><span>${longDate(days[days.length - 1])}</span></div>
        ${series.length > 1 ? `<ul class="key">${series.map((s, k) => `<li><i style="background:${LINES[k]}"></i>${artistLink(s.name)}<em>${num(s.vals[s.vals.length - 1])}</em></li>`).join('')}</ul>` : ''}
    </figure>`;
}
function readLine(fig, i) {
    const c = lineCharts[fig.dataset.line], cur = $('.cursor', fig), on = i >= 0;
    fig.dataset.at = on ? i : '';
    fig.classList.toggle('reading', on);
    cur.hidden = !on;
    if (on) cur.style.left = `${i / Math.max(1, c.days.length - 1) * 100}%`;
    $('figcaption', fig).innerHTML = on ? c.read(i) : c.summary;
    if (c.series.length > 1) fig.querySelectorAll('.key em').forEach((em, k) => {
        const v = c.series[k].vals;
        em.textContent = num(v[on ? i : v.length - 1]);
    });
}

/* ---------- 24 hour clock ---------- */

function listeningClock(hours) {
    const max = Math.max(...hours, 1), peak = hours.indexOf(max);
    const pt = (r, h) => { const a = h * Math.PI / 12; return `${(150 + r * Math.sin(a)).toFixed(1)} ${(150 - r * Math.cos(a)).toFixed(1)}`; };
    const wedge = (r, h, attrs) => `<path d="M${pt(r, h + .06)}A${r} ${r} 0 0 1 ${pt(r, h + .94)}L${pt(42, h + .94)}A42 42 0 0 0 ${pt(42, h + .06)}Z" ${attrs}/>`;
    return `<svg class="clock" viewBox="0 0 300 300" role="img" aria-label="Plays by hour. The busiest hour is ${hourName(peak)}.">
        ${[78, 114].map(r => `<circle cx="150" cy="150" r="${r}"/>`).join('')}
        ${hours.map((v, h) => wedge(44 + v / max * 74, h, `class="${h === peak ? 'peak' : ''}"`)
            // a full length wedge on top gives short hours a target you can hit
            + wedge(120, h, `class="hit" data-say="${plays(v)} between ${hourName(h)} and ${hourName((h + 1) % 24)}"`)).join('')}
        ${[0, 3, 6, 9, 12, 15, 18, 21].map(h => { const [x, y] = pt(135, h).split(' '); return `<text x="${x}" y="${y}">${hourName(h)}</text>`; }).join('')}</svg>`;
}

/* ---------- sessions ---------- */

function sessions([a, b], minutes) {
    const out = [];
    let from = a;
    for (let i = a + 1; i <= b; i++) {
        if (i < b && silence(i) <= minutes * 60) continue;
        out.push({ from, to: i, n: i - from, sec: DB.times[i - 1] - DB.times[from] + (lengthOf(i - 1) || GUESS) });
        from = i;
    }
    return out;
}

function sessionList() {
    const { r, main1 } = advData;
    const all = sessions(r, adv.gap).sort((x, y) => y[adv.by] - x[adv.by] || x.from - y.from), top = all.slice(0, 8);
    if (adv.open >= top.length) adv.open = 0;
    const max = top[0][adv.by], s = top[adv.open], idx = [...span(s.from, s.to)];
    const artists = mostOf(idx.map(main1)), colour = a => { const k = artists.findIndex(x => x[0] === a); return k < 6 ? LINES[k] : REST; };
    let run = 0, best = 0, who = '';
    idx.forEach((i, j) => { run = j && main1(i) === main1(i - 1) ? run + 1 : 1; if (run > best) { best = run; who = main1(i); } });
    const unique = new Set(idx.map(i => DB.refs[i])).size;
    const fig = (v, l) => `<div><dt>${l}</dt><dd>${v}</dd></div>`;
    return `<p class="quiet small note">${many(all.length, 'session')} in total. Here are the ${adv.by === 'n' ? 'biggest' : 'longest'}, tap one to open it.</p>
    <ol class="rows">${top.map((x, k) => `<li><button type="button" class="row sess" data-open="${k}" aria-pressed="${k === adv.open}"><span class="rank">${k + 1}</span>
        <span class="what"><span class="name">${when(x.from)}</span><span class="by">Mostly ${esc(mostOf([...span(x.from, x.to)].map(main1))[0][0])}</span><span class="bar"><i style="width:${(x[adv.by] / max * 100).toFixed(1)}%"></i></span></span>
        <span class="n">${many(x.n, 'track')}<small>${duration(x.sec)}</small></span></button></li>`).join('')}</ol>
    <div data-readout><h3>${when(s.from)}</h3>
        <dl class="figures">${fig(num(s.n), 'Tracks')}${fig(duration(s.sec), 'Length')}${fig(num(artists.length), 'Artists')}${fig(num(unique), 'Different tracks')}${fig(num(s.n - unique), 'Repeats')}${fig(percent(artists[0][1], s.n), `Was ${esc(artists[0][0])}`)}${fig(`${best} in a row`, esc(who))}</dl>
        <p class="readout" aria-live="polite">Each block is a track, coloured by artist.</p>
        <div class="ribbon">${idx.map(i => `<i style="flex:${i + 1 < s.to ? Math.max(20, DB.times[i + 1] - DB.times[i]) : GUESS};background:${colour(main1(i))}" data-say="${clock(playDate(i))}, ${esc(DB.tracks[DB.refs[i]].title)} by ${esc(main1(i))}"></i>`).join('')}</div>
        <div class="ends"><span>${clock(playDate(s.from))}</span><span>${clock(new Date((DB.times[s.from] + s.sec) * 1000))}</span></div>
        <ul class="key">${artists.slice(0, 6).map(([a, n], k) => `<li><i style="background:${LINES[k]}"></i>${artistLink(a)}<em>${num(n)}</em></li>`).join('')}${artists.length > 6 ? `<li><i style="background:${REST}"></i>Everyone else<em>${num(artists.slice(6).reduce((t, x) => t + x[1], 0))}</em></li>` : ''}</ul>
        ${table(['#', 'Time', 'Track', 'Artist', 'After'], idx.map((i, j) => [j + 1, clock(playDate(i)), trackLink(DB.tracks[DB.refs[i]]), esc(DB.tracks[DB.refs[i]].artists.join(', ')), j ? gapText(DB.times[i] - DB.times[i - 1]) : '']), 'tall')}</div>`;
}

/* ---------- look anything up ---------- */

function lookUp() {
    const { r } = advData, q = adv.find.trim().toLowerCase();
    if (!q) return '<p class="quiet">Finds every play with that word in the artist, track or album.</p>';
    const hit = DB.tracks.map(t => t.title.toLowerCase().includes(q) || t.artists.some(a => a.toLowerCase().includes(q)) || !!t.album && t.album.title.toLowerCase().includes(q));
    const found = [...span(...r)].filter(i => hit[DB.refs[i]]);
    if (!found.length) return '<p class="quiet">Nothing found.</p>';
    return facts([
        ['Plays', num(found.length), `${percent(found.length, r[1] - r[0], 1)} of this period`],
        ['Days', num(new Set(found.map(i => ymd(playDate(i)))).size)],
        ['First', longDate(playDate(found[0]))],
        ['Last', longDate(playDate(found[found.length - 1]))]
    ]) + '<br>' + rows('track', asRanks(mostOf(found.map(i => DB.tracks[DB.refs[i]].key))).slice(0, 5));
}

/* ---------- the page ---------- */

function advanced(p) {
    const r = range(p.from, p.to), n = r[1] - r[0];
    lineCharts = [];
    if (!n) return periodBar(p, 'advanced') + '<p class="quiet">Nothing played in this stretch.</p>';

    const idx = [...span(...r)];
    const whole = wholeAlbums(r);
    const people = DB.tracks.map(credited);
    const T = i => DB.tracks[DB.refs[i]];
    const main1 = i => people[DB.refs[i]][0] || 'Unknown';
    advData = { r, main1 };
    const dates = idx.map(i => playDate(i)), dayOf = dates.map(ymd);
    const at = i => i - r[0]; // position in dates and dayOf

    const now = tally(r), artists = ranked(now.artist), tracks = ranked(now.track), albums = ranked(now.album);
    const hours = Array(24).fill(0), week = Array(7).fill(0), grid = Array.from({ length: 7 }, () => Array(24).fill(0));
    dates.forEach(d => { hours[d.getHours()]++; week[weekday(d)]++; grid[weekday(d)][d.getHours()]++; });
    const peak = hours.indexOf(Math.max(...hours)), quiet = hours.indexOf(Math.min(...hours));

    const start = midnight(new Date(Math.max(p.from, midnight(playDate(0))))), end = new Date(Math.min(p.to, plusDays(midnight(new Date()), 1)));
    const allDays = [];
    for (let d = start; d < end; d = plusDays(d, 1)) allDays.push(d);
    const st = streaks(r), byDay = new Map(), dayPlace = new Map(allDays.map((d, i) => [ymd(d), i]));
    idx.forEach(i => { const k = dayOf[at(i)]; byDay.has(k) ? byDay.get(k).push(i) : byDay.set(k, [i]); });
    const busiest = [...st.days].reduce((a, b) => b[1] > a[1] ? b : a);

    // runs and gaps
    let same = 0, sameBest = 0, sameRef, binge = 0, bingeBest = 0, bingeWho = '', rest = 0, restAt = 0;
    idx.forEach((i, j) => {
        same = j && DB.refs[i] === DB.refs[i - 1] ? same + 1 : 1;
        if (same > sameBest) { sameBest = same; sameRef = DB.refs[i]; }
        binge = j && main1(i) === main1(i - 1) ? binge + 1 : 1;
        if (binge > bingeBest) { bingeBest = binge; bingeWho = main1(i); }
        if (j && silence(i) > rest) { rest = silence(i); restAt = i; }
    });
    const sits = sessions(r, 30), sit = sits.reduce((a, b) => b.n > a.n ? b : a);
    const collabs = idx.filter(i => T(i).artists.length > 1).length;
    const night = hours.slice(0, 5).reduce((a, b) => a + b), early = hours.slice(5, 9).reduce((a, b) => a + b);
    const weekend = week[0] + week[6];
    const timed = idx.filter(lengthOf), known = timed.reduce((a, i) => a + heard(i), 0);
    const seconds = listened(known, timed.length, n) || known + (n - timed.length) * GUESS;
    const once = list => list.filter(e => e.n === 1).length;
    const sumTop = (list, k) => list.slice(0, k).reduce((a, e) => a + e.n, 0);
    const leads = mostOf(idx.map(main1)); // one artist per play, so shares add up to 100%
    const leadTop = k => leads.slice(0, k).reduce((a, x) => a + x[1], 0);

    /* song lengths */
    const spent = tally(r), byLength = tracks.map(e => ({ key: e.key, n: songLength(trackInfo(e.key)) })).filter(e => e.n).sort((a, b) => b.n - a.n);
    const lengthRows = list => rows('track', list.map((e, k) => ({ ...e, rank: k + 1, show: minSec(e.n) })));
    const timeRows = kind => rows(kind, ranked(timesIn(spent, kind)).filter(e => e.n).slice(0, 10).map(e => ({ ...e, show: duration(e.n), also: plays(spent[kind].get(e.key)) })));
    const middle = byLength.length && byLength[byLength.length >> 1].n;

    /* first look */
    const tile = (v, l) => `<div><dt>${l}</dt><dd>${v}</dd></div>`;
    const summary = `<section id="a-facts"><h2>In numbers</h2><dl class="figures">
        ${tile(num(n), 'Plays')}${tile(num(artists.length), 'Artists')}${tile(num(tracks.length), 'Tracks')}${tile(num(albums.length), 'Albums')}
        ${p.type === 'day' ? '' : tile((n / allDays.length).toFixed(1), 'Plays a day') + tile(many(st.best, 'day'), 'Longest streak')}${tile(`~${duration(seconds)}`, 'Listening time')}${tile(num(sits.length), 'Sessions')}
        ${tile((n / sits.length).toFixed(1), 'Tracks a session')}${p.type === 'day' ? tile(hourName(peak), 'Peak hour') : tile(weekend / n > 2 / 7 ? 'Weekends' : 'Weekdays', 'Favourite part of the week')}</dl>
        <p class="quiet small">Time is worked out from song lengths, and songs with no known length count as an average one. A session ends after 30 minutes of quiet.</p></section>`;

    const funFacts = facts([
        ['Covers', many(allDays.length, 'day'), `${longDate(dates[0])} to ${longDate(dates[n - 1])}`],
        ['Busiest day', plays(busiest[1]), dayLink(busiest[0])],
        sameBest > 1 && ['Longest track repeat', `${sameBest} times`, trackLink(DB.tracks[sameRef])],
        ['Longest artist binge', `${bingeBest} in a row`, artistLink(bingeWho)],
        ['Biggest session', many(sit.n, 'track'), `from ${when(sit.from)}`],
        middle && ['Longest song', minSec(byLength[0].n), trackLink(trackInfo(byLength[0].key))],
        middle && ['Shortest song', minSec(byLength[byLength.length - 1].n), trackLink(trackInfo(byLength[byLength.length - 1].key))],
        middle && ['Typical song', minSec(middle), 'the median length'],
        ['Peak hour', hourName(peak), night > early ? 'More plays from 12 to 5am than 5 to 9am, so a night owl' : 'More plays from 5 to 9am than 12 to 5am, so an early bird'],
        ['Artists played only once', num(once(artists)), percent(once(artists), artists.length)],
        ['Collabs and features', percent(collabs, n), 'of plays'],
        ['Top artist', artistLink(artists[0].key), `${percent(artists[0].n, n, 1)} of everything`]
    ]);

    /* more facts */
    const daysOf = new Map(), perDay = new Map();
    idx.forEach(i => {
        const k = T(i).key, d = dayOf[at(i)];
        if (!daysOf.has(k)) daysOf.set(k, new Set());
        daysOf.get(k).add(d);
        const kd = d + k; perDay.set(kd, (perDay.get(kd) || 0) + 1);
    });
    const comfort = asRanks([...daysOf].map(([k, s]) => [k, s.size]));
    const obsession = [...perDay].reduce((a, b) => b[1] > a[1] ? b : a);
    const titles = [...new Set(tracks.map(e => trackInfo(e.key).title))].filter(Boolean);
    const longest = titles.reduce((a, b) => b.length > a.length ? b : a), shortest = titles.reduce((a, b) => b.length < a.length ? b : a);
    const catalogue = new Map();
    tracks.forEach(e => people[trackIndex.get(e.key)].forEach(a => catalogue.set(a, (catalogue.get(a) || 0) + 1)));
    const deepest = [...catalogue].reduce((a, b) => b[1] > a[1] ? b : a);
    const goTo = tracks.find(e => people[trackIndex.get(e.key)].includes(artists[0].key));
    const variety = [...byDay].map(([k, l]) => [k, new Set(l.flatMap(i => people[DB.refs[i]])).size]).reduce((a, b) => b[1] > a[1] ? b : a);
    const weekAgo = DB.times[r[1] - 1] - 7 * 86400, hot = mostOf(idx.filter(i => DB.times[i] > weekAgo).map(main1))[0];
    let late = null;
    idx.forEach(i => { const d = dates[at(i)], m = d.getHours() * 60 + d.getMinutes(); if (m < 300 && (!late || m > late.m)) late = { m, i }; });
    const crowd = tracks.map(e => trackInfo(e.key)).reduce((a, b) => b.artists.length > a.artists.length ? b : a);
    const noAlbum = idx.filter(i => !T(i).album).length;
    const moreFacts = facts([
        ['Obsession of the day', `${obsession[1]} times`, `${trackLink(trackInfo(obsession[0].slice(10)))} on ${dayLink(obsession[0].slice(0, 10))}`],
        n > 1 && ['Longest break', gapText(rest), `ended ${when(restAt)}`],
        ['Replay rate', percent(n - tracks.length, n), 'of plays were a track already heard'],
        ['Top comfort track', trackLink(trackInfo(comfort[0].key)), `on ${many(comfort[0].n, 'different day')}`],
        ['Longest title', esc(longest)],
        ['Shortest title', esc(shortest)],
        ['Top 5 artists', percent(leadTop(5), n), 'of all plays'],
        ['Deepest catalogue', artistLink(deepest[0]), many(deepest[1], 'different track')],
        goTo && [`Go-to ${esc(artists[0].key)} track`, trackLink(trackInfo(goTo.key)), plays(goTo.n)],
        ['Most varied day', many(variety[1], 'artist'), dayLink(variety[0])],
        ['Days without music', num(allDays.length - st.days.size), `of ${num(allDays.length)}`],
        ['Hottest right now', artistLink(hot[0]), `${plays(hot[1])} in the last 7 days${p.to < new Date() ? ' of this period' : ''}`],
        late && ['Latest night-owl play', clock(playDate(late.i)), trackLink(T(late.i))],
        crowd.artists.length > 1 && ['Most artists on one track', num(crowd.artists.length), trackLink(crowd)],
        ['One and done', percent(once(tracks), tracks.length), 'of tracks were played just once'],
        ['No album info', percent(noAlbum, n), 'of plays'],
        ['First play', trackLink(T(r[0])), when(r[0])],
        ['Latest play', trackLink(T(r[1] - 1)), when(r[1] - 1)]
    ]);

    /* patterns */
    const credits = artists.reduce((a, e) => a + e.n, 0), entropy = -artists.reduce((a, e) => a + e.n / credits * Math.log(e.n / credits), 0);
    let faithful = ['', 0];
    const artistDays = new Map(), artistDay = new Map();
    idx.forEach(i => people[DB.refs[i]].forEach(a => {
        const d = dayPlace.get(dayOf[at(i)]);
        if (!artistDays.has(a)) artistDays.set(a, new Set());
        artistDays.get(a).add(d);
        const k = dayOf[at(i)] + a; artistDay.set(k, (artistDay.get(k) || 0) + 1);
    }));
    artistDays.forEach((s, a) => { let run = 0, prev = -9; s.forEach(d => { run = d === prev + 1 ? run + 1 : 1; prev = d; if (run > faithful[1]) faithful = [a, run]; }); });
    const bigDay = [...artistDay].reduce((a, b) => b[1] > a[1] ? b : a);

    const sunday = plusDays(start, -weekday(start)), weeks = [];
    for (let d = sunday; d < end; d = plusDays(d, 7)) weeks.push({ d, n: 0, fresh: 0, who: [] });
    const weekOf = d => weeks[Math.round((midnight(d) - sunday) / DAY / 7 - .45)] || weeks[weeks.length - 1];
    idx.forEach(i => { const w = weekOf(dates[at(i)]); w.n++; w.who.push(main1(i)); });
    let newcomers = 0;
    firstPlays().forEach(i => { if (i >= r[0] && i < r[1]) { newcomers++; weekOf(playDate(i)).fresh++; } });
    const bestWeek = weeks.reduce((a, b) => b.n > a.n ? b : a);
    const patterns = facts([
        ['Variety score', `${artists.length > 1 ? (entropy / Math.log(artists.length) * 100).toFixed(0) : 0} / 100`, `as spread out as ${many(Math.round(Math.exp(entropy)), 'equally loved artist')}`],
        ['Longest artist streak', `${many(faithful[1], 'day')} in a row`, artistLink(faithful[0])],
        ['Biggest artist day', plays(bigDay[1]), `${artistLink(bigDay[0].slice(10))} on ${dayLink(bigDay[0].slice(0, 10))}`],
        ['Best week', plays(bestWeek.n), `from ${longDate(bestWeek.d)}`],
        ['On days with music', (n / st.days.size).toFixed(1), 'plays on average']
    ]);

    const badges = [
        [night / n > .12, 'Night Owl', 'heavy 12 to 5am listening'],
        [early / n > .2, 'Early Bird', 'lots of 5 to 9am plays'],
        [bingeBest >= 5, 'Binge Listener', `${bingeBest} in a row by one artist`],
        [artists.length / n > .35, 'Explorer', 'always finding new artists'],
        [leadTop(5) / n > .5, 'Loyalist', 'the top 5 artists dominate'],
        [1 - tracks.length / n > .4, 'Repeat Offender', 'loves a replay'],
        [weekend / n > .4, 'Weekend Warrior', 'weekends are for music'],
        [sit.n >= 30, 'Marathoner', `one ${sit.n}-track session`],
        [collabs / n > .3, 'Collab Lover', 'features everywhere'],
        [st.days.size / allDays.length > .85, 'Consistent', 'music almost every day']
    ].filter(b => b[0]);
    if (!badges.length) badges.push([1, 'Music Lover', 'just vibing']);

    /* time */
    const PARTS = [['Morning', '5am to 12pm', 5, 12], ['Afternoon', '12 to 5pm', 12, 17], ['Evening', '5 to 10pm', 17, 22], ['Night', '10pm to 5am']];
    const partOf = h => { const k = PARTS.findIndex(x => h >= x[2] && h < x[3]); return k < 0 ? 3 : k; };
    const inPart = PARTS.map(() => []);
    idx.forEach(i => inPart[partOf(dates[at(i)].getHours())].push(main1(i)));
    const dayTops = DAYS.map((name, w) => [name, mostOf(idx.filter(i => weekday(dates[at(i)]) === w).map(main1))[0]]).filter(x => x[1]);
    const monthly = new Map();
    for (const d of allDays) monthly.set(ymd(d).slice(0, 7), 0);
    dayOf.forEach(k => monthly.set(k.slice(0, 7), monthly.get(k.slice(0, 7)) + 1));
    const monthCols = [...monthly].map(([k, v]) => { const d = fromYmd(k + '-01'); return { n: v, full: `in ${MONTHS[d.getMonth()]} ${d.getFullYear()}`, tick: monthly.size > 14 ? (d.getMonth() ? '' : d.getFullYear()) : MONTHS[d.getMonth()].slice(0, 3), href: `#/advanced?p=month&d=${k}-01`, go: 'Open month' }; });
    const every = Math.ceil(weeks.length / 6);
    const freshCols = weeks.map((w, i) => ({ n: w.fresh, say: many(w.fresh, 'new artist'), full: `in the week from ${longDate(w.d)}`, tick: i % every ? '' : shortDate(w.d) }));
    const level = Math.max(...grid.flat());
    const topWeekday = week.indexOf(Math.max(...week)), topMonth = monthCols.reduce((a, b) => b.n > a.n ? b : a);

    let sum = 0;
    const running = allDays.map(d => sum += st.days.get(ymd(d)) || 0);
    const racers = artists.slice(0, 5).map(e => {
        const vals = Array(allDays.length).fill(0);
        idx.forEach(i => { if (people[DB.refs[i]].includes(e.key)) vals[dayPlace.get(dayOf[at(i)])]++; });
        for (let i = 1; i < vals.length; i++) vals[i] += vals[i - 1];
        return { name: e.key, vals };
    });
    const onDay = i => `${DAYS[weekday(allDays[i])]} ${longDate(allDays[i])}`;

    const marks = [1, 100, 250, 500, 1000, 1500, 2000, 2500, 3000, 5000, 7500];
    for (let m = 10000; m <= n; m += 5000) marks.push(m);
    const milestones = `<ol class="rows box">${marks.filter(m => m <= n).reverse().map(m => { const i = r[0] + m - 1, t = T(i); return `<li><a class="row" href="${link('track', t.key)}">${art('track', t.key)}<span class="what"><span class="name">${m === 1 ? 'The first play' : `Play ${num(m)}`}</span><span class="by">${esc(t.title)}, ${esc(t.artists.join(', '))}</span></span><time>${longDate(playDate(i))}</time></a></li>`; }).join('')}</ol>`;
    const kings = `<ol class="rows box">${weeks.filter(w => w.n).reverse().map(w => { const [a, c] = mostOf(w.who)[0]; return `<li><a class="row" href="${link('artist', a)}">${art('artist', a)}<span class="what"><span class="name">${esc(a)}</span><span class="by">${plays(c)}</span></span><time>${longDate(w.d)}</time></a></li>`; }).join('')}</ol>`;

    /* music */
    const guests = asRanks(mostOf(idx.flatMap(i => people[DB.refs[i]].slice(1)))), depth = new Map();
    tracks.forEach(e => { const t = trackInfo(e.key); if (t.album) depth.set(t.album.key, (depth.get(t.album.key) || 0) + 1); });

    const skip = new Set('the and for with feat from you your not are was but all out one this that have'.split(' '));
    const wordSongs = new Map();
    titles.forEach(t => new Set(t.toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').split(/[^\p{L}\p{N}']+/u).filter(w => w.length > 2 && !skip.has(w)))
        .forEach(w => wordSongs.has(w) ? wordSongs.get(w).push(t) : wordSongs.set(w, [t])));
    const words = [...wordSongs].sort((a, b) => b[1].length - a[1].length).slice(0, 50), wordMax = words.length ? words[0][1].length : 1;
    words.sort((a, b) => a[0] < b[0] ? -1 : 1);
    const cloud = `<p class="readout" aria-live="polite">Bigger words are in more titles. Pick one to see its songs.</p><div class="cloud">${words.map(([w, s]) => {
        const size = s.length / wordMax;
        return `<button type="button" class="l-${Math.min(4, Math.ceil(size * 4))}" style="font-size:${(.85 + size ** .6 * 1.9).toFixed(2)}rem" data-say="${esc(`${w}: ${s.slice(0, 6).join(', ')}${s.length > 6 ? ` and ${s.length - 6} more` : ''}`)}">${esc(w)}</button>`;
    }).join(' ')}</div>`;

    const letters = LETTERS.map(l => ({ n: 0, tick: l, full: l === '#' ? 'by artists starting with a number or symbol' : `by artists starting with ${l}` }));
    idx.forEach(i => { const c = main1(i).replace(/^the\s+/i, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').charAt(0).toUpperCase(); letters[c >= 'A' && c <= 'Z' ? c.charCodeAt(0) - 65 : 26].n++; });
    const topLetter = letters.reduce((a, b) => b.n > a.n ? b : a), missing = letters.filter(l => !l.n && l.tick !== '#').map(l => l.tick);

    const script = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\p{Script=Cyrillic}|\p{Script=Arabic}|\p{Script=Greek}|\p{Script=Hebrew}|\p{Script=Thai}/u;
    const style = [
        ['Has brackets', t => /[([]/.test(t)], ['Remix, live or remaster', t => /remix|live|remaster|acoustic|version|edit\b/i.test(t)],
        ['Features (feat. or ft.)', t => /\b(feat|ft)\b\.?/i.test(t)], ['Not in the Latin alphabet', t => script.test(t)],
        ['Contains a number', t => /\d/.test(t)], ['Question or exclamation mark', t => /[?!]/.test(t)],
        ['ALL CAPS', t => t === t.toUpperCase() && /[A-Z]/.test(t)], ['all lowercase', t => t === t.toLowerCase() && /[a-z]/.test(t)]
    ].map(([l, f]) => { const c = titles.filter(f).length; return [l, c, `${num(c)} (${percent(c, titles.length)})`]; }).filter(x => x[1]).sort((a, b) => b[1] - a[1]);
    const wordCount = titles.map(t => t.trim().split(/\s+/).length);

    const follow = pick => mostOf(idx.slice(1).map(i => pick(i - 1) !== pick(i) ? pick(i - 1) + SEP + SEP + pick(i) : null)).filter(x => x[1] > 1);
    const nextArtist = follow(main1).map(([k, v]) => [k.split(SEP + SEP).join(' → '), v]);
    const nextTrack = follow(i => String(DB.refs[i])).map(([k, v]) => [k.split(SEP + SEP).map(x => DB.tracks[x].title).join(' → '), v]);
    const orNone = (list, k) => list.length ? plainBars(list, k) : '<p class="quiet">Nothing has repeated yet.</p>';

    /* habits of a listener */
    const sortedDays = [...st.days.values()].sort((a, b) => b - a), fifth = sortedDays.slice(0, Math.ceil(sortedDays.length * .2)).reduce((a, b) => a + b, 0);
    const poor = leads.map(x => x[1]).reverse(), gini = 2 * poor.reduce((a, v, i) => a + (i + 1) * v, 0) / (poor.length * n) - (poor.length + 1) / poor.length;
    const lastSeen = new Map(), gaps = [];
    let quick = null, slow = null;
    idx.forEach(i => {
        const ref = DB.refs[i];
        if (lastSeen.has(ref)) { const g = DB.times[i] - lastSeen.get(ref); gaps.push(g); if (!quick || g < quick[0]) quick = [g, ref]; if (!slow || g > slow[0]) slow = [g, ref]; }
        lastSeen.set(ref, DB.times[i]);
    });
    gaps.sort((a, b) => a - b);
    const skips = new Map();
    let skipped = 0;
    idx.slice(0, -1).forEach(i => { const o = skips.get(main1(i)) || [0, 0]; o[0]++; if (DB.times[i + 1] - DB.times[i] < 60) { o[1]++; skipped++; } skips.set(main1(i), o); });
    const skipRate = [...skips].filter(([, o]) => o[0] >= 10 && o[1]).map(([a, o]) => [a, o[1] / o[0], `${percent(o[1], o[0])} (${o[1]} of ${o[0]})`]).sort((a, b) => b[1] - a[1]);
    const mixed = [...byDay].filter(([, l]) => l.length >= 10).map(([k, l]) => ({ k, a: new Set(l.map(main1)).size, n: l.length })).sort((x, y) => y.a / y.n - x.a / x.n);

    /* shares */
    const from = mostOf(idx.map(i => sourceName(i) || null));
    const group = (list, defs) => defs.map(([l, lo, hi]) => [l, list.filter(e => e.n >= lo && e.n <= hi).length]);
    const albumName = albums.map(e => [nameOf('album', e.key), e.n]);

    /* tables */
    const spots = new Map(), artistSpots = new Map(), albumSpots = new Map(), push = (m, k, i) => m.has(k) ? m.get(k).push(i) : m.set(k, [i]);
    idx.forEach(i => { push(spots, T(i).key, i); people[DB.refs[i]].forEach(a => push(artistSpots, a, i)); if (T(i).album) push(albumSpots, T(i).album.key, i); });
    const dayCount = l => new Set(l.map(i => dayOf[at(i)])).size, peakOf = l => hourName(mostOf(l.map(i => dates[at(i)].getHours()))[0][0]);
    const firstLast = l => [longDate(playDate(l[0])), longDate(playDate(l[l.length - 1]))];

    return `${periodBar(p, 'advanced')}
    <nav class="jump" aria-label="On this page">${[['facts', 'Facts'], ['time', 'Time'], ['music', 'Music'], ['shares', 'Shares'], ['sessions', 'Sessions'], ['tables', 'Tables']].map(([k, l]) => `<button type="button" class="button" data-jump="a-${k}">${l}</button>`).join('')}</nav>
    ${summary}
    ${p.type === 'all' ? onThisDay() : ''}
    <section><h2>Look anything up</h2><input type="search" id="lookup" placeholder="Artist, track or album" aria-label="Look up an artist, track or album" value="${esc(adv.find)}" autocomplete="off"><div id="found">${lookUp()}</div></section>
    <div class="two"><div>${box('Fun facts', funFacts)}${box('Patterns', patterns)}${box('Badges', `<ul class="badges">${badges.map(b => `<li><b>${b[1]}</b>${b[2]}</li>`).join('')}</ul>`)}</div><div>${box('More fun facts', moreFacts)}</div></div>

    <section id="a-time" data-readout><h2>24-hour listening clock</h2><p class="readout" aria-live="polite">Peak hour is ${hourName(peak)} (${plays(hours[peak])}). The quietest is ${hourName(quiet)}.</p>
        <div class="clock-row">${listeningClock(hours)}<div><h3>Top 5 hours</h3>${plainBars(hours.map((v, h) => [`${hourName(h)} to ${hourName((h + 1) % 24)}`, v]).sort((a, b) => b[1] - a[1]), 5)}</div></div></section>
    <div class="two">
        ${p.type === 'day' ? '' : box('By weekday', columns(week.map((v, w) => ({ n: v, full: `on ${DAYS[w]}s`, tick: DAYS[w].slice(0, 3) })), `Most were on ${DAYS[topWeekday]}s (${num(week[topWeekday])}).`))}
        ${p.type === 'day' ? '' : box('By month', columns(monthCols, `Most were ${topMonth.full} (${num(topMonth.n)}).`))}
        ${box('Time of day', donut(PARTS.map((x, k) => [`${x[0]}, ${x[1]}`, inPart[k].length])))}
        ${box('Who owns each part of the day', facts(PARTS.map((x, k) => { const t = mostOf(inPart[k])[0]; return t && [`${x[0]}`, artistLink(t[0]), `${num(t[1])} of ${plays(inPart[k].length)} (${percent(t[1], inPart[k].length)})`]; })))}
    </div>
    <section data-readout><h2>Hour by weekday</h2><p class="readout" aria-live="polite">Stronger colour means more plays. The top square has ${num(level)}.</p>${heatmap(grid)}</section>
    ${calendar(p)}
    <div class="two">
        ${box('Top artist by weekday', facts(dayTops.map(([d, t]) => [d, artistLink(t[0]), plays(t[1])])))}
        ${box('New artists each week', columns(freshCols, `${many(newcomers, 'artist')} played for the first time ever.`))}
        ${box('Artist of the week', kings)}
        ${box('Milestones', milestones)}
    </div>
    ${allDays.length > 1 ? box('Plays adding up', lineChart([{ name: 'Plays', vals: running }], allDays, `${plays(n)} by ${longDate(allDays[allDays.length - 1])}.`, i => `<b>${plays(running[i])}</b> by ${onDay(i)}, ${num(running[i] - (i ? running[i - 1] : 0))} of them that day`))
        + box('Race to number one', lineChart(racers, allDays, 'Running totals for the top 5 artists.', i => `Totals on ${onDay(i)}`)) : ''}

    <div class="two" id="a-music">
        ${box('Top artists', rows('artist', artists.slice(0, 10)))}
        ${box('Top tracks', rows('track', tracks.slice(0, 10)))}
        ${box('Top albums', rows('album', albums.slice(0, 10)))}
        ${box('Albums explored deepest', rows('album', ranked(depth).slice(0, 10)), 'By number of different tracks played.')}
        ${whole.length ? box('Albums played right through', rows('album', whole.slice(0, 10)), 'Every song in order, with nothing else in between.') : ''}
        ${box('Comfort tracks', rows('track', comfort.slice(0, 10)), 'By number of different days played.')}
        ${box('Top featured guests', rows('artist', guests.slice(0, 10)), 'Plays where they were not the main artist.')}
        ${byLength.length ? `${box('Longest songs', lengthRows(byLength.slice(0, 5)))}
        ${box('Shortest songs', lengthRows(byLength.slice(-5).reverse()))}
        ${box('Most time on artists', timeRows('artist'))}
        ${box('Most time on tracks', timeRows('track'))}
        ${box('Most time on albums', timeRows('album'))}` : ''}
        ${box('Artists that follow each other', orNone(nextArtist, 6))}
        ${box('Tracks that follow each other', orNone(nextTrack, 6))}
        ${box('How titles are written', plainBars(style, 8), `${many(titles.length, 'different title')}, averaging ${(wordCount.reduce((a, b) => a + b, 0) / titles.length).toFixed(1)} words. ${num(wordCount.filter(c => c === 1).length)} are a single word.`)}
        ${box('Alphabet', columns(letters, `Most plays start with ${topLetter.tick} (${num(topLetter.n)}). ${missing.length ? `None for ${missing.join(', ')}.` : 'Every letter has at least one.'}`), 'By first letter of the artist, ignoring "The".')}
    </div>
    <section data-readout><h2>Words in titles</h2>${cloud}</section>

    <div class="two" id="a-shares">
        ${box('Plays by artist', donut(topAndRest(leads, 6)))}
        ${albumName.length ? box('Plays by album', donut(topAndRest(albumName, 6))) : ''}
        ${box('How often tracks get replayed', donut(group(tracks, [['Once', 1, 1], ['Twice', 2, 2], ['3 to 5 times', 3, 5], ['6 to 10 times', 6, 10], ['11 or more', 11, Infinity]])), 'Counting each track once.')}
        ${box('Artist loyalty', donut(group(artists, [['1 play', 1, 1], ['2 to 5 plays', 2, 5], ['6 to 20 plays', 6, 20], ['21 or more', 21, Infinity]])), 'Counting each artist once.')}
        ${box('New or repeat', donut([['First-time plays', tracks.length], ['Repeat plays', n - tracks.length]]))}
        ${box('Weekdays or weekends', donut([['Weekdays', n - weekend], ['Weekends', weekend]]))}
        ${box('Solo or collab', donut([['Solo tracks', n - collabs], ['Collabs and features', collabs]]))}
        ${box('Album info', donut([['Has an album', n - noAlbum], ['No album', noAlbum]]))}
        ${from.length ? box('Where plays come from', donut(topAndRest(from, 5))) : ''}
        ${box('How concentrated it is', facts([['Busiest 20% of days', percent(fifth, n), 'of all plays'], ['Top 10 artists', percent(leadTop(10), n), 'of plays'], ['Top 10 tracks', percent(sumTop(tracks, 10), n), 'of plays'], ['Artist inequality (Gini)', Math.max(0, gini).toFixed(2), '0 is every artist equal, 1 is one artist getting everything']]))}
    </div>

    <section id="a-sessions"><h2>Session explorer</h2>
        <div class="controls"><label>A break of <b id="gapnow">${adv.gap}</b> minutes ends a session<input type="range" id="gap" min="5" max="180" step="5" value="${adv.gap}"></label>
        <select id="sessby" aria-label="Sort sessions by"><option value="n" ${adv.by === 'n' ? 'selected' : ''}>Most tracks</option><option value="sec" ${adv.by === 'sec' ? 'selected' : ''}>Longest time</option></select></div>
        <div id="sessions">${sessionList()}</div></section>
    <div class="two">
        ${box('Replay lag', gaps.length ? facts([['Fastest replay', gapText(quick[0]), trackLink(DB.tracks[quick[1]])], ['Typical wait before a replay', gapText(gaps[gaps.length >> 1]), 'the median'], ['Longest comeback', gapText(slow[0]), trackLink(DB.tracks[slow[1]])]]) : '<p class="quiet">No track was played twice.</p>')}
        ${box('Adventurous and repetitive days', mixed.length > 1 ? facts([['Most adventurous', dayLink(mixed[0].k), `${many(mixed[0].a, 'artist')} in ${plays(mixed[0].n)}`], ['Most repetitive', dayLink(mixed[mixed.length - 1].k), `${many(mixed[mixed.length - 1].a, 'artist')} in ${plays(mixed[mixed.length - 1].n)}`]]) : '<p class="quiet">Not enough busy days yet.</p>', 'Days with at least 10 plays.')}
    </div>
    ${box('Skip radar', skipRate.length ? plainBars(skipRate, 5) : '<p class="quiet">No artist stands out.</p>', `${percent(skipped, Math.max(1, n - 1))} of plays were followed by another within 60 seconds, so probably skipped. These artists have the highest rate, out of those with at least 10 plays.`)}

    <div id="a-tables">${box('Artist breakdown', table(['Artist', 'Plays', 'Share', 'Tracks', 'Days', 'Top track', 'Peak hour', 'First', 'Last'], artists.slice(0, 15).map(e => {
        const l = artistSpots.get(e.key), t = mostOf(l.map(i => DB.refs[i]));
        return [artistLink(e.key), e.n, percent(e.n, n, 1), t.length, dayCount(l), `${trackLink(DB.tracks[t[0][0]])} (${t[0][1]})`, peakOf(l), ...firstLast(l)];
    })))}</div>
    ${box('Track breakdown', table(['Track', 'Artist', 'Plays', 'Days', 'Peak hour', 'First', 'Last', 'Album'], tracks.slice(0, 15).map(e => {
        const l = spots.get(e.key), t = trackInfo(e.key);
        return [trackLink(t), esc(t.artists.join(', ')), e.n, dayCount(l), peakOf(l), ...firstLast(l), t.album ? `<a href="${link('album', t.album.key)}">${esc(t.album.title)}</a>` : 'None'];
    })))}
    ${albums.length ? box('Album breakdown', table(['Album', 'Artist', 'Plays', 'Different tracks', 'Days'], albums.slice(0, 10).map(e => [`<a href="${link('album', e.key)}">${esc(nameOf('album', e.key))}</a>`, esc(byline('album', e.key)), e.n, depth.get(e.key), dayCount(albumSpots.get(e.key))]))) : ''}
    ${box('Day-by-day log', table(['Date', 'Day', 'Plays', 'Artists', 'Top artist', 'From', 'To', 'Peak hour'], [...byDay].reverse().map(([k, l]) => {
        const t = mostOf(l.map(main1))[0];
        return [dayLink(k), DAYS[weekday(fromYmd(k))].slice(0, 3), l.length, new Set(l.flatMap(i => people[DB.refs[i]])).size, `${artistLink(t[0])} (${t[1]})`, clock(playDate(l[0])), clock(playDate(l[l.length - 1])), peakOf(l)];
    }), 'tall'))}`;
}

/* ---------- controls ---------- */

function advancedEvents(main) {
    main.addEventListener('input', e => {
        if (e.target.id === 'lookup') { adv.find = e.target.value; $('#found').innerHTML = lookUp(); }
        if (e.target.id === 'gap') { adv.gap = +e.target.value; adv.open = 0; $('#gapnow').textContent = adv.gap; $('#sessions').innerHTML = sessionList(); }
    });
    main.addEventListener('change', e => {
        if (e.target.id === 'sessby') { adv.by = e.target.value; adv.open = 0; $('#sessions').innerHTML = sessionList(); }
    });
    main.addEventListener('click', e => {
        const jump = e.target.closest('[data-jump]'), open = e.target.closest('[data-open]');
        if (jump) document.getElementById(jump.dataset.jump).scrollIntoView();
        if (open) {
            adv.open = +open.dataset.open;
            $('#sessions').innerHTML = sessionList();
            $(`[data-open="${adv.open}"]`).focus({ preventScroll: true });
        }
    });
    const drag = e => {
        const area = e.target.closest('.lines');
        if (!area) return;
        const fig = area.closest('.trend'), b = area.getBoundingClientRect(), last = lineCharts[fig.dataset.line].days.length - 1;
        readLine(fig, Math.round(Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)) * last));
    };
    main.addEventListener('pointermove', drag);
    main.addEventListener('pointerdown', drag);
    main.addEventListener('keydown', e => {
        const fig = e.target.closest('.trend');
        if (!fig || e.target !== fig) return;
        const last = lineCharts[fig.dataset.line].days.length - 1, at = fig.dataset.at;
        if (e.key === 'ArrowRight') readLine(fig, at ? Math.min(last, +at + 1) : 0);
        else if (e.key === 'ArrowLeft') readLine(fig, at ? Math.max(0, +at - 1) : last);
        else if (e.key === 'Escape') readLine(fig, -1);
        else return;
        e.preventDefault();
    });
}
