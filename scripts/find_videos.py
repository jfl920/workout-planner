#!/usr/bin/env python3
"""Find a short (< 60 s) YouTube form-demo video for every movement.

Reads data/movements/*.json, searches YouTube (no API key: parses the public
search page), keeps videos under 60 seconds, ranks them by how well the title
matches the movement and by view count, then confirms the pick on its watch
page (playable, length) and via oEmbed (embeddable).

Results go to data/videos.json. Existing entries are kept unless --refresh is
passed or the slug is named with --only.

    python3 scripts/find_videos.py                # fill in missing videos
    python3 scripts/find_videos.py --only romanian-deadlift --show 8
    python3 scripts/find_videos.py --verify       # re-check every stored link
"""
import argparse
import datetime as dt
import json
import math
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MOVEMENTS_DIR = ROOT / "data" / "movements"
VIDEOS_FILE = ROOT / "data" / "videos.json"

MAX_SECONDS = 59
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
UNDER_4_MIN = "EgIYAQ%3D%3D"  # YouTube search filter: duration < 4 minutes

GOOD_WORDS = ("how to", "form", "proper", "technique", "tutorial", "correct",
              "guide", "demo", "exercise", "perfect", "properly", "cues")
BAD_WORDS = ("fail", "funny", "prank", "meme", "challenge", "reaction", "vs ",
             "pr ", "world record", "asmr", "dance", "girlfriend", "wife",
             "boyfriend", "transformation", "steroid", "injury", "react", "drawing",
             "draw ", "fish", "origami", "recipe", "kids")
# Words that turn one movement into a different one. A title containing one of
# these is rejected unless the movement's name or an alias contains it too.
MODIFIERS = ("reverse", "single leg", "single-leg", "one leg", "single arm",
             "single-arm", "one arm", "b stance", "b-stance", "incline",
             "decline", "close grip", "close-grip", "wide grip", "sumo",
             "deficit", "jump", "side", "lateral", "front", "hack", "bulgarian",
             "pistol", "kneeling", "knee", "diamond", "pike", "hanging",
             "banded", "smith", "landmine", "trap bar", "hex bar", "seated",
             "lying", "decline", "spider", "zercher", "pause", "isometric",
             "weighted", "stiff", "snatch grip", "rack", "elevated", "kettlebell",
             "cable", "machine", "band ", "stability ball", "bosu", "copenhagen",
             "straight leg", "wall", "box", "rope", "v-up", "pullover", "shrug",
             "dumbbell", "barbell", "preacher", "ghd", "chin", "kipping",
             "butterfly", "commando", "negative", "plyometric", "l-sit",
             "spiderman", "assisted", "archer", "muscle up", "muscle-up")
TRUSTED = ("national academy of sports medicine", "nasm", "nuffield health",
           "puregym", "live lean tv", "hospital for special surgery", "ace fitness",
           "american council on exercise", "mayo clinic", "bodybuilding.com",
           "squat university", "renaissance periodization", "jeff nippard",
           "jeremy ethier", "built with science", "athlean", "barbend",
           "garage gym reviews", "men's health", "women's health", "the active life",
           "functional bodybuilding", "crossfit", "muscle & strength", "scott herman",
           "nerd fitness", "kinetic", "physio", "e3 rehab", "precision nutrition")
STOP = {"the", "a", "an", "of", "to", "with", "and", "or", "on", "in", "for"}


def fetch(url, retries=3):
    req = urllib.request.Request(url, headers={"User-Agent": UA,
                                               "Accept-Language": "en-US,en;q=0.9",
                                               "Cookie": "CONSENT=YES+1"})
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, r.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            if e.code in (400, 401, 403, 404):
                return e.code, ""
            time.sleep(2 * (attempt + 1))
        except Exception:
            time.sleep(2 * (attempt + 1))
    return 0, ""


def initial_data(html):
    m = re.search(r"var ytInitialData = (\{.*?\});</script>", html, re.S)
    return json.loads(m.group(1)) if m else {}


def walk(node, key):
    if isinstance(node, dict):
        for k, v in node.items():
            if k == key:
                yield v
            else:
                yield from walk(v, key)
    elif isinstance(node, list):
        for v in node:
            yield from walk(v, key)


def text(obj):
    if not obj:
        return ""
    if "simpleText" in obj:
        return obj["simpleText"]
    return "".join(r.get("text", "") for r in obj.get("runs", []))


def parse_length(s):
    parts = [int(p) for p in s.split(":") if p.isdigit()]
    secs = 0
    for p in parts:
        secs = secs * 60 + p
    return secs if parts else None


