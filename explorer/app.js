"use strict";
// The signed-in pages: /workouts (your own workouts) and /coach (prep workouts
// for clients). Both use the same workout list, view and editor.

const COACH = document.body.dataset.portal === "coach";
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const today = () => new Date().toLocaleDateString("en-CA");  // YYYY-MM-DD, local
const niceDate = d => new Date(d + "T12:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const app = $("#app");

let me, movements = [], bySlug = {}, people = [];
let person = null;       // whose workouts are showing
let workouts = [];       // summaries for the list: no notes, targets or sets
let shown = null;        // the full workout on screen, loaded when it's opened
let draft = null;        // the workout being edited
let link = null;         // a sign-in link to show once: {id, url}
let changed = false;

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

// ---------- signing in ----------
async function start() {
  const code = location.hash.match(/^#code=(\w+)$/)?.[1];
  try {
    if (code && !COACH) {
      history.replaceState(null, "", location.pathname);
      await api("POST", "/session", { code });
    }
    me = await api("GET", "/me");
  } catch (e) { return showSignIn(e.status === 401 && !code ? "" : e.message); }
  if (COACH && !me.is_coach) return showSignIn("You're signed in as a client. Sign in as a coach to use this page.");

  $("#who").innerHTML = `${esc(me.name)} <button class="plain" data-do="signout">Sign out</button>`;
  try {
    movements = (await (await fetch("/api/data")).json()).movements;
    for (const m of movements) {
      bySlug[m.slug] = m;
      m._hay = [m.name, ...m.aliases].join(" ").toLowerCase();
    }
    if (COACH) { people = await api("GET", "/users"); app.className = "wide"; }
    else person = me;
    await openPerson(person);
  } catch (e) { app.innerHTML = `<p class="err">${esc(e.message)} Reload to try again.</p>`; }
}

function showSignIn(message) {
  app.className = "";
  app.innerHTML = COACH ? `<form class="signin" id="signin">
      <h2>Coach sign-in</h2>
      <label>Email<input name="email" type="email" autocomplete="username" required></label>
      <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
      <p class="err" role="alert">${esc(message)}</p>
      <button class="main">Sign in</button>
    </form>` : `<div class="signin"><h2>Sign in</h2>
      <p>Open the private link your coach sent you.</p>
      <p class="err" role="alert">${esc(message)}</p></div>`;
}

// ---------- pages ----------
async function openPerson(p) {
  person = p; draft = null; changed = false; shown = null;
  if (link?.id !== p?.id) link = null;
  workouts = p ? await api("GET", `/users/${p.id}/workouts`) : [];
  showList();
}

function page(html) {
  app.innerHTML = COACH ? `<aside>
      <div class="people">${people.map(p => `<button data-do="person" data-id="${p.id}" aria-current="${p.id === person?.id}">${esc(p.name)}${p.is_coach ? ` <span class="muted">coach</span>` : ""}</button>`).join("")}</div>
      <p><button data-do="addclient">Add client</button></p>
    </aside><section>${html}</section>` : html;
  window.scrollTo(0, 0);
}

const card = w => `<button class="card" data-do="open" data-id="${w.id}">
  <b>${esc(w.title)}</b>${w.is_favorite ? ` <span class="star" title="Favorite">★</span>` : ""} <span class="muted">${niceDate(w.workout_date)}</span>
  <div class="list">${w.movement_names.map(esc).join(", ")}</div></button>`;

function showList() {
  draft = null; changed = false;
  if (!person) return page(`<h2>Clients</h2><p class="muted">Pick someone to see or prep their workouts.</p>`);
  const planned = workouts.filter(w => w.status === "planned").reverse();
  const done = workouts.filter(w => w.status === "done");
  page(`<div class="row"><h2 class="grow">${COACH ? esc(person.name) : "My workouts"}</h2>
      ${COACH && !person.is_coach ? `<button class="plain" data-do="newlink">New sign-in link</button>` : ""}
      <button class="main" data-do="new">${COACH ? "Prep a workout" : "Log a workout"}</button></div>
    ${link ? `<div class="notice"><b>Send this private link to ${esc(person.name)}.</b> It signs them in, and it won't be shown again.
      <div class="row" style="margin-top:8px"><input class="grow" readonly value="${esc(link.url)}" aria-label="Sign-in link"><button data-do="copylink">Copy</button></div></div>` : ""}
    <h3>Up next</h3>${planned.map(card).join("") || `<p class="muted">Nothing planned.</p>`}
    <h3>Done</h3>${done.map(card).join("") || `<p class="muted">No workouts logged yet.</p>`}`);
}

const setText = s => [
  s.reps != null && `${s.reps} reps`, s.weight_lb != null && `${s.weight_lb} lb`,
  s.seconds != null && `${s.seconds} s`, s.rpe != null && `RPE ${s.rpe}`].filter(Boolean).join(" · ") || "done";

function showWorkout(w) {
  draft = null; changed = false; shown = w;
  const planned = w.status === "planned";
  page(`<button class="plain" data-do="list">← Back</button>
    <div data-id="${w.id}"><h2>${esc(w.title)}</h2>
    <p class="muted">${planned ? "Planned for" : "Done"} ${niceDate(w.workout_date)}</p>
    ${w.notes ? `<p style="white-space:pre-wrap">${esc(w.notes)}</p>` : ""}
    <div class="row" style="margin-top:12px">
      ${planned ? `<button class="main" data-do="log">${COACH ? "Log it for them" : "Start workout"}</button>
                   <button data-do="edit">Edit plan</button>`
                : `<button class="main" data-do="repeat">${COACH ? "Prep it again" : "Do it again"}</button>
                   <button data-do="log">Edit</button>`}
      <button data-do="favorite" aria-pressed="${w.is_favorite}">${w.is_favorite ? "★ Favorite" : "☆ Favorite"}</button>
      <button class="plain danger" data-do="delete">Delete</button></div>
    <ol class="moves">${w.movements.map((m, i) => `<li><span class="num">${i + 1}</span><a href="/#/movements/${encodeURIComponent(m.slug)}" target="_blank">${esc(m.name)}</a>
      ${m.target ? `<div class="target">${esc(m.target)}</div>` : ""}
      ${m.sets.map((s, n) => `<div><span class="muted">Set ${n + 1}</span> ${setText(s)}</div>`).join("")}
      ${m.notes ? `<div class="muted">${esc(m.notes)}</div>` : ""}</li>`).join("")}</ol></div>`);
}

// ---------- editor ----------
// mode "plan" edits targets; mode "log" records the sets that were done.
function edit(w, mode) {
  draft = structuredClone(w);
  draft.mode = mode;
  if (mode === "log") {
    if (w.id && w.status === "planned") draft.workout_date = today();
    for (const m of draft.movements) if (!m.sets.length) m.sets.push({});
  }
  changed = false;
  showEditor();
}

const FIELDS = [["reps", "Reps", 1], ["weight_lb", "lb", "any"], ["seconds", "Sec", 1], ["rpe", "RPE", 0.5]];

function showEditor() {
  const log = draft.mode === "log";
  page(`<form id="editor" novalidate>
    <h2>${log ? "Log workout" : draft.id ? "Edit plan" : "Prep a workout"}</h2>
    <div class="row"><label class="grow">Title<input data-f="title" value="${esc(draft.title)}" maxlength="100" placeholder="Upper body strength"></label>
      <label>Date<input type="date" data-f="workout_date" value="${esc(draft.workout_date)}"></label></div>
    <ol class="moves">${draft.movements.map((m, i) => `<li data-i="${i}">
      <div class="row"><span class="grow"><span class="num">${i + 1}</span><b>${esc(m.name)}</b></span>
        <button type="button" class="plain" data-do="up" aria-label="Move ${esc(m.name)} up" ${i ? "" : "disabled"}>↑</button>
        <button type="button" class="plain" data-do="down" aria-label="Move ${esc(m.name)} down" ${i < draft.movements.length - 1 ? "" : "disabled"}>↓</button>
        <button type="button" class="plain danger" data-do="remove" aria-label="Remove ${esc(m.name)}">×</button></div>
      ${log ? `${m.target ? `<div class="target">${esc(m.target)}</div>` : ""}
        <table class="sets"><thead><tr><th>Set</th>${FIELDS.map(([, l]) => `<th>${l}</th>`).join("")}<th></th></tr></thead><tbody>
        ${m.sets.map((s, n) => `<tr data-n="${n}"><td>${n + 1}</td>${FIELDS.map(([f, l, step]) =>
          `<td><input type="number" inputmode="decimal" min="0" step="${step}" data-set="${f}" value="${esc(s[f])}" aria-label="${esc(m.name)}, set ${n + 1}, ${l}"></td>`).join("")}
          <td><button type="button" class="plain" data-do="removeset" aria-label="Remove set ${n + 1}">×</button></td></tr>`).join("")}</tbody></table>
        <button type="button" class="plain" data-do="addset">Add set</button>`
      : `<label>Target<input data-m="target" value="${esc(m.target)}" maxlength="200" placeholder="3 × 8–10, rest 60 s"></label>`}
      <label>Notes<input data-m="notes" value="${esc(m.notes)}" maxlength="1000"></label></li>`).join("")}</ol>
    <label>Add a movement<input id="find" type="search" autocomplete="off" placeholder="Search by name or nickname"></label>
    <div class="found" id="found" hidden></div>
    <label>Workout notes<textarea data-f="notes" rows="2" maxlength="2000">${esc(draft.notes)}</textarea></label>
    <p class="err" id="problem" role="alert"></p>
    <div class="row"><button class="main">${log ? (draft.status === "planned" ? "Finish workout" : "Save workout") : "Save plan"}</button>
      ${log && draft.status === "planned" && draft.id ? `<button type="button" data-do="later">Save for later</button>` : ""}
      <button type="button" class="plain" data-do="cancel">Cancel</button></div>
  </form>`);
}

// Redraw after adding, moving or removing something, without losing the place.
function redraw() {
  const y = window.scrollY;
  changed = true; showEditor(); window.scrollTo(0, y);
}

// Exact names first, then exact nicknames, then names that start with or contain the search.
function rank(m, q) {
  q = q.trim().toLowerCase();
  const name = m.name.toLowerCase();
  return name === q ? 0 : m.aliases.some(a => a.toLowerCase() === q) ? 1 : name.startsWith(q) ? 2 : name.includes(q) ? 3 : 4;
}

function find(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = words.length ? movements.filter(m => words.every(w => m._hay.includes(w)))
    .sort((a, b) => rank(a, q) - rank(b, q)).slice(0, 8) : [];
  $("#found").hidden = !words.length;
  $("#found").innerHTML = hits.map(m => `<button type="button" data-do="add" data-slug="${esc(m.slug)}">${esc(m.name)} <span class="muted">${esc(m.aliases.slice(0, 2).join(", "))}</span></button>`).join("")
    || `<p class="muted" style="padding:0 12px">No movement by that name.</p>`;
}

async function save(status) {
  const { mode, id, ...w } = draft;
  const hasValue = s => FIELDS.some(([f]) => s[f] != null);
  const payload = { ...w, status, movements: w.movements.map(m => ({ ...m, sets: m.sets.filter(hasValue) })) };
  const base = `/users/${person.id}/workouts`;
  const button = $("#editor button.main");
  button.disabled = true;
  try {
    const saved = await (id ? api("PUT", `${base}/${id}`, payload) : api("POST", base, payload));
    await openPerson(person);
    toast(status === "planned" ? "Plan saved" : "Workout saved");
    if (status === "done") showWorkout(saved);
  } catch (e) {
    button.disabled = false;
    $("#problem").textContent = e.status === 401 ? "You've been signed out. Sign in again in another tab, then save." : e.message;
  }
}

// ---------- events ----------
const blank = () => ({ title: "", workout_date: today(), notes: "", status: COACH ? "planned" : "done", movements: [] });
const okToLeave = () => !changed || confirm("Leave without saving your changes?");

const actions = {
  async signout() { if (!okToLeave()) return; await api("DELETE", "/session"); changed = false; location.reload(); },
  async person(el) { if (okToLeave()) await openPerson(people.find(p => p.id === el.dataset.id)); },
  addclient() {
    if (!okToLeave()) return;
    draft = null; changed = false;
    page(`<form id="addclient" style="max-width:360px"><h2>Add client</h2>
      <label>Name<input name="name" required maxlength="100"></label>
      <label>Email (optional)<input name="email" type="email"></label>
      <p class="err" id="problem" role="alert"></p><button class="main">Add client</button></form>`);
    $("#addclient input").focus();
  },
  async newlink() {
    if (!confirm(`Make a new link for ${person.name}? Their old link stops working and they'll be signed out.`)) return;
    showLink(person, (await api("POST", `/users/${person.id}/code`, {})).code);
  },
  async copylink() { await navigator.clipboard.writeText(link.url); toast("Link copied"); },
  list() { showList(); },
  new() { edit(blank(), COACH ? "plan" : "log"); },
  async open(el) { showWorkout(await api("GET", `/users/${person.id}/workouts/${el.dataset.id}`)); },
  log(el, w) { edit(w, "log"); },
  edit(el, w) { edit(w, "plan"); },
  repeat(el, w) {
    edit({ ...blank(), title: w.title, repeated_from_id: w.id,
      movements: w.movements.map(m => ({ ...m, notes: "", sets: COACH ? [] : m.sets.map(({ reps, weight_lb, seconds }) => ({ reps, weight_lb, seconds })) })) },
      COACH ? "plan" : "log");
    changed = true;
  },
  async favorite(el, w) {
    w.is_favorite = (await api("PATCH", `/users/${person.id}/workouts/${w.id}`, { is_favorite: !w.is_favorite })).is_favorite;
    const listed = workouts.find(x => x.id === w.id);
    if (listed) listed.is_favorite = w.is_favorite;
    showWorkout(w);
  },
  async delete(el, w) {
    if (!confirm(`Delete "${w.title}"? This can't be undone.`)) return;
    await api("DELETE", `/users/${person.id}/workouts/${w.id}`);
    await openPerson(person); toast("Workout deleted");
  },
  cancel() {
    if (!okToLeave()) return;
    draft.id && shown?.id === draft.id ? showWorkout(shown) : showList();
  },
  async later() { await save("planned"); },
  add(el) {
    const m = bySlug[el.dataset.slug];
    draft.movements.push({ slug: m.slug, name: m.name, target: "", notes: "", sets: draft.mode === "log" ? [{}] : [] });
    redraw(); $("#find").focus();
  },
  up(el) { move(el, -1); },
  down(el) { move(el, 1); },
  remove(el) { draft.movements.splice(index(el), 1); redraw(); },
  addset(el) {
    const { sets } = draft.movements[index(el)], last = sets.at(-1) ?? {};
    sets.push({ reps: last.reps, weight_lb: last.weight_lb, seconds: last.seconds }); redraw();
  },
  removeset(el) { draft.movements[index(el)].sets.splice(+el.closest("tr").dataset.n, 1); redraw(); },
};
const index = el => +el.closest("li").dataset.i;
function move(el, by) {
  const i = index(el), list = draft.movements;
  [list[i], list[i + by]] = [list[i + by], list[i]];
  redraw();
}
function showLink(p, code) {
  link = { id: p.id, url: `${location.origin}/workouts#code=${code}` };
  showList();
}

document.addEventListener("click", async e => {
  const el = e.target.closest("[data-do]");
  if (!el) return;
  const id = el.closest("div[data-id]")?.dataset.id;
  // Buttons inside an open workout act on the full workout, not its list summary.
  try { await actions[el.dataset.do](el, id && shown?.id === id ? shown : undefined); }
  catch (err) { err.status === 401 ? showSignIn(err.message) : toast(err.message); }
});

document.addEventListener("input", e => {
  const el = e.target;
  if (el.id === "find") return find(el.value);
  if (!draft || !el.closest("#editor")) return;
  changed = true;
  if (el.dataset.f) draft[el.dataset.f] = el.value;
  else if (el.dataset.m) draft.movements[index(el)][el.dataset.m] = el.value;
  else if (el.dataset.set) {
    draft.movements[index(el)].sets[+el.closest("tr").dataset.n][el.dataset.set] = el.value === "" ? null : Number(el.value);
  }
});

document.addEventListener("keydown", e => {
  if (e.key !== "Enter" || e.target.tagName !== "INPUT" || !e.target.closest("#editor")) return;
  e.preventDefault();  // Enter shouldn't finish a half-logged workout
  if (e.target.id === "find") $("#found button")?.click();
});

document.addEventListener("submit", async e => {
  e.preventDefault();
  const form = e.target;
  if (form.id === "editor") return save(draft.mode === "log" ? "done" : "planned");
  const data = Object.fromEntries(new FormData(form));
  try {
    if (form.id === "signin") {
      await api("POST", "/session", { coach: true, email: data.email, code: data.password.trim() });
      await start();
    } else {
      const { code, ...p } = await api("POST", "/users", data);
      people = await api("GET", "/users");
      await openPerson(p);
      showLink(p, code);
    }
  } catch (err) { $("[role=alert]", form).textContent = err.message; }
});

window.addEventListener("beforeunload", e => { if (changed) e.preventDefault(); });
start();
