"use strict";
// /coach: the OPT week builder (mockups/opt-app/Builder.dc.html). Clients on
// the left; the chosen client's sessions for a week, each a list of blocks with
// an exercise table; and a coverage grid of planes of motion on the right.

let me, people = [], person = null;
let summaries = [];             // the client's workouts as summaries
let week = mondayOf(today());   // Monday of the week on screen
let w = null;                   // the session open: a full workout, or a new one with no id
let base = null;                // the session as it was last loaded or saved, to combine changes
let dirty = false;
let showDetails = false, editBlock = null;
let lib = null;                 // the library panel: {mode: "add" | "swap" | "pain", bi, mi, plane, region}
let link = null;                // a sign-in link to show once: {id, url}
let volumeRows = [];            // sets per movement for the coverage window (saved sessions)
let cell = null;                // the coverage cell picked: {plane, region}
let adding = false;             // the add-client form is open
let view = "week";              // "week" or "profile"
let profile = null;             // the client's profile, as edited here
let profileDirty = false;
let pickFor = null;             // the exercise picker on the profile: "avoid" | "favorites"

const app = $("#app");
const PLANES = ["sagittal", "frontal", "transverse"];
const AREAS = [["upper", "Upper"], ["lower", "Lower"], ["core", "Core"]];
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : "";
const blank = mv => ({ slug: mv.slug, name: mv.name, reps: "", tempo: "", rpe: "", load: "", cue: "", target: "", notes: "",
  swap_slug: null, swap_name: null, sets: [], last: null });

// ---------- starting ----------
async function start() {
  try { me = await api("GET", "/me"); } catch (e) { return signInForm(e.status === 401 ? "" : e.message); }
  if (!me.is_coach) return signInForm("You're signed in as a client. Sign in as a coach to use this page.");
  try {
    await loadCatalogue();
    people = await api("GET", "/users");
    render();
  } catch (e) { app.innerHTML = `<p class="err" style="padding:40px">${esc(e.message)} Reload to try again.</p>`; }
}

function signInForm(message) {
  app.innerHTML = `<form class="signin" id="signin"><h2>JFL Training</h2>
    <label class="fl">Email<input class="txt" name="email" type="email" autocomplete="username" required></label>
    <label class="fl">Password<input class="txt" name="password" type="password" autocomplete="current-password" required></label>
    <p class="err" role="alert">${esc(message)}</p><button class="big">Sign in</button></form>`;
}

function okToLeave() {
  if (dirty && !confirm("Leave this session without saving your changes?")) return false;
  if (profileDirty && !confirm("Leave this profile without saving your changes?")) return false;
  profileDirty = false;
  return true;
}

// Put a session from the app on screen.
function take(full) { base = full && clone(full); w = full && markPositions(full); dirty = false; }

async function openPerson(p) {
  person = p; w = null; dirty = false; lib = null; editBlock = null; cell = null; adding = false;
  if (link?.id !== p?.id) link = null;
  profileDirty = false; pickFor = null;
  [summaries, profile] = p ? await Promise.all([api("GET", `/users/${p.id}/workouts`), api("GET", `/users/${p.id}/profile`)]) : [[], null];
  const next = summaries.filter(s => s.status === "planned" && s.workout_date >= today())
    .sort((a, b) => a.workout_date.localeCompare(b.workout_date))[0];
  week = mondayOf(next?.workout_date ?? today());
  await openWeek();
}

const inWeek = () => summaries.filter(s => s.workout_date >= week && s.workout_date <= addDays(week, 6))
  .sort((a, b) => a.workout_date.localeCompare(b.workout_date) || a.created_at.localeCompare(b.created_at));

async function openWeek(pick) {
  const list = inWeek();
  const chosen = list.find(s => s.id === pick) ?? list.find(s => s.workout_date >= today()) ?? list[0];
  take(chosen ? await api("GET", `/users/${person.id}/workouts/${chosen.id}`) : null);
  lib = null; editBlock = null; showDetails = false;
  await loadVolume();
  render();
}

async function openSession(id) {
  take(await api("GET", `/users/${person.id}/workouts/${id}`));
  lib = null; editBlock = null; showDetails = false;
  render();
}

async function loadVolume() {
  volumeRows = person ? await api("GET", `/users/${person.id}/volume?from=${addDays(week, -14)}&to=${addDays(week, 6)}`) : [];
}

// ---------- drawing ----------
function render() {
  const y = scrollY;
  app.innerHTML = `<div class="shell">${sidebar()}<main class="content">${main()}</main>
    ${person && !adding && view === "week" ? `<aside class="aside" id="aside">${profileCard()}${coverage()}</aside>` : ""}</div>`;
  scrollTo(0, y);
}

function sidebar() {
  return `<nav class="side" aria-label="Clients"><div class="brand">JFL Training</div><div class="h">CLIENTS</div>
    ${people.map(p => `<button type="button" data-person="${p.id}" aria-current="${p.id === person?.id}">${esc(p.name)}
      <small class="${p.recent_pain_flags ? "pain" : ""}">${p.recent_pain_flags ? `${p.recent_pain_flags} pain flag${p.recent_pain_flags > 1 ? "s" : ""}` : p.is_coach ? "coach" : ""}</small></button>`).join("")}
    <button type="button" class="tool" data-do="addclient">+ Add client</button>
    <div class="sep"></div><a class="tool" href="/" target="_blank">Exercise library</a>
    <div class="who">${esc(me.name)}<button type="button" data-do="signout">Sign out</button></div></nav>`;
}

