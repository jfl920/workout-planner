#!/usr/bin/env python3
"""Build workouts.db (SQLite) from data/*.json.

    python3 scripts/build_db.py            # writes workouts.db
    python3 scripts/build_db.py --out x.db

Source of truth is the JSON in data/: movements/*.json (one file per body
area), muscles.json, and videos.json (written by find_videos.py). The build
validates everything and fails loudly on unknown muscles, duplicate slugs or
names, and videos of 60 seconds or longer.

Muscle contraction types are derived per muscle:
  - "muscle@iso" -> isometric only, "muscle@ecc" -> eccentric only
  - "muscle@str" -> stretched (lengthened to end range, little or no load)
  - stabilizers -> isometric
  - movements whose emphasis is "isometric" -> isometric
  - everything else -> concentric + eccentric

Planes of motion ("planes": {"moves": [...], "resists": [...]}):
  - moves:   the planes the main joint actions travel through under load
  - resists: the planes the movement makes you hold still against a force
             (anti-extension, anti-lateral flexion, anti-rotation, keeping
             the pelvis level over one leg)
  Either list may be empty (a plank moves in no plane, a dead hang has
  neither); a plane may be in both
  (a dead bug's limbs move in the sagittal plane while the trunk resists
  extension in it).
"""
import argparse
import json
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"

ENUMS = {
    "body_region": {"upper", "lower", "core", "full"},
    "mechanic": {"compound", "isolation"},
    "load": {"weighted", "bodyweight"},
    "difficulty": {"beginner", "intermediate", "advanced"},
    "emphasis": {"concentric", "eccentric", "isometric", "balanced", "plyometric", "mobility"},
    "range": {"lengthened", "mid", "shortened", "full"},
}
ROLES = ("primary", "secondary", "stabilizer")
PLANES = ("sagittal", "frontal", "transverse")
PLANE_DEMANDS = ("moves", "resists")

