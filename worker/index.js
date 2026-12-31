// The app's API, on Cloudflare Workers with a D1 database.
//
//   GET    /api/data                          the movement catalogue (public)
//   POST   /api/session                       sign in: {code, email?, coach?}
//   DELETE /api/session                       sign out
//   GET    /api/me                            who is signed in
//   GET    /api/users                         coach: everyone
//   POST   /api/users                         coach: add a client {name, email?}
//   POST   /api/users/:user/code              coach: replace a client's sign-in code
//   GET    /api/users/:user/workouts          all of them, newest first, as summaries
//                                             (see listWorkouts); open one for the rest
//   GET    /api/users/:user/volume?from=&to=  sets per movement per workout in a date range
//                                             (the coach's coverage grid)
//   GET    /api/users/:user/profile           coach: the client's profile (see readProfile)
//   PUT    /api/users/:user/profile           coach: replaces it
//   POST   /api/users/:user/workouts          a workout (see readWorkout)
//   GET    /api/users/:user/workouts/:id
//   PUT    /api/users/:user/workouts/:id      replaces the workout, all but is_favorite; send the
//                                             `revision` you loaded. 409 if it's been saved since
//   PATCH  /api/users/:user/workouts/:id      {is_favorite}
//   DELETE /api/users/:user/workouts/:id
//
// Clients can only reach their own workouts; coaches can reach everyone's.
// Profiles are for coaches only, the client's own included.

const SESSION_DAYS = 90;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = message => new HttpError(400, message);
const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "Something went wrong." }, 500);
    }
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const { method } = request;
  if (url.pathname === "/api/data" && method === "GET") {
    return env.ASSETS.fetch(new Request(new URL("/data.json", url), { headers: request.headers }));
  }
  // Browsers send Origin on every write; refuse writes started by other sites.
  const origin = request.headers.get("Origin");
  if (method !== "GET" && origin && origin !== url.origin) throw new HttpError(403, "Wrong origin.");
  const db = env.DB;

  if (url.pathname === "/api/session") {
    if (method === "POST") return signIn(db, url, await body(request));
    if (method === "DELETE") return signOut(db, url, request);
    throw new HttpError(405, "Method not allowed.");
  }
  const me = await currentUser(db, request);
  if (url.pathname === "/api/me" && method === "GET") return json(me);

  const m = url.pathname.match(/^\/api\/users(?:\/([^/]+)\/(?:(code)|(volume)|(profile)|workouts(?:\/([^/]+))?))?$/);
  if (!m) throw new HttpError(404, "Not found.");
  const [, userId, isCode, isVolume, isProfile, workoutId] = m;

  if (!userId || isCode) {
    if (!me.is_coach) throw new HttpError(403, "Only coaches can do that.");
    if (!userId && method === "GET") {
      // Pain flags from the last two weeks, for the coach's client list.
      const { results } = await db.prepare(
        `SELECT u.id, u.name, u.email, u.is_coach,
           (SELECT count(*) FROM pain_flags f JOIN workouts w ON w.id = f.workout_id
            WHERE w.user_id = u.id AND w.workout_date >= date('now', '-14 days')) AS recent_pain_flags
         FROM users u ORDER BY u.name COLLATE NOCASE`).all();
      return json(results.map(u => ({ ...publicUser(u), recent_pain_flags: u.recent_pain_flags })));
    }
    if (method !== "POST") throw new HttpError(405, "Method not allowed.");
    return isCode ? json(await replaceCode(db, userId)) : json(await createClient(db, await body(request)), 201);
  }

  if (userId !== me.id &&
      !(me.is_coach && await db.prepare("SELECT 1 FROM users WHERE id = ?").bind(userId).first())) {
    throw new HttpError(404, "No such person.");
  }
  if (isProfile) {
    if (!me.is_coach) throw new HttpError(403, "Only coaches can do that.");
    if (method === "PUT") await saveProfile(db, userId, readProfile(await body(request)), me.id);
    else if (method !== "GET") throw new HttpError(405, "Method not allowed.");
    return json(await loadProfile(db, userId));
  }
  if (isVolume) {
    if (method !== "GET") throw new HttpError(405, "Method not allowed.");
    return json(await volume(db, userId, url.searchParams.get("from"), url.searchParams.get("to")));
  }
  if (!workoutId) {
    if (method === "GET") return json(await listWorkouts(db, userId));
    if (method === "POST") {
      const id = crypto.randomUUID();
      await saveWorkout(db, userId, id, readWorkout(await body(request)), { createdBy: me.id });
      return json(await loadWorkout(db, userId, id), 201);
    }
    throw new HttpError(405, "Method not allowed.");
  }

  const current = await loadWorkout(db, userId, workoutId);
  if (method === "GET") return json(current);
  if (method === "PUT") {
    const sent = await body(request);
    const revision = number(sent.revision, "Revision", { min: 1, max: Number.MAX_SAFE_INTEGER, integer: true });
    if (revision == null) throw bad("Send the revision of the workout you're replacing.");
    await saveWorkout(db, userId, workoutId, readWorkout(sent), { revision });
    return json(await loadWorkout(db, userId, workoutId));
  }
  if (method === "PATCH") {
    const { is_favorite } = await body(request);
    if (typeof is_favorite !== "boolean") throw bad("is_favorite must be true or false.");
    await db.prepare("UPDATE workouts SET is_favorite = ? WHERE id = ? AND user_id = ?")
      .bind(+is_favorite, workoutId, userId).run();
    return json({ ...current, is_favorite });
  }
  if (method === "DELETE") {
    await db.prepare("DELETE FROM workouts WHERE id = ? AND user_id = ?").bind(workoutId, userId).run();
    return new Response(null, { status: 204 });
  }
  throw new HttpError(405, "Method not allowed.");
}

