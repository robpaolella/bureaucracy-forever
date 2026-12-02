# Design: raid sign-ups with Stand-by, core members and roster lock-in

- Design issue: #613 (https://github.com/robpaolella/bureaucracy-forever/issues/613)
- Revision: 1
- Replaces: none. Builds on the merged `design/559-raid-signups/` (raid page lists,
  Manage sign-ups switch, radio-card Modal) and changes one of its placements (Nudge, below).
- Source plan: #609 decisions comment 7247512740 (decisions 1–29), critique comment
  7247555895 (findings 1–13), officer handout 7247572959.
- Base branch: `package/609-raid-standby` (recorded in #613's Dispatch comment).

## Job and audience
Raids have a fixed number of slots per role (Tank / Healer / DPS). #609 replaces the
"Bench" with **Stand-by**: anyone signed up but not in a slot waits in line per role, and the
first raider Accept moves in when a slot opens. Officers pick **core members** per raid (one
character per member); a core character holds a slot in its role until **roster lock-in**
(default 24 hours before the start), even before its member answers.

- **Members** (on phone, often from a Discord link) need to see at a glance whether they are
  in, held as core, or on stand-by, and must be warned before an answer or a character
  change gives up a slot.
- **Officers** need each role's filled and free slots, who is core, who waits in what order,
  and must be able to move people between the roster and stand-by, and to set the core list
  and lock-in time when scheduling or editing a raid or series.

Success: nobody gives up a slot by accident, members know where they stand in one sentence,
and officers can fill or swap a slot without leaving the raid page.

## Covers
| Build issue | Part of this feature | Out of scope |
| --- | --- | --- |
| #620 | Raid page (roster by role with slot counts, Core tag, your-place line, summary card with Roster lock-in and Sign-ups close, Stand-by list, officer Move to stand-by / Move to roster, Nudge core members), calendar list row (your place, counts), the warning Modals on the raid page and calendar row | Bot DMs and thread posts (SYNC-SPEC, #614); loot log card (unchanged) |
| #621 | Core members picker and Roster lock-in field in Schedule raid and Edit raid, the scope choice for series raids, row notes, Tentative removal confirm; series form (New series) with lock-in and picker, "Lock sign-ups" renamed "Sign-ups close" | Server rules (who moves in, reminders); migrations |

## Boundaries and visual authority
- `DESIGN.md` and the live site govern the look; `PRODUCT.md` the facts and voice. Every
  element reuses live markup from the host snapshots: roster rows, SourceBadge, Tag,
  StatusPill, SegmentedControl, meters, Field/Select/number inputs, Toggle, Modal with radio
  cards, ghost/danger/primary buttons, Toast. The generator checks every emitted class
  exists in the compiled site CSS (289/289); the prototype-only CSS is limited to the
  switcher bar and four layout helpers the compiled CSS happens to lack
  (`md:gap-x-6`, `md:gap-y-3`, `md:basis-full`, `md:basis-auto`, a 148px header spacer).
- Must not change: the answer buttons, Bringing select, Answer-for-someone form, Manage
  sign-ups switch, the No response / Absent disclosures, the loot log card, the dates and
  guild-time rules (WoW Forever has no realm clock; times say "guild time").
- **New kinds of element Robert is asked to approve:** the Core tag (teal outline Tag
  variant), the Stand-by card in the sidebar (where Bench was), the "Over by N" warning
  pill and box (officers), the status pill beside "your place" (and on calendar rows), the core members
  picker (a button per role, each opening a checklist window), the scope radio group, and the inline Tentative-removal confirm.
- Feature wording is real draft copy and follows #614's SYNC-SPEC draft (PR
  https://github.com/robpaolella/bureaucracy-forever/pull/628, §8 "Placement sentences"
  and "Warning texts") word for word, with one deliberate difference: the site says
  "Answering Absent gives up…" where Discord says "Declining…", because the site's button
  is Absent (D7).
- Sample data only: invented Discord names and Forever-style two-part character names
  (2–12 letters each); no real member data.

## States, themes and content
Theme: `default` only (the site has one theme). Every state renders at 390×844 and
1440×900. Viewer "redtape" (member, Red Tape, Priest Holy) or "ledgerline" (officer). Raid:
Onyxia's Lair, Thu Dec 3, 8:00–11:00 PM PST, needs Tank 3 / Healer 12 / DPS 25 (40 slots);
~30 core characters; lock-in Wed, Dec 2 · 8:00 PM PST; sign-ups close 6:00 PM PST.

