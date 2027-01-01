"use strict";
// /workouts: a client's workouts, one exercise at a time, as in the OPT Train
// screen and rest timer (mockups/opt-app, pages/yang-monday.html).
// A coach can open /workouts#preview=<client id>/<workout id> to see a
// client's workout as they will; nothing is saved then.

let me, person, preview = false;
let summaries = [];      // the workout list: summaries, no blocks or sets
let w = null;            // the full workout open, loaded when it's opened
let O = [];              // steps(w): every set in order
let view = "overview", cur = 0, panel = "", flagOpen = false, building = null;
let check = null;        // after the first set of an exercise with a swap: {o, rest}
let saveNote = "";

const LOGGED = ["straight", "superset", "circuit"];   // blocks with reps, load and RPE to log
const view$ = () => $("#view");
const pendingKey = x => `opt-pending-${person.id}-${x.id}`;
const swapsKey = x => `opt-swaps-${person.id}-${x.id}`;

// ---------- starting ----------
async function start() {
  const hash = location.hash;
  const code = hash.match(/^#code=(\w+)$/)?.[1];
  try {
    if (code) {
      history.replaceState(null, "", location.pathname);
      await api("POST", "/session", { code });
    }
    me = await api("GET", "/me");
  } catch (e) { return signedOut(e.status === 401 && !code ? "" : e.message); }
  const pv = hash.match(/^#preview=([\w-]+)\/([\w-]+)$/);
  preview = !!(pv && me.is_coach);
  person = preview ? { id: pv[1] } : me;
  try {
    await loadCatalogue();
    summaries = await api("GET", `/users/${person.id}/workouts`);
    if (preview) {
      $("#banner").hidden = false;
      $("#banner").textContent = "Preview: this is what your client sees. Nothing you log here is saved.";
      return open(pv[2]);
    }
    const next = upNext();
    if (next) await open(next.id); else show("history");
  } catch (e) { failed(e); }
}

// Today's planned workout, else the next one, else the latest one not done.
function upNext() {
  const planned = summaries.filter(s => s.status === "planned").sort((a, b) => a.workout_date.localeCompare(b.workout_date));
  return planned.find(s => s.workout_date >= today()) ?? planned.at(-1);
}

function signedOut(message) {
  $("#hd").hidden = $("#nav").hidden = true;
  view$().innerHTML = `<div class="signin"><h2>Sign in</h2>
    <p>Open the private link your coach sent you.</p><p class="err" role="alert">${esc(message)}</p></div>`;
}

function failed(e) {
  if (e.status === 401) return signedOut(e.message);
  view$().innerHTML = `<div class="card"><p class="err">${esc(e.message)}</p><button class="big alt" type="button" onclick="location.reload()">Try again</button></div>`;
}

async function open(id, v = "overview") {
  w = await api("GET", `/users/${person.id}/workouts/${id}`);
  sync.set(w, { base: clone(w), unsaved: false });
  // Sets logged on this phone that didn't reach the app yet.
  if (!preview) {
    let kept = null;
    try { kept = JSON.parse(localStorage.getItem(pendingKey(w)) || "null"); } catch { /* storage off */ }
    if (kept?.base?.blocks) {
      const latest = w, merged = mergeLogged(kept.w, kept.base, latest);
      w = merged.w;
      sync.set(w, { base: latest, unsaved: true });
      keep(w); queueSave(); tellMerged(merged.lost, kept.base, latest);
    }
  }
  restoreSwaps(w);
  O = steps(w);
  const n = nextOpen(0);
  cur = n < 0 ? 0 : n;
  panel = ""; flagOpen = false; building = null;
  saveNote = preview ? "Preview · nothing is saved" : w.status === "done" ? "Finished" : "Sets save as you log them";
  show(v);
}

// ---------- steps ----------
const setOf = o => o.mv.sets[o.round - 1];
const isDone = o => !!setOf(o) && !setOf(o).skipped;
const isSkip = o => !!setOf(o)?.skipped;
function nextOpen(from) {
  for (let i = from; i < O.length; i++) if (!setOf(O[i])) return i;
  for (let i = 0; i < Math.min(from, O.length); i++) if (!setOf(O[i])) return i;
  return -1;
}
const position = o => w.blocks.slice(0, o.bi).reduce((n, b) => n + b.movements.length, 0) + o.mi + 1;

// Seconds in a hold or a timed dose: "30 sec", "20–30 s", "3 min" (the longest).
const TIME = /(\d+)(?:\s*[–-]\s*(\d+))?\s*(s|secs?|seconds?|min|mins|minutes?)\b/i;
function holdSeconds(text) {
  const m = TIME.exec(text || "");
  if (!m) return 0;
  const n = Number(m[2] || m[1]);
  return /^m/i.test(m[3]) ? n * 60 : n;
}

// The timed parts of a dose, in order: intervals ("1 min hard / 1 min easy × 4",
// with the RPE written the same way, "8 / 2"), a hold on each side
// ("30–40 s / side"), or one hold ("2 min"). Empty if the dose isn't timed.
function phasesOf(mv) {
  const text = mv.reps || "";
  const iv = /^(.+\/.+?)\s*[×x]\s*(\d+)\s*$/i.exec(text);
  if (iv) {
    const parts = iv[1].split("/"), rpes = (mv.rpe || "").split("/").map(r => r.trim());
    const one = parts.map((part, k) => ({
      secs: holdSeconds(part),
      label: [part.replace(TIME, "").trim(), rpes.length === parts.length && rpes[k] ? `RPE ${rpes[k]}` : ""].filter(Boolean).join(" · "),
    }));
    const n = Number(iv[2]);
    if (one.every(x => x.secs) && n >= 1 && n <= 50) {
      return Array.from({ length: n }, (_, r) => one.map(x => ({ ...x, round: r + 1, of: n }))).flat();
    }
  }
  const secs = holdSeconds(text);
  if (!secs) return [];
  if (/\b(side|each)\b/i.test(text)) return [{ secs, label: "First side" }, { secs: 5, label: "Switch sides", gap: true }, { secs, label: "Second side" }];
  return [{ secs, label: "" }];
}
const bySide = ph => ph.length === 3 && !!ph[1].gap;
// What a finished timer logs: the seconds on each side, or the whole time.
const timedSeconds = ph => bySide(ph) ? ph[0].secs : ph.reduce((n, x) => n + x.secs, 0);
// Logged one side at a time ("10 / side", "30 s / side"): a left and a right for each set.
const bySideLog = mv => /\bside\b/i.test(mv.reps || "");
// The planned reps when they're one number ("5", "10 / side"), to start the reps box with.
const plannedReps = mv => (/^\s*(\d+)(?![\d–-]|\s*[–-])/.exec(mv.reps || "") || [])[1] ?? "";
const timerPlan = ph => ph[0].of
  ? `${ph.filter(x => x.round === 1).map(x => `${clock(x.secs)} ${x.label.split(" · ")[0]}`).join(" / ")}, ${ph[0].of} rounds`
  : `${clock(ph[0].secs)} each side · 5 s to switch`;
const cap1 = t => t ? t[0].toUpperCase() + t.slice(1) : t;

// ---------- the coach's swap for pain ----------
// Once the client switches, the rest of the exercise's sets are done as the swap.
const usingSwap = mv => !!mv.swap_slug && (mv._swap ?? !!mv.sets.filter(isLogged).at(-1)?.swapped);
const swappedNow = o => { const s = setOf(o); return isLogged(s) ? !!s.swapped : usingSwap(o.mv); };
const shown = o => swappedNow(o) ? { slug: o.mv.swap_slug, name: o.mv.swap_name } : { slug: o.mv.slug, name: o.mv.name };

// The block after o's, if it's one with sets to log: finishing o's block then
// rests before it, so the last round of one superset doesn't run straight into the next.
const loggedNext = o => { const nb = w.blocks[o.bi + 1]; return nb && LOGGED.includes(nb.kind) ? nb : null; };

// Logging o finishes a round that's followed by rest: between rounds of a
// block, or after the block's last round when another block to log follows.
function restAfter(o) {
  const { b } = o;
  if (!LOGGED.includes(b.kind)) return false;
  if (o.round >= b.rounds) {
    return !!loggedNext(o) && O.filter(p => p.bi === o.bi).every(p => p === o || setOf(p));
  }
  if (!alternates(b) && b.rest_min_s == null) return false;
  return O.filter(p => p.bi === o.bi && p.round === o.round && (alternates(b) || p.mi === o.mi))
    .every(p => p === o || setOf(p));
}

// ---------- saving: the app first, this phone if that fails ----------
// For each workout: `base`, as the app last had it, and whether there's
// anything here it doesn't have. Nothing is sent unless there is.
const sync = new WeakMap();
let saveTimer = 0, saving = null;
function changed() {
  progress();
  if (preview) return;
  sync.get(w).unsaved = true;
  keep(w);
  note("Saving…");
  queueSave();
}
function keep(mine) {
  try { localStorage.setItem(pendingKey(mine), JSON.stringify({ base: sync.get(mine).base, w: mine })); } catch { /* storage off */ }
}
function queueSave() { clearTimeout(saveTimer); saveTimer = setTimeout(save, 600); }
function save() {
  clearTimeout(saveTimer); saveTimer = 0;
  if (preview || !w) return;
  return saving ??= push(w).finally(() => { saving = null; });
}

// Sends a workout until the app has everything logged here, including what's
// logged while it's sending.
async function push(mine) {
  let refused = 0;
  try {
    if (!sync.get(mine).unsaved) return;
    while (sync.get(mine).unsaved) {
      const state = sync.get(mine);
      let saved;
      state.unsaved = false;
      try { saved = await api("PUT", `/users/${person.id}/workouts/${mine.id}`, payload(mine)); }
      catch (e) {
        state.unsaved = true;
        if (e.status !== 409 || ++refused > 3) throw e;
        mine = await catchUp(mine);
        continue;
      }
      state.base = saved; mine.revision = saved.revision;
      if (state.unsaved) keep(mine);
      else { try { localStorage.removeItem(pendingKey(mine)); } catch { /* storage off */ } }
      const listed = summaries.find(s => s.id === mine.id);
      if (listed) Object.assign(listed, { status: saved.status, title: saved.title, workout_date: saved.workout_date });
    }
    if (mine === w) note(mine.status === "done" ? "Sent to your coach" : "Saved · your coach can see this");
    else if (w && sync.get(w).unsaved) queueSave();
  } catch (e) {
    if (mine === w) note(e.status === 401 ? "You've been signed out. Open your link again; your sets are kept on this phone."
      : `Saved on this phone · ${e.status >= 400 && e.status < 500 && e.status !== 409 ? e.message : "will retry"}`);
    if (!e.status || e.status >= 500 || e.status === 409) setTimeout(queueSave, 15000);
  }
}

// The workout changed since it was loaded, usually by the coach: get the
// latest and put what was logged here on it.
async function catchUp(mine) {
  const latest = await api("GET", `/users/${person.id}/workouts/${mine.id}`);
  const { base } = sync.get(mine);
  const merged = mergeLogged(mine, base, latest);
  sync.set(merged.w, { base: latest, unsaved: true });
  keep(merged.w);
  if (mine === w) { adopt(merged.w); tellMerged(merged.lost, base, latest); }
  return merged.w;
}
function tellMerged(lost, base, latest) {
  if (lost.length) toast(`Your coach removed ${lost.join(", ")}, so the sets you logged for it weren't kept.`);
  else if (!same(planOf(base), planOf(latest))) toast("Your coach updated this workout. Your sets are kept.");
}

// Swap in a newer copy of the open workout, staying on the same set.
function adopt(next) {
  const before = O, from = flat(w), pairs = matchMovements(from, flat(next));
  w = next; restoreSwaps(w); O = steps(w);
  const moved = o => {
    const mv = o && flat(w)[pairs.indexOf(from.indexOf(o.mv))];
    return mv ? O.findIndex(x => x.mv === mv && x.round === o.round) : -1;
  };
  const sameSteps = before.length === O.length && before.every((o, i) => moved(o) === i);
  const at = moved(before[cur]);
  cur = at >= 0 ? at : Math.max(0, nextOpen(0));
  if (rest) { const r = moved(rest.o); if (r < 0) { stopRest(); rest = null; } else rest.o = O[r]; }
  if (hold) { const h = moved(before[hold.i]); if (h < 0) stopHold(); else hold.i = h; }
  if (check) { const c = moved(check.o); if (c < 0) check = null; else check.o = O[c]; }
  if (building || view === "history") return;
  // Don't wipe what's being typed unless the exercises themselves changed.
  if (sameSteps && document.activeElement?.matches("#view input, #view textarea")) progress();
  else show(view);
}
function note(text) { saveNote = text; for (const el of $$(".sv")) el.textContent = text; }
document.addEventListener("visibilitychange", () => { if (document.hidden && saveTimer) save(); });

// ---------- drawing ----------
// Keep the screen on while training (Train, rest and pain check), where the
// phone sits on the floor between sets. The browser lets go of it when the page
// is hidden, so it's asked for again on coming back. Phones without it just sleep.
let wakeLock = null;
async function keepAwake() {
  const want = ["train", "rest", "check"].includes(view) && document.visibilityState === "visible";
  if (want && !wakeLock && navigator.wakeLock) {
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    } catch { wakeLock = null; }   // refused, e.g. in low-power mode
  } else if (!want && wakeLock) {
    wakeLock.release().catch(() => {}); wakeLock = null;
  }
}
document.addEventListener("visibilitychange", keepAwake);

function show(v) {
  view = v;
  keepAwake();
  if (v !== "rest") stopRest();
  const hasWorkout = !!w && !building && v !== "history";
  $("#hd").hidden = !hasWorkout;
  $("#nav").hidden = false;
  for (const b of $$("nav.bot button")) {
    b.setAttribute("aria-current", b.dataset.v === (v === "rest" || v === "check" ? "train" : v) ? "page" : "false");
    b.disabled = !w && b.dataset.v !== "history";
  }
  if (hasWorkout) {
    $("#eye").textContent = [weekday(w.workout_date), w.location].filter(Boolean).join(" · ");
    $("#phase").hidden = !w.phase; $("#phase").textContent = w.phase;
    $("#title").textContent = w.title;
    progress();
  }
  if (building) drawBuilder();
  else if (v === "history" || !w) drawHistory();
  else if (v === "train") drawTrain();
  else if (v === "rest") drawRest();
  else if (v === "check") drawCheck();
  else if (v === "review") drawReview();
  else drawOverview();
}

function progress() {
  if (!w) return;
  const p = $("#prog");
  p.innerHTML = O.map(o => `<i class="${isDone(o) ? "d" : isSkip(o) ? "k" : ""}"></i>`).join("");
  const d = O.filter(isDone).length, k = O.filter(isSkip).length;
  p.setAttribute("aria-label", `${O.length ? Math.round(100 * (d + k) / O.length) : 0}% through the workout, ${d} of ${O.length} sets done${k ? `, ${k} skipped` : ""}`);
}

// ---------- train ----------
function drawTrain() {
  if (!O.length) return show("overview");
  if (cur < 0 || cur >= O.length) cur = 0;
  const o = O[cur], { b, mv } = o, now = shown(o), swapped = swappedNow(o), cat = catalogue.bySlug[now.slug] ?? {}, s = setOf(o);
  const sib = alternates(b), logs = LOGGED.includes(b.kind);
  const right = b.rounds > 1 ? `${sib ? "Round" : "Set"} ${o.round} of ${b.rounds}`
    : b.movements.length > 1 ? `${o.mi + 1} of ${b.movements.length}` : "";
  const tabs = sib ? `<div class="tabs2" role="tablist">${b.movements.map((m, mi) => {
    const t = O.find(x => x.bi === o.bi && x.mi === mi && x.round === o.round);
    return `<button type="button" role="tab" data-step="${t.i}" aria-selected="${mi === o.mi}" class="${mi === o.mi ? "sel" : ""} ${isDone(t) ? "ok" : ""}">${LETTERS[mi]} · ${esc(shown(t).name)}</button>`;
  }).join("")}</div>` : "";
  // The coach's tempo, load and cue are for their exercise, not the swap.
  const chips = [mv.reps && repsText(mv.reps), !swapped && mv.tempo && `Tempo ${mv.tempo}`, mv.rpe && `RPE ${mv.rpe}`,
    !swapped && mv.load, !swapped && mv.target].filter(Boolean);
  const how = `${cat.form?.length ? `<ol>${cat.form.map(t => `<li>${esc(t)}</li>`).join("")}</ol>` : ""}
    ${cat.video_url ? `<a href="${esc(cat.video_url)}" target="_blank" rel="noopener">${ICON.play}Watch: ${esc(cat.video_title || "demo")}</a>`
      // No checked video yet: a YouTube search for it.
      : `<a href="https://www.youtube.com/results?search_query=${encodeURIComponent(`${now.name} exercise form`)}" target="_blank" rel="noopener">${ICON.play}Find a demo on YouTube</a>`}
    <a href="/#/movements/${encodeURIComponent(now.slug)}" target="_blank">More in the movement library</a>`;
  const why = [cat.description, cat.stimulus].filter(Boolean).map(t => `<p>${esc(t)}</p>`).join("") || "<p>Your coach picked this for today's session.</p>";
  const nx = O.find(p => p.i > o.i && !setOf(p));
  const after = restAfter(o) && !isDone(o) ? "Rest" : nx ? shown(nx).name : "Review";
  const nextBlock = O.find(p => p.bi > o.bi)?.b;
  const ph = phasesOf(mv), timer = ph.length ? `<button class="tmr" type="button" data-do="hold" id="tmb"></button>` : "";
  const last = swapped ? null : mv.last;
  let act;
  if (logs) {
    const sameEarlier = mv.sets.slice(0, o.round - 1).filter(x => isLogged(x) && !!x.swapped === swapped).at(-1);
    const planned = swapped ? 0 : Number((mv.load.match(/\d+(?:\.\d+)?/g) || []).at(-1));
    const lastMax = last && Math.max(...last.sets.map(x => x.weight_lb ?? 0));
    const loadGuess = sameEarlier?.weight_lb ?? (planned || lastMax || "");
    // A fixed "Body weight" box only when nothing says there's a weight: a body-weight
    // exercise whose load is blank or says body weight, with no weight logged yet.
    // "Goblet" or "One dumbbell" on a lunge leaves the box open for the dumbbell.
    const bodyweight = cat.load_type === "bodyweight" && !planned && !loadGuess && s?.weight_lb == null
      && (!mv.load.trim() || /body\s*weight|bodyweight|\bbw\b/i.test(mv.load));
    // A row of boxes: `now` is what's logged on that side, `before` the same side in the set before.
    const boxes = (k, now, before, label = "") => `${label ? `<div class="sidel">${label}</div>` : ""}<div class="ins">
        ${ph.length ? `<label>Seconds<input id="in-s${k}" inputmode="numeric" autocomplete="off" placeholder="${timedSeconds(ph)}" value="${esc(now?.seconds ?? "")}"></label>`
          : `<label>Reps<input id="in-r${k}" inputmode="numeric" autocomplete="off" placeholder="${esc((mv.reps.match(/\d+(?:\s*[–-]\s*\d+)?/) || [""])[0])}" value="${esc(now ? now.reps ?? "" : before?.reps ?? plannedReps(mv))}"></label>`}
        ${bodyweight ? `<label>Load<span class="bw">Body weight</span></label>`
          : `<label>Load (lb)<input id="in-l${k}" inputmode="decimal" autocomplete="off" placeholder="lb" value="${esc(now ? now.weight_lb ?? "" : before?.weight_lb ?? loadGuess)}"></label>`}
        <label>RPE<input id="in-e${k}" inputmode="decimal" autocomplete="off" placeholder="${esc(mv.rpe || "1–10")}" value="${esc(now?.rpe ?? "")}"></label>
      </div>`;
    act = `${last ? `<div class="last"><span>Last time · ${shortDate(last.workout_date)}</span><b>${esc(setsLine(last.sets))}</b></div>` : ""}
      ${timer}
      ${bySideLog(mv) ? boxes("", s, sameEarlier, "Left") + boxes("2", s && (s.right ?? null), sameEarlier && (sameEarlier.right ?? sameEarlier), "Right")
        : boxes("", s, sameEarlier)}
      <p class="err" id="problem" role="alert" hidden></p>
      <button class="big" type="button" data-do="log">${isDone(o) ? "Logged ✓ · update set" : `Log set → ${esc(after)}`}</button>
      <div class="foot" style="padding:0"><button class="lnk m" type="button" data-do="skip">${isSkip(o) ? "Unskip this set" : "Skip this set"}</button>
        ${isDone(o) ? `<button class="lnk m" type="button" data-do="undo">Undo log</button>` : ""}</div>`;
  } else {
    act = `${timer}
      <button class="big${isDone(o) ? " alt" : ""}" type="button" data-do="done">${isDone(o) ? "Done ✓ · go to next" : `Done → ${esc(after)}`}</button>
      ${isDone(o) ? "" : `<div class="foot" style="padding:0"><button class="lnk m" type="button" data-do="skip">${isSkip(o) ? "Unskip" : "Skip"}</button></div>`}`;
  }
  const lastRound = o.round >= b.rounds, nb = lastRound ? loggedNext(o) : null;
  const strip = LOGGED.includes(b.kind) && (lastRound ? !!nb && (sib || o.mi === b.movements.length - 1) : sib || b.rest_min_s != null)
    ? `<button class="strip" type="button" data-do="restpreview"><span><b>${b.rest_min_s != null ? esc(restText(b).replace("rest", "Rest")) : "Rest as needed"}</b> ${nb ? `before ${esc(nb.title || KIND[nb.kind])}` : `after this ${sib ? "round" : "set"}`} · timer opens when you log ${sib ? LETTERS[b.movements.length - 1] : "the set"}</span><span>Preview</span></button>` : "";
  view$().innerHTML = `<div class="card">
    <div class="lab"><span>${esc(KIND[b.kind])}${b.title && b.title !== KIND[b.kind] ? ` · ${esc(b.title)}` : ""}</span><span>${right}</span></div>${tabs}
    <div class="ex"><h2>${esc(now.name)}</h2>${chips.length ? `<div class="chips">${chips.map(c => `<span>${esc(c)}</span>`).join("")}</div>` : ""}
      ${muscleDiagram(now.slug)}
      ${mv.cue && !swapped ? `<div class="cue"><div class="h">${ICON.cue}COACH'S CUE</div><p>${esc(mv.cue)}</p></div>` : ""}
      ${mv.swap_slug ? swapped
        ? `<div class="swp on"><span>Switched to this for pain, instead of <b>${esc(mv.name)}</b>. Same reps; see <b>How to do it</b> for form.</span>${isLogged(s) ? "" : `<button class="lnk" type="button" data-do="swapoff">Go back</button>`}</div>`
        : `<div class="swp"><span>Hurts? Your coach's swap is <b>${esc(mv.swap_name)}</b>.</span>${isLogged(s) ? "" : `<button class="lnk" type="button" data-do="swapon">Switch</button>`}</div>` : ""}
      ${mv.notes ? `<p class="muted" style="font-size:14px">${esc(mv.notes)}</p>` : ""}
      <div class="pl"><button type="button" data-panel="why" aria-expanded="${panel === "why"}">Why this exercise</button>
        <button type="button" data-panel="how" aria-expanded="${panel === "how"}">How to do it</button></div>
      ${panel === "why" ? `<div class="panel">${why}</div>` : panel === "how" ? `<div class="panel">${how}</div>` : ""}</div>
    ${act}</div>
    ${strip}
    ${flagOpen ? `<div class="flag">
      <label class="fl" style="color:var(--aink)">Where does it hurt, and when?<textarea id="in-flag" maxlength="500" placeholder="e.g. right shoulder, front, at the bottom of the press"></textarea></label>
      <label class="fl" style="color:var(--aink)">How bad, from 0 to 10 (optional)<input class="txt" id="in-sev" inputmode="numeric" autocomplete="off"></label>
      <div class="row2"><button class="big" type="button" data-do="flagsave">Tell my coach</button><button class="big alt" type="button" data-do="flag">Cancel</button></div></div>` : ""}
    <div class="foot"><div>Up next · <b>${esc(nextBlock ? nextBlock.title || KIND[nextBlock.kind] : "Review")}</b></div>
      <div>Pain? <button class="lnk" type="button" data-do="flag">Flag it</button></div></div>
    <p class="sv note">${esc(saveNote)}</p>`;
  holdLabel();
}

function advance() {
  cur = nextOpen(cur + 1);
  panel = ""; flagOpen = false;
  if (cur < 0) { cur = O.length - 1; show("review"); } else show("train");
  scrollTo(0, 0);
}

// A number from an input, or null if it's empty; undefined if it's wrong.
function field(id, { min = 0, max, integer }) {
  const el = $(id);
  const v = el?.value.trim().replace(",", ".");
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n)) ? n : undefined;
}

function logSet() {
  const o = O[cur], was = isDone(o);
  const read = k => ({
    reps: field(`#in-r${k}`, { max: 10000, integer: true }),
    weight_lb: field(`#in-l${k}`, { max: 5000 }),
    seconds: field(`#in-s${k}`, { max: 86400, integer: true }),
    rpe: field(`#in-e${k}`, { min: 1, max: 10 }),
  });
  const left = read(""), right = $("#in-e2") ? read("2") : null;
  const set = { ...left, skipped: false, swapped: swappedNow(o), ...(right && { right }) };
  const wrong = [...new Set([left, right].filter(Boolean).flatMap(x => [x.reps === undefined && "reps as a whole number",
    x.seconds === undefined && "seconds as a whole number", x.weight_lb === undefined && "load in lb", x.rpe === undefined && "RPE from 1 to 10"]))].filter(Boolean);
  if (wrong.length) { const p = $("#problem"); p.hidden = false; p.textContent = `Enter ${wrong.join(", ")}.`; return; }
  o.mv.sets[o.round - 1] = set;
  if (hold?.i === o.i) stopHold();
  changed();
  const rests = !was && restAfter(o);
  // The first set of an exercise with a swap: ask whether it hurt.
  if (!was && o.mv.swap_slug && !set.swapped && o.mv.sets.filter(isLogged).length === 1) {
    check = { o, rest: rests };
    return show("check");
  }
  if (rests) return openRest(o);
  advance();
}

