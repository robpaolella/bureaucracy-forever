# ADDON-SPEC — site, loot add-on and helper

The contract between this site, the officers' in-game loot add-on
(`bureaucracy-forever-addon`) and its desktop helper (`bureaucracy-forever-helper`).
It lives here only. `SYNC-SPEC.md` is the site–bot contract and is not part of it.
Change this file in the same PR as any code that changes a format, and bump
`formatVersion` when an old reader would misread the new one.

The raid question's saved-data values (`activeBy`: `none`, `chosen`, `off`) and the `P`
and `S` messages (section 10) replace the earlier `auto`/`override` and add to an
add-on and helper that have not shipped, so no old reader exists and `formatVersion`
stays 1. Once either ships, a change like this bumps it.

**Format version: 1.** Sections 1–8 (part A) cover identity, the reserve snapshot,
operations and the helper API. Sections 9–12 (part B) cover the raid chat line (a line
people read from add-on 2.0.0; a line a helper reads from older add-ons), hidden
messages (officers' sync and the loot session), boss attribution and copy-out text.

Words: **site** is this app; **add-on** runs inside the game; **helper** runs on an
officer's computer and moves data between the two; **officer** is a member whose Discord
roles give officer access (`lib/auth/roles.ts`), **or** an in-guild Raid Lead with member
access and stored rank `RAID_LEAD`, while `DISCORD_ROLE_RAID_LEAD` is configured
(`lib/raid-lead.ts`). Pages and key management use the session's member role;
keys, uploaded senders and snapshots check the stored `MEMBER` role. In this contract, "officer" includes those Raid Leads for loot access;
it does not promote their stored role or their Discord role. Times are UTC, written as Unix seconds
in the add-on's data and in the helper API. The site shows guild time.

## 1. How the pieces talk

The game lets an add-on do very little (proved in the beta): it can read text an officer
pastes into a box, show text to copy out, send hidden add-on messages to other add-ons,
send a chat line only from an officer's click, and save its data to a file
(`SavedVariables`) when the game saves. An outside program can write a Lua file in the
add-on's folder, which the game re-reads on `/reload`. So:

```
site ──snapshot──▶ officer pastes it into the add-on        (or)
site ──▶ helper ──inbox file──▶ add-on  (after /reload)

add-on ──SavedVariables file──▶ helper ──operations (HTTPS)──▶ site
add-on ──copy-out text──▶ officer pastes it on the site     (part B)
```

Before add-on 2.0.0 a raid (or party) chat line also carried an award to a helper
(section 9). From 2.0.0 the line is for people only: **awards reach the site only by the
add-on's upload** (the saved file the helper reads after `/reload` or logout), and there
is no live route (9.0).

Everything crossing a boundary is **data**. Section 8 says how it is read.

## 2. Raid and site identity

Every award, operation, saved record and older add-on's machine-readable chat line (9.1;
the add-on 2.0.0 line has no machine part, 9.0) carries the **raid id** (chat lines
carry the short **raid code** instead) and the **environment**: `production` or
`staging`. The site knows its own environment (`isStagingDeployment` in
`lib/deploy-env.ts`).

- A site rejects a record whose environment is not its own (`wrong-environment`) and a
  record for a raid it doesn't hold (`unknown-raid`). Staging and production data can't mix.
- The raid code is `P` or `S` (production or staging) followed by the last five characters
  of the raid id, upper-case: raid `cm9xr2k4a0001` on staging is `SA0001`. It only picks
  the raid out of what an add-on has loaded; the full id is always in the data.
- **The add-on's active raid** is the one raid its awards go to. The add-on holds the
  snapshots of several raids (the inbox's, section 7.3, and any pasted, 3.2), and an
  officer chooses the active one by answering a question when a run starts (2.1). The
  choice is shared by every add-on in the group. A run that is *not a guild run* has no
  active raid and records nothing. The helper has no part in the choice. The add-on
  asks first before an officer moves off a raid that has awards.
- **No active raid:** awards made with none (before the question is answered, or after
  "Decide later") are held as **no raid**. This is the one exception to "every record
  carries a raid id and environment": they sit in a separate `noRaid` list in the
  add-on's saved data, without `raid` or `env`, and are never uploaded or sent as chat.
  An officer attaches them to a raid, which adds that raid's `raid` and `env` (and moves
  them to the awards list) and keeps their keys, or **discards** them after a
  confirmation. A discarded award is deleted from the add-on's saved data; it was never
  uploaded, so nothing reaches the site.
- **The helper's raid list** (section 7.5) is every upcoming raid, so the inbox can carry
  the snapshot of each. It is not a choice: the helper only shows the add-on's current
  pick (2.1).

### 2.1 Choosing the active raid

An officer confirms the raid at the start of each run; the add-on never picks it silently.
The question is built on the **instance number**, never on a name. Zone and dungeon names
are translated on other clients and spelled differently in game and on the site, so no
rule here compares a name.