// ---------- reading requests ----------

async function body(request) {
  let value;
  try { value = await request.json(); } catch { throw bad("Expected a JSON body."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("Expected a JSON object.");
  return value;
}

function text(value, label, max, required = false) {
  if (value != null && typeof value !== "string") throw bad(`${label} must be text.`);
  const s = (value ?? "").trim();
  if (required && !s) throw bad(`${label} is required.`);
  if (s.length > max) throw bad(`${label} is too long.`);
  return s;
}

function number(value, label, { min = 0, max, integer = false }) {
  if (value == null) return null;
  if (typeof value !== "number" || !(value >= min && value <= max) || (integer && !Number.isInteger(value))) {
    throw bad(`${label} must be a ${integer ? "whole " : ""}number from ${min} to ${max}.`);
  }
  return value;
}

function day(value, label = "The date") {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw bad(`${label} must look like 2026-12-31.`);
  }
  return value;
}

const KINDS = ["warmup", "activation", "straight", "superset", "circuit", "finisher", "cooldown"];

// {title, status: "planned" | "done", workout_date: "YYYY-MM-DD", location?, phase?, goal?, notes?,
//  session_rpe?, is_favorite?, repeated_from_id?,
//  blocks: [{kind, title?, rounds?, rest_min_s?, rest_max_s?, notes?,
//            movements: [{slug, reps?, tempo?, rpe?, load?, cue?, target?, notes?, swap_slug?,
//                         sets?: [{reps?, weight_lb?, seconds?, rpe?, skipped?, swapped?,
//                                  right?: {reps?, weight_lb?, seconds?, rpe?}}]}]}],
//  pain_flags?: [{position?, note, severity?, created_at?}]}
// A flag's position counts movements through the whole workout, from 1.
// swap_slug is what to switch to if the movement hurts; a set with swapped: true
// was done as that swap. A set done one side at a time has `right`: the right
// side's numbers. Its own numbers are then the left side's.
// Anything else in the object, such as a movement's name or last time, is ignored.
function readWorkout(w) {
  const workout_date = day(w.workout_date);
  if (w.status !== "planned" && w.status !== "done") throw bad("Status must be planned or done.");
  if (!Array.isArray(w.blocks) || !w.blocks.length) throw bad("A workout needs at least one block.");
  if (w.blocks.length > 20) throw bad("A workout can have at most 20 blocks.");
  const blocks = w.blocks.map(readBlock);
  const count = blocks.reduce((n, b) => n + b.movements.length, 0);
  if (count > 50) throw bad("A workout can have at most 50 movements.");
  const flags = w.pain_flags ?? [];
  if (!Array.isArray(flags) || flags.length > 50) throw bad("Pain flags must be a list of at most 50.");
  return {
    title: text(w.title, "Title", 100, true),
    status: w.status,
    workout_date,
    location: text(w.location, "Location", 100),
    phase: text(w.phase, "Phase", 50),
    goal: text(w.goal, "Goal", 300),
    notes: text(w.notes, "Notes", 2000),
    session_rpe: number(w.session_rpe, "Session RPE", { min: 1, max: 10 }),
    is_favorite: w.is_favorite === true,
    repeated_from_id: text(w.repeated_from_id, "repeated_from_id", 64) || null,
    blocks,
    pain_flags: flags.map(f => {
      if (!f || typeof f !== "object") throw bad("Each pain flag must be an object.");
      const created = text(f.created_at, "created_at", 30);
      if (created && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(created)) throw bad("created_at must look like 2026-12-31T09:30:00Z.");
      return {
        position: number(f.position, "A pain flag's movement", { min: 1, max: count, integer: true }),
        note: text(f.note, "Pain note", 500, true),
        severity: number(f.severity, "Pain severity", { max: 10, integer: true }),
        created_at: created || null,
      };
    }),
  };
}

function readBlock(b) {
  if (!b || typeof b !== "object") throw bad("Each block must be an object.");
  if (!KINDS.includes(b.kind)) throw bad(`A block's kind must be one of: ${KINDS.join(", ")}.`);
  if (!Array.isArray(b.movements) || !b.movements.length) throw bad("Each block needs at least one movement.");
  const rest_min_s = number(b.rest_min_s, "Rest", { max: 3600, integer: true });
  const rest_max_s = number(b.rest_max_s, "Rest", { max: 3600, integer: true }) ?? rest_min_s;
  if (rest_max_s != null && (rest_min_s == null || rest_max_s < rest_min_s)) {
    throw bad("A rest range needs a minimum no bigger than its maximum.");
  }
  return {
    kind: b.kind,
    title: text(b.title, "Block title", 100),
    rounds: number(b.rounds, "Rounds", { min: 1, max: 20, integer: true }) ?? 1,
    rest_min_s,
    rest_max_s,
    notes: text(b.notes, "Block notes", 300),
    movements: b.movements.map(readMovement),
  };
}

// What was done in a set, or on one side of it.
const numbers = s => ({
  reps: number(s.reps, "Reps", { max: 10000, integer: true }),
  weight_lb: number(s.weight_lb, "Weight", { max: 5000 }),
  seconds: number(s.seconds, "Seconds", { max: 86400, integer: true }),
  rpe: number(s.rpe, "RPE", { min: 1, max: 10 }),
});

function readMovement(mv) {
  if (!mv || typeof mv !== "object") throw bad("Each movement must be an object.");
  const sets = mv.sets ?? [];
  if (!Array.isArray(sets) || sets.length > 50) throw bad("Sets must be a list of at most 50.");
  return {
    slug: text(mv.slug, "Movement", 100, true),
    reps: text(mv.reps, "Reps", 40),
    tempo: text(mv.tempo, "Tempo", 20),
    rpe: text(mv.rpe, "RPE", 20),
    load: text(mv.load, "Load", 40),
    cue: text(mv.cue, "Cue", 300),
    target: text(mv.target, "Target", 200),
    notes: text(mv.notes, "Movement notes", 1000),
    swap_slug: text(mv.swap_slug, "Swap", 100) || null,
    sets: sets.map(s => {
      if (!s || typeof s !== "object") throw bad("Each set must be an object.");
      if (s.right != null && (typeof s.right !== "object" || Array.isArray(s.right))) throw bad("A set's right side must be an object.");
      return { ...numbers(s), skipped: s.skipped === true, swapped: s.swapped === true, right: s.right == null ? null : numbers(s.right) };
    }),
  };
}

// ---------- database ----------

const publicUser = u => ({ id: u.id, name: u.name, email: u.email, is_coach: !!u.is_coach });
const now = () => Math.floor(Date.now() / 1000);
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
const secret = () => hex(crypto.getRandomValues(new Uint8Array(16)));
const sha256 = async s => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
const cookieToken = request => /(?:^|;\s*)session=([0-9a-f]+)/.exec(request.headers.get("Cookie") ?? "")?.[1];

function setCookie(response, url, value, maxAge) {
  response.headers.append("Set-Cookie", `session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` +
    (url.protocol === "https:" ? "; Secure" : ""));
  return response;
}

// Clients sign in with the code in their private link. The coach portal also
// asks for the email and turns away anyone who isn't a coach.
async function signIn(db, url, input) {
  const code = text(input.code, "Sign-in code", 100, true);
  const user = await db.prepare("SELECT id, name, email, is_coach FROM users WHERE login_hash = ?")
    .bind(await sha256(code)).first();
  const emailOk = user && (!input.coach ||
    (user.is_coach && user.email?.toLowerCase() === text(input.email, "Email", 254).toLowerCase()));
  if (!emailOk) throw new HttpError(401, input.coach ? "That email and password don't match a coach." : "That sign-in link doesn't work any more. Ask your coach for a new one.");
  const token = secret();
  const seconds = SESSION_DAYS * 86400;
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now()),
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256(token), user.id, now() + seconds),
  ]);
  return setCookie(json(publicUser(user)), url, token, seconds);
}