function main() {
  if (adding) return `<form class="form" id="addclient"><h1>Add client</h1>
    <label class="fl">Name<input class="txt" name="name" required maxlength="100"></label>
    <label class="fl">Email (optional)<input class="txt" name="email" type="email"></label>
    <p class="err" role="alert"></p><div class="acts"><button class="btn main">Add client</button><button class="btn" type="button" data-do="canceladd">Cancel</button></div></form>`;
  if (!person) return `<div class="empty-state"><h1 style="font-size:30px">Clients</h1><p>Pick someone on the left to plan their week.</p></div>`;
  if (view === "profile") return profileView();
  const list = inWeek();
  const linkBox = link ? `<div class="linkbox"><b>Send this private link to ${esc(person.name)}.</b> It signs them in, and it won't be shown again.
    <div class="row2"><input readonly value="${esc(link.url)}" aria-label="Sign-in link"><button class="btn sm" type="button" data-do="copylink">Copy</button></div></div>` : "";
  const weekBar = `<div class="week"><span class="nav"><button type="button" data-do="prevweek" aria-label="Previous week">‹</button>
      <button type="button" data-do="nextweek" aria-label="Next week">›</button></span>
    ${list.map(s => `<button type="button" class="sess" data-session="${s.id}" aria-current="${s.id === w?.id}">${weekday(s.workout_date)}${list.filter(x => x.workout_date === s.workout_date).length > 1 ? ` · ${esc(s.title)}` : ""}${s.status === "done" ? ` <span class="ok">✓</span>` : ""}${s.pain_flag_count ? " ⚑" : ""}</button>`).join("")}
    ${w && !w.id ? `<button type="button" class="sess" aria-current="true">${weekday(w.workout_date)} · new</button>` : ""}
    <button type="button" class="sess add" data-do="addsession">+ Add session</button></div>`;
  const sub = `${esc(person.name)} · Week of ${shortDate(week)}`;
  if (!w) {
    const prev = summaries.some(s => s.workout_date >= addDays(week, -7) && s.workout_date < week);
    return `${viewTabs()}${linkBox}<div class="top"><div class="head"><div class="sub">${sub}</div><h1>No sessions this week</h1></div>
      <div class="acts">${person.is_coach ? "" : `<button class="btn sm" type="button" data-do="newlink">New sign-in link</button>`}</div></div>
      ${weekBar}<div class="acts">${prev ? `<button class="btn" type="button" data-do="copyweek">Copy last week's sessions</button>` : ""}
      <button class="btn main" type="button" data-do="addsession">+ Add session</button></div>`;
  }
  const from = w.repeated_from_id && summaries.find(s => s.id === w.repeated_from_id);
  return `${viewTabs()}${linkBox}<div class="top"><div class="head">
      <div class="sub" id="sub">${sub}${from ? ` · <b>Copied from ${shortDate(from.workout_date)}</b>` : ""}${!w.id ? " · <b>New, not saved</b>" : ""}</div>
      <h1 id="h1">${headline()}</h1><div class="meta" id="meta">${esc(metaLine())}</div></div>
    <div class="acts">${person.is_coach ? "" : `<button class="btn sm" type="button" data-do="newlink">New sign-in link</button>`}
      <button class="btn" type="button" data-do="preview" ${w.id ? "" : "disabled"}>Preview as client</button>
      <button class="btn main" type="button" data-do="save" id="savebtn" ${dirty || !w.id ? "" : "disabled"}>${w.id ? (dirty ? "Save changes" : "Saved") : "Save session"}</button></div></div>
    ${weekBar}
    <p class="err" id="problem" role="alert" hidden></p>
    ${results()}
    ${showDetails ? details() : `<div><button class="lnk" type="button" data-do="details">Edit session details</button></div>`}
    ${w.blocks.map(block).join("")}
    <div class="addblk">Add block:${Object.entries(KIND).map(([k, l]) => `<button type="button" data-addblock="${k}">${l}</button>`).join("")}</div>
    <div class="acts">${w.id ? `<button class="btn" type="button" data-do="copynext">Copy to next week</button>
      <button class="btn" type="button" data-do="deletesession" style="color:var(--alink)">Delete session</button>` : `<button class="btn" type="button" data-do="discard">Discard</button>`}</div>`;
}

const headline = () => `${esc(weekday(w.workout_date))} · ${esc(w.title || "Untitled")}`;
const metaLine = () => [w.location, w.phase, w.goal && `Goal: ${w.goal}`].filter(Boolean).join(" · ") || "Add the place, phase and goal in session details.";

// What the client did and said, once they've started.
function results() {
  const names = w.blocks.flatMap(b => b.movements.map(m => m.name));
  const out = [];
  if (w.status === "done") {
    out.push(`<div class="callout ok"><div class="h">DONE · ${esc(shortDate(w.workout_date))}${w.session_rpe ? ` · SESSION RPE ${w.session_rpe}` : ""}</div>
      ${w.notes ? `<div>“${esc(w.notes)}”</div>` : `<div class="muted">No notes from ${esc(person.name)}.</div>`}</div>`);
  }
  if (w.pain_flags.length) {
    out.push(`<div class="callout"><div class="h">PAIN FLAGS</div>${w.pain_flags.map(f => `<div><b>${esc(f.position ? names[f.position - 1] : "General")}${f.severity != null ? ` · ${f.severity}/10` : ""}</b> · ${esc(f.note)}</div>`).join("")}</div>`);
  }
  return out.join("");
}

function details() {
  const f = (k, label, extra = "") => `<label class="${k === "goal" || k === "notes" ? "wide" : ""}">${label}<input data-wf="${k}" value="${esc(w[k])}" ${extra}></label>`;
  return `<div class="details">${f("title", "Title", 'maxlength="100" required')}${f("workout_date", "Date", 'type="date" required')}
    ${f("location", "Place", 'maxlength="100" placeholder="Office Gym"')}${f("phase", "Phase", 'maxlength="50" placeholder="Phase 2 + 5"')}
    ${f("goal", "Goal", 'maxlength="300" placeholder="Strength, daily energy, shoulder stability"')}
    ${w.status === "done" ? "" : f("notes", "Note for the client", 'maxlength="2000"')}
    <div class="wide"><button class="lnk" type="button" data-do="details">Done</button></div></div>`;
}

const blockHead = b => `${esc(b.title || KIND[b.kind])}${blockMeta(b) ? ` <span>· ${esc(blockMeta(b))}</span>` : ""}`;

function block(b, bi) {
  const flagged = {};
  let pos = w.blocks.slice(0, bi).reduce((n, x) => n + x.movements.length, 0);
  for (const f of w.pain_flags) if (f.position) (flagged[f.position] ??= []).push(f);
  const rows = b.movements.map((mv, mi) => {
    pos++;
    const letter = alternates(b) ? `${LETTERS[mi]} · ` : "";
    const name = mv._was ? `<span class="was">${letter}${esc(mv._was)}</span><br><span class="new">${esc(mv.name)}</span>` : `<span class="nm">${letter}${esc(mv.name)}</span>`;
    const logged = mv.sets.filter(Boolean).length ? `<div class="logged">Logged: ${esc(Array.from(mv.sets, shortSet).join(", "))}</div>` : "";
    const pain = (flagged[pos] ?? []).map(f => `<div class="logged pain">⚑ ${esc(f.note)}</div>`).join("")
      + (avoided(mv.slug) ? `<div class="logged pain">On ${esc(person.name)}'s avoid list${avoided(mv.slug).reason ? `: ${esc(avoided(mv.slug).reason)}` : ""}</div>` : "");
    const hurts = mv.swap_slug ? `<div class="logged">If it hurts → <b>${esc(mv.swap_name)}</b>
      <button class="lnk" type="button" data-do="painswap">Change</button> · <button class="lnk" type="button" data-do="nopainswap" aria-label="No swap for ${esc(mv.name)}">Remove</button></div>`
      : `<div class="logged"><button class="lnk m" type="button" data-do="painswap" aria-label="Set what ${esc(mv.name)} switches to if it hurts">+ If it hurts…</button></div>`;
    const cellIn = (k, ph, max, cls = "") => `<td data-l="${k === "rpe" ? "RPE" : cap(k)}" class="${cls ? "cuec-td" : ""}">${cls
      ? `<textarea class="cell ${cls}" data-f="${k}" rows="2" placeholder="${ph}" maxlength="${max}" aria-label="${esc(mv.name)}: ${k}">${esc(mv[k])}</textarea>`
      : `<input class="cell" data-f="${k}" value="${esc(mv[k])}" placeholder="${ph}" maxlength="${max}" aria-label="${esc(mv.name)}: ${k}">`}</td>`;
    return `<tr data-bi="${bi}" data-mi="${mi}" class="${lib && lib.mode !== "add" && lib.bi === bi && lib.mi === mi ? "picked" : ""}">
      <td><div class="ex"><div>${name}</div><div class="tools">
        <button type="button" data-do="swap" aria-label="Swap ${esc(mv.name)}">${ICON.swap}Swap</button></div></div>${hurts}${logged}${pain}</td>
      ${cellIn("reps", "–", 40)}${cellIn("tempo", "–", 20)}${cellIn("rpe", "–", 20)}${cellIn("load", "–", 40)}${cellIn("cue", "Add a cue", 300, "cuec")}
      <td class="rowtools"><button type="button" data-do="up" aria-label="Move ${esc(mv.name)} up" ${mi ? "" : "disabled"}>↑</button><button type="button" data-do="down" aria-label="Move ${esc(mv.name)} down" ${mi < b.movements.length - 1 ? "" : "disabled"}>↓</button><button type="button" data-do="remove" aria-label="Remove ${esc(mv.name)}">×</button></td></tr>`;
  }).join("");
  return `<section class="blk" data-bi="${bi}">
    <div class="hdr"><h2 data-head="${bi}">${blockHead(b)}</h2>
      <div class="links"><button class="lnk" type="button" data-do="addex">+ Exercise</button><button class="lnk" type="button" data-do="editblock">${editBlock === bi ? "Close" : "Edit"}</button></div></div>
    ${editBlock === bi ? blockForm(b, bi) : ""}
    <table class="xt"><thead><tr><th scope="col" style="width:27%">Exercise</th><th scope="col" style="width:11%">Reps</th><th scope="col" style="width:10%">Tempo</th>
      <th scope="col" style="width:7%">RPE</th><th scope="col" style="width:14%">Load</th><th scope="col" style="width:31%">Cue</th><th scope="col" style="width:84px"><span class="sr">Move or remove</span></th></tr></thead>
      <tbody>${rows || `<tr><td colspan="7" class="muted" style="padding:12px">No exercises yet. <button class="lnk" type="button" data-do="addex">+ Add one</button></td></tr>`}</tbody></table>
    ${lib && lib.bi === bi ? library() : ""}</section>`;
}

