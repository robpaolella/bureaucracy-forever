# Evidence: a core officer's own-row role change (#756)

Local site, throwaway database, sample data only (verify-guild skill; Doctor PASS, Cleanup PASS;
evidence directory `/tmp/verify-guild-yTMow1`). Approved design: `design/714-signup-role/`,
state `officer-own-warn`, with the `decisions.md` wording revision (2026-12-08) winning over the pictures.

## Scenario
Signed in as the dev officer (Ledgerline, Warrior). Raid Onyxia's Lair, Tue Dec 15: through **Edit raid**
I set Healer 18 and DPS 19 (DPS now 19 of 19, full) and picked Ledgerline as a **core Tank**. The roster
row shows the **CORE** tag and "You're on the roster in your core slot with Ledgerline." Manage sign-ups on,
**Change** on the officer's own row, Role = DPS, **Save**.

## Result
- Window "Give up your core slot?": "Switching to DPS gives up your core slot with Ledgerline. DPS are full, so
  you'll go on stand-by for DPS, and the core slot won't come back if you change your mind." Buttons Keep my slot / Confirm.
  Captures: `own-warn-core-1440.png`, `own-warn-core-390.png`.
- **Keep my slot**: the window closes; after a full reload nothing changed (Tank 3 of 3, DPS 19 of 19, core
  slot sentence, stand-by 5). `after-keep-1440.png`.
- **Confirm**: toast "ledgerline now brings Ledgerline as DPS" (no "we'll message them" line: own row),
  `after-confirm-toast-1440.png`. After a full reload: Tank 2 of 3, DPS still 19 of 19, the CORE tag gone,
  Role DPS with the pill Stand-by and "DPS are full. You're on stand-by; we'll message you if a slot opens.",
  Ledgerline listed first in stand-by DPS (stand-by 5 → 6). `after-confirm-390.png` is that page at phone width.
- No Discord message to oneself: the route gives the own row the member rules (no `raid.signup.changed`
  job); the new integration test asserts it. The local run had no bot, so no outbox was read.

## Design check verdict: matches the approved state
Same title, two buttons (ghost Keep my slot, danger Confirm), same dialog layout at 390 and 1440, the page
behind it dimmed with the row tagged CORE. The wording is the `decisions.md` revision's, not the picture's.
Differences, all expected: the approved picture is the pre-revision sentence and a different sample roster;
it shows a focus ring on Keep my slot, which the build gives only for keyboard focus.

## Fix
None needed: the behaviour was right. Added the missing test,
`lib/signup-officer-change.integration.test.ts` ("warns a core officer changing their own row…"): 409 with the
core sentence, nothing changed until confirm, then stand-by, hold released, no DM job. Run it with
`OFFICER_CHANGE_INTEGRATION=1 npx vitest run lib/signup-officer-change.integration.test.ts` (15 pass).

## #758: Change closes at the start time and on a DONE raid
Same PR (the conductor added it to #756). `page.tsx` now loads and passes each row member's characters
only while `changeOpen` (officer, raid not DONE, now before `startsAt`); without them no row draws Change,
and the stand-by rows keep their invisible spacer. Page tests at 5 minutes before, exactly at the start, 30 minutes
in, after the end, and DONE before its scheduled end.
Local run (evidence `/tmp/verify-guild-U4kTe4`, Doctor and Cleanup PASS): dev officer, Onyxia's Lair, Manage sign-ups on.
- Before the start (Thu Dec 10 8 PM): 19 "Change what … brings" buttons; `before-start-1440.png`, `before-start-390.png`.
- I used **Edit raid** to move that raid to Wed Dec 9 12:00 PM (started an hour earlier, 3 hours long, not ended):
  0 Change buttons, Move to stand-by (32) and the × Remove (36) as before; rows keep their layout.
  `after-start-1440.png`, `after-start-390.png` (390 is a full-page capture, tall).
- Comparison (superseded for `officer-closed` by `../evidence-762/`: these before-start captures have sign-ups open): the approved `officer-closed` picture is sign-ups closed with the raid still ahead, so it still
  shows Change (the "closed" row of the brief); the build's before-start page matches it. Once started the brief says the
  control is gone like Manage's other controls: the after-start page has none and Move/× stay aligned in their column.
  Verdict: matches the approved design.

## #756 extra: the pre-save note on the officer's own row
`ChangeBringing` no longer says "<name> keeps a slot, so DPS will be over by 1" when `mine`: the member rules
take the slot, and the "Give up your … slot?" warning on Save says so. Component test added.

## Baseline manifest (package base)
Base `package/713-signup-role`, compared with `origin/main` at `70d0c4ba6535a31537168d6e9be705e37dcb545e`.
Every row is "no baseline: new in this package", so there are no main captures. Route `/members/calendar/<raid id>`
(the ids differ per run), viewer role officer (`/dev/session?as=officer`), theme default (the site has one), widths 390 and 1440.
| State | Why there is no baseline | Captures here |
| --- | --- | --- |
| Officer Change control on roster/stand-by rows, before the start (sign-ups still open; the closed `officer-closed` state is in `../evidence-762/`) | `components/raid/ChangeBringing.tsx` is not on main | `before-start-{390,1440}.png` |
| The same page once the raid has started | no Change existed on main; Move to stand-by and Remove are as on main | `after-start-{390,1440}.png` |
| Core officer's own-row role change, "Give up your core slot?" | the window exists on main (`GiveUpSlotModal`) for members; the full-role core wording and the officer entry are new | `own-warn-core-{390,1440}.png`, `after-keep-1440.png`, `after-confirm-*` |