async function signOut(db, url, request) {
  const token = cookieToken(request);
  if (token) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
  return setCookie(json({}), url, "", 0);
}

async function currentUser(db, request) {
  const token = cookieToken(request);
  const user = token && await db.prepare(
    `SELECT u.id, u.name, u.email, u.is_coach FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`).bind(await sha256(token), now()).first();
  if (!user) throw new HttpError(401, "Please sign in.");
  return publicUser(user);
}

// The code is only ever returned here and by replaceCode; the database keeps a hash.
async function createClient(db, input) {
  const code = secret();
  const user = {
    id: crypto.randomUUID(),
    name: text(input.name, "Name", 100, true),
    email: text(input.email, "Email", 254) || null,
    is_coach: false,
  };
  if (user.email && !/^[^\s@]+@[^\s@]+$/.test(user.email)) throw bad("That email doesn't look right.");
  try {
    await db.prepare("INSERT INTO users (id, name, email, login_hash) VALUES (?, ?, ?, ?)")
      .bind(user.id, user.name, user.email, await sha256(code)).run();
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new HttpError(409, "Someone already uses that email.");
    throw e;
  }
  return { ...user, code };
}

async function replaceCode(db, userId) {
  const user = await db.prepare("SELECT is_coach FROM users WHERE id = ?").bind(userId).first();
  if (!user) throw new HttpError(404, "No such person.");
  if (user.is_coach) throw new HttpError(403, "Coach passwords are set with scripts/add_coach.py.");
  const code = secret();
  await db.batch([
    db.prepare("UPDATE users SET login_hash = ? WHERE id = ?").bind(await sha256(code), userId),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId),
  ]);
  return { code };
}