function markDone() {
  const o = O[cur];
  if (!isDone(o)) {
    o.mv.sets[o.round - 1] = { reps: null, weight_lb: null, seconds: hold?.i === o.i ? timedSeconds(hold.ph) : null, rpe: null, skipped: false, swapped: swappedNow(o) };
    changed();
  }
  stopHold();
  advance();
}

// ---------- pain check after the first set of an exercise with a swap ----------
function drawCheck() {
  if (!check) return show("train");
  const { o } = check, { mv } = o;
  view$().innerHTML = `<div class="card">
    <div class="lab"><span>Quick check · ${esc(mv.name)}</span><span>Set ${o.round} logged</span></div>
    <h2 class="q">Any pain in that set?</h2>
    <p class="muted">If it hurt, do <b>${esc(mv.swap_name)}</b> for the rest of today instead. Your coach set this swap and will see that you used it.</p>
    <button class="big" type="button" data-do="checkno">No pain · keep going</button>
    <button class="big alt" type="button" data-do="checkyes">It hurt · switch to ${esc(mv.swap_name)}</button></div>`;
}
function endCheck() {
  const c = check; check = null;
  if (!c) return show("train");
  if (c.rest) return openRest(c.o);
  cur = c.o.i; advance();
}
function switchSwap(o, on, hurt) {
  o.mv._swap = on;
  // Remembered on this phone until a set logged as the swap says so itself.
  if (!preview) try { localStorage.setItem(swapsKey(w), JSON.stringify(flat(w).map(m => [m.slug, m._swap ?? null]))); } catch { /* storage off */ }
  if (hurt) {
    w.pain_flags.push({ position: position(o), note: `Hurt during ${o.mv.name} (set ${o.round}), so switched to ${o.mv.swap_name}.`,
      severity: null, created_at: new Date().toISOString().slice(0, 19) + "Z" });
    changed();
  } else if (!preview) keep(w);
}