| State slug | Role / situation | Content and exact wording | Actions / feedback |
| --- | --- | --- | --- |
| member-in | Member in a slot, not core | "You're on the roster as a Healer." Own row tinted with "(you)" | Tentative/Absent open the warning |
| member-standby | Accepted, Healers full | "Healers are full. You're on stand-by; we'll message you if a slot opens." | — |
| member-tentative | Tentative, not core | "You're Tentative, so you're on stand-by. Switch to Accept when you can make the whole raid." | — |
| member-core | Core, not answered | "Your core slot with Red Tape is held for you until roster lock-in. Accept to keep it." Row reads "Not answered" | Accept keeps it |
| member-core-in | Core, Accepted | "You're on the roster in your core slot with Red Tape." | Absent / character change warn |
| member-core-tentative | Core, Tentative | "You're Tentative and keep your core slot with Red Tape until an officer decides." | — |
| member-none-left | Not answered, all 40 filled | "Accept to join stand-by; we'll message you if a slot opens." (site-only; Discord has no pre-answer line) | — |
| member-social | Social rank on stand-by | "You're on stand-by; we'll message you if an officer gives you a slot." | — |
| member-no-core | Raid with no core members | No Core tags, no Roster lock-in block, no Nudge | — |
| member-after-lockin | After lock-in | Lock-in block: "Core slots nobody answered for have opened up."; freed slots went to the first Accept per role | — |
| member-closed | Sign-ups closed, on stand-by | "Sign-ups are closed", read-only answer summary + your-place line | — |
| member-cancelled / member-done | Cancelled / finished | As live, with "N of 40 slots filled" | — |
| officer | Officer, Manage off | Roster heading "38 of 40 slots filled · 3 core not answered", **Nudge core members**; role headings "Healer 12 of 12 slots" | Nudge → toast |
| officer-manage | Manage on | Answer selects; **Move to stand-by** on slot rows (own line on phone), **Move to roster** on stand-by rows; stand-by numbered in line order per role | Opens Modal / toast |
| officer-sheet | Phone officer sheet | Manage sign-ups hint "Shows answer controls and moves on each row and on stand-by." | — |
| officer-move-standby | Move a non-core slot holder | Modal "Move notary to stand-by?", "Who gets the Healer slot" radio cards in line order, first raider Accept preselected with "Next in line"; "notary gets a Discord message and stays on stand-by until an officer moves them back." | Cancel / Move to stand-by → toast naming both |
| officer-move-core | Move a core member | Adds "addendum's core slot with Oakley Brin ends." | as above |
| officer-move-nobody | Nobody waiting in that role | "Nobody is on stand-by for DPS, so the DPS slot opens. The next DPS who accepts takes it." | as above |
| officer-over | More slot holders than slots | Heading "Healer 13 of 12 slots" with a warning pill "Over by 1"; warning box under it: "13 Healers hold 12 slots, so Healers are over by 1. Move someone to stand-by, or add a Healer slot in Edit raid."; summary row gets the same pill and a warning-coloured meter (officers only, D3; prominence per Robert 2026-11-30) | — |
| officer-standby-empty / officer-no-core / officer-after-lockin | Edge states | "Nobody on stand-by."; no core UI; lock-in passed | — |
| officer-max | Longest content | 32-character Discord names, 12+12 character names, 11 on stand-by | Wrapping |
| warn-tentative / warn-decline | Slot holder gives up a slot | Modal "Give up your slot?" "Switching to Tentative gives up your Healer slot. It may go to someone on stand-by." / "Answering Absent gives up your Healer slot. It may go to someone on stand-by." | **Keep my slot** (ghost, focused) / **Confirm** (danger) |
| warn-role-full | Character change into a full role | "Tanks are full. Bringing Paper Trail gives up your Healer slot, and you'll go on stand-by for Tanks." | same |
| warn-core-switch | Core member changes character | "Give up your core slot?" "Bringing Paper Trail gives up your core slot with Red Tape. Paper Trail signs up like anyone else, and the core slot won't come back if you change your mind." | same |
| warn-core-decline | Core member answers Absent | "Answering Absent gives up your core slot with Red Tape. It may go to someone else, and it won't come back if you change your mind." | same |
| warn-calendar | Same warning from a calendar row | Modal adds the raid line "Onyxia's Lair · Tue, Dec 1 · 8:00 PM PST" | same |
| calendar-member | Calendar list | 6 rows: in, core held, stand-by, no slots left, Tentative stand-by, unanswered; counts are slots filled | — |
| schedule-new / schedule-core | Schedule raid | Core members fieldset after Needed: hint "Optional. Each core character holds a slot in its role until roster lock-in. One character per member."; one button per role ("Tanks", "Healers", "DPS", each "N of M picked" and an "Over by N" pill when over) with the picked character names under it and any pick notes; Roster lock-in (hours before) field after the sign-ups-close toggle, hint "Lock-in at 8:00 PM guild time on Wed, Dec 2 (8:00 PM yours), 24 hours before the start. Can't be later than sign-ups close." | — |
| schedule-role | Healers window | Window "Core Healers", "10 of 12 picked", "Raiders, Trials and Officers. One character per member.", filter field, alphabetical checklist of eligible Healers (Raider, Trial, Officer ranks; Trial/Officer named on the row; no Socials), a member's other character disabled with "Docka Wren is picked as Healer"; **Done**. Full screen on phone, a Modal-sized window on desktop, over the form | Tick/untick update the counts at once; Done, Esc or the backdrop return to the role button |
| schedule-core-warnings | Picker warnings | Healers window with "Over by 1" pill and box "13 core Healers for 12 slots. Core members always get in, so Healers will be over by 1." (same box on the form); overlap note on Mira Sollen | — |
| edit-core-notes | Edit raid, picks with answers | Notes per row: overlap (warn), signed up with another character (warn), declined (stop), on stand-by (muted) | — |
| edit-remove-tentative | Removing a Tentative core member | In the Healers window, inline confirm "addendum is Tentative. Removing Oakley Brin moves them to stand-by." Keep / Remove | — |
| edit-lockin-error | Lock-in later than close | Field invalid: "Lock-in can't be later than sign-ups close, 2 hours before the start. Use 2 hours or more." | — |
| edit-series-scope | Series raid, core list changed | "You changed the core list. This raid is part of the Thursday Onyxia's Lair series." radio group "This raid only" / "This and future raids" (with "Also changes the series' list, so raids it makes later use it."), then Save changes | — |
| form-refused | Save refused | "Couldn't save that — try again." (role=alert) | — |
| series-form | Officers' planner, New series | "Sign-ups close (minutes before)" (renamed from "Lock sign-ups"), "Roster lock-in (hours before)", the picker, and "Every raid the series makes copies this core list. Change it on one raid later with Edit raid." | — |