def parse_views(s):
    s = s.replace(",", "")
    m = re.search(r"(\d+(?:\.\d+)?)\s*([KMB]?)", s)
    if not m:
        return 0
    n = float(m.group(1))
    return int(n * {"": 1, "K": 1e3, "M": 1e6, "B": 1e9}[m.group(2)])


def search(query):
    url = ("https://www.youtube.com/results?search_query="
           + urllib.parse.quote_plus(query) + "&sp=" + UNDER_4_MIN)
    status, html = fetch(url)
    out = []
    for vr in walk(initial_data(html), "videoRenderer"):
        secs = parse_length(text(vr.get("lengthText")))
        if not vr.get("videoId") or secs is None:
            continue
        out.append({
            "id": vr["videoId"],
            "title": text(vr.get("title")),
            "channel": text(vr.get("ownerText")),
            "seconds": secs,
            "views": parse_views(text(vr.get("viewCountText"))),
        })
    return out


def tokens(s):
    s = s.lower().replace("-", " ").replace("’", "'")
    s = re.sub(r"[^a-z0-9' ]", " ", s)
    return [t.rstrip("s") for t in s.split() if t not in STOP]


def score(cand, names, allow_names=None, exclude=()):
    title = cand["title"].lower()
    title_toks = set(tokens(cand["title"]))
    best = 0.0
    for name in names:
        nt = tokens(name)
        if not nt:
            continue
        hit = sum(1 for t in nt if t in title_toks) / len(nt)
        best = max(best, hit)
    if best < 0.99:
        # every word of the name or one alias must be in the title
        return None
    if any(w in title for w in BAD_WORDS) or any(w.lower() in title for w in exclude):
        return None
    joined = " ".join(n.lower() for n in (allow_names or names))
    for mod in MODIFIERS:
        if re.search(r"\b" + re.escape(mod.strip()) + r"\b", title) and mod.strip() not in joined:
            return None
    non_ascii = sum(1 for c in cand["title"] if ord(c) > 127 and not 0x1F000 <= ord(c) <= 0x1FFFF)
    if non_ascii > 3:
        return None  # mostly non-English titles
    s = math.log10(cand["views"] + 10)
    s += 1.5 * sum(1 for w in GOOD_WORDS if w in title) ** 0.5
    if any(t in cand["channel"].lower() for t in TRUSTED):
        s += 1.5
    if cand["seconds"] < 12:
        s -= 2  # too short to show a full rep with cues
    return s


def verify(video_id, attempts=4):
    """Return (ok, seconds, reason) from the watch page and oEmbed.

    YouTube answers LOGIN_REQUIRED ("confirm you're not a bot") to bursts of
    requests, so that status is retried with a growing pause before it counts.
    """
    for attempt in range(attempts):
        result = _verify_once(video_id)
        if "LOGIN_REQUIRED" not in result[2]:
            return result
        time.sleep(10 * (attempt + 1))
    return result


def _verify_once(video_id):
    status, html = fetch(f"https://www.youtube.com/watch?v={video_id}")
    if status != 200:
        return False, None, f"watch page HTTP {status}"
    m = re.search(r'"lengthSeconds":"(\d+)"', html)
    secs = int(m.group(1)) if m else None
    pm = re.search(r'"playabilityStatus":\{"status":"([A-Z_]+)"', html)
    if not pm or pm.group(1) != "OK":
        return False, secs, f"playability {pm.group(1) if pm else 'unknown'}"
    if secs is None or secs > MAX_SECONDS:
        return False, secs, f"length {secs}s"
    status, _ = fetch("https://www.youtube.com/oembed?format=json&url="
                      + urllib.parse.quote(f"https://www.youtube.com/watch?v={video_id}"))
    if status != 200:
        return False, secs, f"oembed HTTP {status} (not embeddable?)"
    return True, secs, "ok"


def load_movements():
    movements = []
    for f in sorted(MOVEMENTS_DIR.glob("*.json")):
        movements.extend(json.loads(f.read_text()))
    return movements


def queries_for(m):
    vq = m.get("video_query") or []
    qs = list(vq) if isinstance(vq, list) else [vq]   # one query or a list
    qs += [f"how to {m['name']} proper form", f"{m['name']} form shorts"]
    if m.get("aliases") and not m.get("video_names"):
        qs.append(f"{m['aliases'][0]} how to")
    return qs


