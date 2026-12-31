// Gary backend v1 — Hevy OAuth bridge + agent tool surface on gary.fit
// Routes: /connect, /oauth/callback, /hevy-webhook, /health, /api/*.
// Everything else falls through to the static site assets.
//
// Storage: Cloudflare KV bound as GARY_KV (tokens, agent keys, apply log,
// last webhook event). If the binding is absent the worker still serves the
// site and the OAuth round trip, but persistence and /api calls report that
// storage is not wired yet instead of pretending.
//
// The progression engine below is a faithful port of engine.py (Next-Load +
// Comeback Ramp). Deterministic, no AI: Gary does the maths, the user's own
// agent does the talking.

const REDIRECT_URI = "https://gary.fit/oauth/callback";
const AUTHORIZE_URL = "https://hevy.com/oauth/authorize";
const TOKEN_URL = "https://hevy.com/api/token";
const API_BASE = "https://api.hevyapp.com/v1";
const VERSION = "1.0.0";

// ---------- small helpers ----------

function page(title, body, status = 200) {
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title} — Gary</title>
<style>body{background:#22252b;color:#fff8ea;font-family:system-ui,sans-serif;
display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
main{max-width:560px;padding:32px;text-align:center}
h1{font-size:26px;line-height:1.35}p{color:#ddd6c6;line-height:1.55}
a{color:#ff7a1a}code{display:block;background:#2b2f36;border:1px solid #3a3f47;
border-radius:10px;padding:14px;margin:18px 0;font-size:14px;word-break:break-all;color:#ffb37a}
</style></head><body><main>${body}</main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } }
  );
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function kv(env) {
  return env.GARY_KV || null;
}

