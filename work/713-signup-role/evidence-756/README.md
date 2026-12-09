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
