import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, test } from "node:test";
import { getPlatformProxy } from "wrangler";
import worker from "../worker/index.js";

let proxy, env;
let coach;  // the coach's session cookie; calls use it unless given another
const call = async (method, path, body, cookie = coach, headers = {}) => {
  const res = await worker.fetch(new Request("http://localhost/api" + path, {
    method, headers: { Cookie: cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  return { status: res.status, body: res.status === 204 ? null : await res.json(),
           cookie: res.headers.get("Set-Cookie")?.split(";")[0] };
};
const COACH_CODE = "test-coach-code";
const hash = s => createHash("sha256").update(s).digest("hex");
const workout = (extra = {}) => ({
  title: "Push day", status: "done", workout_date: "2026-12-21",
  blocks: [{ kind: "straight", rounds: 2, movements: [
    { slug: "b", sets: [{ reps: 8, weight_lb: 52.5, rpe: 7.5 }, { reps: 6, weight_lb: 55 }] },
    { slug: "a", notes: "slow", sets: [{ seconds: 30 }] },
    { slug: "b" },
  ] }],
  ...extra,
});
// A workout with one straight block of these movements.
const moves = (...movements) => [{ kind: "straight", movements }];
const allMoves = w => w.blocks.flatMap(b => b.movements);

before(async () => {
  proxy = await getPlatformProxy({ persist: false });
  env = { DB: proxy.env.DB };
  await migrate(name => name.startsWith("0001"));
  await env.DB.prepare("INSERT INTO movements VALUES ('a','Alpha','upper','weighted'),('b','Beta','lower','bodyweight')").run();
  await env.DB.prepare("INSERT INTO users (id, name, email, is_coach, login_hash) VALUES ('c', 'Coach', 'coach@example.com', 1, ?)")
    .bind(hash(COACH_CODE)).run();
  // A workout saved before 0002, to check the migration keeps it.
  await env.DB.batch([
    env.DB.prepare("INSERT INTO workouts (id, user_id, status, title, workout_date) VALUES ('old', 'c', 'done', 'Old', '2026-01-05')"),
    env.DB.prepare("INSERT INTO workout_movements (workout_id, position, movement_slug, target) VALUES ('old', 1, 'a', '3 x 8'), ('old', 2, 'b', '')"),
    env.DB.prepare("INSERT INTO workout_sets (workout_id, position, set_number, reps) VALUES ('old', 1, 1, 8), ('old', 1, 2, 8), ('old', 1, 3, 7)"),
  ]);
  await migrate(name => !name.startsWith("0001"));
  coach = (await call("POST", "/session", { code: COACH_CODE, email: "Coach@example.com", coach: true }, "")).cookie;
});
after(() => proxy.dispose());

// Runs the migrations, in order, as Wrangler does: those `which` picks.
async function migrate(which) {
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter(n => n.endsWith(".sql") && which(n)).sort()) {
    const sql = readFileSync(new URL(name, dir), "utf8");
    for (const s of sql.replace(/--.*$/gm, "").split(";").filter(s => s.trim())) await env.DB.prepare(s).run();
  }
}

const person = async name => (await call("POST", "/users", { name })).body.id;

const signIn = async code => (await call("POST", "/session", { code }, "")).cookie;

test("nothing personal without signing in", async () => {
  for (const path of ["/me", "/users", "/users/c/workouts"]) {
    assert.equal((await call("GET", path, undefined, "")).status, 401);
  }
  assert.equal((await call("POST", "/session", { code: "wrong" }, "")).status, 401);
});

test("the coach portal only takes a coach's own email and password", async () => {
  const client = (await call("POST", "/users", { name: "C", email: "c@example.com" })).body;
  for (const [code, email] of [[COACH_CODE, "c@example.com"], [client.code, "c@example.com"], [COACH_CODE, undefined]]) {
    assert.equal((await call("POST", "/session", { code, email, coach: true }, "")).status, 401);
  }
});

test("clients reach only their own workouts and no coach features", async () => {
  const mine = (await call("POST", "/users", { name: "Mine" })).body;
  const other = (await call("POST", "/users", { name: "Other" })).body;
  const cookie = await signIn(mine.code);
  assert.equal((await call("GET", "/me", undefined, cookie)).body.id, mine.id);
  assert.equal((await call("GET", "/users", undefined, cookie)).status, 403);
  assert.equal((await call("POST", "/users", { name: "X" }, cookie)).status, 403);
  assert.equal((await call("POST", `/users/${mine.id}/code`, {}, cookie)).status, 403);
  assert.equal((await call("GET", `/users/${other.id}/workouts`, undefined, cookie)).status, 404);
  assert.equal((await call("POST", `/users/${other.id}/workouts`, workout(), cookie)).status, 404);
});

test("a coach preps a workout; the client logs it and the plan is kept", async () => {
  const client = (await call("POST", "/users", { name: "Prep" })).body;
  const cookie = await signIn(client.code);
  const list = `/users/${client.id}/workouts`;
  await call("POST", list, workout({ status: "planned", blocks: moves({ slug: "a", target: "3 x 8" }) }));
  const [summary] = (await call("GET", list, undefined, cookie)).body;
  const w = (await call("GET", `${list}/${summary.id}`, undefined, cookie)).body;
  assert.deepEqual([w.status, w.blocks[0].movements[0].target], ["planned", "3 x 8"]);
  w.status = "done";
  w.blocks[0].movements[0].sets = [{ reps: 8 }];
  assert.equal((await call("PUT", `${list}/${w.id}`, w, cookie)).status, 200);
  const done = (await call("GET", `${list}/${w.id}`)).body;
  const [mv] = allMoves(done);
  assert.deepEqual([done.status, mv.target, mv.sets[0].reps], ["done", "3 x 8", 8]);
});

test("signing out, a new link, and expiry all end the session", async () => {
  const c = (await call("POST", "/users", { name: "Session" })).body;
  const status = async cookie => (await call("GET", "/me", undefined, cookie)).status;
  let cookie = await signIn(c.code);
  await call("DELETE", "/session", undefined, cookie);
  assert.equal(await status(cookie), 401);
  cookie = await signIn(c.code);
  const { code } = (await call("POST", `/users/${c.id}/code`, {})).body;
  assert.equal(await status(cookie), 401);
  assert.equal((await call("POST", "/session", { code: c.code }, "")).status, 401);
  cookie = await signIn(code);
  assert.equal(await status(cookie), 200);
  await env.DB.prepare("UPDATE sessions SET expires_at = 1 WHERE user_id = ?").bind(c.id).run();
  assert.equal(await status(cookie), 401);
});

test("refuses writes started by another site", async () => {
  assert.equal((await call("POST", "/users", { name: "X" }, coach, { Origin: "https://evil.example" })).status, 403);
});

test("users: name required, email unique", async () => {
  assert.equal((await call("POST", "/users", { name: " " })).status, 400);
  assert.equal((await call("POST", "/users", { name: "A", email: "a@example.com" })).status, 201);
  assert.equal((await call("POST", "/users", { name: "B", email: "A@example.com" })).status, 409);
});

test("a workout keeps its movements in order, with sets", async () => {
  const u = await person("Order");
  const { status, body } = await call("POST", `/users/${u}/workouts`, workout());
  assert.equal(status, 201);
  assert.deepEqual(allMoves(body).map(m => m.name), ["Beta", "Alpha", "Beta"]);
  assert.deepEqual(allMoves(body)[0].sets[0], { reps: 8, weight_lb: 52.5, seconds: null, rpe: 7.5, skipped: false, swapped: false });
  assert.equal(allMoves(body)[1].notes, "slow");
  assert.deepEqual((await call("GET", `/users/${u}/workouts/${body.id}`)).body, body);
});

test("the list has every workout, newest first, as summaries", async () => {
  const u = await person("History");
  const w = (await call("POST", `/users/${u}/workouts`, workout({ notes: "felt good" }))).body;
  const [summary] = (await call("GET", `/users/${u}/workouts`)).body;
  const { notes, blocks, pain_flags, location, phase, goal, session_rpe, revision, ...rest } = w;
  assert.deepEqual(summary, { ...rest, movement_names: ["Beta", "Alpha", "Beta"], pain_flag_count: 0 });

  // More than the old cap of 200, straight into the database to keep the test quick.
  await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
    INSERT INTO workouts (id, user_id, status, title, workout_date)
    SELECT 'old-' || i, ?, 'done', 'Old ' || i, date('2020-01-01', '+' || i || ' days') FROM n`).bind(u).run();
  const all = (await call("GET", `/users/${u}/workouts`)).body;
  assert.equal(all.length, 251);
  assert.deepEqual([all[0].id, all[1].id, all.at(-1).id], [w.id, "old-250", "old-1"]);
});

test("rejects bad workouts and saves nothing", async () => {
  const u = await person("Bad");
  const block = extra => ({ blocks: [{ kind: "superset", movements: [{ slug: "a" }], ...extra }] });
  for (const extra of [{ blocks: [] }, { blocks: undefined }, { blocks: moves({ slug: "nope" }) },
    { status: "maybe" }, { workout_date: "2026-02-30" }, { title: "" }, { repeated_from_id: "nope" },
    { blocks: moves({ slug: "a", sets: [{ rpe: 11 }] }) }, { blocks: [{ kind: "straight", movements: [] }] },
    block({ kind: "yoga" }), block({ rounds: 0 }), block({ rounds: 1.5 }), block({ rest_min_s: 90, rest_max_s: 60 }),
    block({ rest_max_s: 60 }), block({ rest_min_s: -1 }), { blocks: moves({ slug: "a", tempo: "x".repeat(21) }) },
    { blocks: moves({ slug: "a", cue: 5 }) }, { session_rpe: 0 },
    { pain_flags: [{ note: " " }] }, { pain_flags: [{ note: "knee", position: 4 }] },
    { pain_flags: [{ note: "knee", severity: 11 }] }, { pain_flags: [{ note: "knee", created_at: "yesterday" }] },
    { blocks: Array.from({ length: 21 }, () => moves({ slug: "a" })[0]) },
    { blocks: Array.from({ length: 6 }, () => ({ kind: "circuit", movements: Array(9).fill({ slug: "a" }) })) }]) {
    assert.equal((await call("POST", `/users/${u}/workouts`, workout(extra))).status, 400, JSON.stringify(extra));
  }
  assert.deepEqual((await call("GET", `/users/${u}/workouts`)).body, []);
});

test("edit, favorite, repeat, delete", async () => {
  const u = await person("Edit");
  const w = (await call("POST", `/users/${u}/workouts`, workout())).body;
  const at = `/users/${u}/workouts/${w.id}`;
  const edited = await call("PUT", at, workout({ revision: w.revision, title: "New", blocks: moves({ slug: "a" }) }));
  assert.deepEqual([edited.body.title, allMoves(edited.body).length, allMoves(edited.body)[0].sets], ["New", 1, []]);
  assert.equal((await call("PUT", at, workout({ revision: 2, blocks: [] }))).status, 400);
  await call("PATCH", at, { is_favorite: true });
  assert.equal((await call("GET", at)).body.is_favorite, true);

  const again = (await call("POST", `/users/${u}/workouts`, workout({ repeated_from_id: w.id }))).body;
  assert.equal(again.repeated_from_id, w.id);
  assert.equal((await call("DELETE", at)).status, 204);
  assert.equal((await call("GET", at)).status, 404);
  assert.equal((await call("GET", `/users/${u}/workouts/${again.id}`)).body.repeated_from_id, null);
});

test("a save from an out-of-date copy is refused and changes nothing", async () => {
  const u = await person("Stale");
  const w = (await call("POST", `/users/${u}/workouts`, workout())).body;
  const at = `/users/${u}/workouts/${w.id}`;
  assert.equal(w.revision, 1);
  assert.equal((await call("PUT", at, workout())).status, 400);
  // Two people save the same copy at once: one wins, the other is told.
  const both = await Promise.all(["One", "Two"].map(title => call("PUT", at, { ...w, title })));
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
  const won = both.find(r => r.status === 200).body;
  assert.equal(won.revision, 2);
  assert.equal((await call("PUT", at, { ...w, blocks: moves({ slug: "a" }), pain_flags: [{ note: "x" }] })).status, 409);
  assert.deepEqual((await call("GET", at)).body, won);
  // A favorite isn't a save, and a save doesn't undo it.
  await call("PATCH", at, { is_favorite: true });
  const again = await call("PUT", at, won);
  assert.deepEqual([again.status, again.body.is_favorite], [200, true]);
});

test("a workout can't be reached through someone else", async () => {
  const [u, other] = [await person("One"), await person("Two")];
  const w = (await call("POST", `/users/${u}/workouts`, workout())).body;
  for (const [method, body] of [["GET"], ["PUT", workout()], ["PATCH", { is_favorite: true }], ["DELETE"]]) {
    assert.equal((await call(method, `/users/${other}/workouts/${w.id}`, body)).status, 404);
  }
  assert.equal((await call("POST", `/users/${other}/workouts`, workout({ repeated_from_id: w.id }))).status, 400);
  assert.equal((await call("GET", `/users/${u}/workouts`)).body.length, 1);
});

test("migration 0002 keeps older workouts as one block", async () => {
  const old = (await call("GET", "/users/c/workouts/old")).body;
  assert.equal(old.blocks.length, 1);
  const [b] = old.blocks;
  assert.deepEqual([b.kind, b.rounds, b.rest_min_s, b.title], ["straight", 3, null, ""]);
  assert.deepEqual(b.movements.map(m => [m.slug, m.target, m.sets.length, m.reps]), [["a", "3 x 8", 3, ""], ["b", "", 0, ""]]);
  assert.deepEqual([old.location, old.session_rpe, old.pain_flags], ["", null, []]);
});

test("blocks, prescriptions and pain flags are kept as sent", async () => {
  const u = (await call("POST", "/users", { name: "Blocks" })).body;
  const sent = {
    title: "Upper-body strength", status: "planned", workout_date: "2026-12-21",
    location: "Office Gym", phase: "Phase 2 + 5", goal: "Strength and shoulder stability",
    blocks: [
      { kind: "warmup", title: "Warm-up", movements: [{ slug: "b", reps: "1 × 3 min" }] },
      { kind: "superset", title: "Chest power superset", rounds: 3, rest_min_s: 60, rest_max_s: 90, notes: "Contrast pair",
        movements: [
          { slug: "a", reps: "6–8", tempo: "2 / 0 / 1", rpe: "8", load: "45 → 50 lb", cue: "Feet planted" },
          { slug: "b", reps: "6–8", tempo: "1 / 0 / X", rpe: "7–8", load: "Body weight", cue: "Fast up" }] },
    ],
  };
  const list = `/users/${u.id}/workouts`;
  const w = (await call("POST", list, sent)).body;
  assert.deepEqual(w.blocks.map(b => [b.kind, b.title, b.rounds, b.rest_min_s, b.rest_max_s, b.notes]),
    [["warmup", "Warm-up", 1, null, null, ""], ["superset", "Chest power superset", 3, 60, 90, "Contrast pair"]]);
  assert.deepEqual(w.blocks[1].movements.map(m => [m.name, m.reps, m.tempo, m.rpe, m.load, m.cue]),
    [["Alpha", "6–8", "2 / 0 / 1", "8", "45 → 50 lb", "Feet planted"], ["Beta", "6–8", "1 / 0 / X", "7–8", "Body weight", "Fast up"]]);
  assert.deepEqual([w.location, w.phase, w.goal], [sent.location, sent.phase, sent.goal]);

  // The client logs round 1, skips round 2 of A, flags pain and finishes.
  const cookie = await signIn(u.code);
  const [a, b] = w.blocks[1].movements;
  a.sets = [{ reps: 8, weight_lb: 45, rpe: 8 }, { skipped: true }];
  b.sets = [{ reps: 7, rpe: 7 }];
  Object.assign(w, { status: "done", session_rpe: 8, notes: "Felt strong",
    pain_flags: [{ position: 2, note: "Right shoulder, front", severity: 3, created_at: "2026-12-21T18:05:00Z" }, { note: "Tired" }] });
  const done = (await call("PUT", `${list}/${w.id}`, w, cookie)).body;
  assert.deepEqual(done.blocks[1].movements[0].sets.map(s => s.skipped), [false, true]);
  assert.equal(done.session_rpe, 8);
  assert.deepEqual(done.pain_flags[0], { position: 2, note: "Right shoulder, front", severity: 3, created_at: "2026-12-21T18:05:00Z" });
  assert.equal(done.pain_flags[1].position, null);
  assert.match(done.pain_flags[1].created_at, /^\d{4}-\d\d-\d\dT/);

  // Saving again keeps the flags' times.
  const again = (await call("PUT", `${list}/${w.id}`, done, cookie)).body;
  assert.deepEqual(again.pain_flags, done.pain_flags);
  assert.equal((await call("GET", list)).body[0].pain_flag_count, 2);
  const listed = (await call("GET", "/users")).body.find(p => p.id === u.id);
  assert.equal(listed.recent_pain_flags, workoutIsRecent(sent.workout_date) ? 2 : 0);
});
const workoutIsRecent = d => Date.parse(d) >= Date.now() - 14 * 86400e3;

test("each movement shows its sets from the last earlier workout that had it", async () => {
  const u = await person("Last");
  const list = `/users/${u}/workouts`;
  const post = async (date, status, ...movements) => (await call("POST", list, { title: "W", status, workout_date: date, blocks: moves(...movements) })).body;
  await post("2026-12-01", "done", { slug: "a", sets: [{ reps: 5, weight_lb: 40 }] });
  await post("2026-12-08", "done", { slug: "a", sets: [{ reps: 8, weight_lb: 45, rpe: 8 }, { skipped: true }, { reps: 7, weight_lb: 45 }] });
  await post("2026-12-10", "done", { slug: "a", sets: [{ skipped: true }] });     // nothing logged: passed over
  await post("2026-12-12", "planned", { slug: "a" });                             // not done: passed over
  await post("2026-12-30", "done", { slug: "a", sets: [{ reps: 1 }] });           // later: passed over
  const w = await post("2026-12-15", "planned", { slug: "a" }, { slug: "b" });
  const [a, b] = allMoves(w);
  assert.deepEqual(a.last, { workout_date: "2026-12-08", sets: [
    { reps: 8, weight_lb: 45, seconds: null, rpe: 8 }, { reps: 7, weight_lb: 45, seconds: null, rpe: null }] });
  assert.equal(b.last, null);
  // Someone else's history never shows.
  const other = await person("Other last");
  const theirs = (await call("POST", `/users/${other}/workouts`, { title: "W", status: "planned", workout_date: "2026-12-15", blocks: moves({ slug: "a" }) })).body;
  assert.equal(allMoves(theirs)[0].last, null);
});

test("volume counts planned rounds and logged sets for the coverage grid", async () => {
  const u = (await call("POST", "/users", { name: "Volume" })).body;
  const list = `/users/${u.id}/workouts`;
  await call("POST", list, { title: "P", status: "planned", workout_date: "2026-12-14",
    blocks: [{ kind: "superset", rounds: 3, movements: [{ slug: "a" }, { slug: "b" }] }] });
  await call("POST", list, { title: "D", status: "done", workout_date: "2026-12-07",
    blocks: moves({ slug: "a", sets: [{ reps: 8 }, { skipped: true }, { reps: 8 }] }) });
  await call("POST", list, { title: "Out", status: "done", workout_date: "2026-11-01", blocks: moves({ slug: "a", sets: [{ reps: 1 }] }) });
  const got = (await call("GET", `/users/${u.id}/volume?from=2026-12-01&to=2026-12-20`)).body;
  assert.deepEqual(got.map(r => [r.workout_date, r.slug, r.sets]),
    [["2026-12-07", "a", 2], ["2026-12-14", "a", 3], ["2026-12-14", "b", 3]]);
  for (const q of ["", "?from=2026-12-01", "?from=2026-12-20&to=2026-12-01", "?from=2020-01-01&to=2026-01-01", "?from=x&to=y"]) {
    assert.equal((await call("GET", `/users/${u.id}/volume${q}`)).status, 400, q);
  }
  const cookie = await signIn(u.code);
  assert.equal((await call("GET", `/users/${u.id}/volume?from=2026-12-01&to=2026-12-20`, undefined, cookie)).status, 200);
  assert.equal((await call("GET", `/users/c/volume?from=2026-12-01&to=2026-12-20`, undefined, cookie)).status, 404);
});

test("a swap for pain is kept, and sets done as the swap stay out of last time", async () => {
  const u = await person("Swap");
  const list = `/users/${u}/workouts`;
  const post = async (date, status, ...movements) => (await call("POST", list, { title: "W", status, workout_date: date, blocks: moves(...movements) })).body;
  // An unknown swap is refused like an unknown movement.
  assert.equal((await call("POST", list, { title: "W", status: "planned", workout_date: "2026-12-01",
    blocks: moves({ slug: "a", swap_slug: "nope" }) })).status, 400);

  // Set 1 as planned, then it hurt: sets 2 and 3 as the swap.
  const done = await post("2026-12-08", "done", { slug: "a", swap_slug: "b", sets: [
    { reps: 8, weight_lb: 45 }, { reps: 10, swapped: true }, { reps: 10, swapped: true }] });
  const [a] = allMoves(done);
  assert.deepEqual([a.swap_slug, a.swap_name], ["b", "Beta"]);
  assert.deepEqual(a.sets.map(s => [s.reps, s.swapped]), [[8, false], [10, true], [10, true]]);

  const next = await post("2026-12-15", "planned", { slug: "a", swap_slug: "b" }, { slug: "b" });
  const [a2, b2] = allMoves(next);
  assert.deepEqual(a2.last.sets.map(s => s.reps), [8]);
  assert.equal(b2.last, null);   // B was only done as A's swap
  // No swap: null, not the empty string.
  assert.equal(allMoves(await post("2026-12-16", "planned", { slug: "a" }))[0].swap_slug, null);
});

test("a client's profile: only coaches read or change it, and it's kept as sent", async () => {
  const yang = (await call("POST", "/users", { name: "Profiled" })).body;
  const empty = await call("GET", `/users/${yang.id}/profile`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { goals: "", days: [], pain: [], avoid: [], favorites: [], equipment: [], preferences: "", notes: "",
    updated_at: null, updated_by: null });

  const profile = {
    goals: "Upper-body strength and power",
    days: [{ weekday: "Thursday", focus: "Lower body" }, { weekday: "Monday", focus: "Upper body", rules: "Power superset first" }],
    pain: [{ area: "Shoulder", side: "right", worse: "Chest press", ok: "Overhead press" }],
    avoid: [{ slug: "b", reason: "Hurts" }],
    favorites: [{ slug: "a" }],
    equipment: [{ place: "Home", items: "Dumbbells to 50 lb" }],
    preferences: "Supersets", notes: "",
  };
  const saved = await call("PUT", `/users/${yang.id}/profile`, profile);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.days.map(d => d.weekday), ["Monday", "Thursday"], "days come back in week order");
  assert.deepEqual(saved.body.pain, [{ area: "Shoulder", side: "right", worse: "Chest press", ok: "Overhead press", status: "active" }]);
  assert.deepEqual(saved.body.avoid, [{ slug: "b", reason: "Hurts", name: "Beta" }]);
  assert.deepEqual(saved.body.favorites, [{ slug: "a", note: "", name: "Alpha" }]);
  assert.equal(saved.body.updated_by, "Coach");
  assert.ok(saved.body.updated_at);
  assert.deepEqual((await call("GET", `/users/${yang.id}/profile`)).body, saved.body);

  // The client can't see it, even their own; nor can another client.
  const cookie = await signIn(yang.code);
  for (const method of ["GET", "PUT"]) assert.equal((await call(method, `/users/${yang.id}/profile`, method === "PUT" ? profile : undefined, cookie)).status, 403);
  assert.equal((await call("GET", "/users/nobody/profile")).status, 404);
});

test("rejects bad profiles and keeps the one saved", async () => {
  const id = await person("Picky");
  await call("PUT", `/users/${id}/profile`, { goals: "Keep me" });
  for (const bad of [
    { days: [{ weekday: "Funday" }] },
    { days: [{ weekday: "Monday" }, { weekday: "Monday" }] },
    { days: [{ focus: "No day" }] },
    { pain: [{ side: "right" }] },
    { pain: [{ area: "Knee", side: "middle" }] },
    { pain: [{ area: "Knee", status: "gone" }] },
    { avoid: [{ slug: "nope" }] },
    { avoid: [{ slug: "a" }, { slug: "a" }] },
    { favorites: "a" },
    { equipment: [{ items: "No place" }] },
    { goals: "x".repeat(2001) },
  ]) assert.equal((await call("PUT", `/users/${id}/profile`, bad)).status, 400, JSON.stringify(bad));
  assert.equal((await call("GET", `/users/${id}/profile`)).body.goals, "Keep me");
});

test("a set done one side at a time keeps left and right, and shows in last time", async () => {
  const id = await person("Sided");
  const sided = { reps: 10, weight_lb: 10, rpe: 7, right: { reps: 8, weight_lb: 10, rpe: 8 } };
  const first = await call("POST", `/users/${id}/workouts`, workout({ workout_date: "2026-12-01",
    blocks: moves({ slug: "a", reps: "10 / side", sets: [sided, { seconds: 30, right: { seconds: 25 } }, { reps: 9 }] }) }));
  assert.equal(first.status, 201);
  assert.deepEqual(allMoves(first.body)[0].sets, [
    { reps: 10, weight_lb: 10, seconds: null, rpe: 7, skipped: false, swapped: false, right: { reps: 8, weight_lb: 10, seconds: null, rpe: 8 } },
    { reps: null, weight_lb: null, seconds: 30, rpe: null, skipped: false, swapped: false, right: { reps: null, weight_lb: null, seconds: 25, rpe: null } },
    { reps: 9, weight_lb: null, seconds: null, rpe: null, skipped: false, swapped: false },
  ]);
  const next = await call("POST", `/users/${id}/workouts`, workout({ status: "planned", workout_date: "2026-12-08", blocks: moves({ slug: "a" }) }));
  assert.deepEqual(allMoves(next.body)[0].last.sets[0], { reps: 10, weight_lb: 10, seconds: null, rpe: 7, right: { reps: 8, weight_lb: 10, seconds: null, rpe: 8 } });
  for (const right of ["8", [8], { reps: -1 }]) {
    assert.equal((await call("POST", `/users/${id}/workouts`, workout({ blocks: moves({ slug: "a", sets: [{ reps: 8, right }] }) }))).status, 400);
  }
});