function blockForm(b, bi) {
  const num = (k, label, min, max) => `<label>${label}<input type="number" inputmode="numeric" data-bf="${k}" min="${min}" max="${max}" value="${b[k] ?? ""}"></label>`;
  return `<div class="bedit"><label>Kind<select data-bf="kind">${Object.entries(KIND).map(([k, l]) => `<option value="${k}"${k === b.kind ? " selected" : ""}>${l}</option>`).join("")}</select></label>
    <label>Title<input data-bf="title" value="${esc(b.title)}" maxlength="100" placeholder="${esc(KIND[b.kind])}"></label>
    ${num("rounds", b.kind === "superset" || b.kind === "circuit" ? "Rounds" : "Sets", 1, 20)}${num("rest_min_s", "Rest from (s)", 0, 3600)}${num("rest_max_s", "Rest to (s)", 0, 3600)}
    <label class="wide">Notes<input data-bf="notes" value="${esc(b.notes)}" maxlength="300" placeholder="Contrast pair · Phase 5"></label>
    <div class="end"><button class="btn sm" type="button" data-do="blockup" ${bi ? "" : "disabled"}>↑</button>
      <button class="btn sm" type="button" data-do="blockdown" ${bi < w.blocks.length - 1 ? "" : "disabled"}>↓</button>
      <button class="btn sm" type="button" data-do="removeblock" style="color:var(--alink)">Remove</button></div></div>`;
}

// ---------- the library: add or swap an exercise ----------
function lastDone() {
  const out = {};
  for (const s of summaries) if (s.status === "done") for (const n of s.movement_names) if (!out[n] || out[n] < s.workout_date) out[n] = s.workout_date;
  return out;
}