- **The instance number.** A raid's `instance` (3.1) is an integer taken from its raid
  template: the instance id that `GetInstanceInfo()` returns in game (its 8th return
  value, the same in every client language). **Confirmed in game for a dungeon:** the
  Hall of Thanes is 3065 (`GetInstanceInfo()`'s 8th value, shown in the Sync tab; Robert,
  2026-10-16, build 1.60.1.70374). **Raid instances are still unchecked on the WoW Forever
  client (Interface 16001)** until raids open (the add-on's checkpoint 6); the add-on's
  task checks them before relying on this section for a raid.
  A template with no instance number gives a raid with no `instance` field (the field is
  absent, 7.3 rule 2), and such a raid is never suggested.
- **A candidate** for an instance is a raid, from the inbox or pasted, that has that
  `instance`, is not cancelled, and is **under way** or **starts within 12 hours** (the
  same test as section 7.5, using `startsAt` and `durationMin`).
- **The suggestion.** With exactly one candidate, it is the suggestion. With several, a
  raid under way beats one that has not started; among raids that have not started the
  soonest start wins, so back-to-back raids for one instance hand over when the first
  ends. Two or more candidates **both under way** give no suggestion. Two or more candidates that have not started and
  share the soonest start time give none either; a tie at a later start does not matter
  (A and B both at 8pm, C at 9pm: none; A at 8pm, B and C both at 9pm: A). With no candidate
  there is none either. The suggestion only pre-selects a row in the question; it never
  becomes the active raid by itself.
- **The question.** When an officer's add-on, as the *chooser* (below), sees its
  player enter an instance, it asks **"Is this a guild run?"** with three answers, in
  two cases:
  - entering a **raid instance** (`GetInstanceInfo()` instance type `raid`) while in a
    raid group: asked with or without a candidate;
  - entering **any other instance** (instance type neither `none` nor `raid`, so a
    dungeon) while in a group, a party or a raid group: asked **only when that instance
    has a candidate**. A dungeon with no candidate asks nothing and the selection stays.
    The rule matches any non-raid instance type, not `party` alone, so it does not depend
    on what the Forever client reports for a dungeon (only its instance number is
    confirmed). It is broader than dungeons: a battleground or arena would ask only if a
    loaded raid named its instance number, which no guild template does. An instance
    with no number, or with no type, asks nothing.

  The answers, the suggestion and the chooser are the same in both cases:
  - **No.** The group is **not a guild run**. Every add-on in the group goes quiet: no
    loot pop-up, no chat lines, nothing recorded, saved as an award or sent (not even as
    "no raid"). It lasts until the add-on leaves the group.
  - **Yes**, then **"Select the raid event"**, listing the loaded raids (inbox and
    pasted) with the suggestion pre-selected, or none pre-selected when there is no
    suggestion. With no candidate, the question shows the instance number and name
    from `GetInstanceInfo()` (the name is for people only, so an officer can type the
    number into a custom raid's template on the site) and lists the raids anyway.
  - **Decide later.** The active raid stays as it was (none at the start, so awards are
    held as no raid). The Sync tab says the raid is not chosen yet. The question comes
    again on the next entry where the question applies (a raid instance, or a dungeon
    with a candidate), the same instance included.
  If master loot is off, the question says so.
- **The chooser.** Exactly one add-on in the group asks, so add-ons never disagree: the
  **loot master**, if master loot is on and they run the add-on; otherwise the **raid
  leader** (in a party, the party leader), if they run the add-on; otherwise the add-on user who comes first by name
  order (the names as the game shows them, compared byte by byte). Anyone running the
  add-on counts as an officer here: the chooser is picked among the people running the
  add-on, and the snapshot's `officers` list (3.1) is not used for it (a member's copy
  has no snapshot, and the loaded raid may differ). `officers` decides only who may send
  hidden messages (section 10). Each add-on knows who runs the add-on from the officers' `P`
  messages (`BFLOOT1`, 10.4; a member's copy sends none, so it is never counted), so copies whose snapshots carry the same officers reach the same answer without a race (copies whose lists differ, 10.2a, can keep different rosters and so choose differently; the `S` rule then makes the later choice win everywhere); it waits **5
  seconds** after entering the instance or joining the group for them before it asks.
  If the chooser leaves the group or logs out with the question open, the rule is run
  again and the new chooser asks when their player is in the instance.
- **Shared with the group.** The answer (a raid, or "not a guild run", and who chose it)
  goes to every add-on in the group as an `S` message (section 10) and is applied by all
  of them. Add-ons that join or reload receive it (10.4). The Sync tab shows who chose
  it.
- **Changing it.** Any officer can change the raid, or choose "not a guild run" or a
  raid after one, in the Sync tab. It is shared the same way. When two changes cross, the
  later wins: the later sender's time `at`, ties broken by name (10.4). Choosing a raid
  makes it the active raid whatever the instance or time; pasting a snapshot (3.2) counts
  as choosing that raid.
- **Asked again** only on entering an instance where the question applies that is
  **different** from the selected raid's `instance`, for example Molten Core, then Onyxia
  the same night, or the Deadmines, then the Stockade the same evening; that instance's
  suggestion is pre-selected. Never after `/reload`, a corpse run or re-entering the same
  instance, and never when the selection is "not a guild run" or the selected raid has no
  `instance`. A new group asks fresh. Master loot being set later, or passing to another
  officer, keeps the selection; the new loot master is not asked.
- **Saved data.** The add-on writes the selection into its saved data so the helper can
  show it: `activeRaid` (a raid id, or `nil`), `activeBy` and `chosenBy` (the officer's
  name, or `nil`). `activeBy` is one of:
  - `none`: not chosen yet (after "Decide later", or before any answer). `activeRaid` is
    `nil`; awards are held as no raid.
  - `chosen`: an officer chose the raid, by the question, the Sync tab or a pasted
    snapshot. If the add-on has not loaded that raid yet, `activeRaid` stays `nil` and
    the Sync tab says the raid is not loaded; it applies when the snapshot loads.
  - `off`: not a guild run. `activeRaid` is `nil`.

  The selection survives `/reload` while the player is still in the same group, and is
  cleared at login if the player is not in a group, and when the player leaves a group.
  Where awards and operations are saved is in 4.4.
- **Leaving a raid that has awards.** A change of the selected raid by this officer, in
  the Sync tab or by the question, asks first (keep or switch) when the current raid has
  awards. Awards already made stay with their raid either way. An add-on that follows a
  change made by someone else does not ask.

| Case | Outcome |
| --- | --- |
| Outside any instance (`GetInstanceInfo()` reports instance type `none`) | No question and no change: the selection stays, so awards after leaving go to the same raid. At login with none selected, no raid. |
| Inside a dungeon (or other non-raid instance) that has a candidate, in a party or raid group | The question, as in a raid instance. |
| Inside a dungeon (or other non-raid instance) with no candidate, inside a raid instance in a party that is not a raid group, or not in a group | No question. A selection already made stays. |
| No raids in the inbox (and none pasted) | The question can only be "No" or "Decide later"; "Yes" says there is no raid to choose and the officer can choose later when a snapshot arrives. An empty inbox clears the inbox's raids; pasted ones remain. |
| The instance has no raid, or only a raid with a different `instance` | No suggestion: the question shows the instance number and lists the loaded raids anyway. |
| A raid whose template has no instance number | Never suggested; it can still be chosen from the list or by pasting. |
| A raid cancelled after the inbox was written | Still in the file until the helper writes it again, which it does when the raids list changes; the next `/reload` drops it. Until then uploads for it are rejected `raid-cancelled` (section 5) and show in its problems list (7.4). |
| The selected raid is no longer in the inbox (and not pasted) | The selection is cleared with a notice (`activeBy` becomes `none`) and the question is asked again on the next entry where the question applies. The raid's saved awards stay in their list and still upload. The raid is gone, so there is nothing to ask about. |
| Two raids for one instance, neither started, with the same soonest start | No suggestion, as for two under way. Nothing is pre-selected; the officer picks from the list. |
| Back-to-back raids for one instance | The suggestion is the one under way, then the next once the first has ended. The question is not asked again for the same instance, a dungeon included; an officer changes the raid in the Sync tab. |
| A pasted snapshot | It loads one raid and selects it for the group (an `S` message, `activeBy` `chosen`). If the inbox holds the same raid, the snapshot with the later `generated` is the one used. It stays loaded until the officer removes it in the Sync tab. |
| The answer is "No" and an officer later enters another instance where the question applies | Still not a guild run; no question. Any officer can choose a raid in the Sync tab. |
| An add-on that has not yet received `S` | It holds the state it had; it takes `S` on arrival, so awards made in between go as no raid or to the old raid, and can be attached later. |

### Practice records

A record may carry `practice = true`. Practice is marked on the record, never on the
raid (there is no practice flag on Raid).

- **Production** refuses them (`practice-refused`).
- **Staging** accepts them for **every** raid, so a test raid (for example a Deadmines
  tier with its own loot table) is an ordinary staging raid.
- A record without the field is not practice. A staging site stores both kinds and keeps
  the mark with the record.

## 3. The reserve snapshot (site → add-on)

What the add-on needs to run one raid's loot without the site. It is one data tree
(section 3.1). It reaches the add-on as pasted text (3.2) or in the helper's inbox file
(section 7.3), which carries one for each raid in the raids list. The raid's awards as
the site holds them now come separately, as the catch-up (3.4).

### 3.1 Contents

| Field | Meaning |
| --- | --- |
| `formatVersion` | `1` |
| `raid` | The raid id |
| `code` | The raid code (section 2) |
| `env` | `production` or `staging` |
| `name`, `startsAt` | Raid name; start in Unix seconds |
| `durationMin` | Planned length in minutes, an integer; with `startsAt` it says when the raid is under way (2.1) |
| `instance` | The raid's in-game instance number, an integer: the raid template's instance id as `GetInstanceInfo()` returns it (2.1). **Absent** when the template has none (for example a custom raid whose officer hasn't filled it in); never `nil`. A raid without it is never suggested for the raid question (2.1). |
| `generated` | When the site built this snapshot, Unix seconds |
| `reservesLockAt` | Optional. When the raid's reserves lock, Unix seconds (below). |
| `addon` | `{ version, url }`: the latest add-on version and where to download it |
| `bosses` | In table order: `{ id, name, trash, items, encounter }`. `id` is the `LootBoss` id; `trash` is true for the Trash row; `items` are game item ids (the `LootTableEntry` rows, in position order). `items` is empty (`[]`) for a row with no items yet. A raid whose tier has no boss rows, or no tier, has no bosses. An item on several bosses appears under each. `encounter` is the game's encounter id, an integer: the number `ENCOUNTER_END` reports for that boss's kill, so the add-on can match a kill in any client language. It is **absent** (never `nil`) on the Trash row, on a boss the site's table doesn't know (an officer-added or renamed boss, for example), and on every boss of a raid whose `instance` is absent. The add-on matches a kill by `encounter` when the row has one and falls back to the name (ignoring case and spacing) when it doesn't. The site looks the id up by the raid's `instance` and the boss name (case and spacing ignored) in a table checked in at `lib/encounter-ids.ts`, taken from wago.tools' DungeonEncounter table (`https://wago.tools/db2/DungeonEncounter/csv?build=1.60.1.70374`), WoW Forever client build 1.60.1.70374; `instance` is that table's `MapID`. Added without a format change: no reader has shipped (section 6), and a reader that ignores an unknown field is unaffected. |
| `reserves` | Per item id, every holder: `{ user, char, kind, trial, blocked, class }` (`class` optional, below) |
| `awards` | The baseline: this raid's awards so far, voided ones included |
| `roster`, `standby` | The raid's roster and its stand-by list: each a list of `{ user, char, role, class }` (`class` optional, below). **Sent only when asked for** (below); absent otherwise. |
| `officers` | Optional. A list of character names ("First Last") of every officer (below). Absent means "not sent". |
| `class` | Optional, on each holder and each `roster` and `standby` entry: the character's class (below). |

**The raid's roster and stand-by.** (Not section 10's "roster", the add-on users seen
through `P` messages.) Each entry is `user`, the site user id; `char`, the character
name as the raid page shows it ("First Last"); and `role`, `tank`, `healer` or `dps`, the
role the raid page groups the person under (melee and ranged both count as DPS).
- `roster` is the people in the raid page's Tanks, Healers and DPS groups: members
  with a roster place who accepted or are Tentative (including a Tentative an officer
  moved in), and core slots held for a member who hasn't answered (with or without a
  sign-up row). The character is the held core character for a held slot, otherwise
  the one the member brings. Order is the page's: roles in the order tank, healer, dps,
  and within a role Accepts, then Tentatives, then held slots, core first and then by
  Discord name.
- `standby` is stand-by as officers see it: roles in the order tank, healer, dps, each
  role's line in its place-in-line order, flattened into one list.
- Left out of both: a person with no character, and No response and Absent
  members. A held core slot is on `roster` only while the member hasn't answered.
- A character is on at most one list, once: the site keeps one sign-up per member per
  raid, so no name is in both.
- **Absent is not empty.** When sent, both lists are always present, `[]` in JSON and `{}`
  in the pasted text when empty. An absent field means "not sent": an older snapshot, or
  a helper that didn't ask. A reader never reads an absent list as an empty roster.
- **When sent.** The pasted text (3.2) always carries both lists. The helper's snapshot
  route (7.1) carries them only on `?include=roster`; without it the snapshot is exactly
  as before. `formatVersion` stays `1`: a reader that ignores unknown fields is
  unaffected, and a helper receives them only when it asks.
- **Size.** A 40-person roster plus stand-by adds roughly 3-5 KB: far under the entry
  limit of 7.3, though it can add a pasted part (3.2).
- The lists carry no ranks, Discord names or decline reasons. They carry the optional
  `class` (below).

**Officers.** `officers` lists, as "First Last" strings, the name of every character
that belongs to a site user whose role is `OFFICER`, or whose role is `MEMBER`, rank is
`RAID_LEAD` and `inGuild` is true while the Raid Lead role setting is configured, when the
snapshot is made. Stored authority is read afresh; alts are included for both. Each name appears once, in a
stable order (sorted byte by byte). It lets an officer's add-on tell officers from other
players when it decides whose hidden messages to act on (section 10).
- **The cap is 60 names.** A name is at most 26 characters: 60 names are 1,560
  characters of text, about 2,000 with quotes and separators. Escaping (7.3) writes each
  non-ASCII byte as four characters, so names made only of accented letters could reach
  about 12,000. That fits the inbox entry limit (7.3), and in pasted text (3.2) it can
  add at most a second 7,000-character part (7.6), which the paste already handles. The
  cap keeps the field small and the snapshot's size predictable. When the combined officer and Raid Lead list has more than 60
  characters the site **leaves `officers` out entirely**; it never sends a list cut
  short, because a cut-short list would make officers' add-ons refuse real officers'
  awards, while an absent field falls back to today's rules.
- **Readers.** An absent `officers` means "not sent" (an older site, or over the cap):
  the add-on keeps today's behaviour and accepts hidden messages from any group member
  (section 10). An **empty list is treated the same**, never as "nobody is an officer".
  Anything that is not a list of strings, or a name that is not "First Last" (the rule
  the add-on already applies to `char`), rejects the snapshot with the existing error
  reporting, as other wrong types do. Names are compared with the add-on's existing
  name rule, as `char` is.
- Pasted text carries `officers` as a table of strings, in the 8.2 grammar:
  `officers = { "Ana Vale", "Bo Marsh" }`.

**Classes.** `class` is one of `warrior`, `paladin`, `hunter`, `rogue`, `priest`,
`shaman`, `mage`, `warlock` or `druid` (lower case), the character's class on the site.
It is optional on every holder and every `roster` and `standby` entry; the site sends it
whenever it knows it (it is required on a site character, so in practice always), and
an older site does not. A reader treats a `class` that is absent, or not one of the nine
values, as absent: it shows the person with no class colour and **does not reject the
snapshot**. A `class` that is not a string is also treated as absent.

**Reserve lock.** `reservesLockAt` is the site's `reservesLockAt(startsAt)`
(`lib/loot-rules.ts`) when the snapshot is made: 120 minutes before `startsAt`, so a
moved start moves it. On staging with `OPEN_UNTIL_START` on it equals `startsAt`.
Members can't change reserves after it; officers still can. The site sends it on every
snapshot; an older site does not.
- **Readers.** Absent, not an integer, or later than `startsAt` means unknown, and the
  snapshot still loads: the add-on shows no lock prompt (below) for that raid. The
  helper's ask rule (7.3) instead counts such a raid as past its lock.
- **The add-on's lock prompt.** When the loaded snapshot's `generated` is before its
  `reservesLockAt` and the lock has passed, the add-on asks the officer in game to
  `/reload`, after a short grace for the helper's next fetch and its write after the
  lock (7.3), so the reload picks up reserves as they stood at the lock. Details:
  https://github.com/robpaolella/bureaucracy-forever-addon/issues/290.
- Pasted text carries it as an integer field, like `startsAt`:
  `reservesLockAt = 1791992800`.

**Version.** `formatVersion` stays `1` (section 6): `officers`, `class` and
`reservesLockAt` are additive and optional, and an add-on that does not know them drops
unknown fields when it reads the snapshot, so an old add-on is unaffected. The helper is
different: its inbox writer accepts only keys it knows (7.3), so it rejects each of
them until updated. **The helper release that accepts a field must be published before
the site sends it** (see Contract follow-ups).

**Holders.** `user` is the site user id, `char` the character name ("First Last", the
same in game and on the site), `kind` is always `HR` in new snapshots. Older snapshots
can contain `SR`; updated readers treat both kinds equally. A member can hold any number of
items (the raid's reserves per member, one to five, set per raid on the site), and each user appears at
most once per item. `trial` is true for a member on trial (shown, never rolls, as `resolveDrop` treats it). `blocked` is optional and is a
**reason, not a removal**: history that keeps a holder from rolling (a win limit from
earlier raids) leaves the holder in the list with a reason code. Version 1 defines one:
`win-limit`. A reader that meets an unknown code treats the holder as blocked and shows
the code.

**Follow-up raids.** A raid scheduled as the second night of a linked pair shares its reserves with the
first night: a member's picks are the same on both nights, and a holder is listed on a night's snapshot only when
their sign-up for that night is Accept or Tentative, under the character they bring that night. `awards` then carries
the linked night's awards as well as this raid's, each with its `user`, so a pick won on either night is spent on the
other; the site never sends them through the catch-up (3.4). A void under the other night still reaches this snapshot
only as that award's `voided` flag. A holder's `blocked` never counts the linked night. `reservesLockAt` is the lock of
the pair, 120 minutes before its first night that is not cancelled. Raids scheduled before shared reserves keep one set of reserves per night.

**Baseline awards.** `{ key, boss, item, char, user, method, roll, voided }`, the same
names as operations (section 4). `key` is the award's key. An award's `item` may be on no
boss's `items` (an unlisted drop, section 4). `voided` is true for a void
that already happened. Awards the site holds from before the add-on existed have a key
made by the site. The catch-up (3.4) carries the same fields, fresher.

**Reserves switched off.** A raid whose officers have switched "Reserves allowed" off has an
empty `reserves` map; its `bosses` and the rest are unchanged, so the add-on still records
drops as open rolls. A snapshot already loaded in game keeps its reserves until the helper
fetches again and the add-on reloads; the format does not change.

**Spending is the add-on's job.** The snapshot holds reserves as they stood at
`generated`. The add-on subtracts every non-voided award, baseline and its own, the way
`resolveDrop` does: a holder who has received an item on this raid no longer counts for
it, so the next copy goes to all remaining eligible holders together, then an open roll. An
Undo (a void) gives the reserve back, with nothing to reload.

### 3.2 Pasted text

A pasted snapshot loads one raid and selects it for the group (2.1); it has no catch-up. The
paste test proved about 7,400 characters in one box, so the text is cut into parts
of at most **7,000** characters (a margin). Each part is one line:

```
BFSNAP1:<part>/<parts>:<piece>
```

`<piece>` is the next slice of the snapshot's table text (section 8.2 gives its
grammar). Joined in order, the pieces are the whole table. The add-on accepts parts in
any order, reports which are missing, and loads nothing until all arrive. A snapshot
that fits is one part (`BFSNAP1:1/1:...`).

### 3.3 Worked example

A staging raid with two bosses and Trash (sample data; ids are invented). Shown with
line breaks for reading; the real text has none that matter.

```lua
{
  formatVersion = 1, raid = "cm9xr2k4a0001", code = "SA0001", env = "staging",
  name = "Molten Core - sample", startsAt = 1792000000, durationMin = 240,
  instance = 409, generated = 1791990000, reservesLockAt = 1792000000,
  addon = { version = "0.1.0",
    url = "https://github.com/robpaolella/bureaucracy-forever-addon/releases/latest" },
  bosses = {
    { id = "lb_lucifron", name = "Lucifron", trash = false, items = { 16800, 16805 }, encounter = 663 },
    { id = "lb_magmadar", name = "Magmadar", trash = false, items = { 16796, 16805 }, encounter = 664 },
    { id = "lb_trash", name = "Trash", trash = true, items = { 17011, 18861 } },
  },
  reserves = {
    [16805] = {
      { user = "u_ana", char = "Ana Vale", kind = "HR", trial = false },
      { user = "u_bo", char = "Bo Marsh", kind = "HR", trial = false },
      { user = "u_cy", char = "Cy Orchard", kind = "HR", trial = true },
    },
    [16796] = {
      { user = "u_bo", char = "Bo Marsh", kind = "HR", trial = false, blocked = "win-limit" },
    },
  },
  awards = {
    { key = "site-0001abcd", boss = "lb_trash", item = 18861, char = "Dee Holt",
      user = "u_dee", method = "OPEN_ROLL", roll = 64, voided = false },
  },
  roster = {
    { user = "u_bo", char = "Bo Marsh", role = "tank" },
    { user = "u_cy", char = "Cy Orchard", role = "healer" },
    { user = "u_ana", char = "Ana Vale", role = "dps" },
  },
  standby = {
    { user = "u_dee", char = "Dee Holt", role = "dps" },
  },
}
```

Reading it: for item 16805 Ana and Bo roll together; if Ana wins it, the second copy
goes to Bo — Cy is on trial and never rolls. Bo's reserve on 16796 stays listed but is
blocked by a win limit, so a 16796 drop is an open roll. Item 18861 (Trash) was already
given out before the snapshot was loaded. `roster` and `standby` appear because the
snapshot was pasted or fetched with `include=roster`; an empty list would read `roster = {}`.
`reservesLockAt` equals `startsAt` because this staging site runs with `OPEN_UNTIL_START`;
production would send `1791992800`, 120 minutes earlier. Either way `generated` is before
the lock, so once the lock passes the add-on asks for a reload (3.1, Reserve lock).

Excerpts of the same snapshot from the site with officers and classes, and from an
older site without them. Both are valid; the add-on reads the second as "no officer
list" (the rules of 3.1) and shows no class colours.

```lua
-- with both fields
  officers = { "Ana Vale", "Bo Marsh", "Bo Marshal" },
  reserves = {
    [16805] = {
      { user = "u_ana", char = "Ana Vale", kind = "HR", trial = false, class = "paladin" },
    },
  },
  roster = {
    { user = "u_bo", char = "Bo Marsh", role = "tank", class = "warrior" },
  },
```

```lua
-- an older site: no officers, no class
  reserves = {
    [16805] = {
      { user = "u_ana", char = "Ana Vale", kind = "HR", trial = false },
    },
  },
  roster = {
    { user = "u_bo", char = "Bo Marsh", role = "tank" },
  },
```

`Bo Marshal` is an alt of `Bo Marsh`: alts are listed too.

Cases a reader meets, and what it does:

| Received | Reader does |
| --- | --- |
| `officers` absent | Not sent: today's rules. |
| `officers = {}` | The same as absent. Not "nobody is an officer". |
| `officers = { "Ana Vale", 5 }` | Rejects the snapshot (a non-string). |
| `officers = "Ana Vale"` | Rejects the snapshot (not a list). |
| `officers = { "Ana" }` or `{ "Ana Vale Jr" }` | Rejects the snapshot (not "First Last"). |
| `class = "monk"` or `class = 7` | Treats `class` as absent; the snapshot loads. |
| `reservesLockAt` absent (an older site) | Lock unknown: no lock prompt; the snapshot loads. |
| `reservesLockAt = "soon"`, or later than `startsAt` | The same as absent. |

### 3.4 The catch-up

A raid's awards and voids **as the site holds them now**, including awards and voids an
officer made by hand in the site's loot log. It is how an add-on that logs in late or
reloads learns what happened while it was away, even when no other officer is online.
It is defined here once: `GET /api/helper/raids/{raid}/catchup` (7.1) answers it as JSON,
and the inbox carries the same tree for each raid (7.3).

| Field | Meaning |
| --- | --- |
| `formatVersion`, `raid`, `env` | As in 3.1 |
| `generated` | When the site built it, Unix seconds |
| `awards` | Every award on the raid, voided ones included |
| `voids` | Voids held **pending**: a void whose award the site does not hold (4.2). Often empty. |

An award is the baseline award of 3.1 (`{ key, boss, item, char, user, method, roll,
voided }`, with `user` and `roll` absent when none) plus:

| Added field | Meaning |
| --- | --- |
| `state` | `announced`, `confirmed` or `not-confirmed` (section 4.1), or `manual` for an award made by hand on the site, where no game ever confirmed it. A voided award keeps the state it had. |
| `at` | When the state last changed, Unix seconds, for 4.1's later-wins rule: the game time of the confirmation, else of the hand-out; for a `manual` award, when it was recorded on the site |
| `practice` | `true` on a practice record (staging only); absent otherwise |

A pending void is `{ key, reason, at }` (`reason` absent when none); a replace held for an
original the site lacks is listed as a void of that original. The catch-up has no
`replace`: a replacement is the voided original and the new award, as the site stores it.
Practice awards are in it, marked, so the add-on's spending matches the site's.

**Refreshed on its own.** The helper fetches a raid's catch-up on its own schedule, so a
raid's catch-up can be newer than its snapshot (`generated` is each one's own).

**How the add-on merges it**, at login or `/reload`, with each award by key and the arrival
rules of 4.2 (a void always wins):

- A key the add-on does not hold is added, in its `state`; a `manual` award counts for
  spending like any other. Unvoided ones spend reserves (3.1), voided ones do not.
- A key it holds: if either side is voided, it is voided. Otherwise `confirmed` and
  `not-confirmed` follow 4.1 (the later `at` wins, a tie goes to confirmed); `announced` and
  `manual` never replace either.
- The same key with a different `boss`, `item`, `char` or `method`: the add-on keeps its
  own and flags it to the officer, as for a conflicting sync message (10.4).
- A pending void applies to the award it names; with no such award it is kept pending
  until the award arrives (4.2).
- The merge only adds or advances. It deletes nothing, is not re-sent to other officers,
  and what the site lacks still uploads as operations. A catch-up for another
  environment or raid than the one named is ignored and flagged.

**Not the sync catch-up.** Section 10's `C` and `D` messages are officers' add-ons
trading operations with each other in game. This catch-up comes from the site through the
helper and is a different thing.

## 4. Operations (add-on → site)

Five operations. Every operation has an **`id`**: a string of letters, digits, `_` or `-`,
8 to 128 long (the same rule as `parseRequestKey` in `lib/loot-rules.ts`), made by the
add-on, unique. Every operation also carries `formatVersion`, `raid`, `env` and, when it
applies, `practice`.

| Operation | Meaning | Fields beyond the common ones |
| --- | --- | --- |
| `award` | A hand-out was announced | `boss`, `item`, `char`, `user` (optional), `method`, `roll` (optional, 1–100; never with `LOOT_COUNCIL`), `note` (optional, ≤ 200 characters), `sender`, `at` |
| `confirm` | The game confirmed the hand-out | `key`, `at` |
| `not-confirmed` | The game did not confirm it | `key`, `at` |
| `void` | The award was undone | `key`, `reason` (optional, ≤ 200), `at` |
| `replace` | The award went to someone else | `key`, `award` (a full `award` operation with a new id), `at` |

- **An award's `id` is its key.** The key is how every later operation names the award,
  and it is stored as the award's `requestKey`, so a retry can't record it twice.
  An award recorded by hand on the site has the key the site made for it (`site-` and its
  id, section 3.1); a `void`, `replace`, `confirm` or `not-confirmed` naming that key
  applies to it, on its own raid only. A new award can't take such a key (`key-conflict`).
- `method` is a `LootMethod`: `HR` (loot-reserve win), `SR` (older records and add-ons), `MAIN_SPEC`, `OFF_SPEC`, `OPEN_ROLL`,
  `DISENCHANT_BANK` (which has no `char`), `LOOT_COUNCIL` (the officers chose the winner:
  it has a `char` and no `roll`; one sent with a roll is refused `Loot council has no
  roll.`). The same values hold wherever a method appears: the snapshot's baseline awards
  (3.1), `replace`'s new award, chat lines (9) and copy-out text (12). `boss` is the snapshot's boss `id`; `item` is a
  WoW Forever game item id. An item in the raid's loot table is taken as it is. An item on
  no table ("unlisted", section 11) is recorded against `boss` too, without being added to
  the table by that award (the site's automatic loot-table update may add it later while the
  award stands; SYNC-SPEC section 6 step 17), once the site knows it is a Forever item: from its item cache, or else by
  asking Wowhead's Forever database and caching the answer with the award. Otherwise it is
  refused `item-not-forever` (Wowhead Forever has no such item, or the site holds that id
  as a Classic item) or `item-lookup-failed` (Wowhead couldn't be asked; send it again
  later). The site asks Wowhead before it stores the batch, only about items not cached
  whose operation it hasn't received before, and at most 10 a batch: an award past that,
  or after Wowhead failed to answer, is refused `item-lookup-failed`. An item the site refused
  `item-not-forever` for the same raid in the last 24 hours (counted from when Wowhead last
  said so) is refused again without asking,
  so repeated unknown items can't use up the 10 and keep a real one waiting. A refused operation
  leaves no receipt, so sending it again records it. `char` is looked up by name; `user`
  is optional and checked against it if given.
