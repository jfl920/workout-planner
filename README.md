# workout-app

A database of common workout movements: names, nicknames, form instructions,
muscles worked, how each muscle is worked (concentric / eccentric / isometric),
the planes of motion each one trains, and a YouTube form demo under 60 seconds.

- `workouts.db`: the SQLite database, built from the JSON in `data/`
- `data/movements/*.json`: the movements, one file per body area (edit these)
- `data/muscles.json`: the 26 muscle groups movements refer to
- `data/videos.json`: the chosen demo video per movement (written by `find_videos.py`)

## Rebuild

```bash
python3 scripts/build_db.py
```

The build checks the data (unknown muscles, duplicate names, bad enum values,
videos of 60 s or longer) and refuses to write the database if anything is off.

## Explore

```bash
python3 scripts/explore.py          # opens http://127.0.0.1:8765 (or $PORT)
```

A local page for browsing the database (`explorer/index.html`, served by
`scripts/explore.py` over a read-only connection):

- **Movements**: search names, nicknames, muscles and planes; filter by muscle
  (and its role and contraction type), plane of motion (moved through or
  resisted, or multi-planar only), body region, difficulty, mechanic, load, pattern,
  equipment, contraction and range emphasis. The list marks each movement's
  planes (S / F / T: filled = moves through it, outlined = braces to stop movement in it). Each movement
  shows its planes of motion, its stimulus,
  muscles with concentric / eccentric / isometric marks, form steps, mistakes
  and the demo video. `/` focuses search, ↑/↓ move through the list.
- **Muscles**: how often each muscle is trained as primary, secondary or
  stabilizer, and which movements do it.
- **Tables & SQL**: every table and view with row counts and schema, and a
  read-only SQL console with the example queries below.

After a rebuild, refresh the page to see the new data.

## The app: workouts and coach portal

The web app runs on Cloudflare Workers (`worker/index.js`) with a D1 database.
It isn't deployed yet; it runs on your own machine without a Cloudflare account.

```bash
npm install
npm run setup    # builds the catalogue and creates the local database
python3 scripts/add_coach.py "Name" name@example.com   # makes a coach login
npm run dev      # http://localhost:8787
npm test
```

- `/`: the movement explorer, open to everyone (no SQL console)
- `/coach`: the week builder. Coaches sign in with an email and password, add
  clients, and plan each client's week: sessions made of blocks (warm-up,
  activation, supersets, straight sets…), each with an exercise table of reps,
  tempo, RPE, load and a cue. **+ Exercise** and **Swap** search the movement
  catalogue. The coverage grid counts the client's sets per plane of motion over
  the last three weeks. **Preview as client** opens the session as the client
  sees it. `add_coach.py` saves the password to `build/` (gitignored); move it
  to 1Password. Re-run it to replace a password.
- `/workouts`: a client's own workouts on their phone: one exercise at a time
  with a muscle diagram, the coach's cue and last time's numbers; sets saved as
  they're logged; a rest timer between rounds; a pain flag; and a review to send
  the coach. They sign in by opening the private link the coach portal gives
  when a client is added. **New sign-in link** replaces it.
- **If it hurts…** on an exercise in the week builder names a swap for pain
  (push-ups → incline push-ups). After the first set of that exercise the
  client is asked whether it hurt; if it did, the rest of its sets are done as
  the swap, a pain flag tells the coach, and each set records whether it was
  swapped (`⇄` in the logged sets). Swapped sets don't count as "last time" for
  either exercise.
- Timed doses get a timer on the client's phone, in any block: `2 min` or
  `30 s` counts down; `30–40 s / side` times each side with 5 s to switch;
  intervals written as `1 min hard / 1 min easy × 4`, with the RPE as `8 / 2`,
  run each phase with beeps before it changes.

The design comes from `mockups/opt-app/` and `pages/yang-monday.html`. The
pages are `explorer/coach.html` and `explorer/workouts.html`, with
`explorer/common.js`, `coach.js`, `client.js` and `opt.css`.

