# Evidence: officer view with sign-ups closed, raid not yet started (#762)

Local site, throwaway database, sample data only (verify-guild skill). Approved design: `design/714-signup-role/`,
revision 1, state `officer-closed` (brief rows `member-closed` / `officer-closed`).

This replaces the `officer-closed` mapping in `evidence-756/README.md`: its `before-start-{390,1440}.png` show sign-ups
still **open** (raid Thu 8 PM, closing 6 PM, so the answer controls were live). They show Change before the start, not
the closed state. The captures below are the closed state.

## Scenario
Signed in as the dev officer (Ledgerline, Warrior, a Tank on the roster). Raid Onyxia's Lair, scheduled Thu Dec 10.
Through **Edit raid** (Date 12/9, Start 4:00 PM, roster lock-in 2 hours; "Close sign-ups before the start" on, 2 hours)
I moved it to today. Clock was about 2:30 PM guild time, so sign-ups had closed (summary: "Sign-ups close 2:00 PM PST")
with the start 1.5 hours ahead. Manage sign-ups switched on.

## Result
- Own response (top right): "You answered Accepted", "Bringing Ledgerline", "On the roster" pill, "You're on the roster
  as a Tank." Text only: no answer, Bringing or Role controls. `officer-closed-1440.png`, `officer-closed-390.png`
  (both full page).
- Officers' Change is still on roster rows and stand-by rows (the Priest's "Change"; `officer-closed-390-roster.png` is a
  phone view of the stand-by list), next to Move to stand-by and ×.
- Change used: on addendum (Druid, Healer) → DPS, Save; after a full reload Healer 7 → 6 of 12 and DPS 22 → 23 of 25
  (saved, not only optimistic). A second, affidavit (Shaman) Healer → DPS: toast "affidavit now brings Affidavit as DPS /
  They'll get a Discord message.", Healer 5, DPS 24. `change-dialog-1440.png`, `after-change-toast-1440.png`.
  No bot ran locally, so no outbox was read.
- The Change steps and the viewport capture `officer-closed-390-roster.png` were made on the first run (evidence
  `/tmp/verify-guild-JsZdNs`), whose build read "You answered Accept". That was the one difference from the approved
  design, fixed on this branch (below); the two full-page captures come from a second run on the fixed build
  (`/tmp/verify-guild-GNedOx`). Doctor and Cleanup passed for both.

## Baseline manifest (package base)
Base `package/713-signup-role`, compared with `origin/main` at `70d0c4ba6535a31537168d6e9be705e37dcb545e`.
Route `/members/calendar/<raid id>` (ids differ per run), viewer officer (`/dev/session?as=officer`), theme default,
widths 390 and 1440.
| State | Baseline | Captures |
| --- | --- | --- |
| Officer, sign-ups closed, start ahead (`officer-closed`) | no baseline: new in this package (`ChangeBringing` and the closed-state Change gate are not on main) | `officer-closed-{390,1440}.png` |

## Design check verdict: matches the approved state
Compared with `approved-officer-closed-default-{390,1440}.png` (full page both sides): same closed personal response with
no controls ("You answered Accepted", "Bringing …", the place pill and sentence), the "Manage sign-ups" switch,
Change and Move to stand-by on roster and stand-by rows, "Sign-ups close" in the summary. Differences, all expected:
the build also has × Remove and Add someone (main's officer controls, absent from the prototype); the prototype has its
own sample roster, the "Core slot" pill and a different raid time; the picture's top bar is the prototype's state switcher.

## Fix
- The closed response line read "You answered Accept" (the select's label); the brief says "You answered Accepted".
  `components/raid/RaidResponse.tsx` now uses `ANSWER_LABEL` (`content/raid.ts`), with its test updated. Only the raid page's
  closed line changes; the calendar card's "you answered" line is untouched.
- Behaviour was right. Added a pinning test in `app/(site)/members/calendar/[raidId]/page.test.tsx`: Change's characters are
  still loaded once sign-ups have closed (by the clock, or by the tick) and the start is ahead.