function restoreSwaps(x) {
  let kept = null;
  try { kept = JSON.parse(localStorage.getItem(swapsKey(x)) || "null"); } catch { /* storage off */ }
  if (!Array.isArray(kept)) return;
  const list = flat(x);
  if (kept.length !== list.length || kept.some(([slug], i) => slug !== list[i].slug)) return;
  kept.forEach(([, on], i) => { if (on != null) list[i]._swap = on; });
}

// ---------- rest timer ----------
let rest = null, restTick = 0;
function openRest(o, isPreview = false) {
  rest = { o, t0: Date.now(), add: 0, paused: false, pausedAt: 0, beeped1: false, beeped2: false, preview: isPreview };
  show("rest");
}
function stopRest() { clearInterval(restTick); }
const restElapsed = () => rest ? ((rest.paused ? rest.pausedAt : Date.now()) - rest.t0) / 1000 : 0;
function tickRest() {
  if (!rest || view !== "rest") return clearInterval(restTick);
  const { b } = rest.o, t = $("#rt"), c = $("#rc");
  if (!t) return;
  const el = restElapsed();
  if (b.rest_min_s != null) {
    const end = Math.max(0, b.rest_max_s + rest.add), left = end - el;
    t.textContent = left > 0 ? clock(left) : "Go";
    c.setAttribute("stroke-dashoffset", String(603 * (1 - Math.max(0, left) / (end || 1))));
    $(".ring svg").setAttribute("aria-label", left > 0 ? `${clock(left)} of rest left` : "Rest is over");
    if (!rest.preview) {
      if (el >= b.rest_min_s && !rest.beeped1) { rest.beeped1 = true; beep(660, 0.2); }
      if (left <= 0 && !rest.beeped2) { rest.beeped2 = true; beep(880, 0.5); }
    }
  } else {
    t.textContent = clock(Math.floor(el));
    c.setAttribute("stroke-dashoffset", "603");
  }
}
function drawRest() {
  if (!rest) return show("train");
  const { o } = rest, { b } = o, sib = alternates(b);
  const round = b.movements.map((m, mi) => [mi, m]).filter(([mi]) => sib || mi === o.mi);
  // After a block's last round, what's next is the next block's first exercise.
  const nb = o.round >= b.rounds ? loggedNext(o) : null;
  const first = nb ? nb.movements[0] : sib ? b.movements[0] : o.mv;
  const nextLoad = nb ? null : first.sets[o.round - 1]?.weight_lb;
  const nextName = esc(usingSwap(first) ? first.swap_name : first.name);
  view$().innerHTML = `<div class="card" style="padding:20px 16px;gap:16px">
    <div class="lab"><span>Rest${b.title ? ` · ${esc(b.title)}` : ""}</span><span>${rest.preview ? "Preview" : `${sib ? "Round" : "Set"} ${o.round} of ${b.rounds} done`}</span></div>
    <div class="ring"><svg width="220" height="220" viewBox="0 0 220 220" role="img" aria-label="Rest timer">
      <circle cx="110" cy="110" r="96" fill="none" stroke="var(--chip)" stroke-width="14"/>
      <circle id="rc" cx="110" cy="110" r="96" fill="none" stroke="var(--amb)" stroke-width="14" stroke-linecap="round" stroke-dasharray="603" stroke-dashoffset="0" transform="rotate(-90 110 110)"/></svg>
      <div><span id="rt">${b.rest_min_s != null ? clock(b.rest_max_s) : "0:00"}</span><small>${b.rest_min_s != null ? `Target ${esc(restText(b).replace("rest ", ""))}` : "Rest as needed"}</small></div></div>
    <div class="r3"><button type="button" data-do="restless" ${b.rest_min_s != null ? "" : "disabled"}>−15s</button>
      <button type="button" data-do="restpause">${rest.paused ? "Resume" : "Pause"}</button>
      <button type="button" data-do="restmore" ${b.rest_min_s != null ? "" : "disabled"}>+15s</button></div>
    <div class="box"><div class="h">THIS ${sib ? "ROUND" : "SET"}</div>
      ${round.map(([mi, m]) => `<div><span>${sib ? `${LETTERS[mi]} · ` : ""}${esc(m.sets[o.round - 1]?.swapped ? m.swap_name : m.name)}</span><b>${esc(setText(m.sets[o.round - 1]))}</b></div>`).join("")}</div>
    <div class="foot" style="padding:0"><div>Next · <b>${nb ? `${esc(nb.title || KIND[nb.kind])} · ${nextName}` : `${sib ? "Round" : "Set"} ${o.round + 1} · ${nextName}${nextLoad ? ` ${nextLoad} lb` : ""}`}</b></div></div>
    <button class="big" type="button" data-do="restskip">${rest.preview ? "Back to set" : nb ? `Skip rest · start ${nextName}` : `Skip rest · start ${sib ? "round" : "set"} ${o.round + 1}`}</button></div>
    <p class="note">${b.rest_min_s != null ? `Beeps at ${b.rest_min_s}s${b.rest_max_s !== b.rest_min_s ? ` and ${b.rest_max_s}s` : ""} while this page is open.` : "Counts up so you can see how long you've rested."}</p>`;
  clearInterval(restTick); restTick = setInterval(tickRest, 250);
  tickRest();
}
function closeRest() {
  clearInterval(restTick);
  const r = rest; rest = null;
  if (r && !r.preview) { const n = nextOpen(r.o.i + 1); cur = n < 0 ? r.o.i : n; }
  show("train");
}

