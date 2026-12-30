# Gary

Connect Hevy to your AI agent. Gary will tell you what to lift next.

Live: https://gary.fit — a Hevy Labs entry, category: AI and Agents.

## What it does

Hevy is a cracking logbook, but ask it what to lift today and you get a shrug. Gary reads your Hevy history against the rep ranges in your own routine notes, and after each session calls the next session for every exercise: add load, add reps, or hold, with the evidence sessions behind each call.

- Hit the top of your rep range: up 2.5kg, or 5kg on the big lifts.
- Short of the top: add reps instead.
- Miss two weeks or more: a comeback ramp at 70, 80, 90, then 100 percent of what you were lifting, instead of your old weights thrown straight back at you.
- Nothing is written to Hevy without your approval. Say yes and the change lands in your existing routine, verified by read-back.

Gary is not an AI and not another app. Gary is a deterministic rules engine (the calls are maths, not vibes) that lives inside the personal AI agent you already have, Muse or whichever one runs your life. It works on your own routines, not Trainer programs, and it works on a free Hevy account.

## How judges and testers try it

1. Go to https://gary.fit and hit Connect Hevy. Approve on Hevy's consent screen (workouts read, routines and exercises read/edit, profile read; no body measurements, no workout editing).
2. The success page shows your personal agent key once.
3. Paste the agent pack (`AGENT_PACK.md` in this repo) plus your key into your AI agent.
4. Ask your agent: "What does Gary say I lift next?" It calls Gary's API and answers with verdicts, reasons and evidence from your own routines. Routines need a rep range in the set targets or exercise notes (for example "6-8 Rep Range") for Gary to call them.
5. Approve one add-load call and watch it land in the routine in Hevy, verified by read-back.
6. Disconnect at any time: Gary deletes everything it holds (tokens, agent keys, apply log). Your history stays in Hevy.

## What Gary reads and changes in Hevy

- Reads: workouts, routines, exercises, profile (scopes: read-workout, modify-routine, modify-exercise, read-profile).
- Changes: only routine exercise targets, only after you approve the specific change, one exercise per call.
- Never: body measurements, workout editing, your Hevy password.

## Privacy

- No training models on Hevy data. No pooling your numbers with anyone else's.
- What goes to your AI agent is covered by that provider's terms; Gary shows you what is shared before you connect.
- Disconnect deletes everything Gary holds. Come back any time and Gary re-reads your history from Hevy and picks up where you left off.

## Code in this repo

- `engine.py` — the progression engine (Python reference implementation): rep-range parsing, add load / add reps / hold verdicts, stall detection, comeback ramp.
- `backend/worker.js` — the live Cloudflare Worker behind gary.fit: OAuth flow, token storage in KV, the same engine ported to JS, and the agent tool surface under `/api/` (`whoami`, `prescriptions`, `checkin`, `apply`, `disconnect`). Secrets are read from environment variables only; none are in this repo.
- `site/` — the gary.fit homepage, the agent pack page, and the OAuth/webhook functions.
- `AGENT_PACK.md` — the copy-paste instructions a user gives their own agent after connecting.

Known limits, stated honestly: prescriptions need rep ranges; RPE sharpens a call when logged but is not required; the comeback ramp needs a 14+ day gap in logged history to trigger.