function library() {
  const b = w.blocks[lib.bi], mv = lib.mode === "add" ? null : b.movements[lib.mi];
  const cat = mv && catalogue.bySlug[mv.slug];
  const planes = cat ? [...cat.planes.moves.map(p => `moves ${p}`), ...cat.planes.resists.map(p => `resists ${p}`)] : [];
  const title = lib.mode === "pain" ? `If ${esc(mv.name)} hurts, switch to…`
    : mv ? `Swap ${alternates(b) ? `${LETTERS[lib.mi]} · ` : ""}${esc(mv.name)}` : `Add to ${esc(b.title || KIND[b.kind])}`;
  const why = cat ? `Matching: ${[cat.pattern, ...planes, cat.equipment.join(", ")].filter(Boolean).join(" · ")}`
    : lib.plane ? `Showing ${lib.plane}-plane ${lib.region === "core" ? "core" : `${lib.region} body`} exercises first` : "";
  return `<div class="lib" id="lib"><div class="hdr"><b>${title}</b><span>${esc(why)}</span></div>
    <label>Search library<input id="lib-q" type="search" autocomplete="off" placeholder="Search by name, muscle, pattern or equipment"></label>
    <div class="opts" id="lib-opts">${libraryOptions("")}</div>
    <div class="foot2"><span>${lib.mode === "pain" ? `${esc(person.name)} can switch to it during the workout if ${esc(mv.name)} hurts; the app asks after the first set, and you'll see which sets were swapped.`
      : mv ? "Reps, tempo and RPE carry over; set the load and cue for the new exercise." : "Pick one to add it to the end of this block."}</span>
      <button class="lnk" type="button" data-do="closelib">Close</button></div></div>`;
}

function libraryOptions(q) {
  const b = w.blocks[lib.bi], mv = lib.mode === "add" ? null : b.movements[lib.mi], cat = mv && catalogue.bySlug[mv.slug];
  const has = (m, plane) => m.planes.moves.includes(plane) || m.planes.resists.includes(plane);
  const inArea = (m, area) => m.body_region === area || (m.body_region === "full" && area !== "core");
  const rankBy = cat ? m => m.slug === cat.slug ? 9 : m.pattern === cat.pattern ? 0
      : [...cat.planes.moves, ...cat.planes.resists].some(p => has(m, p)) && m.body_region === cat.body_region ? 1 : m.body_region === cat.body_region ? 2 : 3
    : lib.plane ? m => has(m, lib.plane) && inArea(m, lib.region) ? 0 : 3 : null;
  const seen = lastDone();
  const hits = searchMovements(q, { limit: 8, rankBy });
  return hits.map(m => {
    const last = seen[m.name];
    const note = last ? `Last done ${shortDate(last)}` : `New for ${person.name}`;
    const av = avoided(m.slug), fav = favourite(m.slug);
    const flag = av ? `<span class="avoid">Avoid${av.reason ? `: ${esc(av.reason)}` : ""}</span><br>` : fav ? `<span class="fav">★ Favourite</span><br>` : "";
    return `<button type="button" data-pick="${esc(m.slug)}"><b>${esc(m.name)}</b><br>${flag}<span>${esc(note)} · ${esc(m.pattern)}</span></button>`;
  }).join("") || `<p class="muted">No exercise matches that. Try a muscle or a piece of equipment.</p>`;
}

function pick(slug) {
  const m = catalogue.bySlug[slug];
  const b = w.blocks[lib.bi];
  if (lib.mode === "pain") {
    const mv = b.movements[lib.mi];
    if (m.slug === mv.slug) return toast("Pick a different exercise to switch to.");
    Object.assign(mv, { swap_slug: m.slug, swap_name: m.name });
    const { bi, mi } = lib;
    lib = null; touched(); render();
    $(`tr[data-bi="${bi}"][data-mi="${mi}"] textarea[data-f="cue"]`)?.focus();
    return;
  }
  if (lib.mode === "swap") {
    const old = b.movements[lib.mi];
    b.movements[lib.mi] = { ...blank(m), reps: old.reps, tempo: old.tempo, rpe: old.rpe, target: old.target, _was: old._was ?? old.name };
    if (b.movements[lib.mi]._was === m.name) delete b.movements[lib.mi]._was;
  } else {
    b.movements.push(blank(m));
  }
  const { mode, bi } = lib, mi = mode === "swap" ? lib.mi : b.movements.length - 1;
  lib = null; touched(); render();
  $(`tr[data-bi="${bi}"][data-mi="${mi}"] input[data-f="${mode === "swap" ? "load" : "reps"}"]`)?.focus();
}

// ---------- the client's profile ----------
const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const SIDES = [["", "—"], ["left", "Left"], ["right", "Right"], ["both", "Both"]];
const PAIN_STATUS = [["active", "Active"], ["easing", "Easing"], ["resolved", "Resolved"]];
const BLANK = { days: { weekday: "", focus: "", rules: "" }, pain: { area: "", side: "", worse: "", ok: "", status: "active" },
  equipment: { place: "", items: "" } };

const viewTabs = () => `<div class="vtabs" role="tablist" aria-label="${esc(person.name)}">
  <button type="button" role="tab" data-view="week" aria-selected="${view === "week"}">Week</button>
  <button type="button" role="tab" data-view="profile" aria-selected="${view === "profile"}">Profile</button></div>`;

const avoided = slug => profile?.avoid.find(x => x.slug === slug);
const favourite = slug => profile?.favorites.find(x => x.slug === slug);
const painLabel = x => `${x.side && x.side !== "both" ? `${cap(x.side)} ` : ""}${x.area.toLowerCase()}${x.side === "both" ? " (both sides)" : ""}`;

function profileView() {
  const p = profile;
  const opt = (pairs, value) => pairs.map(([v, l]) => `<option value="${v}"${v === value ? " selected" : ""}>${l}</option>`).join("");
  const field = (list, i, k, label, { area = false, ph = "", max = 1000 } = {}) => `<label>${label}${area
    ? `<textarea data-pl="${list}" data-i="${i}" data-k="${k}" rows="2" maxlength="${max}" placeholder="${esc(ph)}">${esc(p[list][i][k])}</textarea>`
    : `<input data-pl="${list}" data-i="${i}" data-k="${k}" maxlength="${max}" value="${esc(p[list][i][k])}" placeholder="${esc(ph)}">`}</label>`;
  const remove = (list, i, what) => `<button class="lnk danger" type="button" data-premove="${list}" data-i="${i}" aria-label="Remove ${esc(what)}">Remove</button>`;
  const big = (k, label, ph, max) => `<section class="psec"><h2><label for="pf-${k}">${label}</label></h2>
    <textarea id="pf-${k}" data-pf="${k}" rows="3" maxlength="${max}" placeholder="${esc(ph)}">${esc(p[k])}</textarea></section>`;

  const days = p.days.map((d, i) => `<div class="prow days"><label>Day<select data-pl="days" data-i="${i}" data-k="weekday">
      <option value="">Pick a day</option>${opt(WEEKDAYS.map(x => [x, x]), d.weekday)}</select></label>
    ${field("days", i, "focus", "Focus", { ph: "Upper body", max: 100 })}
    ${field("days", i, "rules", "Patterns and rules", { area: true, ph: "Power superset first; a pull and a push; shoulder + core; intervals", max: 2000 })}
    ${remove("days", i, `${d.weekday || "this day"}`)}</div>`).join("");
  const pain = p.pain.map((x, i) => `<div class="prow pain">
    ${field("pain", i, "area", "Area", { ph: "Shoulder", max: 80 })}
    <label>Side<select data-pl="pain" data-i="${i}" data-k="side">${opt(SIDES, x.side)}</select></label>
    <label>Status<select data-pl="pain" data-i="${i}" data-k="status">${opt(PAIN_STATUS, x.status)}</select></label>
    ${field("pain", i, "worse", "Makes it worse", { area: true, ph: "Chest presses, leverage on the shoulder" })}
    ${field("pain", i, "ok", "OK to do", { area: true, ph: "Dumbbell overhead press, chin-ups" })}
    ${remove("pain", i, x.area || "this pain area")}</div>`).join("");
  const exercises = (list, noteKey, ph) => p[list].map((x, i) => `<div class="prow ex"><b>${esc(x.name)}</b>
    <input data-pl="${list}" data-i="${i}" data-k="${noteKey}" maxlength="300" value="${esc(x[noteKey])}" placeholder="${esc(ph)}" aria-label="${esc(x.name)}: ${noteKey}">
    ${remove(list, i, x.name)}</div>`).join("") + (pickFor === list ? picker() :
    `<button class="lnk" type="button" data-pickfor="${list}">+ Add exercise</button>`);
  const equipment = p.equipment.map((x, i) => `<div class="prow eq">${field("equipment", i, "place", "Place", { ph: "Home", max: 60 })}
    ${field("equipment", i, "items", "Equipment", { area: true, ph: "Dumbbells to 50 lb, 40 lb kettlebell, bench, mini bands" })}
    ${remove("equipment", i, x.place || "this place")}</div>`).join("");
  const add = (list, label) => `<button class="lnk" type="button" data-padd="${list}">+ ${label}</button>`;
  const when = p.updated_at ? `Last saved ${shortDate(p.updated_at.slice(0, 10))}${p.updated_by ? ` by ${esc(p.updated_by)}` : ""}.` : "Not filled in yet.";

  return `${viewTabs()}<div class="top"><div class="head"><div class="sub">${esc(person.name)} · Profile</div><h1>Profile</h1>
      <div class="meta">Only coaches see this. ${when}</div></div>
    <div class="acts"><button class="btn main" type="button" data-do="saveprofile" id="psave" ${profileDirty ? "" : "disabled"}>${profileDirty ? "Save profile" : "Saved"}</button></div></div>
    <p class="err" id="pproblem" role="alert" hidden></p>
    ${big("goals", "Goals", "Upper-body strength and power, shoulder stability, hip mobility", 2000)}
    <section class="psec"><h2>Training days</h2><p class="muted">The focus of each day and the patterns you want in it.</p>${days}${p.days.length < 7 ? add("days", "Add day") : ""}</section>
    <section class="psec"><h2>Pain areas</h2><p class="muted">What makes it worse and what's fine. Shown beside the week while you plan.</p>${pain}${add("pain", "Add pain area")}</section>
    <section class="psec"><h2>Avoid</h2><p class="muted">Flagged when they're in a session, and in the library when you swap.</p>${exercises("avoid", "reason", "Why: hurts the right shoulder")}</section>
    <section class="psec"><h2>Favourites</h2>${exercises("favorites", "note", "Note: keep in the cooldown")}</section>
    <section class="psec"><h2>Equipment</h2>${equipment}${add("equipment", "Add place")}</section>
    ${big("preferences", "Preferences", "Session length, likes and dislikes: 45 minutes; likes supersets and carries", 2000)}
    ${big("notes", "Notes", "Anything else to remember", 4000)}
    <div class="acts"><button class="btn main" type="button" data-do="saveprofile" ${profileDirty ? "" : "disabled"}>Save profile</button></div>`;
}

function picker() {
  return `<div class="lib" id="pick"><label>Search library<input id="pick-q" type="search" autocomplete="off" placeholder="Search by name, muscle, pattern or equipment"></label>
    <div class="opts" id="pick-opts">${pickerOptions("")}</div>
    <div class="foot2"><span>Pick one to add it.</span><button class="lnk" type="button" data-do="closepick">Close</button></div></div>`;
}
function pickerOptions(q) {
  const taken = new Set(profile[pickFor].map(x => x.slug));
  return searchMovements(q, { limit: 8 }).filter(m => !taken.has(m.slug))
    .map(m => `<button type="button" data-pickx="${esc(m.slug)}"><b>${esc(m.name)}</b><br><span>${esc(m.pattern)}</span></button>`).join("")
    || `<p class="muted">No exercise matches that.</p>`;
}

// Beside the week: what to keep in mind while planning this session.
function profileCard() {
  const p = profile;
  if (!p) return "";
  const day = w && p.days.find(d => d.weekday === weekday(w.workout_date));
  const pain = p.pain.filter(x => x.status !== "resolved");
  const parts = [
    p.goals && `<div><b>Goals</b> ${esc(p.goals)}</div>`,
    day && `<div><b>${esc(day.weekday)}${day.focus ? ` · ${esc(day.focus)}` : ""}</b>${day.rules ? ` ${esc(day.rules)}` : ""}</div>`,
    ...pain.map(x => `<div class="pain"><b>${esc(painLabel(x))}${x.status === "easing" ? " (easing)" : ""}</b>${x.worse ? ` Worse: ${esc(x.worse)}.` : ""}${x.ok ? ` OK: ${esc(x.ok)}.` : ""}</div>`),
    p.avoid.length && `<div><b>Avoid</b> ${p.avoid.map(x => esc(x.name)).join(" · ")}</div>`,
    p.equipment.length && `<div><b>Equipment</b> ${p.equipment.map(x => `${esc(x.place)}: ${esc(x.items)}`).join(" · ")}</div>`,
  ].filter(Boolean);
  return `<div class="panelc pcard"><div class="h"><b>PROFILE</b><button class="lnk" type="button" data-view="profile">Edit</button></div>
    ${parts.length ? parts.join("") : `<div class="muted">Add ${esc(person.name)}'s goals, pain areas and equipment so they're here while you plan.</div>`}</div>`;
}

function profileTouched() {
  profileDirty = true;
  for (const b of $$("[data-do=saveprofile]")) { b.disabled = false; if (b.id === "psave") b.textContent = "Save profile"; }
}

async function saveProfile() {
  const p = $("#pproblem");
  const empty = (list, x) => Object.entries(x).every(([k, v]) => !v || (list === "pain" && k === "status"));
  const out = { ...profile };
  for (const list of ["days", "pain", "equipment"]) out[list] = profile[list].filter(x => !empty(list, x));
  for (const list of ["avoid", "favorites"]) out[list] = profile[list].map(({ name, ...x }) => x);
  delete out.updated_at; delete out.updated_by;
  try {
    profile = await api("PUT", `/users/${person.id}/profile`, out);
    profileDirty = false; pickFor = null; render(); toast("Profile saved");
  } catch (e) {
    p.hidden = false; p.textContent = e.status === 401 ? "You've been signed out. Sign in again in another tab, then save." : e.message;
    p.scrollIntoView({ block: "center" });
  }
}

// ---------- coverage: sets per plane of motion and body area ----------
function coverageData() {
  const rows = volumeRows.filter(r => r.workout_id !== w?.id);
  if (w) {
    for (const b of w.blocks) for (const mv of b.movements) {
      rows.push({ workout_id: w.id, workout_date: w.workout_date, slug: mv.slug,
        sets: w.status === "done" ? mv.sets.filter(s => s && !s.skipped).length : b.rounds });
    }
  }
  const cells = {};
  for (const p of PLANES) for (const [a] of AREAS) cells[`${p}/${a}`] = { total: 0, moving: 0, resisting: 0, weeks: {}, moves: {} };
  for (const r of rows) {
    const m = catalogue.bySlug[r.slug];
    if (!m || !r.sets) continue;
    const areas = m.body_region === "full" ? ["upper", "lower"] : [m.body_region];
    for (const p of PLANES) {
      const moving = m.planes.moves.includes(p), resisting = m.planes.resists.includes(p);
      if (!moving && !resisting) continue;
      for (const a of areas) {
        const c = cells[`${p}/${a}`];
        if (!c) continue;
        c.total += r.sets;
        if (moving) c.moving += r.sets; else c.resisting += r.sets;
        const wk = mondayOf(r.workout_date);
        c.weeks[wk] = (c.weeks[wk] ?? 0) + r.sets;
        c.moves[m.name] = (c.moves[m.name] ?? 0) + r.sets;
      }
    }
  }
  return cells;
}

function coverage() {
  const cells = coverageData();
  const level = c => c.total === 0 ? "l0" : c.moving === 0 ? "ronly" : c.total < 10 ? "l1" : c.total < 30 ? "l2" : "l3";
  const label = c => c.total === 0 ? "— gap" : c.moving === 0 ? "R only" : String(c.total);
  const grid = PLANES.map(p => `<div class="rh">${cap(p)}</div>${AREAS.map(([a, al]) => {
    const c = cells[`${p}/${a}`];
    const pressed = cell?.plane === p && cell?.region === a;
    return `<button type="button" class="${level(c)}" data-cell="${p}/${a}" aria-pressed="${pressed}" aria-label="${cap(p)} ${al}: ${c.total} sets${c.total === 0 ? ", gap" : c.moving === 0 ? ", resisting only" : ""}">${label(c)}</button>`;
  }).join("")}`).join("");
  let detail = "";
  if (cell) {
    const c = cells[`${cell.plane}/${cell.region}`], area = AREAS.find(([a]) => a === cell.region)[1];
    const weeks = [0, 1, 2].map(i => addDays(week, (i - 2) * 7)).map((wk, i) => `${i === 2 ? "this week" : `Wk of ${shortDate(wk)}`}: ${c.weeks[wk] ?? 0}`).join(" · ");
    const moves = Object.entries(c.moves).sort((a, b) => b[1] - a[1]).map(([n, s]) => `${esc(n)} ${s}`).join(" · ");
    detail = `<div class="cdet"><b>${cap(cell.plane)} · ${area} — ${c.total} sets</b><div>${weeks}</div>
      ${moves ? `<div>${moves}</div><div>Moving through ${c.moving} · Resisting ${c.resisting}</div>` : `<div>Nothing in the last three weeks.</div>`}
      ${w ? `<button class="lnk" type="button" data-do="addcell">+ Add ${cell.plane}-plane ${cell.region === "core" ? "core" : area.toLowerCase()} exercise</button>` : ""}</div>`;
  }
  return `<h2>Coverage</h2><div class="sv">Only you see this. It counts planned rounds until a session is done, then the sets logged.</div>
    <div class="panelc"><div class="h"><b>COVERAGE · LAST 3 WKS</b><span>Updates as you edit</span></div>
      <div class="grid"><div></div>${AREAS.map(([, l]) => `<div class="ch">${l}</div>`).join("")}${grid}</div>
      <div class="key"><span><i style="background:var(--c1)"></i>1–9</span><span><i style="background:var(--c2)"></i>10–29</span><span><i style="background:var(--c3)"></i>30+ sets</span><span><i style="background:var(--gap);border:1px solid var(--abd)"></i>gap or resisting only</span></div>
      ${detail || `<div class="sv">Pick a square to see what's in it. Full-body exercises count as upper and lower.</div>`}</div>`;
}

// Redraw the bits that depend on what's being typed, without touching inputs.
function touched() {
  dirty = true;
  const save = $("#savebtn");
  if (save) { save.disabled = false; save.textContent = w.id ? "Save changes" : "Save session"; }
  if ($("#h1")) { $("#h1").innerHTML = headline(); $("#meta").textContent = metaLine(); }
  w.blocks.forEach((b, bi) => { const h = $(`[data-head="${bi}"]`); if (h) h.innerHTML = blockHead(b); });
  const aside = $("#aside");
  if (aside) aside.innerHTML = profileCard() + coverage();
}

// ---------- saving ----------
function problem(message) {
  const p = $("#problem");
  p.hidden = !message; p.textContent = message || "";
  if (message) p.scrollIntoView({ block: "center" });
}

async function save() {
  const empty = w.blocks.find(b => !b.movements.length);
  if (!w.title.trim()) { showDetails = true; render(); return problem("Give the session a title."); }
  if (!w.blocks.length) return problem("Add a block with at least one exercise.");
  if (empty) return problem(`“${empty.title || KIND[empty.kind]}” has no exercises. Add one or remove the block.`);
  const button = $("#savebtn"); button.disabled = true;
  try {
    const path = `/users/${person.id}/workouts`;
    take(await (w.id ? replace(`${path}/${w.id}`) : api("POST", path, payload(w))));
    summaries = await api("GET", path);
    week = mondayOf(w.workout_date);
    await loadVolume();
    render(); toast("Session saved");
  } catch (e) {
    button.disabled = false;
    problem(e.status === 401 ? "You've been signed out. Sign in again in another tab, then save." : e.message);
  }
}

// Saves over the session in the app. If it was saved since it was loaded here,
// usually by the client logging sets, keep what they logged and try again.
async function replace(path) {
  for (let refused = 0; ; refused++) {
    try { return await api("PUT", path, payload(w)); }
    catch (e) { if (e.status !== 409 || refused > 3) throw e; }
    const latest = await api("GET", path), merged = mergePlan(w, base, latest);
    if (merged.clash && !confirm("Someone else changed this session's plan since you opened it. Replace their plan with yours? What the client logged is kept where the exercise is still there.")) {
      throw new Error("Not saved: someone else changed this session's plan. Save again to replace it, or reload to see theirs.");
    }
    if (merged.lost.length && !confirm(`${person.name} has just logged sets for ${merged.lost.join(", ")}, which your plan no longer has. Save anyway and delete those sets?`)) {
      throw new Error(`Not saved: ${person.name} has logged sets for ${merged.lost.join(", ")}. Add it back, or save again to delete them.`);
    }
    w = merged.w; base = latest;
  }
}

// A copy of a saved session for another day: the plan only, nothing logged.
async function copySession(full, date) {
  const copy = payload(full, { status: "planned", workout_date: date, repeated_from_id: full.id, session_rpe: null, pain_flags: [], is_favorite: false,
    notes: full.status === "done" ? "" : full.notes });
  for (const b of copy.blocks) for (const m of b.movements) m.sets = [];
  return api("POST", `/users/${person.id}/workouts`, copy);
}

// ---------- events ----------
const rowOf = el => { const tr = el.closest("tr"); return [+tr.dataset.bi, +tr.dataset.mi]; };
const blockOf = el => +el.closest("[data-bi]").dataset.bi;

const actions = {
  async signout() { if (!okToLeave()) return; await api("DELETE", "/session"); dirty = false; location.reload(); },
  addclient() { if (!okToLeave()) return; adding = true; person = null; w = null; dirty = false; render(); $("#addclient input").focus(); },
  canceladd() { adding = false; render(); },
  async newlink() {
    if (!confirm(`Make a new link for ${person.name}? Their old link stops working and they'll be signed out.`)) return;
    showLink(person, (await api("POST", `/users/${person.id}/code`, {})).code);
  },
  async copylink() { await navigator.clipboard.writeText(link.url); toast("Link copied"); },
  async prevweek() { if (!okToLeave()) return; week = addDays(week, -7); await openWeek(); },
  async nextweek() { if (!okToLeave()) return; week = addDays(week, 7); await openWeek(); },
  addsession() {
    if (!okToLeave()) return;
    const t = today(), date = t >= week && t <= addDays(week, 6) ? t : week;
    w = { title: "", status: "planned", workout_date: date, location: w?.location ?? "", phase: w?.phase ?? "", goal: "", notes: "",
      session_rpe: null, is_favorite: false, repeated_from_id: null, pain_flags: [],
      blocks: [{ kind: "warmup", title: "Warm-up", rounds: 1, rest_min_s: null, rest_max_s: null, notes: "", movements: [] },
               { kind: "superset", title: "", rounds: 3, rest_min_s: 60, rest_max_s: 90, notes: "", movements: [] }] };
    dirty = true; showDetails = true; lib = null; editBlock = null;
    render(); $('[data-wf="title"]').focus();
  },
  discard() { if (!confirm("Discard this new session?")) return; dirty = false; openWeek(); },
  details() { showDetails = !showDetails; render(); },
  async save() { await save(); },
  preview() {
    if (dirty && !confirm("The preview shows the last saved version. Open it anyway?")) return;
    window.open(`/workouts#preview=${person.id}/${w.id}`, "_blank");
  },
  async copynext() {
    if (!okToLeave()) return;
    const made = await copySession(w, addDays(w.workout_date, 7));
    summaries = await api("GET", `/users/${person.id}/workouts`);
    week = mondayOf(made.workout_date);
    await openWeek(made.id); toast(`Copied to ${weekday(made.workout_date)}, ${shortDate(made.workout_date)}`);
  },
  async copyweek() {
    const last = summaries.filter(s => s.workout_date >= addDays(week, -7) && s.workout_date < week);
    for (const s of last) await copySession(await api("GET", `/users/${person.id}/workouts/${s.id}`), addDays(s.workout_date, 7));
    summaries = await api("GET", `/users/${person.id}/workouts`);
    await openWeek(); toast(`Copied ${last.length} session${last.length > 1 ? "s" : ""} from last week`);
  },
  async deletesession() {
    if (!confirm(`Delete “${w.title}” on ${weekday(w.workout_date)}? This can't be undone.`)) return;
    await api("DELETE", `/users/${person.id}/workouts/${w.id}`);
    summaries = summaries.filter(s => s.id !== w.id); dirty = false;
    await openWeek(); toast("Session deleted");
  },
  addex(el) { lib = { mode: "add", bi: blockOf(el) }; render(); $("#lib-q").focus(); },
  swap(el) { const [bi, mi] = rowOf(el); lib = { mode: "swap", bi, mi }; render(); $("#lib-q").focus(); },
  painswap(el) { const [bi, mi] = rowOf(el); lib = { mode: "pain", bi, mi }; render(); $("#lib-q").focus(); },
  nopainswap(el) { const [bi, mi] = rowOf(el); Object.assign(w.blocks[bi].movements[mi], { swap_slug: null, swap_name: null }); touched(); render(); },
  closelib() { lib = null; render(); },
  async saveprofile() { await saveProfile(); },
  closepick() { pickFor = null; render(); },
  up(el) { moveRow(el, -1); },
  down(el) { moveRow(el, 1); },
  remove(el) {
    const [bi, mi] = rowOf(el), b = w.blocks[bi];
    if (b.movements[mi].sets.some(s => s && !s.skipped) && !confirm("This exercise has sets logged. Remove it and its sets?")) return;
    const pos = w.blocks.slice(0, bi).reduce((n, x) => n + x.movements.length, 0) + mi + 1;
    b.movements.splice(mi, 1);
    shiftFlags(pos);
    lib = null; touched(); render();
  },
  editblock(el) { const bi = blockOf(el); editBlock = editBlock === bi ? null : bi; render(); },
  blockup(el) { moveBlock(blockOf(el), -1); },
  blockdown(el) { moveBlock(blockOf(el), 1); },
  removeblock(el) {
    const bi = blockOf(el), b = w.blocks[bi];
    if (b.movements.length && !confirm(`Remove “${b.title || KIND[b.kind]}” and its ${b.movements.length} exercise${b.movements.length > 1 ? "s" : ""}?`)) return;
    const first = w.blocks.slice(0, bi).reduce((n, x) => n + x.movements.length, 0) + 1;
    for (let i = 0; i < b.movements.length; i++) shiftFlags(first);
    w.blocks.splice(bi, 1); editBlock = null; lib = null; touched(); render();
  },
  addcell() {
    let bi = w.blocks.length - 1;
    if (bi < 0) { w.blocks.push({ kind: "straight", title: "", rounds: 3, rest_min_s: null, rest_max_s: null, notes: "", movements: [] }); bi = 0; }
    lib = { mode: "add", bi, plane: cell.plane, region: cell.region };
    render(); $("#lib").scrollIntoView({ block: "center" }); $("#lib-q").focus({ preventScroll: true });
  },
};

