# Design: choose the role a sign-up brings

- Design issue: #714 (https://github.com/robpaolella/bureaucracy-forever/issues/714)
- Revision: 1
- Replaces: none. Builds on the merged `design/613-raid-standby/` (roster by role, Stand-by
  card, Over by N, give-up-slot Modal) and `design/559-raid-signups/` (Bringing select,
  Manage sign-ups switch).
- Source plan: tracking issue #713, decisions comment 7462586338, critique comment 7462641235.
- Base branch: `package/713-signup-role` (recorded in #714's Dispatch comment).

## Job and audience
A sign-up's role (Tank / Healer / DPS) can now be chosen, not only follow the character's
own role (#713 decisions 1–11).

- **Members** (often on phone, from a Discord link) pick in the one **Bringing** menu which
  character they bring and as what role, and are warned before a pick gives up a slot.
- **Officers**, with Manage sign-ups on, change what someone brings straight from that
  person's roster or stand-by row, see the result (role over its number, stand-by line) at
  once, and the person gets a Discord message.
- **Everyone** can tell from a row when someone plays a role that isn't their character's
  usual one.

Success: a member switches role in one pick; an officer fixes a roster in a pick or two
without leaving the page; nobody gives up a slot by accident.

## Covers
| Build issue | Part of this feature | Out of scope |
| --- | --- | --- |
| #719 | The member's Bringing menu (one line per character) and Role choice (when each shows, after close), the give-up and under-60 windows from it, how a row names a chosen role (roster and stand-by) | Officers' control; calendar list; Discord wording |
| #720 | The officers' control on roster and stand-by rows (Manage sign-ups on), its toast, the officer's own row, under-60 for officers, Over by N and stand-by moves after a change | Member menu; DM text (SYNC-SPEC #715) |

## Boundaries and visual authority
- `DESIGN.md` and the live site govern the look; `PRODUCT.md` the facts and voice. Every
  element reuses live markup from the host snapshots: Select/compact Select, Field label,
  roster row, Core tag, SourceBadge, StatusPill, Over by N pill and box, Stand-by card,
  Modal (`<dialog>`), radio-card pattern from the character-question window, the answer
  buttons' segmented pattern (for Role in version a), secondary/ghost/primary/danger buttons,
  Toast. Every emitted class exists in the compiled site CSS except `w-[248px]` (the officers'
  actions column header), added as a prototype helper; other prototype-only CSS is the
  switcher bar and the "menu drawn open" review aid.
- Must not change: Accept / Tentative / Absent, what Answer for them and Move to stand-by /
  Move to roster do (Robert asked, 2026-12-07, to tidy how the stand-by rows lay them out:
  see officer-manage), the Manage sign-ups switch, the summary card, the No response / Absent
  disclosures, guild-time rules (WoW Forever has no realm clock).
- **New kinds of element Robert is asked to approve:** the Role choice (version a: Tank /
  Healer / DPS buttons like Accept / Tentative / Absent; version b: a second menu), the
  officers' "Change" button in the row's actions and its window (one line per character,
  then Role), and in version b the "Playing Healer" tag on a row.
- Feature wording is real draft copy. The warning windows show the server's text, which
  SYNC-SPEC owns. Switching into a full role uses the contract sentence word for word
  ("Healers are full. Bringing Paper Trail gives up your Tank slot, and you'll go on stand-by
  for Healers.", SYNC-SPEC "Warning texts") and adds " as <Role>" only when the role isn't
  the character's own ("DPS are full. Bringing Red Tape as DPS gives up your Tank slot…").
  Two sentences are new and go to SYNC-SPEC #715 (sent to the conductor 2026-12-06): that
  " as <Role>" extension, and a core member switching role into a full role ("DPS are full.
  Bringing Red Tape as DPS gives up your core slot with Red Tape, and you'll go on stand-by
  for DPS. The core slot won't come back if you change your mind."), which the contract's
  core sentence (switching character) doesn't cover. Robert confirms them with the design.
- Game facts (Forever): roles per class follow #713 decision 2 (Warrior Tank/DPS; Paladin
  and Druid Tank/Healer/DPS; Priest and Shaman Healer/DPS; Hunter, Rogue, Mage, Warlock
  DPS). Character names are two-part, 2–12 letters each. Sample data only.

## States, themes and content
Theme `default` only. Every state renders at 390×844 and 1440×900. Viewer "redtape"
(member, 8 characters: Red Tape Warrior Protection tank, Quill Case Druid, Ink Tray Shaman,
Desk Stamp Paladin, Wax Seal Warrior level 54, Blot Ink, File Tab, Carbon Leaf) or
"ledgerline" (officer, core, 3 characters). Raid: Onyxia's Lair, 8:00–11:00 PM PST, Tank 3 /
Healer 10 / DPS 27.

| State slug | Role / situation | Content and exact wording | Actions / feedback |
| --- | --- | --- | --- |
| member-menu | Member, Accepted, on the roster | Bringing "Red Tape · Warrior"; options drawn open as a labelled review aid: one line per character, main first ("Wax Seal · Warrior · Level 54" under 60); Role: Tank / DPS (Warrior) | A character pick starts on that character's own role (Robert, Q8). Only when that role is full and would cost the member's slot, and the new character can play the role they hold, it keeps that role (no warning), so any character-and-role pair stays reachable; otherwise a full role warns |
| member-chosen | Brings Quill Case as Healer | Bringing "Quill Case · Druid", Role Tank / **Healer** / DPS; row line a: "Quill Case · Druid · **Healer**"; b: "Playing Healer" tag, line keeps "Balance"; place "You're on the roster as a Healer." | — |
| member-lone-druid | One character, a Druid | No Bringing menu; Role Tank / Healer / DPS only | — |
| member-lone-mage | One Mage | Neither (no choice) | — |
| member-closed | Sign-ups closed | Text "You answered Accepted" / "Bringing Quill Case as Healer" (just "Bringing Quill Case" on the default role) | — |
| member-error | Save refused | Toast "Couldn't save that — try again."; menu back on the saved choice | — |
| warn-role-full | Pick into a full role | Modal "Give up your slot?" "DPS are full. Bringing Red Tape as DPS gives up your Tank slot, and you'll go on stand-by for DPS." | **Keep my slot** (focused) / **Confirm** |
| warn-core | Core member, full role | "Give up your core slot?" "DPS are full. Bringing Red Tape as DPS gives up your core slot with Red Tape, and you'll go on stand-by for DPS. The core slot won't come back if you change your mind." | same |
| warn-under-60 | Pick Wax Seal (54) | "Bring Wax Seal?" "Wax Seal is level 54, not yet 60. Bring Wax Seal anyway?" | **Keep Red Tape** / **Bring Wax Seal** |
| officer-view | Officer, Manage off | Own Bringing and Role; rows read-only (no control) | — |
| officer-manage | Manage on | "Change" button before "Move to stand-by" on every Accept/Tentative roster row with more than one choice (rows without one keep the space, so buttons line up); none on a lone Mage/Rogue/Hunter/Warlock. Stand-by rows (Robert, 2026-12-07: "how ugly the Stand-by list is starting to look … You decide"): with Manage on, the answer shows once, in its Answer for them select (the separate answer line hides), and the row's actions sit in one full-width line under the name, in the roster's order: Answer for them (fills the space) · Change · Move to roster; a row without Change keeps an invisible one so every Move to roster lines up at the right edge; rows get more room (12px above and below). Same 44px controls, no new kinds of element | — |
| officer-choosing | Changing docket | Window "What is docket bringing?": Character (one line each: name, class, level under 60), Role for the picked character (a: buttons; b: menu), "docket gets a Discord message saying what they're bringing." | Cancel / Save |
| officer-over | docket Healer → DPS, DPS full | Toast "docket now brings Docket Seal as DPS" / "They'll get a Discord message."; DPS "28 of 27 slots", Over by 1 pill and box; addendum (first Accept) fills the Healer slot. The window warns first: "DPS are full. docket keeps a slot, so DPS will be over by 1." | — |
| officer-standby | notary on stand-by → No Tary as DPS | Toast; notary moves to the end of the DPS line. The window: "notary moves to the end of the DPS stand-by line." | — |
| officer-reserves | binder → Bin Ding | Toast adds "Removed soft reserve on Ring of Binding: This character already won that item." | — |
| officer-own-warn | Officer's own row into a full role | Member rules: "Give up your core slot?" with the core wording | Keep my slot / Confirm |
| officer-under-60 | Officer picks Wax Seal for redtape | Q1: the go-ahead inside the window: "Wax Seal is level 54, not yet 60." and the Save button reads "Bring Wax Seal" | — |
| officer-error | Save refused | Toast "Couldn't save that — try again." | — |
| officer-closed | Sign-ups closed | Officer control stays until the raid starts | — |
| officer-max | Longest content | 32-character Discord name (wraps in the window title), 8 characters with 12+12-letter names, a level 41 character | Wrapping, window scrolls with the actions in view |

Not applicable: loading (unchanged), no permission (socials/logged out unchanged), raid
started (control gone, as today's Manage controls), empty roster (unchanged live empty
state: with no sign-up rows there is no row to name a role on or to change; the viewer's
own Bringing menu appears only after they Accept or are Tentative, which puts them on a row). Keyboard: native select, buttons,
radios in `<dialog>` with `showModal()`; Esc cancels; the safe choice is focused in warning
windows; the selected character is scrolled into view; the window's consequence note is
`role=status` and sits above the actions so it stays visible when the list scrolls.

## Host snapshot and offline proof
- Verification skill: `.pi/skills/verify-guild/SKILL.md`. Source commit `64039fd`
  (`origin/package/713-signup-role`).
- Commands: `export EVIDENCE=$(mktemp -d /tmp/verify-guild-XXXXXX)` → `npx tsx
  .pi/skills/verify-guild/run.ts launch "$EVIDENCE"` (Doctor PASS, local Docker database
  from `npm run db:local`) → member and officer (Manage sign-ups on) raid pages captured
  with the pinned serializer → `npx tsx .pi/skills/verify-guild/run.ts cleanup "$EVIDENCE"`
  (Cleanup PASS) → offline reopen in a named `chrome-devtools-axi` session with `emulate
  --network Offline` at 390 and 1440. Evidence `/tmp/verify-guild-TCBUTi` (launch.txt,
  cleanup.txt, live-/offline-{member,officer}-{390,1440}.png, offline-network.txt: file and
  data: only).
- Route and roles: `/members/calendar/<id>` (seeded Onyxia's Lair) as member redtape and as
  officer ledgerline with Manage sign-ups on.
- Versions: generated from the hosts' head (styles, fonts, CSP allowing inline script),
  headers and footer; links inert; all states rendered by a local script with sample data.
  Offline proof of the versions (2026-12-06): opened from disk with network Offline
  (session `d714-offline`); the state switcher changed state, URL and `data-state`; member
  pick into a full role opened the warning and Confirm moved them to stand-by; an officer
  pick of an under-60 character opened its window; b's Change → DPS → Save showed the toast
  and Over by 1. Revision after Robert's feedback (2026-12-06), offline again: a character
  pick kept the role and a Role pick into a full role warned (Keep restored it); the
  window's character and role picks, its notes and Save worked in both versions; no http
  requests. Network log: the file and data: URIs only
  (`/tmp/design-review-FCfWHl/offline-network.txt`).
- Host parts used (the `hosts/` snapshots were removed at freeze, 2026-12-08, after the final
  offline check of `index.html`: member pick kept Tank and a full role warned, the stand-by
  Change opened its window, the state switcher updated the URL and `data-state`, no requests
  other than the file and data: URIs): `hosts/raid-officer.html` — `<head>`,
  `<header>`, `<footer>`, raid head `section.flex.flex-col.gap-4.md:flex-row`, roster row
  `li.flex.min-h-11`, `aside` summary `aria-labelledby="raid-summary"`, Stand-by
  `aria-labelledby="standby-heading"`, the character-question `<dialog>`;
  `hosts/raid-member.html` — member `<header>` and head. Class strings from
  `RaidResponse.tsx`, `RosterByRole.tsx`, `StandbyCard.tsx`, `AnswerFor.tsx`,
  `GiveUpSlotModal.tsx`, `CharacterQuestion.tsx`, `ui/Toast.tsx`, `ui/Button.tsx`; copy from
  `content/raid.ts`, `content/calendar.ts` (SAVE_FAILED), `content/reserves.ts`.

## Confirmed decisions
Robert's feedback on the first versions, 2026-12-06: "The drop-down double or
triple-listing a single character to represent multiple roles is not good at all. It needs
to just be a single line for each character and the role selection should be handled
another way. And all these drop-down boxes on the officer side are offset to one another.
It's getting messy. This role selection needs to be truncated somehow, not create a major
list for people." This replaces D1's single menu, D2's combined labels and the "Bringing"
label for a lone Druid (Q3): Bringing lists one line per character and a separate Role
choice shows only the character's roles; officers get no menus on rows, only an aligned
Change button and a window.

Robert, 2026-12-06 in the design-714 tab ("Q1. Yes. Q2. Yes. Q3. Yes."):
1. Officers picking someone's character under level 60 get the same "Bring X?" go-ahead
   members get.
2. Officer toast: "<user> now brings <Character> as <Role>", detail "They'll get a Discord
   message." plus any "Removed … reserve on …" lines.
3. A lone Druid sees the menu; the label stays "Bringing". (Superseded: a lone Druid now
   sees only the Role choice.)

Settled by the session and shown to Robert without objection:
- D1 The Bringing menu stays a native select in the same place, wider (full width on
  phone, 360px on desktop), with Role under it.
- D2 (superseded by Robert's feedback) Combined labels "Leafy · Druid · Healer (default)".
  Now: Bringing keeps today's "Name · Class" (plus "· Level N" under 60), and Role lists the
  character's roles in Tank, Healer, DPS order.
- D3 After close: "Bringing Leafy as Tank", just "Bringing Leafy" on the default role.
- D4 The officer's own row follows member rules (give-up window); others' rows get no
  warning; "Over by N" and the stand-by line as today.
- D5 The officers' control only with Manage sign-ups on, on Accept/Tentative rows with more
  than one choice.

## Real-site experiment
None.

## Decisions between the versions
Robert, 2026-12-07 ("I like version A … 6. I like A. 7. I like A. 8. Priority 1 when
switching to a new character should be the primary role of that character first. 9. Yes,
I like it. 10. Yes, approved. 11. Confirmed."):
- A. Row naming: **a**, the role replaces the spec in the row's line ("Quill Case · Druid ·
  **Healer**").
- C. Role choice: **a**, Tank / Healer / DPS buttons, in the member's head and the
  officers' window.
- D. Switching character starts on that character's own (primary) role. In the officers'
  window that is the whole rule (Save is a separate step; the note warns before it). In
  the member's head a pick saves at once, so a strict rule would trap a member: Red Tape
  (Tank slot) wanting Quill Case as Tank would pick Quill Case, land on DPS, hit "DPS are
  full", and have no way to reach Quill Case as Tank. So, second priority (Robert's
  question 12, confirmed 2026-12-08 "This all looks good. Build it."): if the own role is
  full and would cost the slot, and the new character can play the role held, keep that
  role (no warning); the member then picks the full role deliberately.
- The officers' Change button and window, and the two new warning sentences: approved.
- Dropping what only the first versions had: confirmed.

## Open decisions
None. Robert approved the design on 2026-12-08: "This all looks good. Build it." The
approved prototype is `index.html`; screenshots in `screenshots/approved/` (40, every state
at 390 and 1440), every final version in `screenshots/all/`, and the first versions in
`screenshots/first-versions/`.
