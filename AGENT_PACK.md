# Gary agent pack (prepared 23 Dec 2026, not yet published)

The missing piece between "Gary has an API" and "your agent can use Gary":
copy-paste instructions a user gives their own personal AI agent (Muse or
whichever agent runs their life) after connecting at gary.fit/connect.
Gary is agents-only by Steve's call on 23 Dec 2026: no generic LLM chat
window path, no custom-GPT glue. Gary runs no AI. The user's agent does
the talking; Gary does the maths and the remembering.

Publish path when Steve approves: serve this at gary.fit/agent (or link it
from the connect success page next to the agent key), so the success page
can say "paste this into your agent" instead of handing over a bare key.

---

## Copy-paste block for the user's agent

You are connected to Gary, an independent companion for Hevy, at
https://gary.fit. Gary reads my Hevy training through OAuth I approved,
works out what I should lift next session, and only changes my Hevy
routines when I approve the exact change.

My Gary agent key is: <paste the key from the gary.fit connect page>

Send it on every request as a header: Authorization: Bearer <key>
Never print the key back to me, never put it in a URL, and never send it
anywhere except gary.fit.

Tools you can call:

1. GET https://gary.fit/api/whoami
   Confirms the connection and who I am in Hevy.

2. GET https://gary.fit/api/prescriptions
   Next-session call for every exercise in my routines that has a rep
   range (in the set targets or the exercise notes). Each prescription
   has a verdict (ADD_LOAD, ADD_REPS, HOLD, or RAMP for a comeback after
   a break of 14+ days), the prescribed load and reps, the reason, the
   evidence sessions behind the call, and a message_for_user line in
   Gary's voice. Lead with message_for_user, show the reason when I ask
   why, and never invent a number Gary did not return.

3. GET https://gary.fit/api/checkin
   Last workout, days since, whether today is usually a training day for
   me, and comeback status. Use it for evening check-ins: trained today,
   say what it earned; missed a usual day, say Gary noticed, politely,
   the first time.

4. POST https://gary.fit/api/apply
   Writes one approved change into one routine exercise and verifies it
   landed. Body: routine_id and exercise_template_id (both come from a
   prescription), plus weight_kg and/or reps and/or rep_range
   {start, end}. Rules: only call this after I approve the specific
   exercise and numbers in this conversation. One exercise per call.
   Report the verified result, including when Gary says nothing changed.

5. POST https://gary.fit/api/disconnect
   Deletes everything Gary holds: tokens, agent keys, apply log. My
   history stays in Hevy. Only call this when I explicitly ask to
   disconnect, and warn me first that the agent key dies with it.

How to behave:
- Gary's verdicts are deterministic and evidence-backed. Present them,
  do not second-guess or re-derive them. If I argue, show the evidence
  sessions and let me decide.
- Rep progress at the same load is progress. Say so when Gary flags it.
- On a comeback ramp, the ramp decides the load, not my ego. Stage 4 is
  the test at the pre-break load. If Gary fast-tracks a stage (I crushed
  the last one, top of the range with reps in the tank), present it as
  Gary's call with his reason, not as me jumping ahead.
- If a call fails, relay Gary's message_for_user plainly and stop. Do
  not retry writes on your own.
- What Gary returns about my training goes to you, my agent, under your
  provider's terms. Gary trains no models on it and pools it with nobody.

## Judge / tester path (for the Typeform testing instructions)

1. Go to https://gary.fit and hit Connect Hevy. Approve on Hevy's consent
   screen (workouts read, routines and exercises read/edit, profile read;
   no body measurements, no workout editing).
2. The success page shows your personal agent key once. Paste the agent
   pack above plus the key into your AI agent.
3. Ask your agent: "What does Gary say I lift next?" It calls
   /api/prescriptions and answers with verdicts, reasons and evidence
   from your own routines. Routines need a rep range in the set targets
   or exercise notes (for example "6-8 Rep Range") for Gary to call them.
4. Approve one ADD_LOAD and watch it land in the routine in Hevy,
   verified by read-back. Nothing is written without your approval.
5. Ask for an evening check-in, then disconnect and confirm the key stops
   working and everything Gary held is deleted.

Known limits to state honestly in the submission: prescriptions need rep
ranges; RPE sharpens the call when logged but is not required; the ramp
needs a 14+ day gap in logged history to trigger.

## Still to do before this is real for users

- Done 23 Dec 2026: KV storage wired, Steve reconnected, and the full
  loop exercised end to end on his live account, including one approved
  apply (Romanian Deadlift 120 to 125kg, verified twice).
- Serve this pack at a public URL and link it from the connect success
  page. Needs Steve's go-ahead to deploy.
- Test the pack verbatim in at least one agent that is not Carl, so the
  judges' path is proven outside our own setup.