// ---------- sound ----------
let audio = null;
function unlockAudio() {
  try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); if (audio.state === "suspended") audio.resume(); } catch { /* no audio */ }
}
function beep(freq = 880, secs = 0.15) {
  try {
    if (audio) {
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = freq; o.connect(g); g.connect(audio.destination);
      g.gain.setValueAtTime(0.25, audio.currentTime); g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + secs);
      o.start(); o.stop(audio.currentTime + secs);
    }
  } catch { /* no audio */ }
  try { navigator.vibrate?.(Math.round(secs * 1000)); } catch { /* no vibration */ }
}

// ---------- timer for timed work: holds, each side, intervals ----------
// hold: {i: the step, ph: its phases, k: the phase now, left: seconds left in
// it, tick, end, beeped: the last countdown second beeped}
let hold = null;
function holdLabel() {
  const b = $("#tmb");
  if (!b) return;
  const o = O[cur], ph = phasesOf(o.mv);
  if (hold?.i === o.i) {
    const x = hold.ph[hold.k];
    b.classList.add("on");
    b.innerHTML = `<b>${esc(cap1(x.label) || "Timer")}${x.of ? ` · round ${x.round} of ${x.of}` : ""} · ${clock(hold.left)}</b>
      <span>${hold.tick ? "Tap to pause" : "Paused · tap to resume"}</span>`;
  } else {
    b.classList.remove("on");
    b.innerHTML = `<b>Start ${clock(ph.reduce((n, x) => n + x.secs, 0))} timer</b>${ph.length > 1 ? `<span>${esc(timerPlan(ph))}</span>` : ""}`;
  }
}
function stopHold() { if (hold) clearInterval(hold.tick); hold = null; holdLabel(); }
function runHold() {
  hold.end = Date.now() + hold.left * 1000;
  hold.tick = setInterval(() => {
    hold.left = (hold.end - Date.now()) / 1000;
    while (hold.left <= 0 && hold.k < hold.ph.length - 1) {   // on to the next phase
      hold.k++; hold.end += hold.ph[hold.k].secs * 1000; hold.left = (hold.end - Date.now()) / 1000; hold.beeped = 0;
      beep(880, 0.35);
    }
    if (hold.left > 0) {
      const s = Math.ceil(hold.left);
      if (hold.ph.length > 1 && s <= 3 && s !== hold.beeped) { hold.beeped = s; beep(520, 0.08); }
      return holdLabel();
    }
    const o = O[hold.i], secs = timedSeconds(hold.ph);
    beep(880, 0.6); clearInterval(hold.tick); hold = null;
    if (LOGGED.includes(o.b.kind)) {
      for (const id of ["#in-s", "#in-s2"]) {
        const el = view === "train" && cur === o.i ? $(id) : null;
        if (el && !el.value) el.value = secs;
      }
      return holdLabel();
    }
    if (!isDone(o)) { o.mv.sets[o.round - 1] = { reps: null, weight_lb: null, seconds: secs, rpe: null, skipped: false, swapped: swappedNow(o) }; changed(); }
    if (view === "train" && cur === o.i) drawTrain();
  }, 250);
  holdLabel();
}
function toggleHold() {
  const o = O[cur];
  if (hold?.i === o.i) {
    if (hold.tick) { clearInterval(hold.tick); hold.tick = 0; holdLabel(); } else runHold();
    return;
  }
  stopHold();
  const ph = phasesOf(o.mv);
  hold = { i: o.i, ph, k: 0, left: ph[0].secs, tick: 0, beeped: 0 };
  runHold();
}