// Pain flags point at a movement's place in the whole workout; keep them
// pointing at the same movement when the list changes.
function shiftFlags(removed, to) {
  for (const f of w.pain_flags) {
    if (!f.position) continue;
    if (to !== undefined) { if (f.position === removed) f.position = to; else if (f.position === to) f.position = removed; }
    else if (f.position === removed) f.position = null;
    else if (f.position > removed) f.position--;
  }
}
function moveRow(el, by) {
  const [bi, mi] = rowOf(el), list = w.blocks[bi].movements;
  const pos = w.blocks.slice(0, bi).reduce((n, x) => n + x.movements.length, 0) + mi + 1;
  [list[mi], list[mi + by]] = [list[mi + by], list[mi]];
  shiftFlags(pos, pos + by);
  lib = null; touched(); render();
}
function moveBlock(bi, by) {
  const before = w.blocks.flatMap(b => b.movements);
  [w.blocks[bi], w.blocks[bi + by]] = [w.blocks[bi + by], w.blocks[bi]];
  const after = w.blocks.flatMap(b => b.movements);
  for (const f of w.pain_flags) if (f.position) f.position = after.indexOf(before[f.position - 1]) + 1;
  editBlock = bi + by; lib = null; touched(); render();
}
function showLink(p, code) { link = { id: p.id, url: `${location.origin}/workouts#code=${code}` }; render(); }

