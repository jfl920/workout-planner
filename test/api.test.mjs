import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
  movements: [
    { slug: "b", sets: [{ reps: 8, weight_lb: 52.5, rpe: 7.5 }, { reps: 6, weight_lb: 55 }] },
    { slug: "a", notes: "slow", sets: [{ seconds: 30 }] },
    { slug: "b" },
  ],
  ...extra,
});

before(async () => {
  proxy = await getPlatformProxy({ persist: false });
  env = { DB: proxy.env.DB };
  const sql = readFileSync(new URL("../migrations/0001_users_and_workouts.sql", import.meta.url), "utf8");
  for (const s of sql.replace(/--.*$/gm, "").split(";").filter(s => s.trim())) await env.DB.prepare(s).run();
  await env.DB.prepare("INSERT INTO movements VALUES ('a','Alpha','upper','weighted'),('b','Beta','lower','bodyweight')").run();
  await env.DB.prepare("INSERT INTO users (id, name, email, is_coach, login_hash) VALUES ('c', 'Coach', 'coach@example.com', 1, ?)")
    .bind(hash(COACH_CODE)).run();
  coach = (await call("POST", "/session", { code: COACH_CODE, email: "Coach@example.com", coach: true }, "")).cookie;
});
after(() => proxy.dispose());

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
  await call("POST", list, workout({ status: "planned", movements: [{ slug: "a", target: "3 x 8" }] }));
  const [summary] = (await call("GET", list, undefined, cookie)).body;
  const w = (await call("GET", `${list}/${summary.id}`, undefined, cookie)).body;
  assert.deepEqual([w.status, w.movements[0].target], ["planned", "3 x 8"]);
  w.status = "done";
  w.movements[0].sets = [{ reps: 8 }];
  assert.equal((await call("PUT", `${list}/${w.id}`, w, cookie)).status, 200);
  const done = (await call("GET", `${list}/${w.id}`)).body;
  assert.deepEqual([done.status, done.movements[0].target, done.movements[0].sets[0].reps], ["done", "3 x 8", 8]);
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
  assert.deepEqual(body.movements.map(m => m.name), ["Beta", "Alpha", "Beta"]);
  assert.deepEqual(body.movements[0].sets[0], { reps: 8, weight_lb: 52.5, seconds: null, rpe: 7.5 });
  assert.equal(body.movements[1].notes, "slow");
  assert.deepEqual((await call("GET", `/users/${u}/workouts/${body.id}`)).body, body);
});

test("the list has every workout, newest first, as summaries", async () => {
  const u = await person("History");
  const w = (await call("POST", `/users/${u}/workouts`, workout({ notes: "felt good" }))).body;
  const [summary] = (await call("GET", `/users/${u}/workouts`)).body;
  const { notes, movements, ...rest } = w;
  assert.deepEqual(summary, { ...rest, movement_names: ["Beta", "Alpha", "Beta"] });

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
  for (const extra of [{ movements: [] }, { movements: undefined }, { movements: [{ slug: "nope" }] },
    { status: "maybe" }, { workout_date: "2026-02-30" }, { title: "" }, { repeated_from_id: "nope" },
    { movements: [{ slug: "a", sets: [{ rpe: 11 }] }] }]) {
    assert.equal((await call("POST", `/users/${u}/workouts`, workout(extra))).status, 400, JSON.stringify(extra));
  }
  assert.deepEqual((await call("GET", `/users/${u}/workouts`)).body, []);
});

test("edit, favorite, repeat, delete", async () => {
  const u = await person("Edit");
  const w = (await call("POST", `/users/${u}/workouts`, workout())).body;
  const at = `/users/${u}/workouts/${w.id}`;
  const edited = await call("PUT", at, workout({ title: "New", movements: [{ slug: "a" }] }));
  assert.deepEqual([edited.body.title, edited.body.movements.length, edited.body.movements[0].sets], ["New", 1, []]);
  assert.equal((await call("PUT", at, workout({ movements: [] }))).status, 400);
  await call("PATCH", at, { is_favorite: true });
  assert.equal((await call("GET", at)).body.is_favorite, true);

  const again = (await call("POST", `/users/${u}/workouts`, workout({ repeated_from_id: w.id }))).body;
  assert.equal(again.repeated_from_id, w.id);
  assert.equal((await call("DELETE", at)).status, 204);
  assert.equal((await call("GET", at)).status, 404);
  assert.equal((await call("GET", `/users/${u}/workouts/${again.id}`)).body.repeated_from_id, null);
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