// ---------- overview ----------
function drawOverview() {
  const nxt = nextOpen(0), started = O.some(o => setOf(o));
  const done = w.status === "done";
  view$().innerHTML = `<div class="card">
    <div class="lab"><span>${done ? `Done · ${shortDate(w.workout_date)}` : "Session goals"}</span><span>${w.is_favorite ? "★ Favorite" : ""}</span></div>
    ${w.goal ? `<p class="goal">${esc(w.goal)}</p>` : ""}${w.notes && !done ? `<p class="goal muted">${esc(w.notes)}</p>` : ""}
    ${done ? `<div class="row2"><button class="big" type="button" data-do="again">Do it again</button><button class="big alt" type="button" data-do="review">See how it went</button></div>`
      : `<button class="big" type="button" data-start="${nxt < 0 ? 0 : nxt}">${started ? (nxt < 0 ? "Review workout" : "Continue workout") : "Start workout"}</button>`}
    <p class="sv">${esc(saveNote)}</p></div>
    ${w.blocks.map((b, bi) => {
      const all = O.filter(o => o.bi === bi), d = all.filter(isDone).length;
      return `<div class="card"><div class="lab"><span>${esc(b.title || KIND[b.kind])}</span><span>${d} of ${all.length}</span></div>
        <div class="note" style="padding:0">${esc(blockMeta(b))}</div>
        ${b.movements.map((mv, mi) => {
          const mine = all.filter(o => o.mi === mi), dn = mine.filter(isDone).length, first = mine.find(o => !setOf(o)) ?? mine[0];
          const detail = [b.rounds > 1 && mv.reps ? `${b.rounds} × ${mv.reps}` : mv.reps, mv.tempo && `tempo ${mv.tempo}`, mv.load].filter(Boolean).join(" · ");
          return `<button type="button" class="it${dn === mine.length ? " ok" : ""}${O[cur]?.bi === bi && O[cur]?.mi === mi ? " cur" : ""}" data-start="${first.i}">
            <span class="tag">${alternates(b) ? LETTERS[mi] : mi + 1}</span><span class="t"><b>${esc(usingSwap(mv) ? mv.swap_name : mv.name)}</b><span>${esc(usingSwap(mv) ? `Swapped for ${mv.name}${mv.reps ? ` · ${b.rounds > 1 ? `${b.rounds} × ` : ""}${mv.reps}` : ""}` : detail)}</span></span>
            <span class="n">${dn}/${mine.length} ›</span></button>`;
        }).join("")}</div>`;
    }).join("")}
    ${preview ? "" : `<div class="foot"><button class="lnk m" type="button" data-do="favorite">${w.is_favorite ? "★ Unfavorite" : "☆ Favorite"}</button>
      <button class="lnk danger" type="button" data-do="delete">Delete workout</button></div>`}`;
}