After changing `data/`, run `npm run setup` again; it never touches people or workouts.

| table | what's in it |
| --- | --- |
| `users` | everyone who can sign in; `is_coach` marks coaches |
| `workouts` | one row per workout: who it's for, who made it, `planned` or `done`, date, place, phase, goal, notes, how hard the whole session felt, favorite, and which workout it repeats |
| `workout_blocks` | the blocks of a workout, in order: kind (`warmup`, `activation`, `straight`, `superset`, `circuit`, `finisher`, `cooldown`), title, rounds and rest range |
| `workout_movements` | the movements in a workout, in order, each in a block, with reps, tempo, RPE, load and cue as the coach wrote them ("6–8", "2 / 0 / 1", "45 → 50 lb") |
| `workout_sets` | what was done: reps, weight, seconds, RPE, or skipped |
| `pain_flags` | pain a client reported during a workout, about one movement or none |
| `movements` | the movements a workout can use, copied from the catalogue |
| `sessions` | who is signed in |

People's data is only ever in D1. `workouts.db` is the movement catalogue: it's
rebuilt from `data/` and committed to this public repo, so nothing personal
belongs in it. Workouts point at movements by `slug`, so don't rename a slug
once it's in use.

Each save of a workout raises its `revision`, and a save made from an older
revision is refused. The pages then combine the two: the coach's plan with what
the client logged (`mergeLogged` and `mergePlan` in `explorer/common.js`).

Change the D1 schema by adding the next numbered file to `migrations/`
(`0004_….sql`). Wrangler applies new files in order and records each one in the
database, so `npm run setup` locally, or
`wrangler d1 migrations apply DB --remote` for Cloudflare, runs only what's new.
Never edit a migration once it has run anywhere; prefer changes that only add
tables or columns, so older data keeps working. `npm test` runs every migration
in order on an empty database.

## Videos

```bash
python3 scripts/find_videos.py                      # find videos for movements that lack one
python3 scripts/find_videos.py --only plank --show 8 # re-pick one, printing the top candidates
python3 scripts/find_videos.py --verify             # re-check every stored link still works
python3 scripts/find_videos.py --pin z-press O3q4jODvgnI  # store a hand-picked video (checked first)
```

`find_videos.py` searches YouTube (no API key needed), keeps videos under 60 s
whose title names the movement (or one of its nicknames) without naming a
different variation (for example, "Reverse Pec Deck" is rejected for Pec Deck),
ranks them by view count with a boost for form-tutorial wording and reputable
channels (NASM, Nuffield Health, PureGym, ...), then confirms the pick on its
watch page (playable, under 60 s) and via oEmbed (embeddable). To steer a
movement's search, add `"video_query": "..."` to its JSON entry and re-run with
`--only <slug>` (`video_query` may also be a list of queries). To choose a video
by hand, use `--pin <slug> <youtube id>`; pinned videos are skipped by later
searches unless named with `--only`.

## Schema

| table | what's in it |
| --- | --- |
| `movements` | name, description, body region, movement pattern, compound/isolation, weighted/bodyweight, difficulty, contraction emphasis, range emphasis, stimulus notes, video |
| `movement_aliases` | nicknames (RDL, Butterfly, OHP, ...) |
| `movement_form_steps` | numbered form instructions |
| `movement_mistakes` | common form mistakes |
| `movement_equipment` | equipment used |
| `muscles` | muscle groups with anatomical names and region |
| `movement_planes` | which planes of motion a movement trains (sagittal / frontal / transverse), and whether it moves through each or resists motion in it |
| `movement_muscles` | which muscles a movement works, their role (primary / secondary / stabilizer), and whether each works concentrically, eccentrically and/or isometrically, or is stretched |
| `movement_overview` (view) | one flattened row per movement, for browsing (includes `planes_moved` and `planes_resisted`) |
| `movement_muscle_actions` (view) | one row per movement-muscle pair with the contraction spelled out |
| `movement_search` (FTS5) | full-text search over names, nicknames and descriptions |

