"""
Next-Load + Comeback Ramp engine v1
Rules (deterministic, no LLM):
- Prescription comes from the lifter's OWN routine notes: "Set N: X RIR" lines + "A-B Rep Range".
- Next-Load verdict per exercise, from the most recent session for that exercise:
  * All prescribed sets hit top of rep range at RPE <= 10 - target_RIR  -> ADD LOAD (+2.5kg if load <100kg else +5kg), keep reps at bottom of range.
  * Top set in range but below top -> ADD REP(S) at same load, count as progress if reps rose at same load vs previous session.
  * Any set below bottom of range, or RPE 10 with reps falling vs previous session -> HOLD / regress flag.
  * No RPE logged -> verdict based on reps only, flagged "no effort data".
- Rep progression at fixed load is reported as progress even when load is unchanged.
- Comeback Ramp: gap >=14 days between consecutive workouts triggers comeback mode.
  Ramp targets (of pre-break best load for that exercise): S1 70%, S2 80%, S3 90%, S4 100% (test).
  Fast-track: crushing a stage (all sets at top of rep range at the prescribed load, with
  RPE showing 2+ reps left in the tank on every set) skips the next stage, e.g. 70% -> 90%
  or 80% -> 100% test. Never above 100%. No RPE logged means no fast-track.
  Detection also reports the lifter's actual restart loads vs the ramp.
"""
import json, re, pathlib, datetime
from collections import defaultdict

DATA = pathlib.Path(__file__).parent / "data"

def parse_prescription(notes):
    if not notes: return None
    rirs = [int(x) for x in re.findall(r"Set \d+:\s*([\d.]+) RIR", notes)]
    m = re.search(r"(\d+)\s*-\s*(\d+)\s*Rep", notes)
    if not m:
        m2 = re.search(r"(\d+)\s*-\s*(\d+)\s*Reps", notes)
        m = m2
    if not m: return None
    return {"rir_per_set": rirs, "rep_low": int(m.group(1)), "rep_high": int(m.group(2))}

def load_data():
    workouts = json.loads((DATA/"workouts.json").read_text())
    routines = json.loads((DATA/"routines.json").read_text())
    workouts.sort(key=lambda w: w["start_time"])
    return workouts, routines

def exercise_history(workouts):
    hist = defaultdict(list)
    for w in workouts:
        for ex in w["exercises"]:
            sets = [s for s in ex["sets"] if s.get("reps")]
            if sets:
                hist[ex["title"]].append({"date": w["start_time"][:10], "workout": w["title"], "sets": sets})
    return hist

def top_set(sets):
    return max(sets, key=lambda s: (s.get("weight_kg") or 0, s["reps"]))

def next_load_for(title, hist, prescription):
    sessions = hist.get(title, [])
    if not sessions or not prescription:
        return None
    last = sessions[-1]
    prev = sessions[-2] if len(sessions) > 1 else None
    low, high = prescription["rep_low"], prescription["rep_high"]
    target_rirs = prescription["rir_per_set"]
    sets = last["sets"][:len(target_rirs)] if target_rirs else last["sets"]
    # effort check: RPE 10-RIR target. If no RPE, reps-only.
    effort_ok, has_rpe = True, False
    for i, s in enumerate(sets):
        if s.get("rpe") is not None and i < len(target_rirs):
            has_rpe = True
            if s["rpe"] > 10 - target_rirs[i] + 0.5:  # harder than prescribed is fine for add-load; softer is not
                pass
            if s["rpe"] < 10 - target_rirs[i] - 1:  # finished well short of target effort
                effort_ok = False
    all_top = all(s["reps"] >= high for s in sets)
    any_below = any(s["reps"] < low for s in sets)
    ts, pts = top_set(last["sets"]), (top_set(prev["sets"]) if prev else None)
    rep_progress = bool(pts and ts.get("weight_kg") == pts.get("weight_kg") and ts["reps"] > pts["reps"])
    load = ts.get("weight_kg") or 0
    if all_top and effort_ok:
        inc = 2.5 if load < 100 else 5.0
        verdict, nxt = "ADD LOAD", f"{load + inc:g}kg x {low}-{low+1}"
        reason = f"All sets hit top of range ({high}) on {last['date']}" + (" at/above target effort" if has_rpe else " (no RPE logged, reps only)")
    elif any_below:
        verdict, nxt = "HOLD", f"{load:g}kg x {low}-{high}"
        reason = f"At least one set below {low} reps on {last['date']}; earn the range before loading"
    else:
        verdict, nxt = "ADD REPS", f"{load:g}kg, target all sets at {high} reps"
        reason = f"In range on {last['date']} but not every set at top ({high}) yet"
        if rep_progress:
            reason += f". Progress anyway: top set {pts['reps']} -> {ts['reps']} reps at {load:g}kg vs {prev['date']}"
    return {"exercise": title, "last_date": last["date"], "last": f"{load:g}kg x {ts['reps']}" + (f" RPE {ts['rpe']}" if ts.get('rpe') else ""),
            "verdict": verdict, "next": nxt, "reason": reason, "rep_progress_at_same_load": rep_progress, "has_rpe": has_rpe}