Not applicable: loading (existing skeletons unchanged), no permission (socials and logged-out
visitors keep today's 404/login; unchanged, as in 559), empty roster (unchanged live empty
state). Keyboard: every control is a native button/select/input/radio/checkbox; Modals use
`<dialog>` `showModal()` with focus on the safe choice (Keep my slot, or the preselected
radio); meters keep `role=meter` with value text; stand-by numbers have "Place N" labels.

## Host snapshot and offline proof
- Verification skill: `.pi/skills/verify-guild/SKILL.md` (Launch, Doctor, offline snapshot,
  Cleanup). Source commit `6a4e10a` (`origin/package/609-raid-standby`).
- Commands: `export EVIDENCE=$(mktemp -d /tmp/verify-guild-XXXXXX)` →
  `npx tsx .pi/skills/verify-guild/run.ts launch "$EVIDENCE"` (Doctor PASS, local Docker
  database seeded by `npm run db:local`) → captures with the pinned serializer → `npx tsx
  .pi/skills/verify-guild/run.ts cleanup "$EVIDENCE"` (Cleanup PASS) → offline reopen in a
  named `chrome-devtools-axi` session with `emulate --network Offline`. Evidence:
  `/tmp/verify-guild-XR2I0f` (launch.txt, cleanup.txt, live-*/offline-* at 390 and 1440,
  offline-network.txt: only the file and data: URIs).
- Routes and roles: `/members/calendar/<id>` (seeded Onyxia's Lair, Thu Dec 3, reached by
  clicking the second list row) as member and as officer with Manage sign-ups on;
  `/members/calendar` as member; Edit raid dialog as officer; `/officers/raids` New series.