def find(m, show=0):
    # video_names, when given, replaces name + aliases for title matching
    # (for movements whose nicknames are ambiguous words, e.g. "Butterfly")
    names = m.get("video_names") or [m["name"]] + m.get("aliases", [])
    # modifiers that are fine for this movement even though its name lacks them
    names_for_mods = names + m.get("equipment", []) + m.get("video_allow", [])
    seen = {}
    for q in queries_for(m):
        for c in search(q):
            if c["seconds"] <= MAX_SECONDS and c["id"] not in seen:
                seen[c["id"]] = c
        time.sleep(0.8)
    ranked = []
    for c in seen.values():
        s = score(c, names, names_for_mods, m.get("video_exclude", ()))
        if s is not None:
            ranked.append((s, c))
    ranked.sort(key=lambda x: -x[0])
    if show:
        for s, c in ranked[:show]:
            print(f"    {s:5.2f} {c['seconds']:>3}s {c['views']:>10,} {c['id']} "
                  f"{c['channel'][:22]:<22} {c['title'][:70]}")
    for s, c in ranked[:5]:
        ok, secs, reason = verify(c["id"])
        time.sleep(0.5)
        if ok:
            return {
                "url": f"https://www.youtube.com/watch?v={c['id']}",
                "youtube_id": c["id"],
                "title": c["title"],
                "channel": c["channel"],
                "seconds": secs,
                "views_at_check": c["views"],
                "checked": dt.date.today().isoformat(),
            }
        print(f"    skip {c['id']}: {reason}")
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", nargs="*", help="slugs to (re)search")
    ap.add_argument("--refresh", action="store_true", help="re-search every movement")
    ap.add_argument("--verify", action="store_true", help="re-check stored links only")
    ap.add_argument("--show", type=int, default=0, help="print top N candidates")
    ap.add_argument("--pin", nargs=2, action="append", metavar=("SLUG", "VIDEO_ID"),
                    help="store a hand-picked video for a movement (verified first)")
    args = ap.parse_args()

    videos = json.loads(VIDEOS_FILE.read_text()) if VIDEOS_FILE.exists() else {}
    movements = load_movements()

    if args.pin:
        known = {m["slug"] for m in movements}
        for slug, vid in args.pin:
            if slug not in known:
                sys.exit(f"unknown movement slug {slug!r}")
            ok, secs, reason = verify(vid)
            if not ok:
                sys.exit(f"{slug}: {vid} rejected: {reason}")
            _, body = fetch("https://www.youtube.com/oembed?format=json&url="
                            + urllib.parse.quote(f"https://www.youtube.com/watch?v={vid}"))
            meta = json.loads(body)
            videos[slug] = {
                "url": f"https://www.youtube.com/watch?v={vid}",
                "youtube_id": vid,
                "title": meta.get("title", ""),
                "channel": meta.get("author_name", ""),
                "seconds": secs,
                "views_at_check": None,
                "checked": dt.date.today().isoformat(),
                "pinned": True,
            }
            print(f"pinned {slug}: {secs}s {meta.get('author_name')}: {meta.get('title')}")
        VIDEOS_FILE.write_text(json.dumps(dict(sorted(videos.items())), indent=2,
                                          ensure_ascii=False) + "\n")
        return 0

    if args.verify:
        bad = 0
        for slug, v in sorted(videos.items()):
            ok, secs, reason = verify(v["youtube_id"])
            if ok:
                v["seconds"], v["checked"] = secs, dt.date.today().isoformat()
            else:
                bad += 1
                print(f"BROKEN {slug}: {reason}")
            time.sleep(1.5)
        VIDEOS_FILE.write_text(json.dumps(videos, indent=2, ensure_ascii=False) + "\n")
        print(f"checked {len(videos)}, broken {bad}")
        return 1 if bad else 0

    missing = []
    for m in movements:
        slug = m["slug"]
        if args.only is not None and slug not in args.only:
            continue
        if args.only is None and not args.refresh and slug in videos:
            continue
        if args.only is None and videos.get(slug, {}).get("pinned"):
            continue  # hand-picked; only replaced when named with --only
        print(f"{slug}")
        v = find(m, show=args.show)
        if v:
            videos[slug] = v
            print(f"    -> {v['seconds']}s {v['channel']}: {v['title']}")
        else:
            missing.append(slug)
            print("    -> NONE FOUND")
        VIDEOS_FILE.write_text(json.dumps(dict(sorted(videos.items())), indent=2,
                                          ensure_ascii=False) + "\n")
    if missing:
        print("\nno video for:", " ".join(missing))
    return 0


if __name__ == "__main__":
    sys.exit(main())
