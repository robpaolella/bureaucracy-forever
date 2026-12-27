# Loot reserves

Members pick equal loot reserves for a raid in the reserve window, up to the number officers set for that raid (one to five, two by default; a two-night raid shares one set), from the raid page's
`Loot reserves` section or straight after answering; officers pick for others and, on a loot
table, open an item's `Reserves` window to block it or set its win limit. This map reaches
every state of the approved designs `design/118-reserve-picker` (picker) and
`design/131-loot-item-reserves` (item window) on a local run, with sample data only.

## Sub-features

- `reserve-section`: the raid page's `Loot reserves` section (none, saved, locked, not eligible,
  cancelled; officer `Reserves for` chooser).
- `reserve-window`: `Pick your reserves` / `Pick reserves for <member>`: slots, search, item
  details, save.
- `item-reserves`: the officer loot table's `Reserves` button, its window, the block
  confirmation and the `Not open to reserves` / `Win limit n` tags.

## How to get to it (user POV)

Member: `Members` → `Raid calendar` → a raid → `Loot reserves` (or answer Accept/Tentative and
the window opens). Officer: the same raid page; or `Officers` → `Loot tables` → a tier → a
row's `Reserves`.

## Fixture setup (once per run)

Preconditions: `../SKILL.md` Launch and Doctor PASS, shared rules in [the index](README.md).
Do these in order; later recipes rely on them. Record every raid's date and generated id in
`$EVIDENCE/notes.md`: dates and ids follow the day you seed, so never copy them from an old run.

1. **Loot.** Import Classic Onyxia's Lair with [Loot data for local verification](loot-data.md)
   (26 items). Record the tier's `/officers/loot/<id>` URL.