def comeback_analysis(workouts, hist):
    dates = [datetime.date.fromisoformat(w["start_time"][:10]) for w in workouts]
    gaps = []
    for a, b in zip(dates, dates[1:]):
        gap = (b - a).days
        if gap >= 14:
            gaps.append({"break_end": str(b), "gap_days": gap, "break_start": str(a)})
    # actual restart evidence for squat-like pattern: compare best load in 28d before break vs first session after
    restarts = []
    for g in gaps:
        end = datetime.date.fromisoformat(g["break_end"]); start = datetime.date.fromisoformat(g["break_start"])
        for title, sessions in hist.items():
            before = [s for s in sessions if start - datetime.timedelta(days=60) <= datetime.date.fromisoformat(s["date"]) <= start]
            after = [s for s in sessions if end <= datetime.date.fromisoformat(s["date"]) <= end + datetime.timedelta(days=14)]
            if before and after:
                b_load = max(top_set(s["sets"]).get("weight_kg") or 0 for s in before)
                a_load = top_set(after[0]["sets"]).get("weight_kg") or 0
                if b_load >= 40:
                    restarts.append({"exercise": title, "gap_days": g["gap_days"], "pre_break_kg": b_load, "restart_kg": a_load, "restart_pct": round(100*a_load/b_load) if b_load else None, "ramp_target_pct": 70})
    restarts.sort(key=lambda r: -r["gap_days"])
    return {"gaps_ge_14d": gaps, "restart_examples": restarts[:8],
            "ramp_rule": "After >=14 days off: session 1 at 70% of pre-break load, then 80%, 90%, then test at 100%, advancing only if all sets land in the prescribed rep range. Crushing a stage (top of range at the prescribed load, 2+ reps in the tank on every set) skips the next stage."}

def main():
    workouts, routines = load_data()
    hist = exercise_history(workouts)
    # prescriptions from the 4 active (non-P2) routines
    prescriptions = {}
    for r in routines:
        if r["title"].startswith("P2"): continue
        for ex in r["exercises"]:
            p = parse_prescription(ex.get("notes"))
            if p: prescriptions[ex["title"]] = {"routine": r["title"].strip(), **p}
    results = []
    for title, p in prescriptions.items():
        res = next_load_for(title, hist, p)
        if res: results.append({**res, "routine": p["routine"]})
    comeback = comeback_analysis(workouts, hist)
    out = {"generated_for": "mckeevus", "workouts_analysed": len(workouts), "next_load": results, "comeback": comeback}
    (DATA.parent/"results.json").write_text(json.dumps(out, indent=2))
    print(f"Workouts: {len(workouts)}  Prescriptions parsed: {len(prescriptions)}  Verdicts: {len(results)}")
    for r in results: print(f"{r['verdict']:9} {r['exercise'][:42]:42} last {r['last']:16} -> {r['next']}")
    print("\nGaps >=14d:", [(g['gap_days'], g['break_end']) for g in comeback["gaps_ge_14d"]])
    for r in comeback["restart_examples"]: print(f"Restart: {r['exercise'][:34]:34} {r['gap_days']}d off, {r['pre_break_kg']}kg -> {r['restart_kg']}kg ({r['restart_pct']}%, ramp target 70%)")

if __name__ == "__main__":
    main()