document.addEventListener("click", async e => {
  const el = e.target.closest("button");
  if (!el || el.type === "submit") return;
  const d = el.dataset;
  try {
    if (d.person) { if (okToLeave()) await openPerson(people.find(p => p.id === d.person)); return; }
    if (d.session) { if (d.session !== w?.id && okToLeave()) await openSession(d.session); return; }
    if (d.pick) return pick(d.pick);
    if (d.view) {
      if (d.view === view || (d.view === "week" && profileDirty && !okToLeave())) return;
      view = d.view; pickFor = null; render(); return;
    }
    if (d.padd) { profile[d.padd].push({ ...BLANK[d.padd] }); profileTouched(); render(); $(`[data-pl="${d.padd}"][data-i="${profile[d.padd].length - 1}"]`)?.focus(); return; }
    if (d.premove) { profile[d.premove].splice(+d.i, 1); profileTouched(); render(); return; }
    if (d.pickfor) { pickFor = d.pickfor; render(); $("#pick-q").focus(); return; }
    if (d.pickx) {
      const m = catalogue.bySlug[d.pickx];
      profile[pickFor].push({ slug: m.slug, name: m.name, [pickFor === "avoid" ? "reason" : "note"]: "" });
      const list = pickFor; pickFor = null; profileTouched(); render();
      $(`[data-pl="${list}"][data-i="${profile[list].length - 1}"]`)?.focus(); return;
    }
    if (d.cell) { const [plane, region] = d.cell.split("/"); cell = cell?.plane === plane && cell?.region === region ? null : { plane, region }; $("#aside").innerHTML = profileCard() + coverage(); return; }
    if (d.addblock) {
      w.blocks.push({ kind: d.addblock, title: "", rounds: ["superset", "circuit", "straight"].includes(d.addblock) ? 3 : 1,
        rest_min_s: d.addblock === "superset" ? 60 : null, rest_max_s: d.addblock === "superset" ? 90 : null, notes: "", movements: [] });
      lib = { mode: "add", bi: w.blocks.length - 1 }; touched(); render(); $("#lib-q").focus(); return;
    }
    if (d.do) await actions[d.do](el);
  } catch (err) { err.status === 401 ? signInForm(err.message) : toast(err.message); }
});

