#!/usr/bin/env python3
"""Fills listening/lengths.json with the length in seconds of every track in Maloja,
listening/covers.json with Deezer's cover for the ones Maloja has no album for,
and listening/albums.json with the full track list of every album.

Asks Deezer first, then MusicBrainz. Neither needs a key. A track nobody knows is kept
as 0 so it isn't asked for every day; run with --retry to try those again.
"""
import json
import re
import sys
import time
import threading
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from difflib import SequenceMatcher
from pathlib import Path

MALOJA = 'https://maljoa.xm9g.net/apis/mlj_1'
OUT = Path(__file__).resolve().parents[2] / 'listening' / 'lengths.json'
COVERS = OUT.with_name('covers.json')
ALBUMS = OUT.with_name('albums.json')
SEP = '\x1f'
WAIT = {'api.deezer.com': .12, 'musicbrainz.org': 1.1}  # their limits: 50 in 5 seconds, 1 a second
# wording that doesn't change which recording it is
SAME = r'\b(remaster(ed)?|\d{4} (digital )?remaster|album version|original mix|explicit|mono|stereo|feat|ft|featuring|with)\b'
turn = {}
lock = threading.Lock()


class Busy(Exception):
    pass


def get(url):
    host = urllib.parse.urlsplit(url).netloc
    for attempt in range(4):
        with lock:  # each request takes the next free slot for that site
            turn[host] = max(time.time(), turn.get(host, 0) + WAIT.get(host, 0))
            pause = turn[host] - time.time()
        time.sleep(max(0, pause))
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'song-lengths/1.0', 'Accept': 'application/json'})
            with urllib.request.urlopen(req, timeout=60) as res:
                data = json.load(res)
            if 'error' not in data:
                return data
            if data['error'].get('code') != 4:  # 4 is Deezer's "too many requests"
                return None
        except urllib.error.HTTPError as err:
            if err.code not in (429, 500, 502, 503, 504):
                raise
        except (OSError, ValueError):
            pass  # dropped connection, timeout or half an answer
        time.sleep(3 * (attempt + 1))
    raise Busy(host)


def plain(text):
    text = unicodedata.normalize('NFKD', text.casefold().replace('&', ' and ').replace('$', 's'))
    text = ''.join(c for c in text if not unicodedata.combining(c))
    return ' '.join(re.sub(r"[^\w\s]", ' ', re.sub(r"['’]", '', text)).split())


def bare(title):
    """The title without credits and remaster notes. Remix, live and so on stay in."""
    title = re.sub(r'[(\[][^)\]]*[)\]]', lambda m: ' ' if re.search(SAME, m[0], re.I) else m[0], title)
    title = re.sub(r'\s-\s[^-]*$', lambda m: ' ' if re.search(SAME, m[0], re.I) else m[0], title)
    return plain(re.sub(r'\s(feat\.|ft\.|featuring)\s.*$', '', title, flags=re.I))


def same_artist(ours, theirs):
    theirs = f' {plain(theirs)} '
    return any(plain(a) and (f' {plain(a)} ' in theirs or theirs.strip() and theirs in f' {plain(a)} ') for a in ours)


def same_title(ours, theirs):
    a, b = bare(ours).replace(' ', ''), bare(theirs).replace(' ', '')
    # forgive a typo, but Part 1 is not Part 2
    return a == b or re.findall(r'\d+', a) == re.findall(r'\d+', b) and min(len(a), len(b)) > 7 and SequenceMatcher(None, a, b).ratio() > .93


def best(track, found):
    """found: (title, artist, album, seconds, cover). Only a title and artist that match will do."""
    fits = [f for f in found if f[3] and same_title(track['title'], f[0]) and same_artist(track['artists'], f[1])]
    album = bare((track.get('album') or {}).get('albumtitle') or '')
    fits.sort(key=lambda f: (bare(f[0]) != bare(track['title']), bare(f[2]) != album, plain(f[0]) != plain(track['title'])))
    return fits[0] if fits else None