// Writes the workout, its blocks, movements, sets and pain flags together or
// not at all. json_each keeps it to a few statements however long it is.
// Pass createdBy for a new workout, or the revision being replaced for an existing one.
async function saveWorkout(db, userId, id, w, { createdBy, revision }) {
  const isNew = createdBy !== undefined;
  const all = w.blocks.flatMap(b => b.movements);
  const slugs = JSON.stringify([...new Set(all.flatMap(mv => mv.swap_slug ? [mv.slug, mv.swap_slug] : [mv.slug]))]);
  const unknown = await db.prepare(
    "SELECT value FROM json_each(?) WHERE value NOT IN (SELECT slug FROM movements)").bind(slugs).first("value");
  if (unknown != null) throw bad(`Unknown movement: ${unknown}.`);
  if (isNew && w.repeated_from_id &&
      !await db.prepare("SELECT 1 FROM workouts WHERE id = ? AND user_id = ?").bind(w.repeated_from_id, userId).first()) {
    throw bad("The workout being repeated doesn't exist.");
  }

  const blocks = JSON.stringify(w.blocks.map(({ movements, ...b }, i) => ({ ...b, position: i + 1 })));
  const movements = [], sets = [];
  w.blocks.forEach((b, bi) => b.movements.forEach(({ sets: done, ...mv }) => {
    const position = movements.length + 1;
    movements.push({ ...mv, position, block: bi + 1 });
    done.forEach(({ right, ...s }, n) => sets.push({ ...s, skipped: +s.skipped, swapped: +s.swapped, position, set_number: n + 1,
      by_side: right ? 1 : 0, right_reps: right?.reps ?? null, right_weight_lb: right?.weight_lb ?? null,
      right_seconds: right?.seconds ?? null, right_rpe: right?.rpe ?? null }));
  }));
  const flags = JSON.stringify(w.pain_flags.map((f, i) => ({ ...f, number: i + 1 })));
  const fields = [w.status, w.title, w.workout_date, w.location, w.phase, w.goal, w.notes, w.session_rpe];
  const statements = [
    ...(isNew ? [
      db.prepare(`INSERT INTO workouts (status, title, workout_date, location, phase, goal, notes, session_rpe, is_favorite,
                    id, user_id, created_by, repeated_from_id)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(...fields, +w.is_favorite, id, userId, createdBy, w.repeated_from_id),
    ] : [
      // An outdated revision becomes NULL, which the column refuses, so the whole batch is undone.
      db.prepare(`UPDATE workouts SET status = ?, title = ?, workout_date = ?, location = ?, phase = ?, goal = ?, notes = ?,
                    session_rpe = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'),
                    revision = CASE revision WHEN ? THEN revision + 1 END
                  WHERE id = ? AND user_id = ?`)
        .bind(...fields, revision, id, userId),
      db.prepare("DELETE FROM workout_movements WHERE workout_id = ?").bind(id),  // and their sets
      db.prepare("DELETE FROM workout_blocks WHERE workout_id = ?").bind(id),
      db.prepare("DELETE FROM pain_flags WHERE workout_id = ?").bind(id),
    ]),
    db.prepare(`INSERT INTO workout_blocks (workout_id, position, kind, title, rounds, rest_min_s, rest_max_s, notes)
                SELECT ?, value ->> 'position', value ->> 'kind', value ->> 'title', value ->> 'rounds',
                       value ->> 'rest_min_s', value ->> 'rest_max_s', value ->> 'notes' FROM json_each(?)`)
      .bind(id, blocks),
    db.prepare(`INSERT INTO workout_movements (workout_id, position, block, movement_slug, reps, tempo, rpe, load, cue, target, notes, swap_slug)
                SELECT ?, value ->> 'position', value ->> 'block', value ->> 'slug', value ->> 'reps', value ->> 'tempo',
                       value ->> 'rpe', value ->> 'load', value ->> 'cue', value ->> 'target', value ->> 'notes',
                       value ->> 'swap_slug' FROM json_each(?)`)
      .bind(id, JSON.stringify(movements)),
    db.prepare(`INSERT INTO workout_sets (workout_id, position, set_number, reps, weight_lb, seconds, rpe, skipped, swapped,
                                          by_side, right_reps, right_weight_lb, right_seconds, right_rpe)
                SELECT ?, value ->> 'position', value ->> 'set_number', value ->> 'reps',
                       value ->> 'weight_lb', value ->> 'seconds', value ->> 'rpe', value ->> 'skipped',
                       value ->> 'swapped', value ->> 'by_side', value ->> 'right_reps', value ->> 'right_weight_lb',
                       value ->> 'right_seconds', value ->> 'right_rpe' FROM json_each(?)`)
      .bind(id, JSON.stringify(sets)),
    db.prepare(`INSERT INTO pain_flags (workout_id, number, position, note, severity, created_at)
                SELECT ?, value ->> 'number', value ->> 'position', value ->> 'note', value ->> 'severity',
                       coalesce(value ->> 'created_at', strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) FROM json_each(?)`)
      .bind(id, flags),
  ];
  try { await db.batch(statements); } catch (e) {
    if (/NOT NULL constraint failed: workouts\.revision/.test(e.message)) {
      throw new HttpError(409, "This workout was changed somewhere else since you opened it.");
    }
    throw e;
  }
}

// One workout with everything in it: blocks in order, each with its movements
// and their sets, the pain flags, and for each movement `last`: the sets from
// the most recent earlier done workout that had it, or null.
// A set row as the API gives it, with `right` only for a set done one side at a time.
const sides = ({ by_side, right_reps, right_weight_lb, right_seconds, right_rpe, ...set }) =>
  by_side ? { ...set, right: { reps: right_reps, weight_lb: right_weight_lb, seconds: right_seconds, rpe: right_rpe } } : set;

async function loadWorkout(db, userId, id) {
  const [workout, blocks, movements, sets, flags, last] = (await db.batch([
    db.prepare(`SELECT id, status, title, workout_date, location, phase, goal, notes, session_rpe, is_favorite,
                       repeated_from_id, revision, created_at, updated_at
                FROM workouts WHERE id = ? AND user_id = ?`).bind(id, userId),
    db.prepare(`SELECT b.position, b.kind, b.title, b.rounds, b.rest_min_s, b.rest_max_s, b.notes
                FROM workout_blocks b JOIN workouts w ON w.id = b.workout_id
                WHERE b.workout_id = ? AND w.user_id = ? ORDER BY b.position`).bind(id, userId),
    db.prepare(`SELECT wm.block, wm.movement_slug AS slug, m.name, wm.reps, wm.tempo, wm.rpe, wm.load, wm.cue, wm.target, wm.notes,
                       wm.swap_slug, sw.name AS swap_name
                FROM workout_movements wm JOIN movements m ON m.slug = wm.movement_slug
                LEFT JOIN movements sw ON sw.slug = wm.swap_slug
                JOIN workouts w ON w.id = wm.workout_id
                WHERE wm.workout_id = ? AND w.user_id = ? ORDER BY wm.position`).bind(id, userId),
    db.prepare(`SELECT ws.position, ws.reps, ws.weight_lb, ws.seconds, ws.rpe, ws.skipped, ws.swapped,
                       ws.by_side, ws.right_reps, ws.right_weight_lb, ws.right_seconds, ws.right_rpe
                FROM workout_sets ws JOIN workouts w ON w.id = ws.workout_id
                WHERE ws.workout_id = ? AND w.user_id = ? ORDER BY ws.position, ws.set_number`).bind(id, userId),
    db.prepare(`SELECT f.position, f.note, f.severity, f.created_at
                FROM pain_flags f JOIN workouts w ON w.id = f.workout_id
                WHERE f.workout_id = ? AND w.user_id = ? ORDER BY f.number`).bind(id, userId),
    // Earlier means an earlier date, or the same date and saved before this one.
    db.prepare(`WITH this AS (SELECT workout_date, created_at FROM workouts WHERE id = ?1 AND user_id = ?2),
                past AS (
                  SELECT wm.movement_slug AS slug, w.id, w.workout_date, wm.position,
                         row_number() OVER (PARTITION BY wm.movement_slug
                                            ORDER BY w.workout_date DESC, w.created_at DESC, wm.position) AS n
                  FROM workouts w JOIN workout_movements wm ON wm.workout_id = w.id, this
                  WHERE w.user_id = ?2 AND w.status = 'done' AND w.id <> ?1
                    AND (w.workout_date < this.workout_date OR
                         (w.workout_date = this.workout_date AND w.created_at < this.created_at))
                    AND wm.movement_slug IN (SELECT movement_slug FROM workout_movements WHERE workout_id = ?1)
                    AND EXISTS (SELECT 1 FROM workout_sets s
                                WHERE s.workout_id = w.id AND s.position = wm.position AND s.skipped = 0 AND s.swapped = 0))
                SELECT p.slug, p.workout_date, s.reps, s.weight_lb, s.seconds, s.rpe,
                       s.by_side, s.right_reps, s.right_weight_lb, s.right_seconds, s.right_rpe
                FROM past p JOIN workout_sets s ON s.workout_id = p.id AND s.position = p.position AND s.skipped = 0 AND s.swapped = 0
                WHERE p.n = 1 ORDER BY p.slug, s.set_number`).bind(id, userId),
  ])).map(r => r.results);
  if (!workout.length) throw new HttpError(404, "No such workout.");

  const lastBySlug = {};
  for (const { slug, workout_date, ...set } of last) {
    (lastBySlug[slug] ??= { workout_date, sets: [] }).sets.push(sides(set));
  }
  const full = blocks.map(({ position, ...b }) => ({ ...b, movements: [] }));
  const flat = movements.map(({ block, ...mv }) => {
    const m = { ...mv, sets: [], last: lastBySlug[mv.slug] ?? null };
    full[block - 1].movements.push(m);
    return m;
  });
  for (const { position, skipped, swapped, ...set } of sets) flat[position - 1].sets.push({ ...sides(set), skipped: !!skipped, swapped: !!swapped });
  return { ...workout[0], is_favorite: !!workout[0].is_favorite, blocks: full, pain_flags: flags };
}

// Every workout a person has, newest first, with just what the list shows:
// no notes, blocks or sets, so years of history stay one small response.
async function listWorkouts(db, userId) {
  const [workouts, names] = (await db.batch([
    db.prepare(`SELECT id, status, title, workout_date, is_favorite, repeated_from_id, created_at, updated_at,
                  (SELECT count(*) FROM pain_flags f WHERE f.workout_id = workouts.id) AS pain_flag_count
                FROM workouts WHERE user_id = ? ORDER BY workout_date DESC, created_at DESC`).bind(userId),
    db.prepare(`SELECT wm.workout_id, m.name FROM workout_movements wm
                JOIN workouts w ON w.id = wm.workout_id JOIN movements m ON m.slug = wm.movement_slug
                WHERE w.user_id = ? ORDER BY wm.workout_id, wm.position`).bind(userId),
  ])).map(r => r.results);
  const byId = new Map(workouts.map(w => [w.id, { ...w, is_favorite: !!w.is_favorite, movement_names: [] }]));
  for (const { workout_id, name } of names) byId.get(workout_id).movement_names.push(name);
  return [...byId.values()];
}

// How many sets of each movement each workout in a date range has: the sets
// logged (not skipped) once it's done, the rounds planned until then.
// ---------- client profiles ----------

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const SIDES = ["", "left", "right", "both"];
const PAIN_STATUS = ["active", "easing", "resolved"];

// {goals?, preferences?, notes?,
//  days: [{weekday: "Monday".."Sunday", focus?, rules?}]        the focus and pattern rules of each training day
//  pain: [{area, side?: "" | "left" | "right" | "both", worse?, ok?, status?: "active" | "easing" | "resolved"}]
//  avoid: [{slug, reason?}], favorites: [{slug, note?}]           exercises from the catalogue
//  equipment: [{place, items?}]}                                   what they have where: "Home", "dumbbells to 50 lb, …"
function readProfile(p) {
  const list = (value, label, max, read) => {
    if (value == null) return [];
    if (!Array.isArray(value)) throw bad(`${label} must be a list.`);
    if (value.length > max) throw bad(`${label} can have at most ${max}.`);
    return value.map((x, i) => {
      if (!x || typeof x !== "object" || Array.isArray(x)) throw bad(`${label} ${i + 1} must be an object.`);
      return read(x, `${label} ${i + 1}`);
    });
  };
  const oneOf = (value, label, allowed, fallback) => {
    if (value == null || value === "") return fallback;
    if (!allowed.includes(value)) throw bad(`${label} must be one of: ${allowed.filter(Boolean).join(", ")}.`);
    return value;
  };
  const exercises = (value, label, noteKey) => {
    const out = list(value, label, 60, (x, l) => ({ slug: text(x.slug, `${l}: the exercise`, 100, true), [noteKey]: text(x[noteKey], `${l}: the note`, 300) }));
    if (new Set(out.map(x => x.slug)).size !== out.length) throw bad(`${label} lists an exercise twice.`);
    return out;
  };
  const days = list(p.days, "Training day", 7, (d, l) => {
    const weekday = oneOf(d.weekday, `${l}: the day`, WEEKDAYS, null);
    if (!weekday) throw bad(`${l}: pick a day.`);
    return { weekday, focus: text(d.focus, `${l}: the focus`, 100), rules: text(d.rules, `${l}: the rules`, 2000) };
  });
  if (new Set(days.map(d => d.weekday)).size !== days.length) throw bad("Each training day can only be listed once.");
  days.sort((a, b) => WEEKDAYS.indexOf(a.weekday) - WEEKDAYS.indexOf(b.weekday));
  return {
    goals: text(p.goals, "Goals", 2000),
    days,
    pain: list(p.pain, "Pain area", 20, (x, l) => ({
      area: text(x.area, `${l}: the area`, 80, true), side: oneOf(x.side, `${l}: the side`, SIDES, ""),
      worse: text(x.worse, `${l}: what makes it worse`, 1000), ok: text(x.ok, `${l}: what's OK`, 1000),
      status: oneOf(x.status, `${l}: the status`, PAIN_STATUS, "active"),
    })),
    avoid: exercises(p.avoid, "Exercise to avoid", "reason"),
    favorites: exercises(p.favorites, "Favourite exercise", "note"),
    equipment: list(p.equipment, "Equipment place", 8, (x, l) => ({ place: text(x.place, `${l}: the place`, 60, true), items: text(x.items, `${l}: the equipment`, 1000) })),
    preferences: text(p.preferences, "Preferences", 2000),
    notes: text(p.notes, "Notes", 4000),
  };
}