What a movement does to the muscles is recorded at two levels:

- **Per movement:** `contraction_emphasis` is where the stimulus mostly comes
  from (`concentric`, `eccentric`, `isometric`, `balanced`, `plyometric` for
  stretch-shortening work like jumps and swings, `mobility` for stretches and
  mobility drills, whose goal is range of motion rather than load); `range_emphasis` is the muscle
  length where tension peaks (`lengthened`, `mid`, `shortened`, `full`);
  `stimulus` explains it in a sentence.
- **Per muscle:** `movement_muscles.concentric / eccentric / isometric /
  stretched`. `stretched` marks the muscles a mobility drill lengthens (the hip
  flexors in a hip flexor stretch), written `muscle@str` in the JSON. Prime
  movers in dynamic exercises work both concentrically and eccentrically,
  stabilizers isometrically, holds (plank, wall sit) isometrically, and the
  Nordic curl's hamstrings eccentrically only.

## Planes of motion

For functional strength, each movement records the planes it trains, written
`"planes": {"moves": [...], "resists": [...]}` in the JSON:

- **sagittal**: forward and back (flexion / extension): squats, hinges, lunges,
  presses, rows, curls
- **frontal**: side to side (abduction / adduction, side bending): lateral
  lunges, Cossack squats, lateral raises, wide-grip pull-ups
- **transverse**: rotation (twisting, horizontal arm sweeps): woodchops,
  Russian twists, flys, face pulls

`moves` lists the planes the main joint actions travel through under load.
`resists` lists the planes the movement makes you hold still against a force:
anti-extension (plank, dead bug), anti-lateral flexion (side plank, suitcase
carry, one-arm overhead work), anti-rotation (Pallof press, renegade row,
one-arm presses and rows), and keeping the pelvis level and square over one
leg (split squats, lunges, single-leg RDLs and bridges). Either list may be
empty: a plank moves in no plane, and a dead hang has neither.

Conventions where sources differ: presses and rows count as sagittal (elbows
near 45°, mostly shoulder flexion / extension); flys, reverse flys, pull-aparts
and face pulls are transverse (horizontal adduction / abduction); wide-grip
pull-ups and pulldowns, dumbbell and machine shoulder presses, upright rows and
shrugs are frontal; chin-ups are sagittal.

## Example queries

```sql
-- Look up by nickname
SELECT m.name FROM movements m JOIN movement_aliases a ON a.movement_id = m.id
WHERE a.alias = 'RDL' COLLATE NOCASE;

-- Every movement that hits the hamstrings as a primary mover, with its video
SELECT m.name, m.contraction_emphasis, m.video_url
FROM movements m
JOIN movement_muscles mm ON mm.movement_id = m.id
JOIN muscles mu ON mu.id = mm.muscle_id
WHERE mu.slug = 'hamstrings' AND mm.role = 'primary';

-- Bodyweight core exercises that train the abs isometrically
SELECT DISTINCT m.name
FROM movements m
JOIN movement_muscles mm ON mm.movement_id = m.id
JOIN muscles mu ON mu.id = mm.muscle_id
WHERE m.load_type = 'bodyweight' AND mu.slug = 'abs' AND mm.isometric = 1;

-- Full-text search
SELECT m.name FROM movement_search s JOIN movements m ON m.id = s.rowid
WHERE movement_search MATCH 'butterfly';

-- Anti-rotation work
SELECT m.name FROM movements m JOIN movement_planes p ON p.movement_id = m.id
WHERE p.plane = 'transverse' AND p.demand = 'resists';

-- Lower-body work outside the sagittal plane
SELECT m.name, p.plane, p.demand
FROM movements m JOIN movement_planes p ON p.movement_id = m.id
WHERE m.body_region = 'lower' AND p.plane <> 'sagittal';

-- Form steps for one movement
SELECT step, instruction FROM movement_form_steps
WHERE movement_id = (SELECT id FROM movements WHERE slug = 'back-squat') ORDER BY step;
```