def deezer(track):
    title, artist = bare(track['title']), track['artists'][0]
    for query in (f'artist:"{artist}" track:"{track["title"]}"', f'{artist} {title}'):
        data = get('https://api.deezer.com/search?limit=25&q=' + urllib.parse.quote(query)) or {}
        fit = best(track, [
            (d['title'], d['artist']['name'], d['album']['title'], d['duration'], d['album'].get('md5_image') or '')
            for d in data.get('data', [])
        ])
        if fit:
            return fit
    return None


def musicbrainz(track):
    quoted = lambda s: '"' + s.replace('\\', ' ').replace('"', ' ') + '"'
    query = f'recording:{quoted(track["title"])} AND artist:{quoted(track["artists"][0])}'
    data = get('https://musicbrainz.org/ws/2/recording?fmt=json&limit=25&query=' + urllib.parse.quote(query)) or {}
    fit = best(track, [(
        d['title'] + (f' ({d["disambiguation"]})' if re.search(r'\b(live|remix|demo)\b', d.get('disambiguation', ''), re.I) else ''),
        ' '.join(c['name'] for c in d.get('artist-credit', [])),
        (d.get('releases') or [{}])[0].get('title', ''),
        (d.get('length') or 0) / 1000,
    ) for d in data.get('recordings', [])])
    return round(fit[3]) if fit else 0


def load(path):
    return json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}


def save(values, path=OUT):
    path.write_text('{\n' + ',\n'.join(f'{json.dumps(k, ensure_ascii=False)}: {json.dumps(v, ensure_ascii=False, separators=(",", ":"))}' for k, v in sorted(values.items())) + '\n}\n', encoding='utf-8')


def find_covers(tracks):
    covers = load(COVERS)
    todo = [k for k, t in tracks.items() if not t.get('album') and (k not in covers or ('--retry' in sys.argv and not covers[k]))]
    with ThreadPoolExecutor(6) as pool:
        for key, fit in zip(todo, pool.map(lambda k: deezer(tracks[k]), todo)):
            covers[key] = fit[4] if fit else ''
    if todo:
        save(covers, COVERS)
    print(f'{len(todo)} covers to look up, {sum(map(bool, covers.values()))} of {len(covers)} found', flush=True)


def js_sorted(names):
    """In the order JavaScript sorts, which is by UTF-16, to make the same keys as the page."""
    return sorted(names, key=lambda n: n.encode('utf-16-be'))


def short(title):
    """An album title without (Deluxe Edition), [2005 Remaster] and so on, for when nothing fits better."""
    return plain(re.sub(r'\s-\s(single|ep)$', '', re.sub(r'[(\[][^)\]]*[)\]]', ' ', title), flags=re.I))


EXTRAS = r'\b(demo|live|remix|mix|mono|stereo|version|instrumental|session|alternate|outtake|rough|take|acoustic|edit|rehearsal)s?\b'


def is_extra(title):
    return bool(re.search(r'(\(|\[|\s-\s).*' + EXTRAS, title, re.I))


def songs(tracks):
    """[title, seconds] for each, with a 1 after bonus songs: demos, remixes and repeats after the album itself."""
    out, before, end = [], set(), 0
    for disc in sorted({t.get('disk_number', 1) for t in tracks}):
        these = [t for t in tracks if t.get('disk_number', 1) == disc]
        extra = [t for t in these if short(t['title']) in before or is_extra(t['title'])]
        if end == len(out) and not (before and len(extra) * 2 >= len(these)):
            end += len(these)
        out += [[t['title'], t['duration']] for t in these]
        before |= {short(t['title']) for t in these}
    return mark_bonus(out, end)


def mark_bonus(out, end):
    """Everything from end on is bonus, and so are other versions of earlier songs just before it."""
    whole = end
    while end > 1 and is_extra(out[end - 1][0]) and short(out[end - 1][0]) in {short(o[0]) for o in out[:end - 1]}:
        end -= 1
    if end < 8:  # a remix EP, not an album with extras
        end = whole
    return [o[:2] if i < end else [*o[:2], 1] for i, o in enumerate(out)]