// ---------- review ----------
function drawReview() {
  const flags = w.pain_flags;
  const names = w.blocks.flatMap(b => b.movements.map(m => m.name));
  view$().innerHTML = `${w.blocks.map((b, bi) => `<div class="card">
      <div class="lab"><span>${esc(b.title || KIND[b.kind])}</span><span>${O.filter(o => o.bi === bi && isDone(o)).length} of ${O.filter(o => o.bi === bi).length}</span></div>
      ${b.movements.map(mv => {
        const shown = Array.from({ length: Math.max(b.rounds, mv.sets.length) }, (_, r) => mv.sets[r]);
        const skipped = shown.some(s => s?.skipped);
        const text = LOGGED.includes(b.kind) ? shown.map(shortSet).join(", ")
          : shown.every(s => s && !s.skipped) ? "Done" : shown.some(s => s && !s.skipped) ? "Part done" : skipped ? "Skipped" : "Not done";
        const name = mv.sets.some(x => x?.swapped) ? `${mv.name} → ${mv.swap_name} (⇄)` : mv.name;
        return `<div class="sum${skipped ? " k" : ""}"><span>${esc(name)}</span><span>${esc(text)}</span></div>`;
      }).join("")}</div>`).join("")}
    ${flags.length ? `<div class="card"><div class="lab"><span>Pain flags</span></div>${flags.map((f, i) => `<div class="sum k"><span>${esc(f.position ? names[f.position - 1] : "General")}${f.severity != null ? ` · ${f.severity}/10` : ""}</span>
      <span>${esc(f.note)} ${preview || w.status === "done" ? "" : `<button class="lnk m" type="button" data-unflag="${i}" aria-label="Remove this flag">Remove</button>`}</span></div>`).join("")}</div>` : ""}
    <div class="card"><div class="lab"><span>How did it go?</span></div>
      <div class="fl" id="rpe-l">Whole-session effort (RPE)<div class="rpe" role="radiogroup" aria-labelledby="rpe-l">
        ${Array.from({ length: 10 }, (_, i) => i + 1).map(n => `<label><input type="radio" name="rpe" value="${n}"${w.session_rpe === n ? " checked" : ""}><span>${n}</span></label>`).join("")}</div></div>
      <label class="fl">Notes for your coach<textarea id="rv-notes" maxlength="2000" placeholder="Weights that felt light or heavy, swaps you made, energy today…">${esc(w.notes)}</textarea></label>
      <p class="note" style="padding:0">Something hurt? Use <b>Pain? Flag it</b> on the exercise in Train, so your coach sees where.</p>
      <button class="big" type="button" data-do="finish">${w.status === "done" ? "Update and send" : "Finish workout"}</button>
      <p class="sv">${esc(saveNote)}</p></div>`;
}