- `sender` is the officer character the add-on says made the hand-out. See section 7.2.
- A **replacement is a new award with a new key**, carried inside `replace`. The site
  treats `replace` as "void `key` and record `award`" in one step. A `replace` has its own
  `id`; the inner award's `id` is the new key.

### 4.1 Life cycle

```
announced ──▶ confirmed ──▶ voided
    │                 └───▶ replaced   (voided, with a new award in its place)
    ├──▶ not confirmed ──▶ voided / replaced
    └──▶ voided / replaced
```

- **Announced:** the add-on saw the officer's click (part B; before add-on 2.0.0 it also
  posted the raid chat line a helper could read). An `award` operation exists.
- **Confirmed** or **not confirmed:** the game confirmed the hand-out (`LOOT_SLOT_CLEARED`
  and "X receives loot: [item]") or did not. If both arrive, the one with the later `at`
  wins; on a tie, confirmed wins.
- **Voided** or **replaced:** an officer undid it. A void or replace is allowed from any
  state, and a voided award stays on the record. The site never deletes (`LootAward`
  voids rather than removes).

### 4.2 Arrival order

Records arrive late, twice and out of order (the helper retries, two officers upload the
same raid). The site applies these rules per key. Outcomes are the per-operation `status` words of
section 7.1, never separate HTTP codes. Any award in the table, including the new award
inside a `replace`, may instead be `rejected` by section 5's checks (such as
`unknown-sender`):

| What arrives | Already held | Outcome |
| --- | --- | --- |
| `award` | nothing | Recorded (`recorded`). |
| `void` | its `award` | Award marked void (`voided`). |
| `void` | nothing | **Kept** as a pending void (`pending`), applied the moment the award arrives. |
| `award` | a pending void for its key | Recorded already void (`voided`). A void always wins over a later upload of the same award. |
| `award` | the same award (same id, same payload) | Nothing changes (`replayed`). |
| `award` | the same id with a **different payload** | Rejected (`rejected`, code `key-conflict`) and reported (section 7.4); nothing changes. |
| `void` | the same void again | `replayed`. |
| `void` | its award, already voided by another void | `voided`; the first void's reason and time stand. |
| `confirm` / `not-confirmed` | its award (any state) | State updated by the rule above; a voided award stays void. |
| `confirm` / `not-confirmed` | nothing | Kept pending, applied when the award arrives. |
| `replace` | its original | Original voided, new award recorded, in one transaction (`recorded`). |
| `replace` | nothing | Kept pending like a void (`pending`); the new award is recorded when the original arrives. |

"The same payload" compares the operation's fields except `at`-style times that the
site only stores, and an award's `user` and `note` when either copy lacks them (an older
add-on's chat line never carries them, 9.2, so the same award by that line and by upload
matches, 9.5). From add-on 2.0.0 there is no such line (9.0): its award arrives by upload
only, and a second upload of it is `replayed`.
A replacement held pending keeps the winner's account checked on arrival, so a later
rename can't move the award. Records held for one award apply in the order they arrived.
Pending records are kept per raid; a pending record that never finds its award shows in
the raid's problems list (section 7.4) rather than disappearing.

### 4.3 Worked examples

All are JSON as sent to the helper API. The add-on stores the same fields as Lua.

**A full award, then its confirmation** (staging, from the snapshot above):

```json
{ "type": "award", "id": "aw-7f3k2m9q", "formatVersion": 1, "raid": "cm9xr2k4a0001",
  "env": "staging", "boss": "lb_lucifron", "item": 16805, "char": "Ana Vale",
  "user": "u_ana", "method": "HR", "roll": 91, "sender": "Rae Quill", "at": 1792001200 }
{ "type": "confirm", "id": "cf-1x8p4d2s", "formatVersion": 1, "raid": "cm9xr2k4a0001",
  "env": "staging", "key": "aw-7f3k2m9q", "at": 1792001204 }
```

Ana's reserve on 16805 is now spent; Bo is next if a second copy drops.

**An Undo** (the officer clicked the wrong row): a `void` naming the award's key.

```json
{ "type": "void", "id": "vd-5b2n8c1w", "formatVersion": 1, "raid": "cm9xr2k4a0001",
  "env": "staging", "key": "aw-7f3k2m9q", "reason": "wrong winner", "at": 1792001260 }
```

Ana's reserve is back for the next copy.

**A replacement** (the item went to Bo after all):

```json
{ "type": "replace", "id": "rp-9c4v6t0e", "formatVersion": 1, "raid": "cm9xr2k4a0001",
  "env": "staging", "key": "aw-7f3k2m9q", "at": 1792001300,
  "award": { "type": "award", "id": "aw-2h6j9z4b", "formatVersion": 1,
    "raid": "cm9xr2k4a0001", "env": "staging", "boss": "lb_lucifron", "item": 16805,
    "char": "Bo Marsh", "user": "u_bo", "method": "SR", "roll": 77,
    "sender": "Rae Quill", "at": 1792001300 } }
```

`aw-7f3k2m9q` is void; `aw-2h6j9z4b` is the new award.

**A practice record** (identical to an award apart from the mark; staging only):

```json
{ "type": "award", "id": "aw-4t1y7g5k", "formatVersion": 1, "raid": "cm9xr2k4a0001",
  "env": "staging", "practice": true, "boss": "lb_trash", "item": 17011,
  "char": "Dee Holt", "method": "OPEN_ROLL", "roll": 12, "sender": "Rae Quill",
  "at": 1792001400 }
```

A production site answers that operation `rejected` with code `practice-refused` and
records nothing.

### 4.4 The add-on's saved data

The add-on keeps its awards and operations in `BureaucracyForeverDB`, in seven places. The
helper reads them (section 7.3) and copy-out (section 12) is built from them. A list that
is absent is the same as an empty one.

| Saved as | Holds |
| --- | --- |
| `awards[raidId]` | The raid's award records, in their final state. Voided awards stay in the list; nothing is removed. |
| `ops[raidId]` | The raid's operations in the shape of section 4, in the order they were made or received. Copy-out and the helper's upload read this list because they need the order, not only the final state. |
| `noRaid` | The award records held as "no raid" (section 2): no `raid` or `env`. |
| `noRaidOps` | Their operations, in the same order and shape as `ops`. |
| `siteVoids` | The site's pending voids: voids from the catch-up (3.4) for awards the add-on does not hold yet. An object keyed by award key; each entry is described below. |
| `via[opId]` | The bare name of the officer who forwarded this operation (10.2). Private saved data: never uploaded, copied out or sent to other officers; the helper ignores it. Written only for a forwarded operation; removed only when the no-raid awards are discarded (section 2). Attaching them to a raid keeps the entry. |
| `authors[opId]` | The bare name of the officer who made this locally saved operation, when its text names no author: a `confirm`, `not-confirmed` or `void`. For an `award` or replacement award, `sender` names the author. Private saved data: never uploaded, copied out or sent to other officers; the helper ignores it. Written only for those operations; removed only when the no-raid awards are discarded (section 2). Attaching them to a raid keeps the entry. A missing entry means the account's own character, as in saved data from before this field. |

When an officer attaches the "no raid" awards to a raid, both lists move to that raid's
`awards` and `ops`, each record gaining `raid` and `env` and keeping its key; discarding
them deletes both lists (section 2).

**Pending site voids.** Each `siteVoids` entry, under the key of the award it voids, is
`{ raid, env, reason, at }`:

| Field | Meaning |
| --- | --- |
| `raid`, `env` | The raid and environment the catch-up named, so a stored void is checked against the active raid and environment as 3.4 does. |
| `reason` | The void's reason; absent when none, as in 3.4. |
| `at` | When the site voided the award, as in 3.4's pending void. |

The field exists so a pending void survives a `/reload` or a new session; without it the
add-on would lose the void before the award arrived. An entry is removed once its award
arrives and the void applies (3.4, 4.2), and is dropped when its raid is discarded. Pending
voids are never in `ops` or `noRaidOps` and are never uploaded or sent to other officers
(section 10): the site already holds them and sends them again in its own catch-up. A
missing `siteVoids` means no pending voids, as in saved data from before the field. The
helper **ignores** the field (see 8.3).

An **award record** holds the award's fields (`raid`, `env`, `practice`, `boss`, `item`,
`char`, `user`, `method`, `roll`, `note`, `sender`, `at`, as in section 4) and:

| Field | Meaning |
| --- | --- |
| `key` | The award's operation id (section 4). |
| `state` | `announced`, `confirmed` or `not-confirmed` (4.1). |
| `stateAt` | The `at` of the operation that set `state`; the award's own `at` while `announced`. |
| `replaces` | On a replacement, the `key` of the award it replaced. |
| `replacedBy` | On a replaced award, the `key` of its replacement. |
| `voided` | `true` once voided or replaced. |
| `voidReason`, `voidedAt` | The reason (optional) and `at` of the first void; later voids do not change them (4.2). |

An operation that names an award not held yet stays in `ops` and takes effect when the
award arrives (4.2). Each operation carries `formatVersion` (currently 1; section 6).

## 5. What the site does with an operation

For each operation the site, in order: checks the key belongs to a current officer
(section 7.2); checks `formatVersion`, `env`, `raid` and `practice` (section 2);
checks the raid isn't cancelled (`raid-cancelled`, as the loot log does); applies the
arrival rules (4.2); and answers per operation, so one bad record never blocks the rest
of a batch. An award becomes a `LootAward` the way `POST /api/raids/[id]/loot` makes
one: the officer on the key is `recordedById`, names are copied, and the winner is not
re-checked against sign-ups or reserves — the officer in the game had the last word.

A rejected operation changes nothing and is kept for the problems list (7.4). Besides
`unsupported-version` (section 6), its `code` is one of:

| Code | Why |
| --- | --- |
| `wrong-environment` | The record is for the other site (section 2). |
| `unknown-raid` | The site doesn't hold the raid, or the record names a raid the batch isn't for. |
| `practice-refused` | A practice record sent to production (section 2). |
| `key-conflict` | The id or key is already used with another payload, or on another raid (4.2). |
| `raid-cancelled` | An award for a cancelled raid. |
| `item-not-forever` | The award's `item` is on no table and is not a WoW Forever item (section 4). |
| `item-lookup-failed` | The award's `item` is on no table and the site couldn't ask Wowhead about it; send it again later (section 4). |
| `unknown-boss` | The award's `boss` is not a boss of the raid's loot table. |
| `unknown-character` | No character has the award's `char` name. |
| `user-mismatch` | The award's `user` is given but doesn't own `char`. |
| `unknown-sender` | The award's `sender` is not the exact name of a character whose account has officer access now (7.2). |

The last seven check an award, including the new award inside a `replace`, in the order
listed, so an award failing two of them gets the earlier code. A `replace` is
checked when it arrives, even if it would otherwise be kept `pending`, and is rejected
whole with its new award's code, so a held replacement never fails later. A pending void
or confirmation carries no award and is kept as 4.2 says. A recorded award sent again is
`replayed` without being checked again.

## 6. Versions

`formatVersion` is an integer. A reader that sees a higher number than it knows must
refuse the data and say the add-on or helper needs updating (the snapshot carries the
latest add-on version and link for this). The site accepts the versions it lists in
`GET /api/helper/me` (section 7.1) and answers `unsupported-version` otherwise.

Adding an optional field does not change the version: the `encounter` field on a boss row (3.1) was added while version 1 was still unshipped, so no old reader exists. The same holds for `officers`, `class` and `reservesLockAt` (3.1), with a difference: those were added after add-ons shipped, and stay version 1 because an add-on drops fields it doesn't know. The helper must be updated first (3.1, Version).

## 7. The helper API

Routes under `/api/helper/`. JSON in and out, `Cache-Control: no-store`, errors as
`{ "error": "<plain sentence>", "code": "<machine code>" }` like the loot log.

### 7.1 Endpoints

| Route | Purpose |
| --- | --- |
| `GET /api/helper/me` | Checks the key. Answers `{ officer, env, formatVersions, addon: { version, url } }`. `officer` is the key owner's Discord name, a string, for the helper's "Connected as <name>"; `env` is this site's environment (section 2). |
| `GET /api/helper/raids` | The raids list (7.5). |
| `GET /api/helper/raids/{raid}/snapshot` | The snapshot as a data tree in JSON (`{ "formatVersion": 1, ... }` with the fields of 3.1; `reserves` keyed by item id as strings). The helper writes the inbox file from it and its siblings (7.3) and can also show the pasted-text form. With `?include=roster` it also carries `roster` and `standby` (3.1); without it, or with any other `include` value (ignored), it carries neither. A raid the site doesn't hold is `404` `unknown-raid`; a cancelled one `409` `raid-cancelled`. |
| `GET /api/helper/raids/{raid}/catchup` | The raid's catch-up (3.4) as JSON, with the same fields. The helper writes it into the inbox beside the snapshot (7.3). |
| `POST /api/helper/operations` | Body `{ "operations": [ ... ] }`, each as in section 4. Answers `{ "results": [ { "id", "status", "code?" } ] }` in the same order. |
| `GET /api/helper/raids/{raid}/problems` | Records the site rejected or is holding for this raid (7.4). |

`status` per operation is one of `recorded`, `replayed`, `pending`, `voided`,
`rejected` (with a `code`). HTTP is always `200` when the request itself was valid, even
if some operations were rejected or pending; the status words carry the outcome. Section 4.2 gives the per-record outcomes.

The upload in detail:

- One request may carry records for several raids. The site applies each raid's records
  in the order sent, so a void listed before its award is held and then applied (4.2).
- A record the site can't read (section 8.4) is answered alone: `rejected` with code
  `bad-record`, or `unsupported-version` (section 6), and `id` as sent, or `null` when it
  has no string id. It is not kept for the problems list, since the site can't tell which
  raid it is for.
- A body that isn't `{ "operations": [ ... ] }` is `400` `bad-request`; more than 100
  records is `413` `too-large` (7.6). Neither records anything.
- A record answered `rejected` `item-lookup-failed` (section 4) is the one refusal worth
  sending again: the helper keeps it and sends it in a later upload, where it is recorded
  once Wowhead answers. Every other refusal is final for that payload.
- A failure on the site's side is `500` `server-error`. Records answered before it may
  already be stored; the helper sends the same upload again, and those come back `replayed`.

The API sits behind the site's `ADDON_HELPER_ENABLED` switch: on for staging, off in
production until the chain test passes. While it is off every route answers `503` with
`{ "error": "The helper connection isn't switched on for this site yet.", "code": "helper-off" }`,
checked before the key, so a request with no key or a bad key gets the same answer.
Every request then passes the same checks, in this order: an address over
the failed-authentication limit (`429`), the body size (`413` `too-large`), the key
(7.2: `401` `bad-key`, `403` `not-officer`) and the key's request rate (`429`
`rate-limited`). The limits are in 7.6.

### 7.2 Authentication and trust

- **Per-officer helper keys.** An officer or eligible Raid Lead creates a key on the site (the In-game addon page at `/officers/addon`). It is shown once, is `bfh_` plus 32 random bytes in base64url,
  and the site stores only its SHA-256 hash with the officer's user id, a label, the
  creation time and the last use. An officer can have several and revoke any.
- Sent as `Authorization: Bearer bfh_...`. Unlike the bot's bearer secret (shared by one
  process), a key names a person. It is not reused from, or by, `app/api/bot`.
- **A current-access check on every request.** The key maps to a user, and the site
  rereads the owner's stored role, rank and guild membership through
  `canStoredUserAccessOfficerArea`: `OFFICER`, or `MEMBER` + `RAID_LEAD` + `inGuild`
  while `DISCORD_ROLE_RAID_LEAD` is configured. Demotion, leaving the guild or removing
  the setting stops a Raid Lead's key on the next call. Officers keep their existing
  role-based access. Making a Raid Lead key keeps the user's `MEMBER` role; making any
  key never overwrites an existing user's stored role. No key is trusted for what its
  owner was when created. Failure is `401` `bad-key` for an unknown or revoked key,
  `403` `not-officer` when the owner is neither an officer nor an eligible Raid Lead.
  The error code stays unchanged for existing helpers.
- **Trust boundary.** Officer helpers are **trusted reporters**, not proven sources. The
  site checks that `sender` is the exact name of a character whose account has officer
  access when the record arrives, and answers `unknown-sender` if not (section 5): an
  alt not yet on the site, an old name after a rename and a former officer's queued
  records are all refused, whoever delivers them. Nothing proves the game said so: an
  officer could send false records. The recorded officer is the key's owner, always;
  `sender` is stored as a claim. The audit trail is the point, since awards are never
  deleted and any can be voided.
- A key works in one environment: the one that issued it.
- **The other site.** Keys and raid ids exist only in the database of the site that made
  them, so the API needs no separate environment refusal: a key from the other site is
  `401` `bad-key`, and a raid id the site doesn't hold, including one from the other site,
  is `404` `unknown-raid`, each with the usual error body. Inside an upload, a record
  whose `env` is not the site's is the per-operation `wrong-environment` (section 2, 4.2).
- **The switch comes first.** While the site's helper switch is off (7.1), every
  route answers `503` `helper-off` before the key is checked, so no key, a bad key and a
  good key all get the same answer.