document.addEventListener("input", e => {
  const el = e.target, d = el.dataset;
  if (el.id === "lib-q") { $("#lib-opts").innerHTML = libraryOptions(el.value); return; }
  if (el.id === "pick-q") { $("#pick-opts").innerHTML = pickerOptions(el.value); return; }
  if (d.pf) { profile[d.pf] = el.value; profileTouched(); return; }
  if (d.pl) { profile[d.pl][+d.i][d.k] = el.value; profileTouched(); return; }
  if (!w) return;
  if (d.f) { const [bi, mi] = rowOf(el); w.blocks[bi].movements[mi][d.f] = el.value; }
  else if (d.wf) { if (d.wf === "workout_date" && !el.value) return; w[d.wf] = el.value; }
  else if (d.bf) {
    const b = w.blocks[blockOf(el)];
    if (["rounds", "rest_min_s", "rest_max_s"].includes(d.bf)) {
      const n = el.value === "" ? null : Math.round(Number(el.value));
      b[d.bf] = d.bf === "rounds" ? Math.min(20, Math.max(1, n ?? 1)) : n == null ? null : Math.min(3600, Math.max(0, n));
      if (d.bf === "rest_min_s" && b.rest_max_s == null && n != null) b.rest_max_s = b.rest_min_s;
      if (d.bf === "rest_min_s" && n == null) b.rest_max_s = null;
    } else b[d.bf] = el.value;
  } else return;
  touched();
});