- Offline: raid pages, calendar and planner match live (AE < 6k px); edit-raid differs only
  by the dialog's position (it serialises as an in-flow `<dialog open>`; the versions call
  `showModal()`).
- Versions: generated from the hosts' header, footer and first `<style>` (fonts + compiled
  Tailwind); links are inert; CSP `default-src 'none'` with inline script/style and data:
  fonts/images. Offline proof of the versions (2026-11-29): both opened from disk with
  network Offline at 390 and 1440, state switcher changed state, URL and `data-state`, a
  Modal opened, fonts loaded; the network log shows only the file and data: URIs
  (`/tmp/design-review-J93ukj/offline`).
- Host parts used (snapshots removed at freeze, step 8): `hosts/raid-officer.html` — raid head `section.flex.flex-col.gap-4`,
  layout `grid gap-6 md:grid-cols-[minmax(0,1fr)_380px]`, `section[aria-label="Officer
  actions"]`, roster row `li.flex.min-h-11`, disclosures `aria-controls="list-absent"`,
  `aside[aria-labelledby=raid-summary]`, `section[aria-labelledby=bench-heading]`, the
  character-question `<dialog>`; `hosts/raid-member.html` — member head and summary;
  `hosts/calendar.html` — `ol.flex.flex-col.gap-3 > li`; `hosts/edit-raid.html` — the
  `<dialog open>` form fields; `hosts/planner.html` — the New series `form`. Header/footer
  from the raid hosts.

## Confirmed decisions
Robert, 2026-11-28/29 in the design-613 tab:
1. Rename "Sign-ups lock" (raid summary) and "Lock sign-ups (minutes before)" (series form)
   to **"Sign-ups close"**; "Sign-ups are locked…" becomes "Sign-ups are closed…". ("Sure.")
2. **Everyone** sees which characters are core (Core tag on roster rows). ("That's fine.")
3. The lock-in time shows to **everyone, only on raids with core members**. ("Everyone is fine.")
4. Free slots: the count in the role heading ("· 2 open"), 2026-11-30 ("Just pick whatever
   you recommend for 4").
5. Core pickers list Raider, Trial and Officer ranks, never Socials ("Trial and Officer are
   also fine to add").
6. The core picker is a button per role opening that role's checklist window, with picked
   names listed under each button ("This looks good"; replaces both earlier pickers).
7. "Over by N" is made prominent for officers: warning pill, warning box, warning meter
   ("Whatever you think is fine").

Settled by the session and shown to Robert without objection:
- D1 Warnings use the existing Modal on the raid page and calendar row; buttons **Keep my
  slot** / **Confirm** (same as Discord).
- D2 Officer "Move to stand-by" opens a Modal listing that role's stand-by in order, the next
  in line preselected; no "leave it open" choice (it opens only when nobody waits).
- D3 Each role shows filled and free slots; "over by N" only for officers.
- D4 Stand-by: members see names alphabetically, no numbers; officers see the numbered
  order per role.
- D5 Lock-in: hours-before number field, default 24, hint shows the time in guild and own
  time and "can't be later than sign-ups close".
- D6 "This raid only / This and future raids" only in Edit raid on a series raid when the
  core list changed.
- D7 Wording drafted here and matched to #614's SYNC-SPEC (site says "Answering Absent"
  where Discord says "Declining").

Shared by both versions (session choices, to tell Robert):
- **Nudge moves** from the No response heading (559) to the roster heading as **Nudge core
  members** (officers, open raids, before lock-in, only while core members haven't
  answered), because unanswered core members now sit in their role's slots, not in No
  response.
- Summary card: "N of 40 slots filled", per-role meters, "N on stand-by · web · Discord",
  Roster lock-in block (core raids), Sign-ups close block. Socials get Absent too (#609
  decision 1). Removing a Tentative core member confirms inline in the picker row (no
  nested Modal).

## Real-site experiment
None.

## Decisions between the versions
All settled; the approved `index.html` combines them (see `decisions.md`):
- A. Free slots: the count in the role heading ("· 2 open").
- B. Stand-by: a sidebar card where Bench was, grouped by role.
- C. Your place: status pill + sentence on the raid page; pill beside the raid name on
  calendar rows.
- D. Core picker: a button per role opening that role's checklist window (Robert's design).
- E. Series scope: radio group under Core members, then one Save.