### 7.3 The inbox file

The helper writes a Lua file into the add-on's folder, which the add-on loads on
`/reload`. Because the game runs it as code, **the helper writes data only**:

```lua
BureaucracyLootInbox = {
  formatVersion = 1, written = 1791990100,
  raids = {
    { snapshot = { ...a snapshot table (section 3.3)... },
      catchup = { ...its catch-up (section 3.4)... } },
    { snapshot = { ... }, catchup = { ... } },
  },
}
```

`raids` holds every raid in the raids list (7.5: starting within 12 hours or under way,
not cancelled), in that order, each with its snapshot and, once the helper has fetched
it, its catch-up (`catchup` is absent until then). The helper rewrites the file when the
list or any snapshot or catch-up changes; the add-on reads it on `/reload`. With no
raids, `raids = {}` is written, so old ones are cleared. The inbox's layout has not
shipped, so it stays `formatVersion` 1. `generated` (in a snapshot or catch-up) and
`written` differ on every fetch and write; a difference in them alone is not a change.

**The write after the lock.** Once a raid's `reservesLockAt` (3.1) has passed, the
helper writes the inbox once more with a snapshot of that raid fetched after the lock
(its `generated` at or after `reservesLockAt`), even when nothing else changed, so a
game that reloads after that holds reserves as they stood at the lock. It applies only to
a raid whose snapshot in the inbox the helper last wrote was generated before that same
lock. This write asks nothing for itself: for that raid, the changes it carries outside
the award-derived fields (below) count as before the lock, since the add-on's own lock
prompt (3.1) covers them. A new `manual` award or void it carries (the first two cases
below) still asks. A raid without `reservesLockAt` gets no write after the lock, and a
raid first listed after its lock gets none either: it is newly on the raids list, which
asks (below).

**When the helper asks for `/reload`.** A rewrite alone asks nothing. The helper asks
the officer to type `/reload` in game only when a rewrite carries, compared with the
inbox it last wrote (on start, the file already on disk), one of these:
- a new `manual` award in a catch-up (made by hand on the site);
- an award newly `voided` in a catch-up that this helper didn't send a void for. A
  void another officer's helper sent also asks, since the catch-up doesn't say who
  sent it;
- after that raid's `reservesLockAt`, a change outside the award-derived fields
  (below): reserves, `roster`, `standby`, `officers`, `bosses`, or the raid's details
  (`name`, `startsAt`, `durationMin`, `instance`, `reservesLockAt`); or the raid newly
  on the raids list (7.5). A change to `addon` never asks: a reload doesn't install an
  add-on.

A raid without `reservesLockAt` (an older site, or a value 3.1 treats as unknown) counts
as past its lock for this rule: the helper can't tell, and an extra ask is the safe side.

The award-derived fields, which never ask on their own: the snapshot's baseline
`awards`, and the catch-up's `awards` and `voids` except for the first two cases above.
The site derives no other snapshot field from the raid's own awards (`buildSnapshot` in
`lib/addon-snapshot.ts`): a holder's `blocked` comes only from wins in **earlier** raids,
so a change to it counts as a reserves change.

Apart from the first two cases, the helper never asks for awards, undos, corrections or
state changes a game made: officers' add-ons share those in game (section 10), and a
game that missed one catches up from any officer in the group or at its next login
(3.4). A void uploaded by another officer's helper is the exception the second case
names, because the helper can't tell it from a void made on the site. The first two
cases ask before the lock too. Apart from them, it never asks for a change before the
raid's lock, for the write after the lock (as limited above), or for a raid leaving the
list.
The ask says what changed: the raid's name and the kind of change (for example "a hand
award", "a void", "reserves").

Rules for the serializer (the only code that writes this file):

1. Output is the one assignment above and a single table literal. Nothing else, no
   comments, no functions, no calls, no variables, no concatenation.
2. Values are only tables, strings, integers (decimal, within ±9,007,199,254,740,991),
   `true` and `false`. Floats and `nil` are never written.
3. Keys are either a fixed identifier from this spec (the inbox's `formatVersion`, `written`,
   `raids`, `snapshot` and `catchup` included) or an integer in `[ ]`. A key is
   never built from site text.
4. Every string is written in double quotes with `\\` and `\"` escaped, and **every byte
   outside 0x20–0x7E escaped as three-digit decimal `\ddd`** (UTF-8 bytes one by one;
   a newline is `\010`). Three digits mean a following digit can't be misread, and no
   input can close the string or start a comment (`]]`, `--`, `\z` are all inert inside
   it).
5. These limits are the inbox's only; the add-on's saved file has its own (8.3). Depth is at most 8 (a holder inside the inbox is 7 deep), strings at most 200 bytes, one
   raid's entry (snapshot and catch-up) at most 200,000 bytes and the file at most
   700,000 (three raids at the entry limit, plus the wrapper). Over a limit, the helper refuses to write, keeps
   the old file and shows the officer an error naming the raid or the size; it never
   truncates or leaves a raid out.
6. The helper re-reads what it wrote with the parser of section 8 before replacing the
   old file, and writes to a temporary name then renames, so a half-written file is
   never loaded.

The add-on also validates what it loaded (types, version, the raid it names). A raid entry
that fails is skipped and reported, and the others load; a file that fails as a whole
loads no inbox raids.

### 7.4 Problems

