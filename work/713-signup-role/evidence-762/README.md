# Evidence: officer view with sign-ups closed, raid not yet started (#762)

Local site, throwaway database, sample data only (verify-guild skill; Doctor PASS, Cleanup PASS; evidence directory
`/tmp/verify-guild-JsZdNs`). Approved design: `design/714-signup-role/`, state `officer-closed`
(brief rows `member-closed` / `officer-closed`).

This replaces the `officer-closed` mapping in `evidence-756/README.md`: `before-start-{390,1440}.png` there show
sign-ups still **open** (raid on Thu 8 PM, close at 6 PM, so the answer controls were live). They show the Change
control before the start, not the closed state. The captures below are the closed state.

## Scenario
Signed in as the dev officer (Ledgerline, Warrior, a Tank on the roster). Raid Onyxia's Lair, scheduled for Thu Dec 10.
Through **Edit raid** (Date 12/9, Start 4:00 PM, roster lock-in 2 hours; "Close sign-ups before the start" on, 2 hours)
I moved the raid to today. Clock at the time was about 2:30 PM guild time, so sign-ups had closed (2:00 PM, shown in
the summary as "Sign-ups close 2:00 PM PST") and the start was still 1.5 hours ahead. Manage sign-ups switched on.

## Result
- Own response (top right): "You answered Accept", "Bringing Ledgerline", the "On the roster" pill and
  "You're on the roster as a Tank." Text only: no answer, Bringing or Role controls. `officer-closed-1440.png`,
  `officer-closed-390.png`.
- Officers' Change is still on roster rows (Tank, Healer, DPS) and on stand-by rows (a Tentative Priest's "Change",
  `officer-closed-390-roster.png`), next to Move to stand-by and ×.
- One Change used: Change on addendum (Druid, Healer) → DPS, Save. After a full reload: Healer 7 → 6 of 12, DPS 22 → 23
  of 25 (saved, not just optimistic). A second, on affidavit (Shaman) Healer → DPS: toast "affidavit now brings Affidavit
  as DPS / They'll get a Discord message." and Healer 5, DPS 24. `change-dialog-1440.png`, `after-change-toast-1440.png`.
  The local run has no bot, so no outbox was read.

## Design check verdict: matches the approved state
Compared with `approved-officer-closed-default-{390,1440}.png`: same closed personal response with no controls, Change,
Move to stand-by and the "Manage sign-ups" switch as in the approved picture; the closed summary reads "Sign-ups close".
Differences, all expected: (1) the response line says "Accept", not the picture's "Accepted": `RESPONSE_OPTIONS`' label,
unchanged from `main` and used site-wide, so not part of this package; (2) the build also has the × Remove and Add someone
from main's officer controls, which the prototype leaves out; (3) the picture is a prototype, with its own sample roster and
core-slot pill.

## Fix
None needed: the behaviour was right, and the earlier gap was only the wrong capture. Added the missing pinning test in
`app/(site)/members/calendar/[raidId]/page.test.tsx` ("keeps Change once sign-ups have closed by the clock / by the tick,
until the start"): the page still loads each row's characters, so Change draws, with sign-ups closed and the start ahead.