// ---------- history ----------
function drawHistory() {
  const planned = summaries.filter(s => s.status === "planned").sort((a, b) => a.workout_date.localeCompare(b.workout_date));
  const done = summaries.filter(s => s.status === "done");
  const row = s => `<button type="button" class="wk" data-open="${s.id}"><b>${esc(s.title)}${s.is_favorite ? " ★" : ""}</b>
    <span><em class="dt">${weekday(s.workout_date)}, ${shortDate(s.workout_date)}</em> · ${esc(s.movement_names.slice(0, 4).join(", "))}${s.movement_names.length > 4 ? "…" : ""}</span></button>`;
  view$().innerHTML = `${!w ? `<div class="card"><div class="lab"><span>Hi ${esc(me.name)}</span></div><p class="empty">Nothing planned right now. Your coach's next session shows up here, or log one of your own.</p></div>` : ""}
    <div class="card"><div class="lab"><span>Up next</span></div>${planned.map(row).join("") || `<p class="empty">Nothing planned.</p>`}</div>
    <div class="card"><div class="lab"><span>Done</span><span>${done.length}</span></div>${done.map(row).join("") || `<p class="empty">No workouts logged yet.</p>`}</div>
    ${preview ? "" : `<button class="big alt" type="button" data-do="build">Log a workout of your own</button>
    <div class="foot"><span>Signed in as ${esc(me.name)}</span><span><a href="/">Movements</a> · <button class="lnk" type="button" data-do="signout">Sign out</button></span></div>`}`;
}

// ---------- your own workout ----------
function drawBuilder() {
  $("#hd").hidden = true;
  view$().innerHTML = `<div class="card"><div class="lab"><span>Your own workout</span></div>
    <label class="fl">Name<input class="txt" id="b-title" maxlength="100" value="${esc(building.title)}" placeholder="Upper body"></label>
    ${building.movements.map((m, i) => `<div class="sum"><span>${esc(catalogue.bySlug[m].name)}</span><span><button class="lnk m" type="button" data-unpick="${i}">Remove</button></span></div>`).join("")}
    <label class="fl">Add an exercise<input class="txt" id="b-find" type="search" autocomplete="off" placeholder="Search by name or nickname"></label>
    <div class="found" id="b-found"></div>
    <p class="err" id="problem" role="alert"></p>
    <div class="row2"><button class="big" type="button" data-do="buildgo" ${building.movements.length ? "" : "disabled"}>Start</button>
      <button class="big alt" type="button" data-do="buildcancel">Cancel</button></div></div>`;
}

// ---------- events ----------
const actions = {
  log: logSet,
  done: markDone,
  skip() {
    const o = O[cur];
    if (isSkip(o)) delete o.mv.sets[o.round - 1];
    else o.mv.sets[o.round - 1] = { skipped: true };
    trimSets(o.mv);
    changed();
    isSkip(o) ? advance() : drawTrain();
  },
  undo() { const o = O[cur]; delete o.mv.sets[o.round - 1]; trimSets(o.mv); changed(); drawTrain(); },
  hold: toggleHold,
  checkno: endCheck,
  checkyes() { switchSwap(check.o, true, true); toast("Switched. Your coach will see it."); endCheck(); },
  swapon() { const o = O[cur]; switchSwap(o, true, !w.pain_flags.some(f => f.position === position(o))); drawTrain(); },
  swapoff() { switchSwap(O[cur], false, false); drawTrain(); },
  restpreview() { openRest(O[cur], true); },
  restskip: closeRest,
  restpause(el) {
    if (rest.paused) { rest.t0 += Date.now() - rest.pausedAt; rest.paused = false; } else { rest.paused = true; rest.pausedAt = Date.now(); }
    el.textContent = rest.paused ? "Resume" : "Pause"; tickRest();
  },
  restmore() { rest.add += 15; rest.beeped2 = false; tickRest(); },
  restless() { rest.add -= 15; tickRest(); },
  flag() { flagOpen = !flagOpen; drawTrain(); if (flagOpen) $("#in-flag").focus(); },
  flagsave() {
    const noteText = $("#in-flag").value.trim();
    const sev = field("#in-sev", { max: 10, integer: true });
    if (!noteText) return $("#in-flag").focus();
    w.pain_flags.push({ position: position(O[cur]), note: noteText, severity: sev ?? null, created_at: new Date().toISOString().slice(0, 19) + "Z" });
    flagOpen = false; changed(); drawTrain(); toast("Flag added. Your coach will see it.");
  },
  async finish() {
    w.status = "done";
    if (!w.workout_date || w.workout_date > today()) w.workout_date = today();
    changed(); await save();
    toast(preview ? "Preview: not saved" : "Workout finished. Nice work!");
    show("overview"); scrollTo(0, 0);
  },
  review() { show("review"); },
  async again() {
    const copy = payload(w, { status: "planned", workout_date: today(), repeated_from_id: w.id, session_rpe: null, notes: "", pain_flags: [], is_favorite: false });
    for (const b of copy.blocks) for (const m of b.movements) m.sets = [];
    const made = await api("POST", `/users/${person.id}/workouts`, copy);
    summaries = await api("GET", `/users/${person.id}/workouts`);
    await open(made.id);
  },
  async favorite() {
    w.is_favorite = (await api("PATCH", `/users/${person.id}/workouts/${w.id}`, { is_favorite: !w.is_favorite })).is_favorite;
    const listed = summaries.find(s => s.id === w.id); if (listed) listed.is_favorite = w.is_favorite;
    drawOverview();
  },
  async delete() {
    if (!confirm(`Delete "${w.title}"? This can't be undone.`)) return;
    clearTimeout(saveTimer);
    await api("DELETE", `/users/${person.id}/workouts/${w.id}`);
    try { localStorage.removeItem(pendingKey(w)); } catch { /* storage off */ }
    summaries = summaries.filter(s => s.id !== w.id); w = null;
    const next = upNext();
    next ? await open(next.id) : show("history");
    toast("Workout deleted");
  },
  build() { building = { title: "", movements: [] }; show(view); $("#b-title").focus(); },
  buildcancel() { building = null; show(w ? "overview" : "history"); },
  async buildgo() {
    const made = await api("POST", `/users/${person.id}/workouts`, {
      title: building.title.trim() || "My workout", status: "planned", workout_date: today(),
      blocks: building.movements.map(slug => ({ kind: "straight", rounds: 3, movements: [{ slug }] })),
    });
    summaries = await api("GET", `/users/${person.id}/workouts`);
    await open(made.id, "train");
  },
  async signout() { await save(); await api("DELETE", "/session"); location.reload(); },
};
// Logged sets stay in order; drop empty slots at the end.
function trimSets(mv) { while (mv.sets.length && !mv.sets.at(-1)) mv.sets.pop(); }

