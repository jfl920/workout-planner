// Putting the coach's plan and the client's logging together (explorer/common.js).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

// common.js is a plain browser script, so run it as one and take what's needed.
const { mergeLogged, mergePlan, markPositions } = vm.runInThisContext(
  `(() => { ${readFileSync(new URL("../explorer/common.js", import.meta.url), "utf8")}
   return { mergeLogged, mergePlan, markPositions }; })()`);

const set = (reps, extra = {}) => ({ reps, weight_lb: null, seconds: null, rpe: null, skipped: false, ...extra });
const mv = (slug, sets = [], extra = {}) => ({ slug, name: slug.toUpperCase(), reps: "8", load: "", sets, last: null, ...extra });
const make = (movements, extra = {}) => ({ id: "w", revision: 1, title: "Push", status: "planned", workout_date: "2026-12-21", notes: "",
  session_rpe: null, is_favorite: false, pain_flags: [], blocks: [{ kind: "straight", title: "", rounds: 3, notes: "", movements }], ...extra });
const copy = x => JSON.parse(JSON.stringify(x));
const reps = w => w.blocks.flatMap(b => b.movements).map(m => [m.slug, m.sets.map(s => s && s.reps)]);
const flag = (position, note) => ({ position, note, severity: null, created_at: "2026-12-21T18:00:00Z" });

test("client: logged sets go onto the coach's changed plan", () => {
  const base = make([mv("a", [set(8)]), mv("b")]);
  const mine = copy(base);
  mine.blocks[0].movements[0].sets[1] = set(7);
  mine.blocks[0].movements[1].sets[0] = set(5);
  mine.pain_flags.push(flag(2, "knee"));
  // The coach adds C first, moves B up and changes A's load.
  const latest = make([mv("c"), mv("b"), mv("a", [set(8)], { load: "50 lb" })], { revision: 2, notes: "Go easy" });
  const { w, lost } = mergeLogged(mine, base, latest);
  assert.deepEqual(reps(w), [["c", []], ["b", [5]], ["a", [8, 7]]]);
  assert.deepEqual([w.revision, w.notes, w.blocks[0].movements[2].load, w.pain_flags[0].position], [2, "Go easy", "50 lb", 2]);
  assert.deepEqual(lost, []);
});

test("client: finishing, undoing and a removed exercise", () => {
  const base = make([mv("a", [set(8), set(8)]), mv("b")], { pain_flags: [flag(1, "old")] });
  const mine = copy(base);
  mine.blocks[0].movements[0].sets.pop();
  mine.blocks[0].movements[1].sets = [set(5)];
  Object.assign(mine, { status: "done", session_rpe: 8, notes: "Good", pain_flags: [flag(2, "new")] });
  const { w, lost } = mergeLogged(mine, base, { ...copy(base), revision: 2, blocks: make([mv("a", [set(8), set(8)])]).blocks });
  assert.deepEqual(reps(w), [["a", [8]]]);
  assert.deepEqual([w.status, w.session_rpe, w.notes], ["done", 8, "Good"]);
  assert.deepEqual(w.pain_flags, [flag(null, "new")]);
  assert.deepEqual(lost, ["B"]);
});

test("client: a save that arrived but whose answer was lost isn't doubled", () => {
  const base = make([mv("a")]);
  const mine = copy(base);
  mine.blocks[0].movements[0].sets = [set(8)]; mine.pain_flags = [flag(1, "knee")];
  const { w } = mergeLogged(mine, base, { ...copy(mine), revision: 2 });
  assert.deepEqual(reps(w), [["a", [8]]]);
  assert.equal(w.pain_flags.length, 1);
});

test("coach: a changed plan keeps what the client logged meanwhile", () => {
  const base = make([mv("a"), mv("b"), mv("a")]);
  const mine = markPositions(copy(base));
  const list = mine.blocks[0].movements;
  list.shift();                                  // drop the first A
  list.reverse();                                // the other A, then B
  list[0].load = "50 lb"; list.push(mv("c"));
  const latest = make([mv("a"), mv("b", [set(5)]), mv("a", [set(9)])],
    { revision: 4, status: "done", workout_date: "2026-12-22", notes: "Good", session_rpe: 7, pain_flags: [flag(3, "knee"), flag(1, "hip")] });
  const { w, lost, clash } = mergePlan(mine, base, latest);
  assert.deepEqual(reps(w), [["a", [9]], ["b", [5]], ["c", []]]);
  assert.deepEqual([w.revision, w.status, w.workout_date, w.notes, w.session_rpe, w.blocks[0].movements[0].load],
    [4, "done", "2026-12-22", "Good", 7, "50 lb"]);
  assert.deepEqual(w.pain_flags.map(f => f.position), [1, null]);
  assert.deepEqual([lost, clash], [[], false]);
});

test("coach: warned about a clashing plan, or dropping sets just logged", () => {
  const base = make([mv("a"), mv("b")]);
  const mine = markPositions(copy(base));
  mine.blocks[0].movements.pop();
  assert.deepEqual(mergePlan(mine, base, make([mv("a"), mv("b", [set(5)])], { revision: 2 })).lost, ["B"]);
  assert.equal(mergePlan(mine, base, make([mv("a", [], { load: "50 lb" }), mv("b")], { revision: 2 })).clash, true);
});

test("client: switching to the swap after the coach's save is kept", () => {
  const base = make([mv("a", [set(8)], { swap_slug: "b" })]);
  const mine = copy(base);
  mine.blocks[0].movements[0].sets[0] = set(8, { swapped: true });
  const latest = make([mv("a", [set(8)], { swap_slug: "b", cue: "Wide hands" })], { revision: 2 });
  const { w } = mergeLogged(mine, base, latest);
  assert.equal(w.blocks[0].movements[0].sets[0].swapped, true);
});