SCHEMA = """
CREATE TABLE muscles (
  id        INTEGER PRIMARY KEY,
  slug      TEXT NOT NULL UNIQUE,
  name      TEXT NOT NULL,
  anatomy   TEXT NOT NULL,
  region    TEXT NOT NULL            -- chest | shoulders | back | arms | core | legs
);

CREATE TABLE movements (
  id                   INTEGER PRIMARY KEY,
  slug                 TEXT NOT NULL UNIQUE,
  name                 TEXT NOT NULL UNIQUE,
  description          TEXT NOT NULL,
  body_region          TEXT NOT NULL CHECK (body_region IN ('upper','lower','core','full')),
  pattern              TEXT NOT NULL,   -- squat, hinge, horizontal push, vertical pull, ...
  mechanic             TEXT NOT NULL CHECK (mechanic IN ('compound','isolation')),
  load_type            TEXT NOT NULL CHECK (load_type IN ('weighted','bodyweight')),
  difficulty           TEXT NOT NULL CHECK (difficulty IN ('beginner','intermediate','advanced')),
  -- what the movement does to the muscles
  contraction_emphasis TEXT NOT NULL CHECK (contraction_emphasis IN
                         ('concentric','eccentric','isometric','balanced','plyometric','mobility')),
  range_emphasis       TEXT NOT NULL CHECK (range_emphasis IN ('lengthened','mid','shortened','full')),
  stimulus             TEXT NOT NULL,
  -- form demo video (< 60 s)
  video_url            TEXT,
  video_youtube_id     TEXT,
  video_title          TEXT,
  video_channel        TEXT,
  video_seconds        INTEGER CHECK (video_seconds IS NULL OR video_seconds < 60),
  video_checked        TEXT          -- ISO date the link was last verified
);

CREATE TABLE movement_aliases (
  movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  alias       TEXT NOT NULL,
  PRIMARY KEY (movement_id, alias)
);

CREATE TABLE movement_form_steps (
  movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  step        INTEGER NOT NULL,
  instruction TEXT NOT NULL,
  PRIMARY KEY (movement_id, step)
);

CREATE TABLE movement_mistakes (
  movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  mistake     TEXT NOT NULL,
  PRIMARY KEY (movement_id, position)
);

CREATE TABLE movement_equipment (
  movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  equipment   TEXT NOT NULL,
  PRIMARY KEY (movement_id, equipment)
);

CREATE TABLE movement_muscles (
  movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  muscle_id   INTEGER NOT NULL REFERENCES muscles(id),
  role        TEXT NOT NULL CHECK (role IN ('primary','secondary','stabilizer')),
  concentric  INTEGER NOT NULL CHECK (concentric IN (0,1)),
  eccentric   INTEGER NOT NULL CHECK (eccentric IN (0,1)),
  isometric   INTEGER NOT NULL CHECK (isometric IN (0,1)),
  stretched   INTEGER NOT NULL DEFAULT 0 CHECK (stretched IN (0,1)),  -- lengthened, e.g. in a mobility drill
  PRIMARY KEY (movement_id, muscle_id)
);

-- Planes of motion: sagittal (forward/back), frontal (side to side),
-- transverse (rotation). demand = 'moves' when the main joint actions travel
-- through the plane, 'resists' when the movement makes you hold still against
-- a force in it (anti-rotation, anti-lateral flexion, anti-extension).
CREATE TABLE movement_planes (
  movement_id INTEGER NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  plane       TEXT NOT NULL CHECK (plane IN ('sagittal','frontal','transverse')),
  demand      TEXT NOT NULL CHECK (demand IN ('moves','resists')),
  PRIMARY KEY (movement_id, plane, demand)
);

CREATE INDEX movement_planes_plane ON movement_planes(plane, demand);
CREATE INDEX movement_muscles_muscle ON movement_muscles(muscle_id, role);
CREATE INDEX movement_aliases_alias ON movement_aliases(alias COLLATE NOCASE);

-- One row per movement with everything flattened to text, for browsing.
CREATE VIEW movement_overview AS
SELECT
  m.id, m.name,
  (SELECT group_concat(alias, ', ') FROM movement_aliases a WHERE a.movement_id = m.id) AS nicknames,
  m.body_region, m.load_type, m.difficulty,
  (SELECT group_concat(equipment, ', ') FROM movement_equipment e WHERE e.movement_id = m.id) AS equipment,
  (SELECT group_concat(plane, ', ') FROM movement_planes p WHERE p.movement_id = m.id AND p.demand = 'moves') AS planes_moved,
  (SELECT group_concat(plane, ', ') FROM movement_planes p WHERE p.movement_id = m.id AND p.demand = 'resists') AS planes_resisted,
  (SELECT group_concat(mu.name, ', ') FROM movement_muscles mm JOIN muscles mu ON mu.id = mm.muscle_id
     WHERE mm.movement_id = m.id AND mm.role = 'primary') AS primary_muscles,
  (SELECT group_concat(mu.name, ', ') FROM movement_muscles mm JOIN muscles mu ON mu.id = mm.muscle_id
     WHERE mm.movement_id = m.id AND mm.role = 'secondary') AS secondary_muscles,
  m.contraction_emphasis, m.range_emphasis, m.stimulus,
  m.description,
  m.video_url, m.video_seconds
FROM movements m;

-- One row per movement-muscle pair with the contraction types spelled out.
CREATE VIEW movement_muscle_actions AS
SELECT
  m.name AS movement, mu.name AS muscle, mu.region, mm.role,
  trim(CASE WHEN mm.concentric THEN 'concentric ' ELSE '' END ||
       CASE WHEN mm.eccentric  THEN 'eccentric '  ELSE '' END ||
       CASE WHEN mm.isometric  THEN 'isometric '  ELSE '' END ||
       CASE WHEN mm.stretched  THEN 'stretched'   ELSE '' END) AS contraction
FROM movement_muscles mm
JOIN movements m ON m.id = mm.movement_id
JOIN muscles mu ON mu.id = mm.muscle_id;
"""

FTS = """
CREATE VIRTUAL TABLE movement_search USING fts5(name, nicknames, description, content='');
"""


def load():
    muscles = json.loads((DATA / "muscles.json").read_text())
    movements = []
    for f in sorted((DATA / "movements").glob("*.json")):
        for m in json.loads(f.read_text()):
            m["_file"] = f.name
            movements.append(m)
    vf = DATA / "videos.json"
    videos = json.loads(vf.read_text()) if vf.exists() else {}
    return muscles, movements, videos


