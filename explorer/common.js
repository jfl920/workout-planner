"use strict";
// What /workouts (client.js) and /coach (coach.js) share: talking to the API,
// signing in, the movement catalogue, workout steps and the muscle diagram.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const localDay = (d = new Date()) => d.toLocaleDateString("en-CA");  // YYYY-MM-DD
const today = () => localDay();
const dateOf = d => new Date(d + "T12:00");
const addDays = (d, n) => { const x = dateOf(d); x.setDate(x.getDate() + n); return localDay(x); };
const mondayOf = d => addDays(d, -((dateOf(d).getDay() + 6) % 7));
const shortDate = d => dateOf(d).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const weekday = d => dateOf(d).toLocaleDateString(undefined, { weekday: "long" });
const clock = s => { s = Math.max(0, Math.ceil(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

async function api(method, path, body) {
  const res = await fetch("/api" + path, {
    method, headers: body ? { "Content-Type": "application/json" } : {}, body: body && JSON.stringify(body),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.error || "Couldn't reach the app."), { status: res.status });
  return data;
}

let toastTimer;
function toast(message) {
  const el = $("#toast");
  el.textContent = message; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

// ---------- the catalogue ----------
const catalogue = { movements: [], bySlug: {}, muscles: {} };

async function loadCatalogue() {
  const data = await (await fetch("/api/data")).json();
  catalogue.movements = data.movements;
  for (const m of data.muscles) catalogue.muscles[m.id] = m;
  for (const m of data.movements) {
    catalogue.bySlug[m.slug] = m;
    m._hay = [m.name, ...m.aliases, m.pattern, ...m.equipment,
      ...m.muscles.map(x => catalogue.muscles[x.muscle_id]?.name ?? "")].join(" ").toLowerCase();
  }
}

// Exact names first, then nicknames, then names that start with or contain the search.
function searchMovements(q, { limit = 8, rankBy } = {}) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const pool = words.length ? catalogue.movements.filter(m => words.every(w => m._hay.includes(w))) : catalogue.movements.slice();
  const query = q.trim().toLowerCase();
  const text = m => {
    if (!query) return 4;
    const name = m.name.toLowerCase();
    return name === query ? 0 : m.aliases.some(a => a.toLowerCase() === query) ? 1 : name.startsWith(query) ? 2 : name.includes(query) ? 3 : 4;
  };
  return pool.map(m => ({ m, score: (rankBy ? rankBy(m) : 0) * 10 + text(m) }))
    .sort((a, b) => a.score - b.score || a.m.name.localeCompare(b.m.name)).slice(0, limit).map(x => x.m);
}

// ---------- workouts ----------
const KIND = {
  warmup: "Warm-up", activation: "Activation", straight: "Straight sets", superset: "Superset",
  circuit: "Circuit", finisher: "Finisher", cooldown: "Cooldown",
};
const LETTERS = "ABCDEFGHIJ";
const alternates = b => (b.kind === "superset" || b.kind === "circuit") && b.movements.length > 1;
const restText = b => b.rest_min_s == null ? "" : b.rest_min_s === b.rest_max_s ? `rest ${b.rest_min_s}s` : `rest ${b.rest_min_s}–${b.rest_max_s}s`;
const blockMeta = b => [b.title && b.title !== KIND[b.kind] ? KIND[b.kind] : "", b.rounds > 1 ? `${b.rounds} ${b.kind === "superset" || b.kind === "circuit" ? "rounds" : "sets"}` : "", restText(b), b.notes].filter(Boolean).join(" · ");
const repsText = r => /^[\d\s–-]+$/.test(r) ? `${r} reps` : r;

// Every set in the order it's done: a superset goes A1, B1, A2, B2…; other
// blocks do every set of a movement before the next.
function steps(w) {
  const out = [];
  w.blocks.forEach((b, bi) => {
    const add = (mi, round) => out.push({ bi, mi, round, b, mv: b.movements[mi], i: out.length });
    if (alternates(b)) for (let r = 1; r <= b.rounds; r++) b.movements.forEach((_, mi) => add(mi, r));
    else b.movements.forEach((_, mi) => { for (let r = 1; r <= b.rounds; r++) add(mi, r); });
  });
  return out;
}

const setText = s => !s ? "—" : s.skipped ? "Skipped" :
  [[s.weight_lb != null && `${s.weight_lb} lb`, s.reps != null && `${s.reps}`].filter(Boolean).join(" × "),
   s.seconds != null && `${s.seconds}s`, s.rpe != null && `RPE ${s.rpe}`].filter(Boolean).join(" · ") || "Done";

// One set in a few characters, for lists: "45×8 @8", "30s", "skip".
const shortSet = s => !s ? "–" : s.skipped ? "skip" :
  `${s.weight_lb != null ? `${s.weight_lb}×` : ""}${s.reps ?? (s.seconds != null ? `${s.seconds}s` : "✓")}${s.rpe != null ? ` @${s.rpe}` : ""}`;

// "45 lb × 8, 8, 7 · RPE 8": a short line for a list of sets.
function setsLine(sets) {
  const done = sets.filter(s => s && !s.skipped);
  if (!done.length) return "";
  const loads = [...new Set(done.map(s => s.weight_lb))];
  const reps = done.map(s => s.reps ?? (s.seconds != null ? `${s.seconds}s` : "✓")).join(", ");
  const rpe = Math.max(...done.map(s => s.rpe ?? 0));
  const load = loads.length === 1 && loads[0] != null ? `${loads[0]} lb × ` : "";
  const mixed = loads.length > 1 ? done.map(s => `${s.weight_lb ?? "–"}×${s.reps ?? "✓"}`).join(", ") : load + reps;
  return mixed + (rpe ? ` · RPE ${rpe}` : "");
}

// What the API takes back: drop names, last time and anything else it adds.
// The API keeps sets in order with no gaps, so a set left out before a logged
// one (logging round 2 before round 1) is sent as skipped.
function payload(w, extra = {}) {
  const { id, created_at, updated_at, ...rest } = w;
  return {
    ...rest, ...extra,
    blocks: w.blocks.map(({ movements, ...b }) => ({
      ...b, movements: movements.map(({ name, last, _was, ...mv }) => ({
        ...mv, sets: Array.from(mv.sets, s => s ?? { skipped: true }),
      })),
    })),
  };
}

// ---------- the muscle diagram (from pages/yang-monday.html) ----------
// Catalogue muscles → regions of the figure.
const REGIONS = {
  chest: ["pec"], upper_chest: ["pec"], serratus: ["ob"], front_delts: ["fd"], side_delts: ["rd"], rear_delts: ["rd"],
  rotator_cuff: ["ub"], lats: ["lat"], upper_back: ["ub", "tb"], traps: ["tf", "tb"], lower_back: ["lb"],
  biceps: ["bi"], brachialis: ["bi"], triceps: ["tri"], forearms: ["fa"], abs: ["ab"], obliques: ["ob"],
  deep_core: ["ab"], hip_flexors: ["hp"], quads: ["q"], hamstrings: ["hm"], glutes: ["gl"], glute_med: ["gm"],
  adductors: ["ad"], calves: ["cf", "cb", "ac"], tibialis: ["sh"],
};
const FRONT = [["tf", "M43 29 L36 34 L44 33 Z"], ["fd", "M36 34 Q26 34 24 46 L28 54 Q32 44 38 39 Z"], ["pec", "M38 37 L49 36 L49 52 Q42 55 34 52 Q32 46 38 40 Z"], ["bi", "M24 50 Q21 60 23 72 L29 72 Q31 60 28 55 Z"], ["fa", "M22 74 Q18 88 20 100 L25 100 Q29 88 29 74 Z"], ["ob", "M34 54 Q36 66 37 80 L42 82 L42 56 Q38 56 34 54 Z"], ["ab", "M43 55 L49 55 L49 65 L43 65 Z"], ["ab", "M43 66 L49 66 L49 76 L43 76 Z"], ["ab", "M43 77 L49 77 L49 88 L43 88 Z"], ["ab", "M43 89 L49 89 L49 101 Q46 99 43 95 Z"], ["hp", "M36 82 L42 84 L41 96 L34 94 Z"], ["q", "M34 96 Q30 120 35 142 L44 142 Q47 120 43 100 Z"], ["q", "M44 126 Q48 134 47 144 L44 144 Z"], ["ad", "M44 99 L49 103 L48 128 L45 123 Z"], ["sh", "M36 154 Q35 172 37 192 L41 192 Q42 172 41 154 Z"], ["cf", "M41 154 Q45 168 43 186 L41 186 Z"]];
const BACK = [["tb", "M43 28 L49 27 L49 60 Q42 52 36 36 Q40 32 43 28 Z"], ["rd", "M36 34 Q26 34 24 46 L28 54 Q32 44 38 39 Z"], ["ub", "M37 40 L44 44 L42 52 L34 50 Z"], ["lat", "M34 52 Q33 66 40 80 L47 74 L46 58 L42 54 Z"], ["lb", "M46 60 L49 60 L49 92 L46 90 Z"], ["tri", "M24 48 Q21 60 23 72 L29 72 Q31 60 29 53 Z"], ["fa", "M22 74 Q18 88 20 100 L25 100 Q29 88 29 74 Z"], ["gm", "M36 83 L45 84 L44 92 L35 94 Z"], ["gl", "M35 94 Q34 108 40 114 L49 112 L49 92 L44 92 Z"], ["hm", "M34 116 Q32 130 36 144 L46 144 Q48 130 47 116 Z"], ["cb", "M36 152 Q32 166 38 180 L42 180 Q46 166 43 152 Z"], ["ac", "M38 180 L42 180 L41 194 L39 194 Z"]];
const SKIN = '<ellipse class="sk" cx="22" cy="106" rx="3.5" ry="6"/><ellipse class="sk" cx="40" cy="148" rx="5" ry="4"/><path class="sk" d="M35 196 L43 196 L44 204 L33 204 Z"/>';

function figure(paths, colour, label) {
  const half = paths.map(([k, d]) => `<path class="${colour[k] || "x"}" d="${d}"/>`).join("") + SKIN;
  return `<div class="fig"><svg width="74" height="154" viewBox="0 0 100 208" aria-hidden="true">
    <ellipse class="sk" cx="50" cy="14" rx="8.5" ry="10.5"/><path class="sk" d="M44 23 L56 23 L57 31 L43 31 Z"/>
    <g>${half}</g><g transform="matrix(-1 0 0 1 100 0)">${half}</g></svg>${label}</div>`;
}

// Front and back figures with the movement's primary and supporting muscles.
function muscleDiagram(slug) {
  const m = catalogue.bySlug[slug];
  if (!m) return "";
  const pick = role => m.muscles.filter(x => x.role === role).map(x => catalogue.muscles[x.muscle_id]).filter(Boolean);
  const primary = pick("primary"), supporting = pick("secondary");
  if (!primary.length) return "";
  const colour = {};
  for (const x of supporting) for (const r of REGIONS[x.slug] ?? []) colour[r] = "s";
  for (const x of primary) for (const r of REGIONS[x.slug] ?? []) colour[r] = "p";
  const names = list => list.map(x => esc(x.name)).join("<br>");
  const label = `Muscles worked: primary ${primary.map(x => x.name).join(", ")}` +
    (supporting.length ? `; supporting ${supporting.map(x => x.name).join(", ")}` : "");
  return `<div class="mus" role="img" aria-label="${esc(label)}">${figure(FRONT, colour, "Front")}${figure(BACK, colour, "Back")}
    <div class="leg"><div><i class="p"></i><span><b>Primary</b><br>${names(primary)}</span></div>
    ${supporting.length ? `<div><i class="s"></i><span><b>Supporting</b><br>${names(supporting)}</span></div>` : ""}</div></div>`;
}

const ICON = {
  cue: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  play: '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4v16l13-8z"/></svg>',
  swap: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4 3 8l4 4"/><path d="M3 8h14"/><path d="m17 20 4-4-4-4"/><path d="M21 16H7"/></svg>',
};