document.addEventListener("change", e => {
  const d = e.target.dataset;
  if (d.bf === "kind") render();
  if (d.pl && e.target.tagName === "SELECT") { profile[d.pl][+d.i][d.k] = e.target.value; profileTouched(); }
});

document.addEventListener("keydown", e => {
  if (e.key === "Enter" && e.target.id === "lib-q") { e.preventDefault(); $("#lib-opts button")?.click(); }
  if (e.key === "Enter" && e.target.id === "pick-q") { e.preventDefault(); $("#pick-opts button")?.click(); }
  if (e.key === "Escape" && lib) { lib = null; render(); }
  if (e.key === "Escape" && pickFor) { pickFor = null; render(); }
  if ((e.metaKey || e.ctrlKey) && e.key === "s" && view === "profile" && profile) { e.preventDefault(); saveProfile(); return; }
  if ((e.metaKey || e.ctrlKey) && e.key === "s" && w) { e.preventDefault(); save(); }
});

document.addEventListener("submit", async e => {
  e.preventDefault();
  const form = e.target, data = Object.fromEntries(new FormData(form));
  try {
    if (form.id === "signin") {
      await api("POST", "/session", { coach: true, email: data.email, code: data.password.trim() });
      await start();
    } else if (form.id === "addclient") {
      const { code, ...p } = await api("POST", "/users", data);
      people = await api("GET", "/users");
      adding = false;
      await openPerson(people.find(x => x.id === p.id));
      showLink(p, code);
    }
  } catch (err) { $("[role=alert]", form).textContent = err.message; }
});

window.addEventListener("beforeunload", e => { if (dirty || profileDirty) e.preventDefault(); });
start();