`GET .../problems` lists, for the raid, what the site rejected or is holding. The helper
shows it. The site's loot log doesn't list these yet (bureaucracy-forever#710): officers see
a refusal there only in the Import awards results, when they import. Reporting is the whole
response: nothing is auto-resolved. The answer is JSON, not cached (section 7):

```
{ formatVersion, raid, generated, rejected: [ ... ], pending: [ ... ] }
```

| Field | Meaning |
| --- | --- |
| `raid`, `generated` | The raid id; when the site built the answer, Unix seconds |
| `rejected[]` | Operations the site refused for this raid, oldest first: `{ id, code, type?, key?, at }`. `code` is a section 4 code (most often `key-conflict`); a `wrong-environment` record for a raid this site holds is listed with the rest. `type` and `key` are the record's own, left out when it gave none. `at` is when the site received it, Unix seconds; for an `item-not-forever` refusal because Wowhead Forever has no such item it is instead when Wowhead last said so (section 4): a record refused on a recent refusal's answer carries that answer's time, and a record refused again after Wowhead confirms it afresh moves on to then. An `item-not-forever` refusal because the site holds the id as a Classic item keeps the time the site received it |
| `pending[]` | Operations kept waiting for an award the site doesn't hold, oldest first: `{ id, type, key, at }`. `type` is `award`, `confirm`, `not-confirmed`, `void` or `replace`; `key` is the award it names; `at` is the operation's own game time (section 4) |

Both lists are empty for a raid with no problems. A cancelled raid still answers, since its
refused uploads (`raid-cancelled`) are listed here; a raid the site doesn't hold is the usual
404 `unknown-raid`.

### 7.5 The raids list

`GET /api/helper/raids` returns every raid that

- starts within the next **12 hours** or is **under way** (`startsAt` ≤ now + 12 h and
  now < `startsAt` + `durationMin`), and
- is not cancelled (`cancelledAt` is null),

**soonest first** (`startsAt` ascending, so an under-way raid is first). The site has no
per-officer raids, so it is every such raid for any officer. The response body is a bare JSON array of entries, not an object. Each entry is
`{ id, code, name, startsAt, durationMin, instance, hasLootTable }`, where `startsAt` is
Unix seconds as in the snapshot and `instance` is the integer of 3.1 (absent when the raid
template has none). The helper writes a snapshot
and catch-up into the inbox for every entry; which raid is active is the add-on's
choice (2.1). `hasLootTable` is true when
the raid's tier has at least one boss row (Trash included), whether or not any row has
items yet; the snapshot then lists every row in order, each with `items: []` where it has
none. A raid whose tier has no boss rows, or that has no tier, is listed with
`hasLootTable: false`, and its snapshot has no bosses.

### 7.6 Limits

Robert accepted these numbers (addon#3 change log, 2026-10-13).

| Limit | Value | Reason |
| --- | --- | --- |
| Operations per request | 100 | A long raid is a few dozen awards; a batch of 100 covers a catch-up upload without a huge body. |
| Request body | 64 KiB | 100 operations at about 400 bytes is 40 KB; leaves room for notes. |
| `note` / `reason` | 200 characters each | Longer than any real reason; keeps a record small. |
| Snapshot paste part | 7,000 characters | The add-on's paste test proved about 7,400. |
| Requests per key | 30 per minute | The helper polls and uploads every 30–60 s; this is an order of magnitude above that. Counted with `rateLimited` in `lib/rate-limit.ts`. |
| Failed authentications | 10 per minute per address | Slows key guessing. Address from `clientAddress`. |

Over a limit the site answers `413` (size) or `429` with `Retry-After` (rate), and the
helper backs off. After 10 failed authentications in a minute, every request from that
address gets `429` until the minute is up, valid keys included, so a guess can't be
confirmed. `rateLimited` is per server instance and best effort: the real guard
against double recording is that every operation is idempotent (4.2).

### 7.7 Links to the site

The helper may link an officer to a raid's Loot log as
`/members/calendar/<raid id>#loot-log-heading`, where `<raid id>` is the raid's `id`
from the raids list (7.5). The site keeps the id `loot-log-heading` on the Loot log's
heading (`components/loot/LootLog.tsx`) and a test pins it; the id never changes without
this section changing in the same PR.

## Contract follow-ups

Per-raid reserve count shared across a follow-up's two nights: the wire format and `formatVersion` remain unchanged.
- Add-on (`bureaucracy-forever-addon`): accept any number of holders per member, one per item, `kind` `HR`; spend a pick on the
  award list the snapshot carries, which now includes the linked night's awards; update wording that says two reserves.
- Helper (`bureaucracy-forever-helper`): none; it passes the snapshot and awards unchanged.
- Bot (`bureaucracy-forever-discord-bot`): none for this contract.

Equal loot reserves: the wire format and `formatVersion` remain unchanged.
- Add-on (`bureaucracy-forever-addon`): after the site is live, make `Rules.Resolve` combine
  `HR` and `SR` holders, deduplicate users per item, send `HR` for reserve session messages,
  and update reserve wording in chat, the reserves tab, tooltip, council and settings.
  Continue reading older `SR` values without changing the wire format.
- Helper (`bureaucracy-forever-helper`): none; it passes kinds and methods unchanged and checks key names only.
- Bot (`bureaucracy-forever-discord-bot`): none for this contract.

Automatic loot-table update (site#883), wording only in the award and unlisted-item rows: the award is still recorded
without being added to the table, and the site's automatic update may add the item later. No wire change.
- Add-on (`bureaucracy-forever-addon`): none; it reads the loot table it is sent, which only gains
  items, and the format is unchanged.
- Helper (`bureaucracy-forever-helper`): none; it never reads the table or Load history.

Raid Lead loot access (site#830): the format stays unchanged, including the `officers`
list, `/me`'s `officer` display name and `not-officer` error code. Both consumers were read.
- Add-on (`bureaucracy-forever-addon`): https://github.com/robpaolella/bureaucracy-forever-addon/issues/374
  clarifies the Officer role pill (`Modules/Window.lua`), "Connected as an officer"
  (`Modules/Settings.lua`) and related player-facing wording for Raid Leads.
  `Modules/Roles.lua` already trusts names in `officers`; no permission or format change is needed.
- Helper (`bureaucracy-forever-helper`): https://github.com/robpaolella/bureaucracy-forever-helper/issues/152
  clarifies setup/key/error wording in `src/ui/app.ts`, `src/ui/keySettings.ts` and
  `src-tauri/src/key.rs`. It already passes `officers` through and handles `403`;
  no API or inbox format change is needed.

Raid chat without the award code (9.0, sections 1 and 4.2), site#779. Route (d): none live,
provisional until the 2.0.0 raid test
(https://github.com/robpaolella/bureaucracy-forever-addon/issues/237):
- Add-on (`bureaucracy-forever-addon`): https://github.com/robpaolella/bureaucracy-forever-addon/issues/288:
  from 2.0.0 posts the human part only (with `[Practice] ` on a practice raid) and sends
  nothing live; awards reach the site by upload.
- Helper (`bureaucracy-forever-helper`): https://github.com/robpaolella/bureaucracy-forever-helper/issues/140
  was closed as not planned. No change needed beyond reading older add-ons' lines as today
  (9.1 to 9.7), and treating a line without `<BF` and a digit as no award.

The disenchant/bank recipient in a session result (10.8), site#797:
- Add-on (`bureaucracy-forever-addon`): https://github.com/robpaolella/bureaucracy-forever-addon/issues/347
  names the recipient in `R` and shows it to raiders (already filed).
- Helper (`bureaucracy-forever-helper`): none; the helper ignores session messages (10.14).

- Helper (`bureaucracy-forever-helper`): helper#131 builds the link from 7.7.
- Add-on (`bureaucracy-forever-addon`): none; it doesn't link to the site.

The `LOOT_COUNCIL` method (sections 4 and 9), from site#753; the site accepts it first:
- Helper (`bureaucracy-forever-helper`): https://github.com/robpaolella/bureaucracy-forever-helper/issues/133:
  the chat-log reader accepts `LOOT_COUNCIL` with a winner and an empty roll, and treats
  a roll with it as malformed (9.4).
- Add-on (`bureaucracy-forever-addon`): https://github.com/robpaolella/bureaucracy-forever-addon/issues/193:
  offers Loot council, records it with no roll and posts the words `loot council` (9.2).

Officers and classes in the snapshot (3.1, 10.2a), from site#767. The helper's release comes
**before** the site sends either field, because the helper rejects keys it doesn't know:
- Helper (`bureaucracy-forever-helper`): https://github.com/robpaolella/bureaucracy-forever-helper/issues/136:
  allows the keys `officers` and `class` in the inbox writer (7.3), publishes a release,
  and writes `officers` as a list of strings.
- Add-on (`bureaucracy-forever-addon`): https://github.com/robpaolella/bureaucracy-forever-addon/issues/199:
  reads both fields by the rules of 3.1 (absent or empty `officers` keeps today's rules;
  bad types reject the snapshot; an unknown `class` is absent), and applies 10.2a to
  hidden messages.
- Site: https://github.com/robpaolella/bureaucracy-forever/issues/768 sends the fields,
  leaving `officers` out over 60 names, and only after the helper release is out.

The raid's roster and stand-by (3.1), from site#760:
- Helper (`bureaucracy-forever-helper`): https://github.com/robpaolella/bureaucracy-forever-helper/issues/134:
  asks for the snapshot with `include=roster` and allows the keys `roster`, `standby` and
  `role` in the inbox writer.
- Add-on (`bureaucracy-forever-addon`): https://github.com/robpaolella/bureaucracy-forever-addon/issues/199 and https://github.com/robpaolella/bureaucracy-forever-addon/issues/200:
  reads both lists for the Roster tab and invites from them.

A raid flagged `hasLootTable: true` may have bosses with empty `items`, from site#738:
- Helper (`bureaucracy-forever-helper`): https://github.com/robpaolella/bureaucracy-forever-helper/issues/137:
  accepts a snapshot whose bosses have empty `items`.
- Add-on (`bureaucracy-forever-addon`): https://github.com/robpaolella/bureaucracy-forever-addon/issues/254:
  offers an item-less boss for kills and awards.
- Discord bot: none (`SYNC-SPEC.md` is unchanged).

The reserve lock time and when to ask for a reload (3.1, 7.3), from site#780. The helper's
release comes **before** the site sends `reservesLockAt`, because the helper rejects keys
it doesn't know:
- Helper (`bureaucracy-forever-helper`): https://github.com/robpaolella/bureaucracy-forever-helper/issues/139:
  allows the key `reservesLockAt` in the inbox writer (7.3), publishes a release, and makes
  the write after the lock.
- Helper (`bureaucracy-forever-helper`): https://github.com/robpaolella/bureaucracy-forever-helper/issues/141:
  asks for `/reload` only by 7.3's rule, naming the raid and the kind of change.
- Add-on (`bureaucracy-forever-addon`): https://github.com/robpaolella/bureaucracy-forever-addon/issues/289:
  reads `reservesLockAt` by the rules of 3.1 (absent or invalid is unknown).
- Add-on (`bureaucracy-forever-addon`): https://github.com/robpaolella/bureaucracy-forever-addon/issues/290:
  the lock prompt (3.1, Reserve lock).
- Site: https://github.com/robpaolella/bureaucracy-forever/issues/781 sends `reservesLockAt`,
  only after the helper release from helper#139 is out.
- Discord bot: none (`SYNC-SPEC.md` is unchanged).

The loot session, council and presence messages (10.6–10.14), and the amended 10, 10.2a
and 10.4, from site#769. Only the add-on builds them:
- Add-on (`bureaucracy-forever-addon`), under https://github.com/robpaolella/bureaucracy-forever-addon/issues/206:
  - https://github.com/robpaolella/bureaucracy-forever-addon/issues/224: the `BFSESS1`
    prefix, encoding and decoding every kind but the council's, `K` chunks, the sender
    rules of 10.9, revisions (10.10) and holding in boss fights (10.6).
  - https://github.com/robpaolella/bureaucracy-forever-addon/issues/242: sending and keeping
    the session (`B`, `L`, `R`, `X`), the catch-up (`C`, `E`, 10.12) and the loot master
    change (10.10).
  - https://github.com/robpaolella/bureaucracy-forever-addon/issues/243: presence on the
    group and `GUILD` channels with its limits (10.11), and members' update notice.
  - https://github.com/robpaolella/bureaucracy-forever-addon/issues/225: the council (`U`),
    council requests (`L` mode `LC`), Want it (`W`) and the relay of who wants it (`A`).
  - https://github.com/robpaolella/bureaucracy-forever-addon/issues/253: votes (`V`), the
    tally (`T`), the council change rule (10.10) and the council award.
  - Screens that show them: https://github.com/robpaolella/bureaucracy-forever-addon/issues/232
    (members' Loot, Roll and Pass), https://github.com/robpaolella/bureaucracy-forever-addon/issues/233
    (council voting), https://github.com/robpaolella/bureaucracy-forever-addon/issues/229
    and https://github.com/robpaolella/bureaucracy-forever-addon/issues/248 (who has the
    add-on, in the loot list and the council picker), and
    https://github.com/robpaolella/bureaucracy-forever-addon/issues/201 (the Group section's
    guild-wide presence).
- Helper (`bureaucracy-forever-helper`): none. It never sees hidden messages, and the
  add-on keeps its saved session data within 8.3's limits (10.14).
- Site: none. Nothing from a session reaches it; awards arrive as before.
- Discord bot: none (`SYNC-SPEC.md` is unchanged).

## 8. Parsing

**Every format is parsed as data and never executed.** No reader may hand text to
`loadstring`, `load`, `dofile`, `eval`, `Function` or an HTML sink.

1. **The add-on reading pasted text** uses a hand-written parser for the grammar in 8.2.
   It never calls `loadstring`. Unknown fields are ignored, wrong types reject the whole
   text, and every limit in 7.3 (depth, string length, size) applies; a pasted snapshot is one
   snapshot table, so the depth it needs is far under the limit.
2. **Grammar (the whole language).** `value = table | string | integer | boolean`;
   `table = "{" [ entry { "," entry } [ "," ] ] "}"`; `entry = [ key "=" ] value`;
   `key = identifier | "[" integer "]"`; string and integer as in 7.3 rules 2 and 4.
   Whitespace between tokens is ignored; anything else is a parse error.
3. **The helper reading `SavedVariables`** (the add-on's saved data) uses a parser of the
   same kind, in the helper's language, over the file's single assignment, with the
   grammar extension and limits of 8.3 (not 8.2's and 7.3's). It does not run the file in
   a Lua interpreter.
4. **The site reading uploads** parses JSON, then validates every field's type, range and
   length (section 4) before use. Text from the add-on is never put into a database
   query, a path or markup unescaped.

### 8.3 The add-on's saved file

The file the game writes (section 4.4) is not the inbox, so 8.2's grammar and 7.3 rule 5's
limits do not apply to it; this section does. The helper's reader is `savedvars.rs` and
`savedvars/lua.rs`.

**Grammar beyond 8.2.** The game writes the file in its own layout, so the reader also
accepts:

- keys `["string"]` as well as `[integer]` and identifiers (a number key that is not an
  integer is read as text);
- `--` line comments (the game adds `-- [1]` after list items), anywhere whitespace is
  allowed;
- decimal floats such as `-12.5` or `1e3`, and hexadecimal integers;
- `nil` values (the entry is left out), `;` as well as `,` between entries, and single-quoted
  strings.

A table whose keys are 1, 2, 3… in order is read as a list, any other as an object. Still
refused: a function call, an operator, a reference to a variable, a repeated key in one
table, and anything after the one assignment (`BureaucracyForeverDB = { … }`) but whitespace
and comments.

**Limits.**

| Limit | Value |
| --- | --- |
| File size | 8 MiB (8,388,608 bytes) |
| String length | 1,000 bytes |
| Nesting depth | 8 (the file's outer table is depth 1) |

Strings are longer than the inbox's 200 because a `note` of 200 characters can take up to
800 bytes. The size limit is checked before the file is read.

**Over a limit or outside the grammar.** The helper refuses the file **whole**: nothing in it
is used, and the officer sees a plain-English reason (with the line, for a syntax problem).
A file over the size limit is refused unread. Code in the file, a syntax error, a repeated
key, a limit and a file that is valid but not the layout of 4.4 are each refused whole in
the same way. An operation that has no valid `id` is the exception: it is skipped and the rest go on.

**`siteVoids` is a known field.** A file that holds the add-on's `siteVoids` (4.4) is the
layout of 4.4 and is accepted: the reader skips the field and uses nothing from it. The
helper uploads from `ops`, and pending voids come from the site's own catch-up, so there is
nothing to send. Its entries stay within the limits above like the rest of the file.

## 9. Raid chat line

The add-on can post to raid chat only from an officer's click (proved in the beta); in a
party it posts the same line to party chat, and everything else about the line is
unchanged. A line is limited to 255 characters. Two formats exist, by add-on version:

- **From add-on 2.0.0** the line carries only a **human part** (9.0).
- **Before 2.0.0** one line carries a human part for the raid and a **machine part** for
  a helper. The raid sees the human part; the machine part is how any officer's helper,
  with no earlier state, records the award from `WoWChatLog.txt`. 9.1 to 9.7 describe
  this **older format**, which helpers keep reading exactly as before.

### 9.0 From add-on 2.0.0: the human part only

- The raid (or party) line is the human part of 9.2 (`{link} -> {winner} ({how})` and its
  Undo and Correction forms), with `[Practice] ` first on a practice raid. It has **no
  machine part** (no `<BF…>`) and there is no second line carrying a code, so there is no
  code-line practice marker (`BF1P`) for 2.0.0.
- **Awards from 2.0.0 reach the site only by the add-on's upload** (the helper sends
  `ops` after `/reload` or logout, section 8.3). Nothing in a 2.0.0 line is for a helper:
  a helper must not treat a line without `<BF` followed by a digit as an award, and
  records nothing from it, and shows the officer no problem for it (it is ordinary chat,
  not a malformed older line of 9.4).
- **Older add-ons** keep posting the older format; a helper reads those lines as today
  (9.1 to 9.7), whatever add-on versions share the raid.
- **Duplicates by key:** the same award by an older add-on's line and by the upload is one
  award: the second is `replayed` (4.2, 9.5). A 2.0.0 award has only the upload.
- **The site's officer check (9.6)** is unchanged, and applies to older lines.
- **255 bytes (9.1a):** the limit is the same. A human-part-only line is the line of
  9.1a without its machine part, so it is shorter and fits wherever the older line fit.
  The human part keeps today's wording and the same order of what gives way when over
  255; with no machine part to keep, a line that still cannot fit is not posted, and the
  award is still saved and uploads (9.1a).
- **Route (d), provisional.** The add-on's route probe found no live route for the code:
  printed text is never written to `WoWChatLog.txt`, even after logout, and whispered and
  channel lines reach it only later (at logout at the latest), so a helper cannot read
  any of them while the game runs
  (https://github.com/robpaolella/bureaucracy-forever-addon/issues/276). That holds
  until the 2.0.0 raid test
  (https://github.com/robpaolella/bureaucracy-forever-addon/issues/237). If a raid's chat
  reaches the file while the game runs, a whisper to yourself (`<date> <time>  <First
  Last> whispers: <text>`, the sender the full name, no `|H` code) would be taken up
  again by a fix task; this spec does not define it.
- `BF1` stays the older line's format version. Section 6 does not change: no reader
  breaks, because a 2.0.0 line has nothing a reader parses.

Equal-reserves add-on examples (the text after `: ` in the log, the item as its plain name;
counts are UTF-8 bytes). Add-ons through 2.0.0 say `hard reserve` instead:

```
Felheart Gloves -> Zoé Brûlé (loot reserve)
[Practice] Felheart Gloves -> Zoé Brûlé (loot reserve)
```

### 9.1 Shape (older format, before add-on 2.0.0)

```
[Practice] <human part> <machine part>
```

- `[Practice] ` (with its trailing space) opens the line only for a practice record
  (section 2). A practice line's machine part starts `BF1P` instead of `BF1`; the two
  must agree, or the line is malformed.
- The **human part** is free text for people. No machine reads it: the machine part's
  `item` is the only item source. The add-on posts the item as a game item link, and the
  Forever client writes it to `WoWChatLog.txt` as the item's plain name (no `|Hitem:` code,
  no brackets; 9.5). The wording in 9.2 is the add-on's, and a wording change is not a
  format change.
- The **machine part** is the last thing on the line: `<` `BF1` fields separated by `;`
  `>`. Fields are escaped by 9.3. `BF1` is the line format's version.
- Chat sends the line as given. The game counts bytes, so the add-on counts **UTF-8
  bytes** (see 9.1a). A line carries no
  `|` outside item-link escapes. The human part may contain `->`, but no `<` and no
  `>` except for the `>` in that arrow. A reader finds the machine part at `<BF`
  followed by a digit; any `>` before that marker is part of the human text. The
  machine part runs through its next `>`.

### 9.1a Fitting 255

- **Ids the add-on makes are 11 characters**: a two-letter type (`aw`, `vd`, `rp`), `-`,
  and eight lower-case letters or digits. This is a narrower rule than section 4's
  8–128, which the site still accepts. A key longer than **24** characters (one the
  site made, or an older add-on's) cannot ride in a chat line: the add-on tells the
  officer to void it on the site or by the helper's upload instead.
- The **machine part is never shortened**. Its worst case is a replacement (ids of 11,
  24 and 11 characters, a 7-digit item, a 5-character boss code, a 15-character method,
  a roll and a winner of 12 + 1 + 12 two-byte letters): at most 150 bytes.
- The **human part gives way**. If the line is over 255 bytes the add-on drops parts in
  this order until it fits: `, not {oldwinner}`, then ` ({how})`, then the
  winner's name, then the label (`Correction:`, `Undo:`), leaving the link and the
  machine part.
- The shortest line is `[Practice] ` (practice only, 11 bytes), the link, a space and the
  machine part. This maths is for the line as the add-on **posts** it, with the item as a
  game link; the plain name the log shows is shorter, and the helper never counts.
  With the worst machine part (at most 150 bytes) and an item link of up to **100 bytes** (an item name of about 50 characters), a non-practice line is at
  most 251 bytes and a practice line at most 262: so a non-practice line fits for every
  such link. A practice line can exceed 255 when a long link meets a long machine part.
  A line that still cannot fit is **not posted** and the add-on
  says so; the award is still saved and uploads through the helper. Chat is the
  convenience path, not the only one (and from 2.0.0 it is not a path at all, 9.0).

### 9.2 The three lines

Every line is complete on its own. Fields are in this order; an empty field means
"none".

| Line | Machine part | Human part (the add-on's wording) |
| --- | --- | --- |
| Award | `<BF1;A;raid;key;item;boss;method;roll;winner>` | `{link} -> {winner} ({how})`; `{link} -> disenchant/bank` for `DISENCHANT_BANK` |
| Undo | `<BF1;V;raid;id;key>` | `Undo: {link} is no longer awarded to {winner}`; `Undo: {link} is no longer going to disenchant/bank` |
| Replacement | `<BF1;R;raid;id;key;newkey;item;boss;method;roll;winner>` | `Correction: {link} -> {winner} ({how}), not {oldwinner}`; with no new winner `Correction: {link} -> disenchant/bank, not {oldwinner}` (no `({how})`); an empty old winner reads `not disenchant/bank` |

- `{link}` is the game item link where the add-on posts it, and the item's plain name in
  the chat log (9.5). `{how}` is `{method}[, {roll}]` in words: `loot reserve` (`HR`),
  `soft reserve` (`SR`, older records), `loot council` (`LOOT_COUNCIL`) or `open roll, {roll}`
  (`OPEN_ROLL`, the only method whose words carry the roll). Add-ons through 2.0.0 write
  `hard reserve` for `HR`; the equal-reserves add-on release writes `loot reserve`. Older
  format examples retain their original wording. For example `Briarwood Reed -> Mung Biss
  (soft reserve) <BF1;A;...>`. The item name for display (an officer's screen,
  copy-out text) comes from the site's item data for `item`, never from the human part.
- `raid` is the raid code (section 2). It also gives the environment (`P`/`S`).
- `key` is the award's key (section 4). In an award line it is the new award's key; in
  an Undo it is the award being voided; in a replacement it is the award being voided,
  and `newkey` is the new award's key. `id` is the Undo's or replacement's own
  operation id.
- `item` is the game item id, decimal. `boss` is the **boss code**: the last five
  characters of the `LootBoss` id (the same rule as the raid code, but lower-case as
  stored). If two of a raid's bosses share a code the add-on refuses the snapshot and
  says so.
- `method` is a `LootMethod` (section 4). `roll` is 1–100 or empty, and always empty
  for `LOOT_COUNCIL`. `winner` is the character's "First Last", empty for
  `DISENCHANT_BANK`.
- An award line carries the whole of an `award` operation except what the line's
  context supplies: `note` and `user` are never in a line, `sender` is the line's chat
  sender and `at` is its log time (9.5).
- A **replacement line carries the new award in full** (item, boss, method, roll,
  winner), so a helper that never saw the original can record it, plus the key it
  voids. An Undo line names only the key; a helper with no award for it holds the void
  as pending (4.2).
- `confirm` and `not-confirmed` are never chat lines: the game events behind them are
  not in raid chat, so they travel by sync messages (10) and the helper's upload.

### 9.3 Escaping

In every machine field, each of these is written as `%` and two upper-case hex digits
of its UTF-8 byte: `%`, `;`, `<`, `>`, `|`, and bytes below 0x20 or 0x7F. Nothing else is
escaped; accented letters stay as they are. Section 10's operation text uses the same
rule. A reader decodes `%XX` only with two hex digits; any other `%` is malformed, and
so is decoded text that is not valid UTF-8.

### 9.4 Rejecting a malformed line

A reader ignores a line whose machine part does not match this section and records
nothing from it. It is malformed if any of these holds:

- no machine part, more than one, or text after it;
- a version token other than `BF1`/`BF1P` (a higher `BF` number is ignored with a
  notice that the helper needs updating; section 6);
- the type is not `A`, `V` or `R`, or the field count is wrong for it;
- `raid` is not `P` or `S` followed by five characters of `[A-Z0-9]`, or no raid the
  reader knows ends in that code;
- a `key`, `newkey` or `id` outside the rule of section 4 (letters, digits, `_`, `-`),
  or longer than 24 characters, or `newkey` equal to `key`;
- `item` not a positive integer of at most 7 digits, `roll` not 1–100 or empty (or set
  for `LOOT_COUNCIL`), `method` not a `LootMethod`, `winner` empty where a character is required (or set for
  `DISENCHANT_BANK`);
- the `[Practice] ` prefix and the `BF1P` token disagree;
- the boss code matches none, or more than one, of the raid's bosses.

Apart from the `[Practice] ` prefix (checked against the token above), everything before
the `<BF1` tag is free text for people: it is never parsed and never required to hold an
item link or any wording. A reader relies only on the machine part.

A malformed line is shown to the officer by the helper as a problem; it never stops
other lines. A line that is well formed but wrong in substance (an unknown item, a
non-officer sender) is handled by the site's rules (sections 4 and 5), not here.

### 9.5 What a helper does with a line

`WoWChatLog.txt` lines look like
`10/13 10:01:51.269  |Hchannel:RAID|h[Raid Leader]|h Zoé Brûlé: ...`. In Forever the
client writes the item in the human part as its **plain name** (observed in a real raid
log, 2026-12-05 (shown with `->`, which the add-on has used since add-on PR 192): `Waylaid Crate: Artisan Parts -> disenchant/bank <BF1;...>`), with no
`|Hitem:` code and no brackets. Nothing reads the human part: the helper takes the item
from the machine part's `item` and never checks the human part. The helper accepts the
`RAID`, `RAID_LEADER`, `PARTY` and `PARTY_LEADER` channels, takes the text after `: ` as the line, and the name
before it as `sender`. A party line is expected to read
`|Hchannel:PARTY|h[Party]|h Name: ...`; that has not yet been seen in the Forever client
(the first dungeon run with the helper checks it). `at` is the log time read in the computer's own time zone, with
the year the date was most recently in (never in the future). The helper turns the
machine part into the section 4 operation, using the raid code to pick the raid and the
snapshot's bosses to turn the boss code into a boss `id`, then sends it like any other
operation. The same award reaching the site by chat line and by the add-on's upload has
the same key, so the second is `replayed` (4.2).

### 9.6 Who may post a line

A chat line counts only if its sender's "First Last" equals the name of a `Character`
whose `User` is an officer when the record reaches the site. The helper cannot check
this (the snapshot's roster has no ranks or officer roles), so it passes the sender on as `sender` and the **site** decides (section 7.2:
`unknown-sender`). Chat names are not authenticated by the helper; the site's audit trail
and voids are the safeguard, as for any operation.

### 9.7 Worked examples (older format)

Staging raid `SA0001`, boss `lb_lucifron` (code `ifron`), the winner has an accented
name. Each line is the text after `: ` in `WoWChatLog.txt`, with the item as its plain name
as Forever writes it. (In game the add-on posts a link such as
`|cffa335ee|Hitem:16805::::::::60:::::::|h[Felheart Gloves]|h|r` in the name's place; the
byte counts below are for the log text, and 9.1a's maths covers the posted line.) Counts
are UTF-8 bytes.

An award (104 bytes, 98 characters):

```
Felheart Gloves -> Zoé Brûlé (hard reserve) <BF1;A;SA0001;aw-9d2f6h1j;16805;ifron;HR;91;Zoé Brûlé>
```

The same award as a practice line (116 bytes, 110 characters):

```
[Practice] Felheart Gloves -> Zoé Brûlé (hard reserve) <BF1P;A;SA0001;aw-9d2f6h1j;16805;ifron;HR;91;Zoé Brûlé>
```

An Undo (97 bytes, 94 characters):

```
Undo: Felheart Gloves is no longer awarded to Zoé Brûlé <BF1;V;SA0001;vd-2s9t4w7y;aw-9d2f6h1j>
```

A replacement, with the new award in full (150 bytes, 147 characters):

```
Correction: Felheart Gloves -> Bo Marsh (soft reserve), not Zoé Brûlé <BF1;R;SA0001;rp-3n7b5x0c;aw-9d2f6h1j;aw-6k1m4v8z;16805;ifron;SR;77;Bo Marsh>
```

A loot council award, with a winner and no roll (112 bytes, 106 characters):

```
Felheart Gloves -> Zoé Brûlé (loot council) <BF1;A;SA0001;aw-7c4m1p8s;16805;ifron;LOOT_COUNCIL;;Zoé Brûlé>
```

An award with no winner (91 bytes, 91 characters):

```
Felheart Gloves -> disenchant/bank <BF1;A;SA0001;aw-5q8r2t4v;16805;ifron;DISENCHANT_BANK;;>
```

## 10. Hidden messages

Copies of the add-on talk through hidden add-on messages, in two families with their own
prefixes:

- **Officers' sync** (`BFLOOT1`, 10.1–10.5): officers' add-ons share what they record, so
  all of them hold one set of awards (and a second officer can take over).
- **The loot session** (`BFSESS1`, 10.6–10.14): every copy, members' included, learns each
  boss's drops, roll calls and results from the loot master, answers them, votes on the
  loot council, and says it has the add-on (presence).

Hidden messages are limited to 255 bytes; this section counts the prefix (`BFLOOT1` or
`BFSESS1`) and its separator within that limit. They use the group's add-on channel
(`RAID` in a raid group, `PARTY` in a party), except where a whisper is named, and except
presence, which also uses the `GUILD` channel (10.11). A message with a higher prefix
number is ignored with a notice that the add-on needs updating (10.14 for `BFSESS`).

An add-on accepts messages only from members of the group, except presence on the
`GUILD` channel (10.11). For `BFLOOT1`, whether it can also check that a sender is an
officer depends on its snapshot's `officers` list (3.1); 10.2a sets the rules. The loot
session's messages are checked by role (the loot master, the person answering, the
council), never by that list (10.9). The site's sender check (section 7.2) stays the
authority when records are uploaded.

### 10.1 Operation text

An operation travels as one line of `;`-separated fields, escaped by 9.3. The first
field is the type. The same text is used for sync and for copy-out (12). An empty
field means "none"; `practice` is `1` or empty.

| Type | Operation | Fields after the type |
| --- | --- | --- |
| `A` | award | `id`, `boss` (the full boss id), `item`, `char`, `user`, `method`, `roll`, `note`, `sender`, `at`, `practice` |
| `K` | confirm | `id`, `key`, `at`, `practice` |
| `N` | not-confirmed | `id`, `key`, `at`, `practice` |
| `V` | void | `id`, `key`, `reason`, `at`, `practice` |
| `R` | replace | `id`, `key`, `at`, `practice`, then the new award's `id`, `boss`, `item`, `char`, `user`, `method`, `roll`, `note`, `sender`, `at` (it takes the replace's `practice`) |

Raid and environment are not in the text: they come from the envelope (10.2) or the
copy-out header (12).

### 10.2 Messages

The officers' sync messages, prefix `BFLOOT1`. Body (after the prefix and a tab), fields
separated by `;`:

| Message | Body | Meaning |
| --- | --- | --- |
| `O` | `O;msgid;n/N;raid;author;piece` | Chunk `n` of `N` of one operation. |
| `Q` | `Q;msgid;1,3` | Please resend these chunks of `msgid` (whisper to the sender). |
| `H` | `H;raid;version;count;digest` | "Here is what I hold." Sent when an add-on loads the raid's snapshot, joins the group, or reloads. Also whispered in answer to a `P;1`. |
| `C` | `C;reqid;raid;n/N;piece` | Catch-up request: the ids the sender holds (comma-separated), chunked like `O`. |
| `D` | `D;reqid;count` | End of a reply to `C`: `count` operations were sent. |
| `P` | `P;reply` | "I run the add-on", from an officer's copy (presence for every copy is the loot session's `P`, 10.11). Carries no raid. `reply` is `1` (broadcast, please answer) or `0` (an answer). |
| `S` | `S;choice;at;by` | The group's raid selection (2.1). Carries no raid. |

- `msgid` and `reqid` are six lower-case letters or digits, chosen by the sender.
- `raid` is the raid code. A message for a raid the receiver has not loaded is ignored,
  except `P` and `S`, which carry no raid id of their own (10.4, 10.2a).
- `author` is the officer who made the operation: "First Last", the operation's
  `sender`. A direct message has the same name as the game's own sender of the message.
  A **forwarded** one (a reply to `C`) has the original author, and the game shows the
  forwarder as the sender. The add-on records the author as `sender`; it keeps the
  forwarder only in its own saved data, as `via`, and never uploads it.
- `digest` is eight lower-case hex digits: the sum, modulo 2³², of the CRC-32 of every
  operation id the add-on holds for the raid. `count` is how many.

### 10.2a Who may send each message

These rules cover the `BFLOOT1` kinds (`O`, `Q`, `H`, `C`, `D`, `P`, `S`); officers' copies
still accept these only from officers. The loot session's `BFSESS1` kinds are decided by
role on every copy, officers' included, and never by this list (10.9).

An officer's copy decides by the `officers` list (3.1) of the raid snapshot a message
belongs to. **The sender is the name the game reports for the message** (the `sender` of
`CHAT_MSG_ADDON`), never a name written inside it. A name matches by the add-on's name
rule for "First Last" (3.1). A message that fails a rule is ignored, with no notice.

**Which snapshot.** `O`, `H` and `C` name a raid code: that raid's snapshot. `D` and
`Q` carry no raid: the receiver resolves `D` by its `reqid` to the `C` it sent, and `Q`
by its `msgid` to the `O` or `C` it sent (either can be chunked, 10.3), and uses that
raid's snapshot; with no such record
the message is ignored. `P` and `S` carry no raid either (10.4): the receiver applies
every snapshot it has loaded. If **every** loaded snapshot has a list, the sender must
be on at least one; if **any** loaded snapshot has no list, the sender passes (today's
rules, the safe fallback).

| Message | Acted on only if |
| --- | --- |
| `O` (an award or other operation) | its `author` is on the list; one forwarded in a catch-up reply (10.4) also needs its **forwarder**, the game-reported sender, which is stored as `via`, on the list |
| `H`, `C`, `D`, `P`, `Q`, `S` | the sender is on the list |

- A copy with **no snapshot** (a guild member's copy, or an officer's with no raid
  loaded) never sends a `BFLOOT1` message (`O`, `H`, `C`, `D`, `P`, `Q` or `S`), and
  ignores them when received. It still sends and receives the loot session's `BFSESS1`
  messages (10.6–10.14), presence included.
- A snapshot with **no list** (absent or empty) keeps today's rules for its raid: any
  group member's message is accepted.
- The loot session and council messages that members' copies use are in 10.6–10.14.

### 10.3 Chunking

An operation is encoded (10.1) then cut into pieces of at most **160 bytes**, never
inside a UTF-8 character or a `%XX`. With the header (at most 80 bytes, prefix included,
for the longest names) a chunk is under 241. An operation that fits is one chunk, `1/1`. The receiver
keeps chunks by `msgid` and applies the operation only when all `N` have arrived. After
**10 seconds** with chunks missing it whispers a `Q` to the sender, up to three times,
then drops the partial message; a catch-up (below) covers what was dropped. Receiving
a chunk twice changes nothing.

### 10.4 Convergence

How officers' copies converge through `BFLOOT1`. The loot session's own rules are in
10.10 and 10.12.

- When an add-on makes an operation it sends it as `O` messages to the group.
- Operations are idempotent and keyed by `id`, with the arrival rules of 4.2 applied by
  the add-on itself. A void is never lost to a late award; a repeated `id` with the same
  payload is ignored. The same `id` with a **different** payload keeps the first and is
  flagged to the officer (the site would reject it as `key-conflict`).
- On `H`: if the sender's raid matches and its `digest` differs from mine, I send a `C`
  with every operation id I hold. Either side can start; the digest matches once both
  hold the same set.
- (The `C` here is officer to officer. It is not the site's catch-up of 3.4, which
  arrives through the inbox.)
- On `C`: for every operation I hold whose id is not in the list, I whisper its `O`
  messages to the requester with `author` set to the original author, then a `D`. I never
  re-forward an operation I merely received unprompted, so a message cannot loop.
- Duplicates from several officers replying to one `C` are harmless (idempotent).
- **Which officers run the add-on (`P`).** `H` is per raid and ignored for a raid the receiver has
  not loaded, so it cannot say who runs the add-on. An add-on broadcasts `P;1` to the
  group when it joins the group, reloads or logs in while in a group, and the roster is
  the senders it has seen. An add-on answers every `P;1`, even from a name it has
  seen, because a reloaded add-on has lost its roster; it whispers `P;0` back, if it
  holds a selection an `S` (below), and one `H` for each raid it has loaded, so a late
  joiner learns what it missed: its own `H` only makes the others ask it for what they
  lack, and nobody else would send it one. Nothing loops: a `P;0` is never answered, and
  a whispered `H` only sets off a `C` (above), never another `P`. A name leaves the roster when it leaves the group. The
  chooser rule (2.1) runs on this roster, the loot master and the raid leader as the
  game reports them. The `P` text carries no raid. An add-on with no raid loaded neither
  sends nor acts on this `P` (10.2a), so an officer must have loaded a raid to take part and
  be chosen; the add-on tells such an officer to load one. This `P` is the officers' own
  handshake on the group channel only; every copy's presence, members' included and on the
  `GUILD` channel too, is the loot session's `P` (10.11).
- **The selection (`S`).** `choice` is a raid code (9.1), or `-` for "not a guild run";
  `at` is the sender's time in seconds; `by` is the officer who chose, as "First Last"
  (escaped by 9.3). It is broadcast to the group when chosen, and whispered to a
  newcomer as above, with the original `at` and `by`. An add-on applies an `S` only if
  its `(at, by)` is later than the one it holds, comparing `at` and then `by` byte by
  byte, so two changes that cross end up the same everywhere and a repeat changes
  nothing. `S` is accepted only from group members. It always fits 255 bytes: at most
  8 (prefix) + 2 + 6 + 1 + 10 + 1 and a name of up to 3 × 24 bytes once escaped,
  about 100.
- **Raid code with no snapshot.** An add-on that has a raid loaded and gets an `S` for a code it has not
  loaded keeps it, shows "raid not loaded" in the Sync tab (2.1, `activeBy` `chosen` with
  `activeRaid` `nil`) and applies it when the snapshot loads. If the code names two
  loaded raids (a collision of the five characters) it uses neither and shows a notice.
- **Leaving the group** clears the roster and the selection; a new group asks fresh.

### 10.5 Worked example: a chunked message

Zoé Brûlé's add-on sends a replacement with a long note, then the receiver's add-on gets
both chunks. The operation text is 228 bytes, so it is two chunks. Each line is the
body after `BFLOOT1` and a tab; the second count is the bytes of the whole message.

```
O;k4m8q2;1/2;SA0001;Zoé Brûlé;R;rp-3n7b5x0c;aw-9d2f6h1j;1792001300;;aw-6k1m4v8z;cm9xr2lb30007k1x8q5t2n4pa;16805;Bo Marsh;cm9xr2u900042k1x8q5t2n4pa;SR;77;Traded after the roll%3B Zoé was awa
O;k4m8q2;2/2;SA0001;Zoé Brûlé;y from the keyboard and Bo was next in line.;Zoé Brûlé;1792001300
```

The first message is 201 bytes, the second 109. If only the first arrived, the receiver
whispers `Q;k4m8q2;2` after 10 seconds and the sender repeats chunk 2.

### 10.6 Sending, for both prefixes

What WoW Forever does with hidden messages, from BF Probe v7 part two (client 1.60.1.71346,
section 6 of https://github.com/robpaolella/bureaucracy-forever-addon/issues/206#issuecomment-7660497728):

- **Burst:** out of a fight the game sends 10 messages at once, then **refuses** the rest
  with `AddonMessageThrottle`; it does not queue them.
- **Boss fight:** from the pull until the boss dies every send is **refused** with
  `AddOnMessageLockdown`, to the group and as a whisper alike; the game does not hold them.
- **After the kill:** group and whisper messages work, and a whisper and a group message
  sent together can arrive in **either order**.
- **Guild, not grouped:** a hidden message on the `GUILD` channel reached a guild member not
  in a group (checked; https://github.com/robpaolella/bureaucracy-forever-addon/issues/278).
- **Not measured:** a full raid's burst
  (https://github.com/robpaolella/bureaucracy-forever-addon/issues/237, item 7), any
  `GUILD`-channel burst or throttle, and whether the limits lift after a wipe as they do
  after a kill. The limits below are set low for that reason.

So every copy sends both prefixes through **one queue**, the one its hub already keeps for
`BFLOOT1`: one message a second, a refused message tried again after 5 seconds rather than
dropped, at most 100 waiting, and emptied when the player leaves the group.
From `ENCOUNTER_START` to `ENCOUNTER_END` the queue is **held**, for every kind, and sent
at that pace after the fight; a send refused after `ENCOUNTER_END` (a wipe included) is
tried again like any refused send. While held, a loot session message that a newer one
replaces is dropped from the queue, never sent twice:

| Kind | In a boss fight |
| --- | --- |
| `BFLOOT1` (`O`, `Q`, `H`, `C`, `D`, `P`, `S`) | Held, then sent in order, as today. |
| `B`, `L`, `R`, `A`, `T` | Held on the loot master's copy. Only the newest per item copy is kept of the listing (`B`), of the call or result (`L`, `R`), of each person's relay (`A`) and of the tally (`T`). Calls need raid chat, which is locked in a fight too, so a new call waits for the end anyway. |
| `U`, `E` | Held; only the newest `U` and the newest `E` are kept. A catch-up answer is fed into the queue after the fight, and its `E` is built as it is sent. |
| `K` | Held with the message it is part of; its chunks go together. |
| `X`, `W`, `V` | Held on the player's copy; only their newest answer and newest vote per call are kept. |
| `C` | Held; one at most. |
| `P` | Held; only the newest per channel (group, `GUILD`) is kept. |

Nothing in 10.7–10.13 relies on order of arrival: revisions make a late, repeated or
reordered message harmless.

### 10.7 The loot session

A **loot session** is the drops of one corpse (a boss, or a trash pack), from the moment the
loot master takes them. The game-named **loot master** is the master looter the game
reports (`C_PartyInfo.GetLootMethod`), as a bare "First Last"; with master loot off there is
none, and no session message is sent or applied.

- **Who runs it.** Only the loot master's copy sends the session's own messages (`B`, `L`,
  `R`, `A`, `T`, `U`, `E`), and only while it is in officer mode (it needs the snapshot's
  reserves, and its awards still travel as operations, 10.4). It sends none in practice mode
  or when the group is not a guild run (2.1). Its own player's answers and vote are applied
  in its copy and never sent.
- **Session id** (`sid`): six lower-case letters or digits, chosen by the loot master's copy
  when it opens the session. A session is known by its owner (the loot master who sent it)
  and its `sid`.
- **Item copy** (`copy`): each copy of a drop in the session has a number, 1 to 40, in the
  order the loot master's copy recorded the drops; a number is never reused in a session.
  Every message about a copy names `sid` and `copy`.
- **Stamps.** `rev`, `call` and `at` are **stamps**: the sender's Unix time in seconds, made
  strictly increasing for what they order. A stamp is given **when the message leaves the
  queue** (10.6), not when the change is made: the larger of the clock and one more than
  that sequence's last stamp. A message replaced while it waits never gets one; a refused
  message keeps its stamp for the retry; a chunked message gets one stamp, when its first
  chunk goes; a catch-up re-send keeps the stamp it was first sent with.
  - **Never more than 1 second ahead.** A message is never sent with a stamp more than 1
    second ahead of the sender's clock: one that would be waits at the head of the queue
    until the clock allows it. The queue lets out at most one message a second, so this
    wait is rare.
  - **Saved.** The last stamp of each sequence is saved with what it orders (a copy's with
    its session, the council's with the council, a player's with their answers and votes).
    A sequence whose saved data is lost gives its next stamp as the clock plus 2 seconds,
    which is later than any stamp it gave before (each was at most 1 second ahead of an
    earlier clock), and sends it once the rule above allows (about a second later). Stamps
    then keep increasing, and the 1-second rule holds for every stamp sent. This assumes
    the computer's clock doesn't go back.
  - Every message the loot master sends about one item copy (`B`, `L`, `R`, `A`, `T`)
    carries the copy's `rev`, from one sequence per copy.
  - `U` carries the council's own `rev`. `E` and each session's opening carry an `at`
    from one more sequence: a session's `at` is stamped when its first `B` is sent, so a
    session whose first `B` goes after an `E` has a later `at` than it.
  - A player's answers (`X`, `W`) carry `at`, one sequence per player per call; votes
    (`V`) their own.
- **A call** is a roll call, a tie's re-roll or a council request (`L`). Its id (`call`) is
  that `L`'s `rev`. A call stays open until the copy's next `L` or `R`.
- **Kept where.** Every copy keeps the sessions it receives, saved through `/reload`, until
  its player leaves the group (the add-on's saved data, 10.14); a copy that logs in out of a
  group starts with none. The loot master's copy keeps its own the same way.
- **At most 100 live sessions** per loot master. When the loot master's copy opens a 101st,
  it **retires** the oldest session whose copies all have a result (`R` with outcome `A`);
  if none qualifies, the oldest session. A retired session is ended (10.10): the next `E`
  leaves it out, so every copy ends it and keeps showing its listings and results as
  history, and no message for it is sent or applied again. Its awards are unaffected. This
  keeps every `E` within its size (10.8).

### 10.8 Session messages

Prefix `BFSESS1`. Body (after the prefix and a tab), fields separated by `;`, each escaped
by 9.3. An empty field means "none".

| Message | Body | Channel | Meaning |
| --- | --- | --- | --- |
| `B` | `B;sid;copy/copies;rev;raid;at;boss;item;answer;names` | group | **Drops.** One item copy of the session and its answer from the reserves. Sent for each copy when the loot master takes the drops, and again (higher `rev`) when the copy's boss or answer changes. |
| `L` | `L;sid;copy;rev;mode;round;names` | group | **Call.** A roll call, a tie's re-roll, or a request to the loot council. Opens a call whose id is this `rev`. |
| `R` | `R;sid;copy;rev;outcome;method;roll;winner;key` | group | **Result.** The award, an undo or a reassignment. Closes any open call. |
| `X` | `X;sid;copy;call;at` | whisper to the loot master | **Pass**, for a call the sender may answer. |
| `W` | `W;sid;copy;call;at;worn` | whisper to the loot master | **Want it**, for a council request, with what the sender wears in that item's slot or slots. |
| `A` | `A;sid;copy;call;rev;name;answer;class;reserve;worn;won` | group | **Who wants it.** The loot master's relay of one person's Want it (or a person it added by hand) for a council request. |
| `V` | `V;sid;copy;call;council;at;for` | whisper to the loot master | **Vote** by a council member. Changeable until the award. |
| `T` | `T;sid;copy;call;rev;council;passed;waiting;noaddon;votes` | group | **Tally.** The loot master's relay of a council request's votes and counts. Open to the council. |
| `U` | `U;rev;members` | group | **Council.** The loot master's council, the loot master first, each with when they were last added. Sent when the loot master sets it (at the start of the raid), on every change, and in each catch-up answer. |
| `C` | `C` | whisper to the loot master | **Catch-up request**: "send me your sessions" (10.12). |
| `E` | `E;at;council;sessions` | group | **Sessions summary**: the loot master's live sessions and a digest of each, sent at the end of each catch-up answer and every 2 minutes (10.12). |
| `P` | `P;reply;version` | group, `GUILD` | **Presence**: "I have the add-on", with its version (10.11). |
| `K` | `K;msgid;n/N;piece` | as the whole message | **Chunk** `n` of `N` of a longer `B`, `L`, `A`, `T`, `U` or `E`. |

Fields:

- `copy/copies` (`B`): this copy's number and how many copies the session has, so a copy
  that holds fewer knows it missed some.
- `raid`: the raid code (9.1), or empty when no raid is chosen (awards held as no raid, 2).
- `at` (`B`): when the session opened (the stamp its first `B` got); the same in every `B`
  of a session. It orders sessions and is compared with `E`.
- `boss`: the boss's name as the snapshot has it (the Trash row's for trash), cut to at most
  64 bytes after escaping, never inside a UTF-8 character or a `%XX`; empty while the drop
  has no boss (11). For people only.
- `item`: the game item id, decimal, at most 7 digits.
- `answer` (`B`): what the reserves say, as the add-on resolves the drop (3.1, spending):
  `HR` with `names` all reserve holders who still count (one name: theirs without a
  roll; several: they roll), or `OPEN` (an open roll, `names` empty). Readers treat
  `SR` from older peers like `HR`. Trial and blocked holders are left out. Loot council is not an
  answer from the reserves: it is the loot master's choice, shown by a call with mode `LC`.
- `names`: "First Last" names separated by `,`. In `L`, empty means everyone in the group.
- `members` (`U`): one `name=since` per council member, separated by `,`; `since` is the
  `rev` of the `U` that last added them (for a member on since the first, that `U`'s).
- `mode` (`L`): `HR` (a roll-off among `names`; readers treat older `SR` the same), `OPEN` (everyone rolls), `LC`
  (everyone in the group may answer Want it or Pass). `round` is 1 for the first call and
  one more for each tie's re-roll, whose `names` are the tied players; at most 99.
- `outcome` (`R`): `A`, awarded, with `method`, `roll` and `winner` as 9.2 has them (a
  `LootMethod`; `roll` 1–100 or empty, always empty for `LOOT_COUNCIL`; `winner` for
  `DISENCHANT_BANK`: see below) and `key` the award's key (at most 24 characters, 9.1a). A
  reassignment is a new `A` (the replacement's new key). `N`, no result and no open call: an
  undo, or a call the loot master ended without an award; `method`, `roll`, `winner` and
  `key` are empty.
- `winner` (`R`) for `DISENCHANT_BANK`: the loot master's copy knows who the copy is owed
  to (the person it awarded the item to for disenchanting or banking) and names them in
  `R` as "First Last", so raiders' add-ons can say who it went to. It is empty only when
  the loot master's copy names no one, and a reader that gets an empty `winner` for
  `DISENCHANT_BANK` names no one. Every other method is unchanged. **This is for `R`
  only:** 9.2's and 9.4's rule (`winner` empty for `DISENCHANT_BANK`, otherwise
  malformed) is for chat lines and the section 4 operation, and does not apply to `R`. The
  award operation (section 4) and the chat lines (9.2) are unchanged: the recipient stays
  in the session, and the site and helper see nothing new.
- `call` (`X`, `W`, `A`, `V`, `T`): the call being answered or relayed.
- `worn` (`W`, `A`): up to two items, separated by `,`: what the player wears in the item's
  slot, or both slots for a ring, a trinket or a weapon. Each is the item link's
  `item:...` part (the text between `|H` and `|h`), at most 100 bytes; a longer one is sent
  as `item:<id>` alone. Empty when nothing is worn there or, for `A`, when the person was
  added by hand. What follows the id is the game's and is not checked for WoW Forever; a
  reader uses the id and hands the rest to the game.
- `name` (`A`): the person. `answer` (`A`): `W` wants it, `H` added by hand by the loot
  master (someone without the add-on), `-` no longer (they passed after wanting it, or the
  loot master took them off). `class` is a class of 3.1, or empty. `reserve` is `HR` for a holder, or empty; readers treat older `SR` the same. `won` is the item ids of their awards this raid that are
  not voided, separated by `,`, the latest 20 at most.
- `council` (`T`): the `rev` of the council (`U`) the loot master held when it built the
  tally; only that council's members' votes are in it (10.10).
- `passed`, `waiting`, `noaddon` (`T`): how many answered Pass, how many the request still
  waits on, and how many of those have no add-on (by presence, 10.11), each 0–40. `votes` is
  `voter=person` pairs separated by `,`, one for each council member whose vote counts.
- `council` (`V`): the `rev` of the council (`U`) the voter's copy held when it voted,
  which named the voter. It ties a vote to one spell on the council (10.10).
- `for` (`V`): the person voted for; empty withdraws the vote.
- `council` (`E`): the `rev` of the loot master's current council, or empty with none.
  `sessions` (`E`): one `sid:digest` per live session, separated by `,`. `digest` is eight
  lower-case hex digits: the sum, modulo 2³², of the `rev`s that make up the session's
  current state (10.12).
- `reply` and `version` (`P`): 10.11.
- A name that contains `,` or `=` is malformed (a Forever name is letters, a space and
  letters).

**Sizes.** A name is at most 49 bytes (12 + 1 + 12 two-byte letters, as 9.1a). Counted with
the prefix and its separator (8 bytes), the kinds that are never chunked fit 255 at their
worst: `P` 44 bytes (a 32-byte version), `C` 9, `X` 41, `V` 102, `R` 127 (a 15-character
method, a 24-character key), `W` 243 (two 100-byte items). `B`, `L`, `A`, `T`, `U` and `E`
carry lists, so they are sent whole when the whole body fits in 247 bytes and otherwise as
`K` chunks: the body is cut into pieces of at most 160 bytes by 10.3's rule (never inside a
UTF-8 character or a `%XX`), with a header of at most 15 bytes, so a chunk is at most 183.
`msgid` is six lower-case letters or digits, chosen by the sender, and `N` is at most 40, so
a chunked body is at most 6,400 bytes. Worst cases: a council of 40 in `U` about 2,450
bytes (16 chunks); `T` with 40 votes about 4,060 (26); `B` or `L` naming 40 holders about
2,100 (14); `A` about 460 (3). `E` lists at most 100 live sessions (10.7): about 1,630
bytes (11 chunks).

`R`'s 127-byte worst case already counts a 49-byte `winner`, so naming a disenchant/bank
recipient does not change it. The prefix stays `BFSESS1` and section 6's versions do not
change: no published add-on sends or reads session messages yet (the last published
add-on is v1.0.6, 2026-12-06; sessions arrive with 2.0.0), so no copy in the field reads
`R` the old way.

Example, a disenchant/bank result naming its recipient (69 bytes, the prefix and tab
included, as 10.13 counts; `<tab>` stands for the tab):

```
BFSESS1<tab>R;s7k2m4;3;1765000000;A;DISENCHANT_BANK;;Rae Dunn;aw-4h8k2m6p
```

### 10.9 Who may send each session message

**The sender is the name the game reports for the message** (the `sender` of
`CHAT_MSG_ADDON`, as a bare "First Last"), never a name inside it: no session message names
its own sender. A message that fails its rule is ignored and logged, never shown. These
rules hold on every copy, officers' included: the `officers` list (3.1) plays no part in
them, because the loot master, the answering player and the council are what the game and
the loot master say, and nothing in a session ever becomes an award operation (10.14).

| Message | Acted on only if |
| --- | --- |
| `B`, `L`, `R`, `A`, `T`, `E` | it came on the group channel from the game-named loot master, and (except `E`) its session is owned by that sender and not ended (10.10) |
| `U` | it came on the group channel from the game-named loot master |
| `K` | it came from the game-named loot master; the whole message must be a `B`, `L`, `A`, `T`, `U` or `E`, and is then checked as that kind. A chunk from anyone else is ignored before it is kept. |
| `X` | it was whispered to this copy, whose player is the loot master; the sender is in the group and may answer the call: named in it, or anyone in the group for an `OPEN` or `LC` call; `call` is the copy's open call |
| `W` | as `X`, and the call's mode is `LC` |
| `V` | it was whispered to the loot master's copy; the sender is on that loot master's council now and in the group, and `council` is at or after the `U` that last added them (10.10); `call` is the copy's open `LC` call; `for` is a person who wants it (an `A` answer of `W` or `H`), or empty |
| `C` | it was whispered to the loot master's copy by a group member; at most one is answered per sender every 30 seconds |
| `P` | on the group channel: the sender is in the group. On the `GUILD` channel: any sender, since the game delivers it only from members of the player's guild (10.11). A `P` that arrives as a whisper is ignored. |

Who may send, in short: the game-named loot master alone sends drops, calls, results, the
council, the relay (`A`, `T`) and the live sessions; each player answers (`X`, `W`) only
for themselves; only council members vote; any copy in the group sends presence to the
group and `C`; any guild member sends presence on `GUILD`.

### 10.10 Applying session messages

**Revisions.** A copy keeps, for each item copy, the `rev` of the listing (`B`) it holds,
and the `rev` of its stage (the newest `L` or `R`):

- A `B` with a higher `rev` than the listing's replaces it; with the same or a lower one it
  changes nothing.
- An `L` or `R` with a higher `rev` than the stage's replaces it; otherwise nothing
  changes. So a result is never undone by a late roll call, and a repeated message changes
  nothing.
- An `A` replaces that person's entry for its call if its `rev` is higher; a `T` replaces
  its call's tally if its `rev` is higher. A council change never edits a held tally:
  which of its votes are shown is worked out afresh from the newest `U` and `T` held
  (below), so the order they arrive in doesn't matter. An `A` or `T` for a call that is not open is kept
  only while its `call` is higher than the stage's `rev` (its `L` has not arrived yet) and
  applies when it does; otherwise it is ignored.
- A `U` with a higher `rev` than the council held replaces it.
- An `L`, `R`, `A` or `T` for a copy with no listing yet is kept, by the rules above, and
  takes effect once its `B` arrives and is accepted (a `B` passes only if its session has
  not ended, the `E` rule of 10.12 included); a copy that sees a session it lacks a `B`
  for, or fewer copies than `copies`, asks for a catch-up (10.12).
- On the loot master's copy, a player's answer (`X` or `W`) replaces their earlier one for
  that call if its `at` is higher, and a vote replaces their earlier vote the same way. A
  Want it after a Pass, or a Pass after a Want it, is the newer answer.

**Calls and answers.** A copy offers Roll and Pass for an `HR`, `SR` or `OPEN` call its
player may answer, and Want it and Pass for an `LC` call (members' screens: add-on design
C). Rolls are the game's `/roll` lines, read by the loot master's copy as today; a Pass
marks the player passed in that roll-off, and a roll they make after it still counts. An
`R`, or a newer `L`, closes the call: later answers and votes for it are ignored. When a
person's Want it becomes `-`, votes for them stop counting and their voters may vote again.
The loot master usually awards to the most votes and decides a tie; votes are advice, and
the `R` is the decision.

**The loot master changes.** When the game names a different loot master, or master loot
goes off, every copy **ends** the sessions the previous one owns:

- their open calls close (no Roll, Pass or Want it is asked for them any more), each copy's
  listing and any result already received stay on show, and no later message for them is
  applied, even if their owner becomes loot master again;
- the previous owner's copy ends them too and sends nothing more for them. Copies it still
  holds unawarded are handed out by the award path, which needs no session (its chat line before
  add-on 2.0.0, 9, and its `O` messages, 10.4); if it becomes loot master again it opens a new session for
  them;
- the new loot master's copy does not take the sessions over: the items are in the previous
  loot master's bags, and only the holder can trade them;
- answers and votes held for those sessions are dropped, and the council clears: it is the
  loot master's own, and the new one sends theirs (`U`).

A copy that was offline or reloading at the change ends them when it next looks: at login
or `/reload` it ends every saved session whose owner is not the game-named loot master, and
an `E` (10.12) ends the owner's sessions it doesn't list.

**The council changes** (a newer `U`):

- **Taken off:** from that `U`, the member's votes stop counting on every open council
  request, the ones they already gave included. The loot master's copy sends a fresh `T`
  (built under that `U`) for every open council request straight after each `U`. Their own
  copy stops showing the votes. Put back on, they vote again: no old vote returns, neither
  through a late `V` (below) nor through a late `T` (next point).
- **Which votes a copy shows.** From the newest `T` it holds for a request and the newest
  `U`, a copy shows a vote only if the voter is on that `U` and their `since` there is at
  or before the `T`'s `council`. A vote from before the voter was last added is therefore
  never shown, and a valid vote is hidden only until the `U` that names its voter arrives.
  This is worked out again whenever a newer `U` or `T` arrives, so it ends the same in any
  order: once a copy holds the loot master's newest `U` and `T` (the digest and catch-up of
  10.12 see to that), it shows exactly the loot master's tally.
  The loot master's copy keeps, for each council member, the `rev` of the `U` that last
  added them, and counts a `V` only if its `council` is at or after it. So a vote sent
  before a member was taken off and put back, arriving late, is ignored.
- **Added:** they may vote on the open requests from then on.
- The loot master is always on the council and cannot be taken off. A council member who
  leaves the group counts as taken off until they rejoin, and then votes again.
- An award already made is unaffected: votes are not kept once the `R` is sent.

### 10.11 Presence

Every copy, members' and officers', says it has the add-on with `P;reply;version`. One kind
serves both channels and the guild-wide ask: a `GUILD` `P;1` *is* the ask.

- `reply` is `1` (please answer) or `0` (an answer, never answered).
- `version` is the add-on's version as its files name it, at most 32 bytes of letters,
  digits, `.`, `+` and `-`, starting with a dotted number (`2.0.0`, `2.1.0-rc1`). Versions
  compare as dotted numbers, any suffix ignored (the rule the add-on uses for the
  snapshot's `addon.version`). A `P` whose version cannot be read is dropped and logged.

**On the group channel.**
- Sent `P;1` at login or `/reload` while in a group, and on joining a group.
- On another copy's `P;1`, a copy answers `P;0` to the group after a random 2–5 seconds.
  One answer covers every `P;1` heard before it goes, and a copy sends at most one group
  `P` every 10 seconds.
- Each copy keeps who in the group has the add-on and their version; a name leaves the list
  when it leaves the group, and the list clears when the player leaves the group.
- The loot master's copy shows who is out of date: a version older than its own. A
  member's copy raises the update notice when the **game-named loot master's** version is
  newer than its own, once per version; a version from anyone else never raises it.

**On the `GUILD` channel** (checked on WoW Forever, 10.6: "Guild, not grouped"):
- Sent `P;1` 10 seconds after login or `/reload` when the player is in a guild. Not on
  joining a group: guild presence doesn't depend on the group.
- On another copy's `GUILD` `P;1`, a copy answers `P;0` on `GUILD` after a random 5–30
  seconds. One answer covers every ask heard before it goes, and a copy sends at most one
  `GUILD` `P`, ask or answer, every **60 seconds**, so repeated logins and `/reload`s never
  make it send more. A full guild's answers to one ask are one message per online add-on
  user, spread over 25 seconds.
- Accepted from any sender: the game delivers `GUILD` messages only from the player's own
  guild, which is the check. Not only officers and not only the group.
- Each copy keeps who in the guild has the add-on and their version, for this session only
  (never saved). A name leaves when the guild roster shows them offline or out of the
  guild. Only online add-on users are seen: online without the add-on looks the same as
  offline.
- **Not measured:** the `GUILD` channel's burst and throttle, and a full guild's answers.
  The 60-second limit and the spread answers are deliberately low; a `GUILD` send the game
  refuses is tried again like any refused send, and if the channel stops working the
  add-on shows who has it within the group only.

An officer's copy sends this `P` as well as the officers' `BFLOOT1` `P` (10.4), which is
unchanged. Presence never decides who may send anything else.

### 10.12 The session catch-up

A copy that `/reload`ed, logged out, joined late or missed something asks the loot master
for its sessions.

- **Asked** with `C`, whispered to the game-named loot master: at login or `/reload` in a
  group, on joining a group, on dropping an incomplete chunked message from the loot master
  (no new chunk for 10 seconds; there is no `Q` for session messages), on seeing a
  session or a copy it lacks (10.10), and on an `E` that differs from what it holds
  (below). A copy sends at most one `C` every 30 seconds.
- **Answered on the group channel**, so one answer serves everyone who asked: `U`, then,
  for each item copy of every session the loot master's copy holds that has not ended, its
  `B` and its newest `L` or `R`, and for an open council request each `A` and the newest
  `T`; then an `E` last, as the answer's end. Open calls go first after `U`, then the other
  copies, newest session first. Every message carries the `rev` it was last sent with, so a
  copy that already holds it changes nothing.
- **One at a time.** A request that arrives while an answer waits to start is covered by
  it; one that arrives while an answer is being sent queues one more after it. An answer
  is built in its order when it starts and is fed into the queue as room frees (never more
  than 50 of it waiting at once, so the loot master's other messages keep their turn), until
  every message of it has gone; a request never restarts an answer that is under way. For
  example, 60 awarded copies in 15 sessions are a `U`, 120 messages (each copy's `B` and
  `R`) and an `E`: 122 in all, about two minutes at one a second, sent in full.
- **The digest finds what is missing.** A session's current state, on the loot master's
  copy and on every copy that holds it all, is: each item copy's listing (`B`) and stage
  (`L` or `R`), and for an open council request each `A` and its `T`. Its `digest` is the
  sum of those `rev`s. A copy compares each session in an `E` with its own sum (only from
  what it has accepted; a session it doesn't hold counts as different), and the council
  `rev` with its own. If any differ, it waits 10 seconds (a message may still be on its
  way), compares again, and if they still differ asks with `C`. So a single lost message,
  an `R` or an `A` included, is found even when every listing is present.
- **`E` on its own.** Besides ending each catch-up answer, the loot master's copy sends an
  `E` every 2 minutes while it holds any live session, so a copy that missed a message in
  the normal flow, with nobody asking, finds out within about 2 minutes.
- **`E`** also says "as of `at`, my sessions are these". A copy ends any session of that owner
  opened at or before `at` that `E` doesn't list. A session opened after `at` is untouched,
  so an `E` that arrives late never ends a new session. A copy keeps the newest `E` of each
  owner (by `at`) and applies it to what arrives later too: a `B` of that owner whose
  session opened at or before that `at` and is not in the list is ignored, and so are the
  `L`, `R`, `A` and `T` kept for it. For example, a copy that receives
  `E;1792001305;1792000900;s7k2m4:ab3f1235` and then a delayed `B` for session `q2w8e5`
  opened at 1792001000 ignores the `B`: the owner had already ended that session.

### 10.13 Worked example: a session, out of order, and a catch-up

Rae Quill is the loot master, on staging raid `SA0001`. The council is
`U;1792000900;Rae Quill=1792000900,Ana Vale=1792000900,Dee Holt=1792000900`. Rae takes Lucifron's two drops at 1792001100.
Each body is what follows `BFSESS1` and a tab; the bytes are the whole message's. Every
message is to the group unless it says whispered.

| Body | Bytes |
| --- | --- |
| `B;s7k2m4;1/2;1792001100;SA0001;1792001100;Lucifron;16805;HR;Ana Vale` | 76 |
| `B;s7k2m4;2/2;1792001101;SA0001;1792001100;Lucifron;16800;SR;Bo Marsh,Zoé Brûlé` | 89 |
| `L;s7k2m4;2;1792001130;SR;1;Bo Marsh,Zoé Brûlé` | 56 |
| `X;s7k2m4;2;1792001130;1792001134` (Zoé, whispered to Rae) | 40 |
| `R;s7k2m4;2;1792001190;A;SR;77;Bo Marsh;aw-6k1m4v8z` | 58 |
| `R;s7k2m4;1;1792001200;A;HR;;Ana Vale;aw-7f3k2m9q` | 56 |

This example uses legacy `SR` messages from an older peer. Ana is the sole eligible holder
for the first item; Bo and Zoé roll for the other item, Zoé passes, and Bo wins with 77.

**Out of order and repeated**, at Dee Holt's copy:

| Arrives | Dee's copy holds for copy 2 | Why |
| --- | --- | --- |
| `B` copy 2, rev 1792001101 | listed; stage none | first listing |
| `R` copy 2, rev 1792001190 | stage: Bo, `SR`, 77 | newer than the stage (none) |
| `L` copy 2, rev 1792001130 (late) | unchanged | 1792001130 is lower than the stage's 1792001190: a late roll call never reopens an awarded copy |
| `R` copy 2, rev 1792001190 again | unchanged | the same `rev`: a repeat |
| `R;s7k2m4;2;1792001260;N;;;;` (35 bytes) | stage: no result | Rae undid it; newer `rev` |
| `R` copy 2, rev 1792001190 again (very late) | unchanged | lower than 1792001260: the undo stands |

**A catch-up.** Cy Orchard `/reload`s at 1792001300 and their copy whispers `C` (9 bytes) to
Rae. Rae's copy answers to the group, in this order:

| Body | Bytes |
| --- | --- |
| `U;1792000900;Rae Quill=1792000900,Ana Vale=1792000900,Dee Holt=1792000900` | 81 |
| the two `B` messages above, unchanged | 76, 89 |
| `R;s7k2m4;1;1792001200;A;HR;;Ana Vale;aw-7f3k2m9q` | 56 |
| `R;s7k2m4;2;1792001260;N;;;;` | 35 |
| `E;1792001305;1792000900;s7k2m4:ab3f1235` | 47 |

The digest `ab3f1235` is 1792001100 + 1792001101 (the listings) + 1792001200 + 1792001260
(the stages), modulo 2³², in hex. Cy's copy fills in what it lacked and its sum then
matches. Dee's copy holds every one of those `rev`s already, so nothing changes for it.
Had Dee's copy missed the undo, its sum would use 1792001190 for copy 2's stage, differ
from `ab3f1235`, and Dee's copy would ask after 10 seconds. Had Cy's copy saved a session
`q2w8e5` of Rae's from before a loot master change, opened before 1792001305, the `E`
would end it there.

**A council request.** Rae sends Magmadar's copy of item 16796 (session `p9x3c1`, an open
roll by the reserves; its `B` is like those above) to the council:

| Body | Bytes |
| --- | --- |
| `L;p9x3c1;1;1792002010;LC;1;` | 35 |
| `W;p9x3c1;1;1792002010;1792002016;item:16812::::::::60:::::::` (Bo, whispered) | 68 |
| `A;p9x3c1;1;1792002010;1792002017;Bo Marsh;W;warrior;;item:16812::::::::60:::::::;16800` | 94 |
| `V;p9x3c1;1;1792002010;1792000900;1792002030;Bo Marsh` (Ana, whispered) | 60 |
| `V;p9x3c1;1;1792002010;1792000900;1792002031;Zoé Brûlé` (Dee, whispered) | 64 |
| `T;p9x3c1;1;1792002010;1792002033;1792000900;6;9;2;Ana Vale=Bo Marsh,Dee Holt=Zoé Brûlé` | 97 |
| `U;1792002040;Rae Quill=1792000900,Ana Vale=1792000900` | 61 |
| `T;p9x3c1;1;1792002010;1792002041;1792002040;6;9;2;Ana Vale=Bo Marsh` | 75 |
| `R;p9x3c1;1;1792002060;A;LOOT_COUNCIL;;Bo Marsh;aw-2h6j9z4b` | 66 |

Bo wants it, wears the item shown, and won 16800 tonight. (Zoé's own Want it and relay
are left out.) Ana votes Bo and Dee votes Zoé; the tally also says 6 passed and 9 haven't
answered, 2 of them without the add-on. Rae takes Dee off the council: Dee's vote stops
counting at once, and a vote Dee sends after 1792002040 is ignored. Had Rae put Dee back
with `U;1792002050;Rae Quill=1792000900,Ana Vale=1792000900,Dee Holt=1792002050`, a vote Dee sent before being taken off
and arriving only now would still be ignored: it names council 1792000900, before
1792002050, the `U` that last added Dee.

**Council changes and tallies out of order.** Say Rae does put Dee back with that `U`
(81 bytes), Dee votes Zoé again, and Rae's copy sends
`T;p9x3c1;1;1792002010;1792002052;1792002050;6;9;2;Ana Vale=Bo Marsh,Dee Holt=Zoé Brûlé`
(97 bytes). Two copies get the same messages in different orders and end the same.

Ana's copy gets the old tally late:

| Arrives | Shown | Why |
| --- | --- | --- |
| `U` 1792002040, then `U` 1792002050 | no tally yet | |
| the first `T` (rev 1792002033, council 1792000900, with Dee's old vote) | Ana for Bo | Dee's `since` (1792002050) is after that tally's council: the old vote is not shown |
| the new `T` (rev 1792002052, council 1792002050) | Ana for Bo, Dee for Zoé | Dee's `since` is at the tally's council |

Cy's copy gets the new tally before both council changes:

| Arrives | Shown | Why |
| --- | --- | --- |
| the new `T` (rev 1792002052, council 1792002050) | Ana for Bo, Dee for Zoé | the held `U` is 1792000900, where Dee's `since` (1792000900) is before the tally's council |
| `U` 1792002040 (late) | Ana for Bo | Dee is not on this `U`; the tally itself is kept unchanged |
| `U` 1792002050 (late) | Ana for Bo, Dee for Zoé | Dee is back, `since` 1792002050, at the tally's council: the valid vote shows again |

Rae awards Bo; a vote
or a Want it for call 1792002010 after the `R` is ignored. The award goes to the site as
any award does (9, 10.4); the votes, the Want it and the Pass never do.

**Presence.** Every copy in the group sends `P;1;2.0.0` (17 bytes) on joining; at login
each also sends it on `GUILD`, and the guild's copies answer `P;0;2.0.0`.

### 10.14 Older copies, saved data and the site

- **Older copies.** Copies from before the loot session register only `BFLOOT1` to
  `BFLOOT5`. The game delivers only registered prefixes, so they never receive a `BFSESS1`
  message: nothing is shown, logged or refused. `BFLOOT1` is unchanged, so their award sync
  with newer officers' copies goes on.
- **Why a new prefix, not new kinds on `BFLOOT1`:** `BFLOOT1` is officers-only (10.2a: a
  copy with no snapshot ignores all of it, and an officer's copy checks every kind against
  the list), and its `P` is the officers' handshake, answered with `S` and `H`. Today's
  copies also drop a `P` with a version field as malformed (`P;reply` exactly), so
  presence can't extend it. A separate prefix leaves every `BFLOOT1` rule as it is and keeps
  role-checked messages apart from list-checked ones.
- **Newer session formats** use `BFSESS2` and up. A copy registers `BFSESS1` to `BFSESS5`;
  a message with a higher number is ignored, and when it comes from the game-named loot
  master the copy says once per number that the add-on needs updating.
- **The add-on's saved data.** A copy saves its sessions, the council and its answers in
  `BureaucracyForeverDB`, in its own field (add-on
  https://github.com/robpaolella/bureaucracy-forever-addon/issues/242). The helper ignores
  it, but it must stay within 8.3's limits (depth 8, strings of 1,000 bytes): the helper
  refuses a file over them whole.
- **Not recorded on the site.** Calls, Pass, Want it, worn items, votes, tallies and
  presence never leave the game: they are not operations, not in the add-on's `ops` or
  `awards`, not in copy-out text (12) or chat lines (9), and the helper uploads nothing of
  them. Only the award reaches the site, as today; the disenchant/bank recipient in `R`
  (10.8) stays in the session too. No data format changes, so
  `formatVersion` stays 1 (section 6).

## 11. Boss attribution

The boss on an award comes from the raid's loot tables (the snapshot's `bosses`), not
timing alone. The add-on watches `ENCOUNTER_START` (a **pull**) and `ENCOUNTER_END`; only
an `ENCOUNTER_END` with success counts as a **kill**. A failed attempt is a pull and
nothing else.

**Candidates** for an item are the bosses whose `items` list contains it. Trash has a
row like any other boss.

**Corpse memory.** The first time a corpse is opened, the add-on notes its source GUID
(`GetLootSourceInfo`) and the time. That first-opened time is kept for the raid:
reopening the corpse never changes it, so a corpse keeps its first attribution whatever
happens later. The officer can change the boss in the pop-up before awarding; a change
applies to that award only.

| Case | Attribution |
| --- | --- |
| Item on **exactly one** boss's table | That boss, wherever it drops and whether or not it has been killed. |
| Item on **several** tables; one of them was killed, and the corpse was first opened after that kill and before the next pull | The most recently killed of those bosses. |
| Item on several tables; the corpse was first opened after the next pull began, or none of those bosses has been killed | None: the officer picks. The pop-up has no default boss. |
| Item on **no** table ("unlisted") | Trash (the raid's Trash row). The site records the award like any other if the item is a WoW Forever item, without adding it to the loot table at that moment (section 4; the site's automatic update may add it later, SYNC-SPEC section 6 step 17). With no Trash row, the officer picks. |
| A corpse **reopened** | Its first-opened time stands, so an item on it gets the attribution it would have had the first time, even after a new kill or pull. |
| A **failed attempt** (`ENCOUNTER_END` without success) | No kill is recorded, so nothing is attributed to that boss. The attempt still counts as a pull: a several-table item on a corpse first opened after it is not given to an earlier kill; the officer picks. |

Worked: Lucifron dies at 10:00 and his corpse is opened at 10:01; an item on both
Lucifron's and Magmadar's tables drops. Lucifron is the most recently killed candidate,
the corpse was opened after the kill and before any pull, so the item is Lucifron's.
At 10:05 the raid pulls Magmadar and wipes, then a trash pack's corpse is first opened
at 10:15 holding the same item: a pull began after Lucifron's kill, and the wipe killed
nothing, so the officer picks.

## 12. Copy-out text

When the helper isn't used, an officer copies the add-on's award list and pastes it on
the site's import (built in a later task; it applies the same checks and the same
arrival rules as a helper upload, sections 4.2 and 5, as the importing officer).

```
BFOUT1;<raid id>;<raid code>;<env>
<operation text>        one per line, in the order they happened
E;<count>
```

- The header names the raid (the full id), its code and the environment. The import
  rejects the paste if these do not match the raid it is open on, or the site's
  environment (section 2).
- Each line is an operation text (10.1); `raid` and `env` come from the header. All five
  operations are carried, including `confirm` and `not-confirmed`, `void` and `replace`.
- `E;<count>` closes the text; `count` is the number of operation lines. A paste with
  no `E` line, or a different count, is rejected whole, so a cut-off paste is never
  half-applied. A malformed line rejects the whole text with its line number.
- **Practice records are never copied out**: a practice award and every operation that
  names one are left out, and the count excludes them.
- Pasting twice is harmless: results are `replayed` (4.2).

### Worked example

A raid with an award that was confirmed and then replaced, and a second award that was
undone (staging, from the snapshot of 3.3). Lines are shown wrapped for reading but are
single lines in the text.

```
BFOUT1;cm9xr2k4a0001;SA0001;staging
A;aw-7f3k2m9q;lb_lucifron;16805;Ana Vale;u_ana;HR;91;;Rae Quill;1792001200;
K;cf-1x8p4d2s;aw-7f3k2m9q;1792001204;
A;aw-8d3c5n2a;lb_trash;17011;Dee Holt;u_dee;OPEN_ROLL;64;;Rae Quill;1792001230;
V;vd-5b2n8c1w;aw-8d3c5n2a;wrong winner;1792001260;
R;rp-9c4v6t0e;aw-7f3k2m9q;1792001300;;aw-2h6j9z4b;lb_lucifron;16805;Bo Marsh;u_bo;SR;77;;Rae Quill;1792001300
E;5
```

Pasted, the site records Ana's award and its confirmation, records Dee's award void
(the Undo), then voids Ana's award and records Bo's in its place.