def parse_muscle(entry):
    slug, _, flag = entry.partition("@")
    return slug, flag


def validate(muscles, movements, videos):
    errors = []
    muscle_slugs = {m["slug"] for m in muscles}
    seen_slug, seen_name = {}, {}
    alias_owner = {}
    for m in movements:
        where = f"{m.get('_file')}:{m.get('slug')}"
        for key in ("slug", "name", "description", "form", "mistakes", "muscles",
                    "contraction", "equipment", "aliases", "pattern", "planes"):
            if key not in m:
                errors.append(f"{where}: missing {key}")
        for key, allowed in (("body_region", ENUMS["body_region"]), ("mechanic", ENUMS["mechanic"]),
                             ("load", ENUMS["load"]), ("difficulty", ENUMS["difficulty"])):
            if m.get(key) not in allowed:
                errors.append(f"{where}: {key}={m.get(key)!r} not in {sorted(allowed)}")
        c = m.get("contraction", {})
        if c.get("emphasis") not in ENUMS["emphasis"]:
            errors.append(f"{where}: emphasis={c.get('emphasis')!r}")
        if c.get("range") not in ENUMS["range"]:
            errors.append(f"{where}: range={c.get('range')!r}")
        if not c.get("stimulus"):
            errors.append(f"{where}: missing stimulus")
        planes = m.get("planes", {})
        if not isinstance(planes, dict) or set(planes) != set(PLANE_DEMANDS):
            errors.append(f"{where}: planes must be {{\"moves\": [...], \"resists\": [...]}}")
        else:
            for demand in PLANE_DEMANDS:
                vals = planes[demand]
                bad = [p for p in vals if p not in PLANES]
                if bad:
                    errors.append(f"{where}: planes.{demand} has {bad}, expected {list(PLANES)}")
                if len(set(vals)) != len(vals):
                    errors.append(f"{where}: planes.{demand} lists a plane twice")
        if m["slug"] in seen_slug:
            errors.append(f"{where}: duplicate slug (also in {seen_slug[m['slug']]})")
        seen_slug[m["slug"]] = m["_file"]
        if m["name"].lower() in seen_name:
            errors.append(f"{where}: duplicate name")
        seen_name[m["name"].lower()] = m["slug"]
        if len(m.get("form", [])) < 3:
            errors.append(f"{where}: fewer than 3 form steps")
        mus = m.get("muscles", {})
        if not mus.get("primary"):
            errors.append(f"{where}: no primary muscles")
        listed = []
        for role in ROLES:
            for entry in mus.get(role, []):
                slug, flag = parse_muscle(entry)
                if slug not in muscle_slugs:
                    errors.append(f"{where}: unknown muscle {slug!r}")
                if flag not in ("", "iso", "ecc", "str"):
                    errors.append(f"{where}: unknown muscle flag {entry!r}")
                listed.append(slug)
        dupes = {s for s in listed if listed.count(s) > 1}
        if dupes:
            errors.append(f"{where}: muscle listed twice: {sorted(dupes)}")
        for a in m.get("aliases", []):
            alias_owner.setdefault(a.lower(), []).append(m["slug"])
    # an alias may be shared (e.g. "Squat"), but warn so it's a deliberate choice
    warnings = [f"alias {a!r} used by {', '.join(s)}" for a, s in alias_owner.items() if len(s) > 1]
    for name, slug in seen_name.items():
        if name in alias_owner and alias_owner[name] != [slug]:
            warnings.append(f"name {name!r} is also an alias of {alias_owner[name]}")
    for slug, v in videos.items():
        if slug not in seen_slug:
            warnings.append(f"videos.json has unknown slug {slug!r}")
        elif v.get("seconds") is None or v["seconds"] >= 60:
            errors.append(f"video for {slug} is {v.get('seconds')}s (must be < 60)")
    return errors, warnings


def contraction_flags(role, flag, emphasis):
    """(concentric, eccentric, isometric, stretched) for one muscle in one movement."""
    if flag == "str":
        return 0, 0, 0, 1
    if flag == "iso" or (not flag and (role == "stabilizer" or emphasis == "isometric")):
        return 0, 0, 1, 0
    if flag == "ecc":
        return 0, 1, 0, 0
    return 1, 1, 0, 0