async function saveProfile(db, userId, profile, coachId) {
  const slugs = [...new Set([...profile.avoid, ...profile.favorites].map(x => x.slug))];
  if (slugs.length) {
    const { results } = await db.prepare("SELECT slug FROM movements WHERE slug IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(slugs)).all();
    const known = new Set(results.map(r => r.slug)), missing = slugs.find(s => !known.has(s));
    if (missing) throw bad(`There's no exercise “${missing}” in the library.`);
  }
  await db.prepare(`INSERT INTO client_profiles (user_id, data, updated_by) VALUES (?1, ?2, ?3)
                    ON CONFLICT (user_id) DO UPDATE SET data = ?2, updated_by = ?3,
                      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`)
    .bind(userId, JSON.stringify(profile), coachId).run();
}

// The profile with exercise names, and who changed it last. Everything empty if there's none yet.
async function loadProfile(db, userId) {
  const row = await db.prepare(`SELECT p.data, p.updated_at, u.name AS updated_by
                                FROM client_profiles p LEFT JOIN users u ON u.id = p.updated_by WHERE p.user_id = ?`).bind(userId).first();
  const p = row ? JSON.parse(row.data) : readProfile({});
  const slugs = [...p.avoid, ...p.favorites].map(x => x.slug);
  const { results } = slugs.length
    ? await db.prepare("SELECT slug, name FROM movements WHERE slug IN (SELECT value FROM json_each(?))").bind(JSON.stringify(slugs)).all()
    : { results: [] };
  const names = Object.fromEntries(results.map(r => [r.slug, r.name]));
  const named = list => list.map(x => ({ ...x, name: names[x.slug] ?? x.slug }));
  return { ...p, avoid: named(p.avoid), favorites: named(p.favorites),
           updated_at: row?.updated_at ?? null, updated_by: row?.updated_by ?? null };
}

async function volume(db, userId, from, to) {
  from = day(from, "from"); to = day(to, "to");
  if (to < from || Date.parse(to) - Date.parse(from) > 366 * 86400e3) throw bad("Ask for at most a year, from before to.");
  const { results } = await db.prepare(
    `SELECT w.id AS workout_id, w.workout_date, w.status, wm.movement_slug AS slug,
       CASE WHEN w.status = 'done'
            THEN (SELECT count(*) FROM workout_sets s WHERE s.workout_id = w.id AND s.position = wm.position AND s.skipped = 0)
            ELSE b.rounds END AS sets
     FROM workouts w JOIN workout_movements wm ON wm.workout_id = w.id
     JOIN workout_blocks b ON b.workout_id = w.id AND b.position = wm.block
     WHERE w.user_id = ? AND w.workout_date BETWEEN ? AND ?
     ORDER BY w.workout_date, w.created_at, wm.position`).bind(userId, from, to).all();
  return results;
}