async function kvGetJSON(store, key) {
  const raw = await store.get(key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Python-style %g formatting for the loads and reps Gary reports.
function fmt(n) {
  if (n === null || n === undefined) return "0";
  const v = Math.round(Number(n) * 100) / 100;
  return String(v);
}

function dateOnly(iso) {
  return (iso || "").slice(0, 10);
}

function daysBetween(a, b) {
  // a, b are YYYY-MM-DD strings
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

// ---------- Hevy API client (per-user OAuth tokens, refresh on 401) ----------

async function saveTokens(env, userId, tokenResponse) {
  const store = kv(env);
  if (!store) return;
  await store.put(`tokens:${userId}`, JSON.stringify(tokenResponse));
}

async function loadTokens(env, userId) {
  const store = kv(env);
  if (!store) return null;
  return kvGetJSON(store, `tokens:${userId}`);
}

async function refreshTokens(env, userId, current) {
  if (!current || !current.refresh_token) return null;
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: current.refresh_token,
    client_id: env.HEVY_CLIENT_ID,
    client_secret: env.HEVY_CLIENT_SECRET,
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  if (!res.ok) return null;
  const fresh = await res.json().catch(() => null);
  if (!fresh || !fresh.access_token) return null;
  // Hevy may omit a new refresh token; keep the old one in that case.
  if (!fresh.refresh_token) fresh.refresh_token = current.refresh_token;
  await saveTokens(env, userId, fresh);
  return fresh;
}

// One Hevy API call for a user. On 401, refresh once and retry once.
async function hevyFetch(env, userId, path, opts = {}) {
  let tokens = await loadTokens(env, userId);
  if (!tokens || !tokens.access_token) {
    return { ok: false, status: 0, error: "no_tokens", data: null };
  }
  const doCall = (tok) => fetch(`${API_BASE}${path}`, {
    ...opts,
    headers: {
      ...(opts.headers || {}),
      Authorization: `Bearer ${tok}`,
      ...(opts.body ? { "content-type": "application/json" } : {}),
    },
  });
  let res = await doCall(tokens.access_token);
  if (res.status === 401) {
    const fresh = await refreshTokens(env, userId, tokens);
    if (fresh) {
      tokens = fresh;
      res = await doCall(tokens.access_token);
    }
  }
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data, error: res.ok ? null : `hevy_${res.status}` };
}

// Fetch every page of a paginated Hevy list endpoint (pageSize max 10).
async function hevyList(env, userId, path, itemKey, maxItems) {
  const out = [];
  let pageNum = 1;
  while (out.length < maxItems) {
    const sep = path.includes("?") ? "&" : "?";
    const r = await hevyFetch(env, userId, `${path}${sep}page=${pageNum}&pageSize=10`);
    if (!r.ok) return { ok: false, status: r.status, items: out };
    const items = (r.data && r.data[itemKey]) || [];
    out.push(...items);
    const pageCount = (r.data && r.data.page_count) || 1;
    if (pageNum >= pageCount || items.length === 0) break;
    pageNum += 1;
  }
  return { ok: true, status: 200, items: out.slice(0, maxItems) };
}

async function fetchProfile(env, accessToken) {
  const res = await fetch(`${API_BASE}/user/info`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

function pickUserId(profile, tokenResponse) {
  if (profile) {
    const id = profile.id || profile.user_id || profile.userId;
    if (id) return String(id);
  }
  if (tokenResponse) {
    const t = tokenResponse;
    const id = t.user_id || t.userId || t.athlete_id || (t.user && t.user.id) || t.id;
    if (id) return String(id);
  }
  return null;
}

// ---------- Progression engine (port of engine.py) ----------

// Prescription from a routine exercise: structured rep_range on the sets
// wins when present; otherwise parse the notes ("Set 1: 0 RIR", "6-8 Rep
// Range"). RIR targets only ever come from notes.
function parsePrescription(routineExercise) {
  let repLow = null, repHigh = null;
  for (const s of routineExercise.sets || []) {
    if (s.rep_range && Number.isFinite(s.rep_range.start) && Number.isFinite(s.rep_range.end)) {
      repLow = s.rep_range.start;
      repHigh = s.rep_range.end;
      break;
    }
  }
  const notes = routineExercise.notes || "";
  const rirs = [...notes.matchAll(/Set \d+:\s*([\d.]+) RIR/g)].map((m) => parseFloat(m[1]));
  if (repLow === null) {
    const m = notes.match(/(\d+)\s*[-\u2013\u2014]\s*(\d+)\s*reps?\b/i);
    if (m) { repLow = parseInt(m[1], 10); repHigh = parseInt(m[2], 10); }
  }
  if (repLow === null) return null;
  return { rir_per_set: rirs, rep_low: repLow, rep_high: repHigh };
}

// title -> [{date, workout, sets}] ascending, sets filtered to ones with reps.
function exerciseHistory(workouts) {
  const hist = new Map();
  for (const w of workouts) {
    for (const ex of w.exercises || []) {
      const sets = (ex.sets || []).filter((s) => s.reps && s.type !== "warmup");
      if (!sets.length) continue;
      if (!hist.has(ex.title)) hist.set(ex.title, []);
      hist.get(ex.title).push({ date: dateOnly(w.start_time), workout: w.title, sets });
    }
  }
  return hist;
}

function topSet(sets) {
  let best = null;
  for (const s of sets) {
    const w = s.weight_kg || 0;
    if (!best || w > (best.weight_kg || 0) || (w === (best.weight_kg || 0) && s.reps > best.reps)) best = s;
  }
  return best;
}

function setSummary(sets) {
  return (sets || []).map((s) => ({
    weight_kg: s.weight_kg ?? null,
    reps: s.reps ?? null,
    rpe: s.rpe ?? null,
  }));
}

// All gaps of >= 14 days between consecutive workout dates, ascending.
function findGaps(workouts) {
  const dates = workouts.map((w) => dateOnly(w.start_time));
  const gaps = [];
  for (let i = 1; i < dates.length; i++) {
    const gap = daysBetween(dates[i - 1], dates[i]);
    if (gap >= 14) gaps.push({ break_start: dates[i - 1], break_end: dates[i], gap_days: gap });
  }
  return gaps;
}

const RAMP_PCTS = [70, 80, 90, 100];

// Did this session crush its ramp stage? True only when every prescribed
// set hit the top of the rep range at the stage's prescribed load AND the
// logged effort says there were still reps in the tank: every set's RPE at
// least 2 points of RIR inside the prescribed target (or RPE <= 8 when no
// per-set target exists). No RPE logged means no proof, so no fast-track.
function crushedStage(session, prescription, stageLoad) {
  if (!prescription || !session) return false;
  const targetRirs = prescription.rir_per_set || [];
  const sets = targetRirs.length ? session.sets.slice(0, targetRirs.length) : session.sets;
  if (!sets.length) return false;
  const ts = topSet(session.sets);
  if (!ts || Math.abs((ts.weight_kg || 0) - stageLoad) > 2.5) return false;
  return sets.every((s, i) => {
    if (s.reps < prescription.rep_high) return false;
    if (s.rpe === null || s.rpe === undefined) return false;
    const target = i < targetRirs.length ? 10 - targetRirs[i] : 8;
    return s.rpe <= target - 2;
  });
}

function rampLoad(preBreak, pct) {
  return pct >= 100 ? preBreak : Math.round(((preBreak * pct) / 100) / 2.5) * 2.5;
}

// Comeback Ramp state for one exercise, or null when no ramp is active.
// Stage counts sessions of this exercise since the most recent break ended:
// next session is at 70 / 80 / 90 / test 100 percent of the pre-break best
// load (best top set in the 60 days before the break). Fast-track: crushing
// a stage (top of range at the prescribed load, 2+ reps in the tank on
// every set) skips the next stage, e.g. 70 -> 90 or 80 -> 100 test. The
// ramp never goes above 100 percent and stage 4 is always the test.
function rampFor(title, hist, gaps, lastWorkoutDate, prescription) {
  const sessions = hist.get(title) || [];
  if (!sessions.length) return null;
  // Still away: no return session yet, so no completed gap exists. Stage 1
  // is exactly the session they are about to do.
  if (lastWorkoutDate && daysBetween(lastWorkoutDate, todayStr()) >= 14) {
    const before = sessions.filter((s) => { const d = daysBetween(s.date, lastWorkoutDate); return d >= 0 && d <= 60; });
    let pre = 0;
    for (const s of before) { const ts = topSet(s.sets); if (ts) pre = Math.max(pre, ts.weight_kg || 0); }
    if (pre) return { stage: 1, pct: 70, pre_break_load_kg: pre,
      prescribed_load_kg: Math.round(((pre * 70) / 100) / 2.5) * 2.5,
      sessions_back: 0, gap_days: daysBetween(lastWorkoutDate, todayStr()),
      break_start: lastWorkoutDate, break_end: null };
  }
  if (!gaps.length) return null;
  const gap = gaps[gaps.length - 1];
  if (daysBetween(gap.break_end, todayStr()) > 42) return null;
  const before = sessions.filter((s) => {
    const d = daysBetween(s.date, gap.break_start);
    return d >= 0 && d <= 60;
  });
  if (!before.length) return null;
  let preBreak = 0;
  for (const s of before) {
    const ts = topSet(s.sets);
    if (ts) preBreak = Math.max(preBreak, ts.weight_kg || 0);
  }
  if (!preBreak) return null;
  const back = sessions.filter((s) => s.date >= gap.break_end);
  // Walk the completed comeback sessions in order, advancing one stage per
  // session, two when a stage was crushed. idx is the NEXT session's stage.
  let idx = 0;
  let fastTracked = false;
  for (const s of back) {
    if (idx >= RAMP_PCTS.length) break;
    const stageLoad = rampLoad(preBreak, RAMP_PCTS[idx]);
    if (idx < RAMP_PCTS.length - 2 && crushedStage(s, prescription, stageLoad)) {
      idx += 2;
      fastTracked = true;
    } else {
      idx += 1;
      fastTracked = false;
    }
  }
  if (idx >= RAMP_PCTS.length) return null;
  const stage = idx + 1;
  const pct = RAMP_PCTS[idx];
  return {
    stage, pct, pre_break_load_kg: preBreak, prescribed_load_kg: rampLoad(preBreak, pct),
    sessions_back: back.length, gap_days: gap.gap_days,
    break_start: gap.break_start, break_end: gap.break_end,
    fast_tracked: fastTracked,
  };
}

function nextLoadFor(title, hist, prescription) {
  const sessions = hist.get(title) || [];
  if (!sessions.length || !prescription) return null;
  const last = sessions[sessions.length - 1];
  const prev = sessions.length > 1 ? sessions[sessions.length - 2] : null;
  const low = prescription.rep_low, high = prescription.rep_high;
  const targetRirs = prescription.rir_per_set || [];
  const sets = targetRirs.length ? last.sets.slice(0, targetRirs.length) : last.sets;

  let effortOk = true, hasRpe = false;
  sets.forEach((s, i) => {
    if (s.rpe !== null && s.rpe !== undefined && i < targetRirs.length) {
      hasRpe = true;
      if (s.rpe < 10 - targetRirs[i] - 1) effortOk = false; // finished well short of target effort
    }
  });

  const allTop = sets.every((s) => s.reps >= high);
  const anyBelow = sets.some((s) => s.reps < low);
  const ts = topSet(last.sets);
  const pts = prev ? topSet(prev.sets) : null;
  const repProgress = Boolean(pts && ts && (ts.weight_kg || 0) === (pts.weight_kg || 0) && ts.reps > pts.reps);
  const load = (ts && ts.weight_kg) || 0;

  let verdict, next, reason, prescribedLoad = null, prescribedReps = null;
  if (allTop && effortOk && load === 0) {
    verdict = "ADD_REPS";
    prescribedLoad = 0;
    prescribedReps = `${high + 1}`;
    next = `bodyweight x ${high + 1}+ (add load manually if you want it heavier)`;
    reason = `All sets hit top of range (${high}) on ${last.date} at bodyweight; Gary adds reps, not phantom kilos`;
  } else if (allTop && effortOk) {
    const inc = load < 100 ? 2.5 : 5.0;
    verdict = "ADD_LOAD";
    prescribedLoad = load + inc;
    prescribedReps = `${low}-${low + 1}`;
    next = `${fmt(prescribedLoad)}kg x ${prescribedReps}`;
    reason = `All sets hit top of range (${high}) on ${last.date}` + (hasRpe ? " at/above target effort" : " (no RPE logged, reps only)");
  } else if (anyBelow) {
    verdict = "HOLD";
    prescribedLoad = load;
    prescribedReps = `${low}-${high}`;
    next = `${fmt(load)}kg x ${prescribedReps}`;
    reason = `At least one set below ${low} reps on ${last.date}; earn the range before loading`;
  } else {
    verdict = "ADD_REPS";
    prescribedLoad = load;
    prescribedReps = `${high}`;
    next = `${fmt(load)}kg, target all sets at ${high} reps`;
    reason = `In range on ${last.date} but not every set at top (${high}) yet`;
    if (repProgress) reason += `. Progress anyway: top set ${pts.reps} -> ${ts.reps} reps at ${fmt(load)}kg vs ${prev.date}`;
  }

  return {
    exercise: title,
    verdict,
    current_load_kg: load,
    prescribed_load_kg: prescribedLoad,
    prescribed_reps: prescribedReps,
    next,
    reason,
    rep_progress_at_same_load: repProgress,
    has_rpe: hasRpe,
    last_date: last.date,
    last_performance: `${fmt(load)}kg x ${ts ? ts.reps : "?"}${ts && ts.rpe ? ` RPE ${ts.rpe}` : ""}`,
    evidence: {
      last_session: { date: last.date, workout: last.workout, sets: setSummary(last.sets) },
      prev_session: prev ? { date: prev.date, workout: prev.workout, sets: setSummary(prev.sets) } : null,
    },
  };
}

function garyLineFor(p) {
  const ex = p.exercise;
  if (p.verdict === "RAMP") {
    return `${ex}: you are on the comeback ramp. Stage ${p.ramp.stage} of 4, ${fmt(p.prescribed_load_kg)}kg. The ego can wait until stage 4.`;
  }
  if (p.verdict === "ADD_LOAD") {
    return `${ex} goes up. ${p.last_performance} last time out, every set at the top of the range. ${fmt(p.prescribed_load_kg)}kg next. Earned, not gifted.`;
  }
  if (p.verdict === "ADD_REPS") {
    return p.rep_progress_at_same_load
      ? `${ex} stays at ${fmt(p.current_load_kg)}kg, and that is still progress. The reps are climbing. Top the range and Gary adds weight.`
      : `${ex} stays at ${fmt(p.current_load_kg)}kg. Reps first, weight second. Top every set at ${p.prescribed_reps} and we talk.`;
  }
  return `${ex} holds at ${fmt(p.current_load_kg)}kg. A set fell short of the range, so the range gets earned before the load goes up. Gary is patient. Mostly.`;
}

// Full prescription list for a user: routines + workouts in, verdicts out.
async function computePrescriptions(env, userId) {
  const [routinesR, workoutsR] = await Promise.all([
    hevyList(env, userId, "/routines", "routines", 50),
    hevyList(env, userId, "/workouts", "workouts", 100),
  ]);
  if (!routinesR.ok) return { ok: false, status: routinesR.status, where: "routines" };
  if (!workoutsR.ok) return { ok: false, status: workoutsR.status, where: "workouts" };
  const workouts = [...workoutsR.items].sort((a, b) => (a.start_time < b.start_time ? -1 : 1));
  const hist = exerciseHistory(workouts);
  const gaps = findGaps(workouts);

  // Prescriptions keyed by exercise title; later routines win, matching
  // engine.py. Deliberate deviation from the Python snapshot run: the "P2"
  // routine skip was specific to Steve's own archived routines, so the live
  // engine covers every routine on the account.
  const prescriptions = new Map();
  for (const r of routinesR.items) {
    for (const ex of r.exercises || []) {
      const p = parsePrescription(ex);
      if (p) prescriptions.set(ex.title, { routine: (r.title || "").trim(), routine_id: r.id, exercise_template_id: ex.exercise_template_id, ...p });
    }
  }

  const out = [];
  for (const [title, p] of prescriptions) {
    const base = nextLoadFor(title, hist, p);
    if (!base) continue;
    const ramp = rampFor(title, hist, gaps, workouts.length ? dateOnly(workouts[workouts.length - 1].start_time) : null, p);
    const item = { ...base, routine: p.routine, routine_id: p.routine_id, exercise_template_id: p.exercise_template_id };
    if (ramp) {
      item.verdict = "RAMP";
      item.ramp = ramp;
      item.prescribed_load_kg = ramp.prescribed_load_kg;
      item.prescribed_reps = `${p.rep_low}-${p.rep_high}`;
      item.next = `${fmt(ramp.prescribed_load_kg)}kg x ${item.prescribed_reps} (ramp stage ${ramp.stage}, ${ramp.pct}% of ${fmt(ramp.pre_break_load_kg)}kg)`;
      item.reason = `${ramp.gap_days} days off before ${ramp.break_end}. Ramp stage ${ramp.stage} of 4: ${ramp.pct}% of the pre-break best (${fmt(ramp.pre_break_load_kg)}kg). Base verdict without the ramp would have been ${base.verdict}.`
        + (ramp.fast_tracked ? " Fast-tracked: the last stage was crushed, top of the rep range at the prescribed load with 2+ reps left in the tank on every set, so Gary skips a stage." : "");
    }
    item.message_for_user = garyLineFor(item);
    out.push(item);
  }
  return { ok: true, prescriptions: out, workouts_analysed: workouts.length, gaps };
}

// ---------- Agent auth ----------

function agentKeyFrom(request) {
  const auth = request.headers.get("authorization") || "";
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return (request.headers.get("x-gary-key") || "").trim() || null;
}

// Returns { userId, key } or a Response to send straight back.
async function resolveAgent(request, env) {
  const key = agentKeyFrom(request);
  if (!key) {
    return json({
      error: "unauthorized",
      message_for_user: "No agent key, no Gary. Connect Hevy at gary.fit/connect and give your agent the key from that page.",
      gary_says: "You knocked without a key. Gary does not open the door for strangers.",
    }, 401);
  }
  const store = kv(env);
  if (!store) {
    return json({
      error: "storage_not_wired",
      message_for_user: "Gary's notebook is still being bound. The connection works, the memory is next. Try again shortly.",
      gary_says: "Gary has nowhere to write anything down yet. Storage lands shortly, then this works.",
    }, 503);
  }
  const userId = await store.get(`agentkey:${key}`);
  if (!userId) {
    return json({
      error: "unauthorized",
      message_for_user: "That agent key does not match anyone Gary knows. It may have been disconnected. Reconnect at gary.fit/connect for a fresh one.",
      gary_says: "That key fits no lock Gary owns. Reconnect and he will cut you a new one.",
    }, 401);
  }
  const tokens = await loadTokens(env, userId);
  if (!tokens) {
    return json({
      error: "unauthorized",
      message_for_user: "Your connection is gone. That usually means someone disconnected Gary, and Gary deletes everything when that happens. Reconnect at gary.fit/connect.",
      gary_says: "No tokens, no history, no Gary. That is the deal working as designed. Reconnect if you want back in.",
    }, 401);
  }
  return { userId, key };
}

function apiError(status, error, garySays, message) {
  return json({ error, message_for_user: message || garySays, gary_says: garySays }, status);
}

// ---------- /api endpoints ----------

async function apiWhoami(env, userId) {
  const r = await hevyFetch(env, userId, "/user/info");
  if (!r.ok) return apiError(502, "hevy_error", "Hevy did not answer when Gary asked who you are. Try again in a bit.", `Hevy returned status ${r.status} for the profile lookup.`);
  return json({
    connected: true,
    profile: r.data,
    gary_says: `Connected. Gary can see your training, ${r.data && (r.data.username || r.data.name) ? (r.data.username || r.data.name) : "and he is already judging the gaps"}.`,
  });
}

async function apiPrescriptions(env, userId) {
  const r = await computePrescriptions(env, userId);
  if (!r.ok) {
    return apiError(502, "hevy_error", "Gary could not read your training from Hevy just now. Nothing is broken at your end. Try again shortly.", `Hevy returned status ${r.status} while reading ${r.where}.`);
  }
  const counts = {};
  for (const p of r.prescriptions) counts[p.verdict] = (counts[p.verdict] || 0) + 1;
  const bits = [];
  if (counts.ADD_LOAD) bits.push(`${counts.ADD_LOAD} going up`);
  if (counts.ADD_REPS) bits.push(`${counts.ADD_REPS} building reps`);
  if (counts.HOLD) bits.push(`${counts.HOLD} holding`);
  if (counts.RAMP) bits.push(`${counts.RAMP} on the comeback ramp`);
  return json({
    prescriptions: r.prescriptions,
    workouts_analysed: r.workouts_analysed,
    gary_says: r.prescriptions.length
      ? `Read ${r.workouts_analysed} workouts. Verdicts: ${bits.join(", ")}. Every call comes with its evidence. Argue with the numbers, not with Gary.`
      : `Read ${r.workouts_analysed} workouts but found no prescriptions to call. Gary needs routines with rep ranges, in the notes or the sets, before he can do his job.`,
  });
}

async function apiCheckin(env, userId) {
  const wR = await hevyList(env, userId, "/workouts", "workouts", 100);
  if (!wR.ok) return apiError(502, "hevy_error", "Gary could not check your recent training. Hevy is being slow. Try again shortly.", `Hevy returned status ${wR.status} while reading workouts.`);
  const workouts = [...wR.items].sort((a, b) => (a.start_time < b.start_time ? -1 : 1));
  const today = todayStr();
  if (!workouts.length) {
    return json({
      last_workout_date: null, days_since_last_workout: null, trained_today: false,
      gary_says: "No workouts in Hevy at all. Gary cannot forget what never happened. Log a session and he starts paying attention.",
    });
  }
  const lastDate = dateOnly(workouts[workouts.length - 1].start_time);
  const daysSince = daysBetween(lastDate, today);
  const trainedToday = workouts.some((w) => dateOnly(w.start_time) === today);

  // Usual training weekdays from history, to guess whether today was meant
  // to be a training day. Inference only, labelled as such.
  const weekdayCounts = [0, 0, 0, 0, 0, 0, 0];
  for (const w of workouts) weekdayCounts[new Date(`${dateOnly(w.start_time)}T12:00:00Z`).getUTCDay()] += 1;
  const topCount = Math.max(...weekdayCounts);
  const usualDays = weekdayCounts.map((c, i) => (c >= Math.max(3, topCount * 0.6) ? i : -1)).filter((i) => i >= 0);
  const todayDow = new Date(`${today}T12:00:00Z`).getUTCDay();
  const likelyTrainingDay = usualDays.includes(todayDow);

  const gaps = findGaps(workouts);
  let rampStatus = null;
  if (gaps.length) {
    const g = gaps[gaps.length - 1];
    if (daysBetween(g.break_end, today) <= 42) {
      const back = workouts.filter((w) => dateOnly(w.start_time) >= g.break_end).length;
      if (back < 12) {
        rampStatus = {
          in_comeback: true, gap_days: g.gap_days, returned_on: g.break_end,
          workouts_since_return: back,
          note: "Per-exercise ramp stages live in the prescriptions. This is the headline version.",
        };
      }
    }
  }

  let say;
  if (trainedToday) say = "Trained today. Gary saw it, logged it in the big book of not forgetting. Ask for your prescriptions and he will tell you what it earned you.";
  else if (daysSince === 1) say = "Last session was yesterday. Rest is part of the deal. Gary is watching, quietly, without judgement. Today.";
  else if (likelyTrainingDay) say = `No session logged today, and today is usually one of yours. ${daysSince} days since the last one. Gary noticed. Politely. The first time.`;
  else say = `${daysSince} days since your last session (${lastDate}). Not a usual training day for you, so Gary stays calm. For now.`;
  if (rampStatus) say += ` You are also mid comeback from a ${rampStatus.gap_days} day break. The ramp decides the loads, not your ego.`;

  return json({
    last_workout_date: lastDate,
    days_since_last_workout: daysSince,
    trained_today: trainedToday,
    likely_training_day_today: likelyTrainingDay,
    usual_training_weekdays_utc: usualDays,
    ramp_status: rampStatus,
    gary_says: say,
  });
}

async function apiApply(env, userId, request) {
  const body = await request.json().catch(() => null);
  if (!body || !body.routine_id) {
    return apiError(400, "bad_request", "Gary needs a routine_id before he touches anything. Nothing was changed.", "POST body must include routine_id, and an exercise_template_id or exercise name, plus new weight_kg and/or rep targets.");
  }
  const routineId = body.routine_id;
  // Accept both field spellings; never silently no-op on a missing field.
  if (body.weight_kg === undefined && body.new_weight_kg !== undefined) body.weight_kg = body.new_weight_kg;
  if (body.reps === undefined && body.new_reps !== undefined) body.reps = body.new_reps;
  if (body.weight_kg == null && body.reps == null && !body.rep_range) {
    return apiError(400, "bad_request", "Gary was given nothing to change. No weight, no reps, no range, no write. Nothing was changed.", "POST body must include weight_kg (or new_weight_kg), reps, or rep_range alongside routine_id and the exercise identifier.");
  }
  const before = await hevyFetch(env, userId, `/routines/${routineId}`);
  if (!before.ok || !before.data) {
    return apiError(502, "hevy_error", "Gary could not read that routine back from Hevy, so he changed nothing. Read first, write second, always.", `Hevy returned status ${before.status} reading routine ${routineId}.`);
  }
  const routine = before.data.routine || before.data;
  const exercises = routine.exercises || [];
  const target = exercises.find((ex) =>
    (body.exercise_template_id && ex.exercise_template_id === body.exercise_template_id) ||
    (body.exercise_name && (ex.title || "").toLowerCase() === String(body.exercise_name).toLowerCase()) ||
    (body.exercise && (ex.title || "").toLowerCase() === String(body.exercise).toLowerCase())
  );
  if (!target) {
    return apiError(404, "exercise_not_found", "That exercise is not in that routine, so nothing was changed. Check the name and try again.", `No exercise in routine ${routineId} matched the supplied identifier.`);
  }

  const changes = [];
  const newSets = (target.sets || []).map((s, i) => {
    const ns = { ...s };
    if (body.weight_kg !== undefined && body.weight_kg !== null) {
      if (ns.weight_kg !== body.weight_kg) changes.push({ set: i, field: "weight_kg", from: ns.weight_kg ?? null, to: body.weight_kg });
      ns.weight_kg = body.weight_kg;
    }
    if (body.reps !== undefined && body.reps !== null) {
      if (ns.reps !== body.reps) changes.push({ set: i, field: "reps", from: ns.reps ?? null, to: body.reps });
      ns.reps = body.reps;
    }
    if (body.rep_range && Number.isFinite(body.rep_range.start) && Number.isFinite(body.rep_range.end)) {
      const from = ns.rep_range ? { start: ns.rep_range.start, end: ns.rep_range.end } : null;
      const to = { start: body.rep_range.start, end: body.rep_range.end };
      if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ set: i, field: "rep_range", from, to });
      ns.rep_range = to;
    }
    return ns;
  });
  if (!changes.length) {
    return json({
      applied: false, routine_id: routineId, exercise: target.title,
      gary_says: `${target.title} already says exactly that. Gary changed nothing, because there was nothing to change.`,
    });
  }

  // Whole-object replacement per the API rules: same routine, one exercise's
  // sets changed, everything else carried through untouched.
  const payload = {
    routine: {
      title: routine.title,
      folder_id: routine.folder_id ?? null,
      notes: routine.notes ?? "",
      exercises: exercises.map((ex) => ({
        exercise_template_id: ex.exercise_template_id,
        superset_id: ex.superset_id ?? null,
        rest_seconds: ex.rest_seconds ?? null,
        notes: ex.notes ?? "",
        sets: (ex === target ? newSets : ex.sets || []).map((s) => ({
          type: s.type || "normal",
          weight_kg: s.weight_kg ?? null,
          reps: s.reps ?? null,
          distance_meters: s.distance_meters ?? null,
          duration_seconds: s.duration_seconds ?? null,
          custom_metric: s.custom_metric ?? null,
          ...(s.rep_range ? { rep_range: s.rep_range } : {}),
        })),
      })),
    },
  };
  const put = await hevyFetch(env, userId, `/routines/${routineId}`, { method: "PUT", body: JSON.stringify(payload) });
  if (!put.ok) {
    return apiError(502, "hevy_error", "Hevy refused the write, so nothing was changed. The plan was fine, the door was shut. Try again shortly.", `Hevy returned status ${put.status} on the routine update.`);
  }

  // Read back and verify the change actually landed.
  const after = await hevyFetch(env, userId, `/routines/${routineId}`);
  const afterRoutine = after.ok ? (after.data.routine || after.data) : null;
  const afterEx = afterRoutine ? (afterRoutine.exercises || []).find((ex) => ex.exercise_template_id === target.exercise_template_id) : null;
  let verified = false;
  if (afterEx) {
    verified = (afterEx.sets || []).every((s) => {
      if (body.weight_kg != null && s.weight_kg !== body.weight_kg) return false;
      if (body.reps != null && s.reps !== body.reps) return false;
      if (body.rep_range && (!s.rep_range || s.rep_range.start !== body.rep_range.start || s.rep_range.end !== body.rep_range.end)) return false;
      return true;
    });
  }
  if (!verified) {
    return apiError(502, "verify_failed", "Gary wrote to Hevy but the read-back does not show the change, so he is not claiming it landed. Check the routine in Hevy before trusting it.", "PUT succeeded but verification read-back did not match the requested values.");
  }

  const store = kv(env);
  if (store) {
    const log = (await kvGetJSON(store, `applies:${userId}`)) || [];
    log.push({ ts: new Date().toISOString(), routine_id: routineId, exercise: target.title, changes });
    await store.put(`applies:${userId}`, JSON.stringify(log.slice(-50)));
  }
  return json({
    applied: true, verified: true, routine_id: routineId, exercise: target.title, changes,
    gary_says: `Done. ${target.title} in your routine now carries the new numbers, checked twice. It will be waiting in Hevy when you turn up.`,
  });
}

async function apiDisconnect(env, userId, presentedKey) {
  const store = kv(env);
  const keys = (await kvGetJSON(store, `userkeys:${userId}`)) || [];
  for (const k of keys) await store.delete(`agentkey:${k}`);
  if (presentedKey) await store.delete(`agentkey:${presentedKey}`);
  await store.delete(`tokens:${userId}`);
  await store.delete(`applies:${userId}`);
  await store.delete(`userkeys:${userId}`);
  return json({
    disconnected: true,
    gary_says: "Gone. Tokens deleted, agent keys deleted, apply log deleted. Your training history stays in Hevy where it always lived. Come back any time and Gary rebuilds the picture. No hard feelings.",
  });
}

// ---------- Webhook ----------

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleWebhook(request, env) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const raw = await request.text();
  const store = kv(env);
  if (store) {
    const headers = {};
    let sigHeader = null;
    for (const [k, v] of request.headers) {
      headers[k] = v;
      if (k.toLowerCase().includes("signature")) sigHeader = { name: k, value: v };
    }
    let signature = null;
    if (sigHeader && env.HEVY_CLIENT_SECRET) {
      // Not yet confirmed which header Hevy sends or what it signs, so record
      // the comparison for the hex HMAC of the raw body and never reject.
      const expected = await hmacHex(env.HEVY_CLIENT_SECRET, raw);
      const presented = sigHeader.value.replace(/^sha256=/, "");
      signature = { header: sigHeader.name, matched_hex_hmac_of_raw_body: expected === presented.toLowerCase() };
    }
    await store.put("lastevent", JSON.stringify({
      received_at: new Date().toISOString(),
      headers, body: raw.slice(0, 10000), signature,
    })).catch(() => {});
  }
  return Response.json({ received: true });
}

// ---------- Main handler ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let visitorScheme = null;
    try { visitorScheme = JSON.parse(request.headers.get("cf-visitor") || "{}").scheme; } catch (e) { /* ignore */ }
    if (url.protocol === "http:" || visitorScheme === "http") {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    const path = url.pathname;

    if (path === "/health") {
      return Response.json({ ok: true, service: "gary", version: VERSION, storage: kv(env) ? "kv" : "not_wired" });
    }

    if (path === "/connect") {
      if (!env.HEVY_CLIENT_ID) {
        return page("Nearly there",
          `<h1>Gary's nearly wired up.</h1>
           <p>The connection gear is still being bolted on. Check back shortly.</p>`);
      }
      const state = crypto.randomUUID();
      const auth = new URL(AUTHORIZE_URL);
      auth.searchParams.set("response_type", "code");
      auth.searchParams.set("client_id", env.HEVY_CLIENT_ID);
      auth.searchParams.set("redirect_uri", REDIRECT_URI);
      auth.searchParams.set("state", state);
      return new Response(null, {
        status: 302,
        headers: {
          location: auth.toString(),
          "set-cookie": `gary_state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
        },
      });
    }

    if (path === "/oauth/callback") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const cookie = request.headers.get("cookie") || "";
      const expected = (cookie.match(/gary_state=([^;]+)/) || [])[1];
      if (!code) {
        return page("No code", `<h1>Hevy didn't send you back with a code.</h1>
          <p>Nothing was connected. Try again from <a href="/connect">the connect page</a>.</p>`);
      }
      if (expected && state && expected !== state) {
        return page("Mismatch", `<h1>That connection didn't line up.</h1>
          <p>Nothing was connected. Try again from <a href="/connect">the connect page</a>.</p>`);
      }
      if (!env.HEVY_CLIENT_ID || !env.HEVY_CLIENT_SECRET) {
        return page("Nearly there",
          `<h1>Hevy said yes. Gary's just not holding the keys yet.</h1>
           <p>Your approval came through fine. The last bit of wiring lands shortly, then connecting will stick.</p>`);
      }
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: env.HEVY_CLIENT_ID,
        client_secret: env.HEVY_CLIENT_SECRET,
      });
      const res = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      if (!res.ok) {
        return page("Hmm", `<h1>Gary couldn't finish the handshake.</h1>
          <p>Hevy approved you, but the token swap failed (status ${res.status}). Nothing is connected yet. Try again shortly.</p>`);
      }
      const tokenResponse = await res.json().catch(() => null);
      if (!tokenResponse || !tokenResponse.access_token) {
        return page("Hmm", `<h1>Gary couldn't finish the handshake.</h1>
          <p>Hevy approved you, but the token swap came back empty. Nothing is connected yet. Try again shortly.</p>`);
      }

      // Persist the connection and cut an agent key for this user.
      const profile = await fetchProfile(env, tokenResponse.access_token);
      let userId = pickUserId(profile, tokenResponse);
      if (!userId) userId = crypto.randomUUID();
      const store = kv(env);
      let agentKey = null;
      if (store) {
        await saveTokens(env, userId, tokenResponse);
        agentKey = `${crypto.randomUUID()}${crypto.randomUUID()}`;
        await store.put(`agentkey:${agentKey}`, userId);
        const keys = (await kvGetJSON(store, `userkeys:${userId}`)) || [];
        keys.push(agentKey);
        await store.put(`userkeys:${userId}`, JSON.stringify(keys.slice(-10)));
      }
      const who = profile && (profile.username || profile.name) ? `, ${profile.username || profile.name}` : "";
      const successBody = agentKey
        ? `<h1>You're connected${who}. Gary's watching now.</h1>
           <p>In the nicest legal sense. One last thing: your agent needs its key. Give this to the agent you use, exactly as it is. It is how your agent talks to Gary for you, and it only ever appears here, once.</p>
           <code>${agentKey}</code>
           <p>Then head to <a href="/agent">gary.fit/agent</a>, copy the setup block, paste in this key, and hand the whole thing to your agent. Then ask your agent what you should lift next. Gary has opinions and the numbers to back them.</p>`
        : `<h1>You're connected${who}. Gary's watching now.</h1>
           <p>In the nicest legal sense. Gary's notebook is still being bound, so this connection will not stick between visits just yet. Reconnect once he says the word and he will remember you properly.</p>`;
      const resp = page("You're in", successBody);
      const headers = new Headers(resp.headers);
      headers.append("set-cookie", `gary_uid=${userId}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000`);
      return new Response(resp.body, { status: resp.status, headers });
    }

    if (path === "/hevy-webhook") {
      return handleWebhook(request, env);
    }

    if (path.startsWith("/api/")) {
      const resolved = await resolveAgent(request, env);
      if (resolved instanceof Response) return resolved;
      const { userId, key } = resolved;
      try {
        if (path === "/api/whoami" && request.method === "GET") return apiWhoami(env, userId);
        if (path === "/api/prescriptions" && request.method === "GET") return apiPrescriptions(env, userId);
        if (path === "/api/checkin" && request.method === "GET") return apiCheckin(env, userId);
        if (path === "/api/apply" && request.method === "POST") return apiApply(env, userId, request);
        if (path === "/api/disconnect" && request.method === "POST") return apiDisconnect(env, userId, key);
        return apiError(404, "not_found", "Gary does not have that endpoint. He has whoami, prescriptions, checkin, apply and disconnect, and strong opinions about all five.", `Unknown route ${request.method} ${path}.`);
      } catch (err) {
        return apiError(500, "gary_error", "Something at Gary's end fell over. Nothing was written to Hevy. Try again shortly.", `Internal error: ${err && err.message ? err.message : "unknown"}`);
      }
    }

    try {
      const assetReq = path === "/agent" ? new Request(new URL("/agent.html", request.url), request)
        : path === "/privacy" ? new Request(new URL("/privacy.html", request.url), request)
        : path === "/terms" ? new Request(new URL("/terms.html", request.url), request)
        : request;
      const asset = await env.ASSETS.fetch(assetReq);
      if (asset.status !== 404) return asset;
    } catch (err) {
      // Missing assets throw in this binding config; fall through to 404.
    }
    return page("Not here", `<h1>Gary has no page here.</h1>
      <p>He checked his notebook twice. Head back to <a href="/">gary.fit</a>, or connect Hevy and let your agent do the asking.</p>`, 404);
  },
};