def build(out):
    muscles, movements, videos = load()
    errors, warnings = validate(muscles, movements, videos)
    for w in warnings:
        print("warning:", w)
    if errors:
        for e in errors:
            print("error:", e, file=sys.stderr)
        sys.exit(f"{len(errors)} error(s); database not written")

    tmp = out.with_suffix(".tmp")
    tmp.unlink(missing_ok=True)
    db = sqlite3.connect(tmp)
    db.execute("PRAGMA foreign_keys = ON")
    db.executescript(SCHEMA)
    try:
        db.executescript(FTS)
        has_fts = True
    except sqlite3.OperationalError:
        has_fts = False

    muscle_id = {}
    for m in muscles:
        cur = db.execute("INSERT INTO muscles (slug, name, anatomy, region) VALUES (?,?,?,?)",
                         (m["slug"], m["name"], m["anatomy"], m["region"]))
        muscle_id[m["slug"]] = cur.lastrowid

    order = {"chest.json": 0, "back.json": 1, "shoulders.json": 2, "arms.json": 3,
             "legs.json": 4, "glutes_hamstrings.json": 5, "core.json": 6, "full_body.json": 7,
             "mobility.json": 8}
    movements.sort(key=lambda m: order.get(m["_file"], 99))
    for m in movements:
        c = m["contraction"]
        v = videos.get(m["slug"], {})
        cur = db.execute(
            """INSERT INTO movements (slug, name, description, body_region, pattern, mechanic,
                 load_type, difficulty, contraction_emphasis, range_emphasis, stimulus,
                 video_url, video_youtube_id, video_title, video_channel, video_seconds, video_checked)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (m["slug"], m["name"], m["description"], m["body_region"], m["pattern"], m["mechanic"],
             m["load"], m["difficulty"], c["emphasis"], c["range"], c["stimulus"],
             v.get("url"), v.get("youtube_id"), v.get("title"), v.get("channel"),
             v.get("seconds"), v.get("checked")))
        mid = cur.lastrowid
        db.executemany("INSERT INTO movement_aliases VALUES (?,?)",
                       [(mid, a) for a in dict.fromkeys(m["aliases"])])
        db.executemany("INSERT INTO movement_form_steps VALUES (?,?,?)",
                       [(mid, i + 1, s) for i, s in enumerate(m["form"])])
        db.executemany("INSERT INTO movement_mistakes VALUES (?,?,?)",
                       [(mid, i + 1, s) for i, s in enumerate(m["mistakes"])])
        db.executemany("INSERT INTO movement_equipment VALUES (?,?)",
                       [(mid, e) for e in dict.fromkeys(m["equipment"])])
        db.executemany("INSERT INTO movement_planes VALUES (?,?,?)",
                       [(mid, p, d) for d in PLANE_DEMANDS for p in m["planes"][d]])
        for role in ROLES:
            for entry in m["muscles"].get(role, []):
                slug, flag = parse_muscle(entry)
                db.execute("INSERT INTO movement_muscles VALUES (?,?,?,?,?,?,?)",
                           (mid, muscle_id[slug], role, *contraction_flags(role, flag, c["emphasis"])))
        if has_fts:
            db.execute("INSERT INTO movement_search (rowid, name, nicknames, description) VALUES (?,?,?,?)",
                       (mid, m["name"], " ".join(m["aliases"]), m["description"]))
    db.commit()
    db.execute("VACUUM")
    db.close()
    tmp.replace(out)

    with_video = sum(1 for m in movements if m["slug"] in videos)
    print(f"wrote {out.relative_to(ROOT) if out.is_relative_to(ROOT) else out}: "
          f"{len(movements)} movements, {len(muscles)} muscles, "
          f"{with_video} with videos{'' if has_fts else ' (no FTS5)'}")
    missing = [m["slug"] for m in movements if m["slug"] not in videos]
    if missing:
        print("no video yet:", " ".join(missing))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=ROOT / "workouts.db")
    build(ap.parse_args().out.resolve())