def track_list(album):
    """The songs in order, from the edition that has the most of what was played."""
    artists = album['artists']
    # "The Cure: Greatest Hits" is just Greatest Hits on Deezer
    title = re.sub(rf'^{re.escape(artists[0])}\s*[:-]\s+', '', album['title'], flags=re.I)
    searches = dict.fromkeys(f'{artists[0]} {t}' for t in (title, short(title)))
    found = {}
    for query in searches:
        for d in (get('https://api.deezer.com/search/album?limit=50&q=' + urllib.parse.quote(query)) or {}).get('data', []):
            if same_artist(artists, d['artist']['name']) and short(d['title']) == short(title):
                found[d['id']] = d
    exact = [d for d in found.values() if bare(d['title']) == bare(title)]
    options = []
    for d in sorted(exact or found.values(), key=lambda d: d['nb_tracks'])[:6]:
        tracks = (get(f'https://api.deezer.com/album/{d["id"]}/tracks?limit=500') or {}).get('data', [])
        if tracks:
            has = sum(any(same_title(p, t['title']) for t in tracks) for p in album['played'])
            options.append((-has, len(tracks), songs(tracks)))
    return min(options, key=lambda o: o[:2])[2] if options else []


def find_albums(tracks):
    lists, albums = load(ALBUMS), {}
    for t in tracks.values():
        a = t.get('album')
        if a and a.get('albumtitle'):
            artists = a.get('artists') or []
            key = SEP.join([a['albumtitle'], *js_sorted(artists)])
            album = albums.setdefault(key, {'title': a['albumtitle'], 'artists': artists or t['artists'], 'played': []})
            album['played'].append(t['title'])
    todo = [k for k in albums if k not in lists or ('--retry' in sys.argv and not lists[k])]
    try:
        with ThreadPoolExecutor(6) as pool:
            for key, found in zip(todo, pool.map(lambda k: track_list(albums[k]), todo)):
                lists[key] = found
    finally:
        if todo:
            save(lists, ALBUMS)
    print(f'{len(todo)} albums to look up, {sum(map(bool, lists.values()))} of {len(lists)} found', flush=True)


def main():
    lengths = load(OUT)
    tracks = {}
    for play in get(f'{MALOJA}/scrobbles?max=1000000')['list']:
        t = play['track']
        if t['artists']:
            tracks[SEP.join([t['title'], *js_sorted(t['artists'])])] = t
    find_covers(tracks)
    find_albums(tracks)
    todo = [k for k in tracks if k not in lengths or ('--retry' in sys.argv and not lengths[k])]
    print(f'{len(tracks)} tracks, {len(todo)} to look up', flush=True)
    unknown = []

    def length(key):
        fit = None if tracks[key].get('length') else deezer(tracks[key])
        return tracks[key].get('length') or (round(fit[3]) if fit else 0)

    try:
        with ThreadPoolExecutor(6) as pool:
            for i, (key, n) in enumerate(zip(todo, pool.map(length, todo)), 1):
                if n:
                    lengths[key] = n
                else:
                    unknown.append(key)
                if i % 200 == 0:
                    print(f'Deezer: {i} asked, {len(unknown)} not found', flush=True)
                    save(lengths)
        busy = found = 0
        for i, key in enumerate(unknown, 1):
            try:
                lengths[key] = musicbrainz(tracks[key])
            except Busy:
                busy += 1  # not written down, so it gets another go next time
                if busy == 20:
                    print('MusicBrainz is too busy, leaving the rest for next time')
                    break
                continue
            found += lengths[key] > 0
            if i % 50 == 0:
                print(f'MusicBrainz: {i} asked, {found} found', flush=True)
                save(lengths)
    finally:
        if todo:
            save(lengths)
    print(f'{sum(v > 0 for v in lengths.values())} of {len(tracks)} tracks have a length')


if __name__ == '__main__':
    main()