2. **A shared item.** As `officer` on that tier, type `Nefarian` in `BOSS NAME`, `Add boss`, then
   in `Add item: Nefarian` add `18205` (Eskhandar's Collar) and `17064` (Shard of the Scale).
   Both are already cached by the import, so no Wowhead request is made. Expect a `Shared`
   label on those rows in the picker and "Drops from Onyxia and Nefarian" in item details.
3. **Raids.** From the member calendar list, name these Onyxia's Lair raids (the seed's
   answers are random per run, so read Redtape's answer on each raid page):
   - *open raid*: upcoming, not a fixture, lock more than an hour away, Redtape has no picks.
     Use at least two, plus a third where Redtape has not answered (for `not-eligible`).
   - *past*: the finished fixture (two days ago); *cancelled*: "Raid leader is away.", ten days
     out; *bench*: twelve days out, full roster with stand-by. Redtape and Ledgerline are
     Accept on all three fixtures.
   A weekly raid locks two hours before its start; one that locks during your run moves to
   the `locked` state and drops out of block confirmations, which list unlocked raids only.
4. **A previous win.** As `officer` on *past*, in `Loot log` pick Deathbringer as the item,
   `Redtape · Warrior` as `WINNER`, `Loot reserve` as `METHOD`, then `Record`. Redtape's pickers
   then show Deathbringer `Previously won` and refuse it.
5. **Locked picks.** Still on *past* as officer, set `RESERVES FOR` to `redtape`, press
   `Change reserves`, pick Netherwind Crown as Reserve 1 and Sapphiron Drape as Reserve 2, `Save reserves`
   (officers may change picks after the lock).

### Sample holders (opt-in helper)

States with many holders or a list that changes underneath need other members' reserves.
Make them with the helper, which reads the raid's reserve targets and sends the window's own
`Save` request for each eligible member as the local officer stub:

```bash
npx tsx .pi/skills/verify-guild/run.ts reserve "$EVIDENCE" <raid id> <item id> HR|SR <count>
```

It runs Doctor first and talks only to this folder's server, so it works only against the
throwaway database. It never touches the officer or the `member` and `raid-lead` stub users
(Redtape, Paperclip), whose picks the recipes make through the window; it fills only an empty
slot, keeps the member's other pick, and leaves out anyone already holding the item or barred
from it by a win. The route still applies every rule: a cancelled raid refuses, while a locked
one accepts the officer's saves but its holders never appear in a block confirmation; the
helper fails with `Saved N of M …` when too few members are eligible. Each line names the
member and result; tee it into `$EVIDENCE`. Reload an open page to see the new holders.

## Removed-reserve toast on a character switch

After Launch, Doctor PASS and fixture setup steps 1–3, run this recipe **before fixture setup
step 4** records a Deathbringer win for Redtape. Use an upcoming open raid where the sample
member Redtape has accepted and is bringing Redtape. Use only this local sample raid:

1. As officer, in its Loot log record Deathbringer to `redtape · Carbonleaf` with method
   `Loot reserve`. Confirm the recorded row before proceeding. This is a sample award, not a
   proof that Carbonleaf held a reserve.
2. In `Loot reserves`, select `redtape`, open `Change reserves`, keep `Redtape · Warrior`,
   choose Deathbringer as Reserve 1 and save. Reopen the raid and confirm the saved reserve.
3. Turn on `Manage sign-ups`, open `Change what Redtape brings`, choose `Carbonleaf`, and
   save. Capture immediately after `Removed reserve` appears: the toast says
   `Removed reserve on Deathbringer: This character already won that item.` The local bot is
   disabled by default; no Discord message is sent.
4. For another viewport, switch back to Redtape and repeat steps 2–3. Use `resize 390 844`
   and `resize 1440 900` before the respective switch, and capture the toast with a screenshot
   immediately after the text appears. Reopen the raid to confirm the reserve was removed.

After the captures, continue with fixture setup steps 4–5. If a different method was
recorded, it may not count toward the win limit. Never use a real raid, account, database or
Discord bot for this recipe.

## Reserve count and shared nights (design 891)

As `officer` on `/officers/raids`, with the loot import from Fixture setup. Dates and ids follow
the day you seed; record them in `$EVIDENCE/notes.md`.

- **count-3.** `Edit raid` on an *open raid* → set `Reserves per member` to 3 (it sits under
  `Reserves allowed` and hides when that is off) → `Save`. As `member` the picker shows
  `RESERVE 1` to `RESERVE 3` and `0 of 3 picked`; fill all three → `3 of 3 picked` and, on an
  unpicked item, "This raid allows 3 reserves." with a disabled `Add` and "Remove one to add another." (each filled row has its own `Remove`); run
  `reserve … <raid id> <item id> HR 1` for sample holders (the helper fills Reserve 1 or 2 only).
  Lowering to 2 while a member holds three is refused naming them.
- **paired.** `Schedule raid` with a follow-up night (a Tuesday and the Thursday after). Set
  3 on either night: both change. As `member` accept both nights, pick on night 2, open night 1:
  the same picks, `both nights` badge, lock "two hours before the first night". `Cancel`
  night 1: night 2 says "Your picks now count for <night 2> only" and the lock moves to it.
  As officer, `By member` lists every holder on the pair, including someone signed up for
  night 2 only. `Remove` a member from one night: the window says their reserves stay.
- **legacy.** Only on this folder's local database (`npm run db:local`): set `"sharedReserves"`
  to false on a pair's rows, reload both nights: each shows "This pair was scheduled before
  reserves were shared" and its own picks; `Edit raid` then offers `Both nights` / `This night
  only` for the count.

## Picker states (design 118)

Sign in with `/dev/session?as=member&back=/members/calendar` unless a recipe says officer. The
first slot is `RESERVE 1`, the second `RESERVE 2` (a raid with a higher count has `RESERVE 3` to `RESERVE 5`). The helper's `HR` and `SR` arguments
identify those slots, not priority. Pick an item with: click the slot, `fill` the
`Search items` combobox, click the item's `option`, then `Choose as reserve 1` /
`Choose as reserve 2` in details. To clear the search, click it, `press Control+A`,
`press Backspace` (`fill` with an empty string does nothing).

- **after-signup.** Page of an *open raid* where Redtape's answer is not already Accept →
  click the `Accept` radio. With several characters,
  `Which character are you bringing?` opens first: keep `Redtape`, press its `Accept`. Expect
  `Pick your reserves`, "You're in for <day> — Onyxia's Lair" with `Undo`, both slots
  `Not picked`, the full list.
- **from-calendar.** Calendar list → another *open raid* row not already Tentative → its
  `Tentative` radio → confirm
  Redtape in the character question with `Tentative`. The window opens over the calendar,
  "Marked tentative for …". Close with `Not now`.
- **searching.** First run `reserve … <open raid> 16914 HR 4` and `… SR 7` (Netherwind Crown).
  Open the window, search `crown`, select Netherwind Crown: details show `11 reserved for this
  raid` and one `11 reserved` pill. Press the pill to list all names together. At 390 the details
  open as an `Item details` sheet.
- **details-empty.** Search `sinew`, select Mature Black Dragon Sinew: `0 reserved for this raid`,
  "No one has reserved this yet."
- **no-matches.** Search `zzz`: "No items match. Try another name.", `0 of 26 items`.
- **shared-item.** Optional `reserve … 17064 SR 3`; search `scale`, select Shard of the Scale:
  row label `Shared`, "Drops from Onyxia and Nefarian".
- **unavailable.** Choose Ancient Cornerstone Grimoire as Reserve 2, click Reserve 1, clear the
  search: the Grimoire row says `Picked as reserve 2` `Your other reserve` and its details disable
  `Choose as reserve 1` ("This item is ineligible …"); Deathbringer says `Previously won`.
  Press `Cancel` so nothing saves.
- **save-failed.** Pick Netherwind Crown as Reserve 1 and Sapphiron Drape as Reserve 2, then
  `emulate --network Offline`, take a fresh snapshot, press `Save reserves`: an inline alert
  "Couldn't save that — try again." and the picks stay. `emulate --network "Fast 4G"` after.
- **section-saved.** Press `Save reserves` again online: the window closes, `Reserves saved`,
  the section reads `YOUR RESERVES · REDTAPE · WARRIOR` with both items and
  `Change reserves`; press `Show who reserved what · N items` to open the list (re-snapshot and
  press again if it stays closed).
- **section-none.** A raid where Redtape is Accept with no picks (the seed's first raids
  usually are): "You haven't picked reserves for this raid." and `Pick reserves`. For the
  approved list underneath, add holders there with the helper first.
- **not-eligible.** A raid Redtape has not answered (or answered Absent): "You must be signed
  up for this raid to reserve items." and no button.
- **cancelled.** *cancelled* fixture: "This raid was cancelled." and no button.
- **locked.** *past* fixture as member: "Reserves are locked. Please contact an officer to
  request a change." with the picks from setup step 5 and no `Change reserves`.
- **officer-locked.** *past* as `officer`: the locked message plus `RESERVES FOR` and
  `Change reserves`; choosing `redtape` and `Change reserves` opens `Pick reserves for redtape`.
- **officer-for.** An *open raid* with the helper's holders, as `officer`: set `RESERVES FOR`
  to a holder (for example `codicil`), `Change reserves`: `Pick reserves for codicil` with
  `RESERVES FOR` and `CHARACTER`; select their item: "Picked as codicil's reserve 1" if it is
  in their first slot, or "Picked as codicil's reserve 2" if it is in their second.

## Item window states (design 131)

Sign in with `/dev/session?as=officer&back=<tier URL>`. Each row has `Reserves for <item>`.
Every `−`, `+` and switch press saves at once. Toasts go after 4 seconds, so press and
`screenshot` in one command; after `emulate`, a press or any other command, take a fresh
snapshot before the next click (an older handle can be silently ignored).

- **table-default.** The tier page after setup: every row has `Reserves`, Nefarian lists the
  two shared items.
- **settings.** `Reserves for Halo of Transcendence`: `Open to reserves` on, `WIN LIMIT` 1 with
  `Lower the win limit` disabled, the hint, `Done`.
- **settings-shared.** `Reserves for Shard of the Scale`: adds "Also drops from Nefarian. This
  setting applies there too."
- **limit-max.** In that window press `Raise the win limit` until 5. A press made while the
  last one is still saving is dropped, so pause about two seconds and re-snapshot until the
  count moves before pressing again. At 5: `+` disabled and " 5 is the most."
- **limit-lowered.** Lower the same way to 3, then press `Lower the win limit` once more and
  screenshot: the count reads 2 and "Win limit 2. Existing reserves stay."
- **save-failed.** `emulate --network Offline`, fresh snapshot, press `Lower the win limit`,
  screenshot: "Couldn't save that — try again." with `Retry`; the limit keeps its value.
  Reset with `emulate --network "Fast 4G"`.
- **blocked-direct.** `Reserves for Head of Onyxia` (no holders), press the switch and
  screenshot: switch off, limit greyed, "Blocked Head of Onyxia.", the row behind tagged
  `Not open to reserves`.
- **settings-blocked.** `Done`, reopen Head of Onyxia: switch off, "Blocked items can't be
  reserved, whatever the limit."
- **unblocked.** Press the switch and screenshot: "Head of Onyxia is open to reserves again.
  Removed reserves aren't restored."; tag gone.
- **table-changed.** Raise Ancient Cornerstone Grimoire to 2, then block it (no holders, so it
  blocks at once). With Shard of the Scale at a raised limit the table shows `Win limit n` on
  both of its rows and one `Not open to reserves` tag on the Grimoire, which truncates on one
  line at `resize 1280 900`.
- **block-confirm.** Holders of Judgement Crown (16955), one on a cancelled raid:
  `reserve … <bench> 16955 HR 1` and `… SR 1`; on *cancelled* as officer press
  `Restore raid`, run `reserve … <cancelled> 16955 SR 1`, then `Cancel raid` with Reason
  "Raid leader is away." and `Cancel the raid` (no bot runs locally, so nobody is messaged).
  Open `Reserves for Judgement Crown`, press the switch: `Block Judgement Crown?`, holders
  grouped by raid with a `Cancelled` tag, `Block and remove 3 reserves`.
- **block-stale.** With that confirmation open, `reserve … <bench> 16955 SR 1`, then press
  `Block and remove 3 reserves`: "The list changed since you opened this. Check it and confirm
  again." and the new holder; the button reads `Block and remove 4 reserves`.
- **block-failed.** Offline, fresh snapshot, press `Block and remove 4 reserves`, screenshot:
  the confirmation stays with "Couldn't save that — try again." and `Retry`. Back online, press
  it again: "Blocked Judgement Crown. Removed 4 reserves."
- **block-confirm-many.** For Vis'kag the Bloodletter (17075) run `reserve … 17075 HR 2` and
  `… SR 2` on *bench* and three *open raids* (16 holders, four raids), press its switch: the
  list scrolls inside the window with the title and buttons fixed. Capture at 390 too, then
  `Cancel`.
- **block-direct-stale.** Open `Reserves for Ring of Binding` (no holders), run
  `reserve … <bench> 18813 SR 1`, then press the switch: instead of blocking, the confirmation
  opens with the stale notice and `Block and remove 1 reserve`. `Cancel` it.

## Gotchas

- Holder counts, names and raid dates differ from the approved artboards; record them as
  dynamic differences. The approved list under the section is open, the build's is behind
  `Show who reserved what`.
- `fill` on a `combobox` sometimes needs a second try; re-snapshot and check its value.
- Never use `ax wait "<text>"` for a toast: it can hang past the shell's limit and lose the
  page. Use a fixed short pause and a fresh snapshot.
- Don't run the helper against staging, production or a raid you need untouched; it writes
  real reserves into this run's database.