document.addEventListener("click", async e => {
  const el = e.target.closest("button");
  if (!el) return;
  unlockAudio();
  const d = el.dataset;
  try {
    if (d.v) {
      if (d.v === "train" && check) return show("check");
      if (d.v === "train" && rest) return show("rest");
      building = null; show(d.v); return scrollTo(0, 0);
    }
    if (d.start != null) { cur = +d.start; panel = ""; flagOpen = false; show("train"); return scrollTo(0, 0); }
    if (d.step != null) { cur = +d.step; panel = ""; return drawTrain(); }
    if (d.panel) { panel = panel === d.panel ? "" : d.panel; return drawTrain(); }
    if (d.open) { await save(); return open(d.open); }
    if (d.unflag != null) { w.pain_flags.splice(+d.unflag, 1); changed(); return drawReview(); }
    if (d.pick) { building.movements.push(d.pick); drawBuilder(); return $("#b-find").focus(); }
    if (d.unpick != null) { building.movements.splice(+d.unpick, 1); return drawBuilder(); }
    if (d.do) await actions[d.do](el);
  } catch (err) { err.status === 401 ? signedOut(err.message) : toast(err.message); }
});

document.addEventListener("input", e => {
  const el = e.target;
  if (el.name === "rpe") { w.session_rpe = Number(el.value); changed(); }
  else if (el.id === "rv-notes") { w.notes = el.value; changed(); }
  else if (el.id === "b-title") building.title = el.value;
  else if (el.id === "b-find") {
    const hits = el.value.trim() ? searchMovements(el.value) : [];
    $("#b-found").innerHTML = hits.map(m => `<button type="button" data-pick="${esc(m.slug)}">${esc(m.name)}<span>${esc([m.pattern, ...m.equipment].join(" · "))}</span></button>`).join("")
      || (el.value.trim() ? `<p class="empty">No exercise by that name.</p>` : "");
  }
});

document.addEventListener("keydown", e => {
  if (e.key !== "Enter" || e.target.tagName !== "INPUT") return;
  if (e.target.id === "b-find") { e.preventDefault(); $("#b-found button")?.click(); }
  else if (/^in-[rlse]$/.test(e.target.id)) { e.preventDefault(); logSet(); }
});

window.addEventListener("beforeunload", e => { if (saveTimer || saving) { save(); e.preventDefault(); } });
start();
