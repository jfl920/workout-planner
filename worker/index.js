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
//   POST   /api/users/:user/workouts          a workout (see readWorkout)
//   GET    /api/users/:user/workouts/:id
//   PUT    /api/users/:user/workouts/:id      replaces the workout
//   PATCH  /api/users/:user/workouts/:id      {is_favorite}
//   DELETE /api/users/:user/workouts/:id
//
// Clients can only reach their own workouts; coaches can reach everyone's.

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

  const m = url.pathname.match(/^\/api\/users(?:\/([^/]+)\/(?:(code)|workouts(?:\/([^/]+))?))?$/);
  if (!m) throw new HttpError(404, "Not found.");
  const [, userId, isCode, workoutId] = m;

  if (!userId || isCode) {
    if (!me.is_coach) throw new HttpError(403, "Only coaches can do that.");
    if (!userId && method === "GET") {
      const { results } = await db.prepare(
        "SELECT id, name, email, is_coach FROM users ORDER BY name COLLATE NOCASE").all();
      return json(results.map(publicUser));
    }
    if (method !== "POST") throw new HttpError(405, "Method not allowed.");
    return isCode ? json(await replaceCode(db, userId)) : json(await createClient(db, await body(request)), 201);
  }

  if (userId !== me.id &&
      !(me.is_coach && await db.prepare("SELECT 1 FROM users WHERE id = ?").bind(userId).first())) {
    throw new HttpError(404, "No such person.");
  }
  if (!workoutId) {
    if (method === "GET") return json(await listWorkouts(db, userId));
    if (method === "POST") {
      const id = crypto.randomUUID();
      await saveWorkout(db, userId, id, readWorkout(await body(request)), me.id);
      return json(await loadWorkout(db, userId, id), 201);
    }
    throw new HttpError(405, "Method not allowed.");
  }

  const current = await loadWorkout(db, userId, workoutId);
  if (method === "GET") return json(current);
  if (method === "PUT") {
    await saveWorkout(db, userId, workoutId, readWorkout(await body(request)));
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

// {title, status: "planned" | "done", workout_date: "YYYY-MM-DD", notes?, is_favorite?, repeated_from_id?,
//  movements: [{slug, target?, notes?, sets?: [{reps?, weight_lb?, seconds?, rpe?}]}]}
function readWorkout(w) {
  const day = w.workout_date;
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) {
    throw bad("The date must look like 2026-12-31.");
  }
  if (w.status !== "planned" && w.status !== "done") throw bad("Status must be planned or done.");
  if (!Array.isArray(w.movements) || !w.movements.length) throw bad("A workout needs at least one movement.");
  if (w.movements.length > 50) throw bad("A workout can have at most 50 movements.");
  return {
    title: text(w.title, "Title", 100, true),
    status: w.status,
    workout_date: day,
    notes: text(w.notes, "Notes", 2000),
    is_favorite: w.is_favorite === true,
    repeated_from_id: text(w.repeated_from_id, "repeated_from_id", 64) || null,
    movements: w.movements.map(mv => {
      if (!mv || typeof mv !== "object") throw bad("Each movement must be an object.");
      const sets = mv.sets ?? [];
      if (!Array.isArray(sets) || sets.length > 50) throw bad("Sets must be a list of at most 50.");
      return {
        slug: text(mv.slug, "Movement", 100, true),
        target: text(mv.target, "Target", 200),
        notes: text(mv.notes, "Movement notes", 1000),
        sets: sets.map(s => {
          if (!s || typeof s !== "object") throw bad("Each set must be an object.");
          return {
            reps: number(s.reps, "Reps", { max: 10000, integer: true }),
            weight_lb: number(s.weight_lb, "Weight", { max: 5000 }),
            seconds: number(s.seconds, "Seconds", { max: 86400, integer: true }),
            rpe: number(s.rpe, "RPE", { min: 1, max: 10 }),
          };
        }),
      };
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

// Writes the workout, its movements and its sets together or not at all.
// json_each keeps it to a few statements however long the workout is.
// Pass createdBy for a new workout; leave it out to replace an existing one.
async function saveWorkout(db, userId, id, w, createdBy) {
  const isNew = createdBy !== undefined;
  const slugs = JSON.stringify([...new Set(w.movements.map(mv => mv.slug))]);
  const unknown = await db.prepare(
    "SELECT value FROM json_each(?) WHERE value NOT IN (SELECT slug FROM movements)").bind(slugs).first("value");
  if (unknown != null) throw bad(`Unknown movement: ${unknown}.`);
  if (isNew && w.repeated_from_id &&
      !await db.prepare("SELECT 1 FROM workouts WHERE id = ? AND user_id = ?").bind(w.repeated_from_id, userId).first()) {
    throw bad("The workout being repeated doesn't exist.");
  }

  const movements = JSON.stringify(w.movements.map((mv, i) => ({ position: i + 1, slug: mv.slug, target: mv.target, notes: mv.notes })));
  const sets = JSON.stringify(w.movements.flatMap((mv, i) =>
    mv.sets.map((s, n) => ({ position: i + 1, set_number: n + 1, ...s }))));
  await db.batch([
    ...(isNew ? [
      db.prepare(`INSERT INTO workouts (id, user_id, created_by, status, title, workout_date, notes, is_favorite, repeated_from_id)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, userId, createdBy, w.status, w.title, w.workout_date, w.notes, +w.is_favorite, w.repeated_from_id),
    ] : [
      db.prepare(`UPDATE workouts SET status = ?, title = ?, workout_date = ?, notes = ?, is_favorite = ?,
                    updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
                  WHERE id = ? AND user_id = ?`)
        .bind(w.status, w.title, w.workout_date, w.notes, +w.is_favorite, id, userId),
      db.prepare("DELETE FROM workout_movements WHERE workout_id = ?").bind(id),
    ]),
    db.prepare(`INSERT INTO workout_movements (workout_id, position, movement_slug, target, notes)
                SELECT ?, value ->> 'position', value ->> 'slug', value ->> 'target', value ->> 'notes' FROM json_each(?)`)
      .bind(id, movements),
    db.prepare(`INSERT INTO workout_sets (workout_id, position, set_number, reps, weight_lb, seconds, rpe)
                SELECT ?, value ->> 'position', value ->> 'set_number', value ->> 'reps',
                       value ->> 'weight_lb', value ->> 'seconds', value ->> 'rpe' FROM json_each(?)`)
      .bind(id, sets),
  ]);
}

// One workout with everything in it: movements in order, each with its sets.
async function loadWorkout(db, userId, id) {
  const [workout, movements, sets] = (await db.batch([
    db.prepare(`SELECT id, status, title, workout_date, notes, is_favorite, repeated_from_id, created_at, updated_at
                FROM workouts WHERE id = ? AND user_id = ?`).bind(id, userId),
    db.prepare(`SELECT wm.movement_slug AS slug, m.name, wm.target, wm.notes
                FROM workout_movements wm JOIN movements m ON m.slug = wm.movement_slug
                JOIN workouts w ON w.id = wm.workout_id
                WHERE wm.workout_id = ? AND w.user_id = ? ORDER BY wm.position`).bind(id, userId),
    db.prepare(`SELECT ws.position, ws.reps, ws.weight_lb, ws.seconds, ws.rpe
                FROM workout_sets ws JOIN workouts w ON w.id = ws.workout_id
                WHERE ws.workout_id = ? AND w.user_id = ? ORDER BY ws.position, ws.set_number`).bind(id, userId),
  ])).map(r => r.results);
  if (!workout.length) throw new HttpError(404, "No such workout.");
  const full = { ...workout[0], is_favorite: !!workout[0].is_favorite, movements: movements.map(mv => ({ ...mv, sets: [] })) };
  for (const { position, ...set } of sets) full.movements[position - 1].sets.push(set);
  return full;
}

// Every workout a person has, newest first, with just what the list shows:
// no notes, targets or sets, so years of history stay one small response.
async function listWorkouts(db, userId) {
  const [workouts, names] = (await db.batch([
    db.prepare(`SELECT id, status, title, workout_date, is_favorite, repeated_from_id, created_at, updated_at
                FROM workouts WHERE user_id = ? ORDER BY workout_date DESC, created_at DESC`).bind(userId),
    db.prepare(`SELECT wm.workout_id, m.name FROM workout_movements wm
                JOIN workouts w ON w.id = wm.workout_id JOIN movements m ON m.slug = wm.movement_slug
                WHERE w.user_id = ? ORDER BY wm.workout_id, wm.position`).bind(userId),
  ])).map(r => r.results);
  const byId = new Map(workouts.map(w => [w.id, { ...w, is_favorite: !!w.is_favorite, movement_names: [] }]));
  for (const { workout_id, name } of names) byId.get(workout_id).movement_names.push(name);
  return [...byId.values()];
}
