# Discord ↔ web sync — specification

This file is the contract between the site (`bureaucracy-forever`, Next.js on Vercel, Neon
Postgres) and the bot (Bureaucrat, discord.py, Docker on the Debian server). Put an
identical copy in both repositories. When the two sides disagree, this file wins, and the
fix is a PR to this file first.

Decisions here were made by Robert and are not open for re-litigation by the implementer:
web-only intake, rank-based rosters, outbox polling, every officer thread message becomes a
note, auto-assign Guild Member on accept, no native Discord Events, any member may sign up
and whoever doesn't fit waits on Stand-by (609; Stand-by replaces the bench).
The one exception to "every officer thread message becomes a note" is the officer–applicant
relay (§13): relay messages are never notes, and bot webhook posts in a thread are ignored.

---

## 1. Principles

1. **The Neon database is the only source of truth.** Discord displays it and accepts input
   for it. The bot never renders from its own state; it re-renders from the site's API.
2. **All business rules live in the site.** Who may accept, what accept does, when a raid
   locks, who is on a roster. The bot calls endpoints; it does not decide.
3. **Nothing inbound to the Debian server.** The bot polls the site over HTTPS. There is no
   webhook from the site to the bot. Remove `BOT_WEBHOOK_URL` and anything built on it.
4. **The bot is the clock.** Vercel's free cron is once per day, so the bot calls
   `POST /api/bot/tick` every 60 seconds and the site does whatever is due.
5. **Every synced object stores its Discord IDs** (thread, starter message, one per mirrored
   note). Changes are edits to existing messages, never re-posts.
6. **Every bot write is idempotent.** `Idempotency-Key` header on every POST/PATCH/DELETE,
   set to the Discord interaction ID or message ID that caused it. The site stores keys and
   replays the original response on a repeat. The first request claims its key before it
   runs, so a key only ever executes once; a repeat that arrives while it is still running
   waits up to 10 s for its reply, then gets `409 { reason: "in_progress", error }`, which
   the bot retries with backoff under the **same** key (the reply is replayed once ready).
   A 5xx or crash is not stored, so a retry with the same key runs again.
7. **Fail loudly, retry quietly.** A job that fails is retried with backoff up to 5 times,
   then marked FAILED and posted to `#officers` by the bot. Nothing is silently dropped.

Guild time zone is one constant, `GUILD_TZ = America/Los_Angeles`, on both sides.

---

## 2. Authentication

- Site → nothing. The site never calls the bot.
- Bot → site: `Authorization: Bearer <BOT_SHARED_SECRET>` on every request to `/api/bot/*`.
  Any other route rejects that header. Compare with a constant-time function.
- `BOT_SHARED_SECRET` is generated once (`openssl rand -base64 33`), set on Vercel and in the
  bot's env file on the server. Never printed, never committed.

---

## 3. Schema changes (site, Prisma)

Additive migrations only. Nothing existing is renamed.

```prisma
enum Standing   { ROSTER BENCH }
enum RaidStatus { SCHEDULED LOCKED DONE CANCELLED }
enum JobStatus  { PENDING RUNNING DONE FAILED }

model Application {
  // existing fields unchanged, plus:
  source            Source    @default(WEB)   // intake is web-only; field kept for symmetry
  discordThreadId   String?   @unique          // forum post (thread) id
  discordMessageId  String?                    // starter message id
  reopenedAt        DateTime?
  nudgedAt          DateTime?                  // old once-only 24h nudge; kept, unused by the §6 step 14 rules
  // Pending-application reminders (§6 step 14). All additive and nullable (count defaults 0).
  reminderKey         String?                  // the outstanding reminder's key; null when none
  reminderTriedOn     String?                  // Pacific date "YYYY-MM-DD" a reminder was last tried
  reminderCount       Int       @default(0)    // reminders sent for reminderActivityAt
  reminderActivityAt  DateTime?                // the activity time reminderCount belongs to
  reminderLastOn      String?                  // Pacific date "YYYY-MM-DD" of the last reminder sent
  reminderChannelId   String?                  // the live reminder's channel (thread or #officers)
  reminderMessageId   String?                  // the live reminder's message
  relayPingAt         DateTime?                // the last relay ping (§13); null until one is sent
  // Decision messages (§4, Decision request). All additive and nullable. A "decision message" is
  // the DM that tells the applicant the outcome; it is not one of the §13 relay messages.
  decisionMessageKind    DecisionMessageKind?    // STANDARD, CUSTOM or NONE; null = decided before this existed
  decisionMessageText    String?                 // the exact text queued; null for NONE
  decisionMessageStatus  DecisionMessageStatus?  // null for NONE, and for a decision from before this existed
  decisionId             String?                 // the current decision's id (the application.decide payload's decisionId)
  switchedAt             DateTime?               // first move to the social path after submitting; never cleared
  interviews        Interview[]
  messages          ApplicantMessage[]
}

enum DecisionMessageKind   { STANDARD CUSTOM NONE }
enum DecisionMessageStatus { QUEUED SENT NOT_DELIVERED UNCONFIRMED }

model OfficerNote {
  // existing fields unchanged, plus:
  source            Source    @default(WEB)
  discordMessageId  String?   @unique          // the thread message this note IS (Discord-origin)
                                               // or the mirror the bot posted (web-origin)
  editedAt          DateTime?
  deletedAt         DateTime?                  // soft delete; hidden on web, deleted in Discord
  mentions          Json?                      // Discord-origin: what the tags point to (§4, Mentions)
}

enum MessageDirection { TO_APPLICANT FROM_APPLICANT }
enum MessageStatus    { QUEUED SENT NOT_DELIVERED NOT_SENT }   // TO_APPLICANT only

/// The officer–applicant relay (§13). Separate from OfficerNote, which stays for officers and Raid Leads only.
model ApplicantMessage {
  id              String   @id @default(cuid())
  applicationId   String
  application     Application @relation(fields: [applicationId], references: [id])
  direction       MessageDirection
  authorUserId    String?                          // the officer; TO_APPLICANT only
  body            String                           // may be "" for FROM_APPLICANT with attachments
  createdAt       DateTime @default(now())         // FROM_APPLICANT: the DM's Discord send time
  status          MessageStatus?                   // TO_APPLICANT only; null for FROM_APPLICANT
  dmChannelId     String?                          // the DM (set when sent / received)
  dmMessageId     String?  @unique
  copyChannelId   String?                          // the thread (or #officers) copy
  copyMessageId   String?
  attachments     Json     @default("[]")          // [{ id, filename, size, spoiler }]
  editedAt        DateTime?
  deletedAt       DateTime?                        // FROM_APPLICANT: the text is kept, the copy says deleted
  mentions        Json?                            // FROM_APPLICANT: what the tags point to (§4, Mentions)
  @@index([applicationId, createdAt])
}

model RaidTemplate {
  id            String  @id @default(cuid())
  name          String  @unique               // "Molten Core"
  short         String                        // "MC" — for calendar chips and post titles
  size          Int                           // 40, 20
  durationMin   Int     @default(180)
  requirements  Json                          // { tank, healer, dps } — sums to size (older sites: { tank, healer, melee, ranged })
  active        Boolean @default(true)
  series        RaidSeries[]
  raids         Raid[]
}

model RaidSeries {
  // lockInHours and core are new (609)
  id                String   @id @default(cuid())
  templateId        String
  template          RaidTemplate @relation(fields: [templateId], references: [id])
  weekday           Int                        // 0 = Sunday … 6 = Saturday, in GUILD_TZ
  startTime         String                     // "20:00", wall clock in GUILD_TZ. NOT UTC.
  durationMin       Int
  notes             String?
  postAheadDays     Int      @default(14)
  lockMinutesBefore Int      @default(120)
  horizonWeeks      Int      @default(4)
  lockInHours       Int      @default(24)      // new (609): roster lock-in, hours before the start, copied to the raids it makes
  active            Boolean  @default(true)
  createdById       String
  createdAt         DateTime @default(now())
  updatedAt         DateTime @updatedAt
  raids             Raid[]
  core              RaidSeriesCore[]           // new (609)
}

model Raid {
  // existing fields unchanged (startsAt stays an absolute instant), plus:
  templateId        String?
  template          RaidTemplate? @relation(fields: [templateId], references: [id])
  seriesId          String?
  series            RaidSeries?   @relation(fields: [seriesId], references: [id], onDelete: SetNull)
  firstNightId      String?   @unique          // new (810): only the follow-up points to the first night
  firstNight        Raid?     @relation("LinkedNights", fields: [firstNightId], references: [id], onDelete: SetNull)
  followUp          Raid?     @relation("LinkedNights")
  detached          Boolean   @default(false)  // edited individually; series edits skip it
  status            RaidStatus @default(SCHEDULED)
  locksAt           DateTime
  lockedAt          DateTime?
  discordThreadId   String?   @unique
  discordMessageId  String?
  postedAt          DateTime?
  postPing          PostPing?                  // new (808): who the first post pings, set with postedAt (§6 step 2); never recomputed
  postPingAlone     Boolean @default(false)    // new (834): linked post decided for this night only (§6 step 2)
  remind72At        DateTime?                  // set when sent; no longer set from 609 (§6 step 3), kept for older code
  remind24At        DateTime?
  lockInHours       Int       @default(24)     // new (609): roster lock-in, hours before startsAt (§7, Roster lock-in)
  lockedInAt        DateTime?                  // new (609): when lock-in ran (§6 step 3b); set once, never cleared
  coreRemind48At    DateTime?                  // new (609): the core reminders (§6 step 3a), set when evaluated
  coreRemind24At    DateTime?                  // new (609)
  officerThreadId   String?   @unique          // new (609): the officers' raid thread in OFFICERS_CHANNEL_ID (§8)
  core              RaidCore[]                 // new (609)
  standbyAllowed    Boolean   @default(true)   // new (868): off, the raid is core list only (§7, Stand-by off); per raid, never on a series
  updatedAt         DateTime  @updatedAt       // optimistic concurrency for officer edits
  // discordEventId stays, nullable, unused. Do not build on it.
}

model Signup {
  // existing fields, with these changes:
  response   Response?                          // NOW NULLABLE: on the roster, not answered yet
  standing   Standing  @default(ROSTER)         // from 609, BENCH means "on stand-by" (below)
  attended   Boolean?                           // set by officers after the raid
  queuedAt   DateTime?                          // new (609): place in line on stand-by (§7, Place in line)
  movedOffAt DateTime?                          // new (609): an officer moved them to stand-by; set = never moved in automatically
  chosenRole SlotRole?                          // new (713): the role chosen for this raid; null = the default (§7, Chosen role)
  // @@unique([raidId, userId]) stays
}

/// New (713). The three roles a raid's slots count. Its own type: never MELEE or RANGED, and
/// never read as a character's RaidRole. A new enum: no older code reads it.
enum SlotRole { TANK HEALER DPS }

/// New (609). A raid's core characters (§7, Core characters). One row per character on the
/// raid's core list; removing a character from the list deletes its row.
model RaidCore {
  id            String       @id @default(cuid())
  raidId        String
  raid          Raid         @relation(fields: [raidId], references: [id], onDelete: Cascade)
  characterId   String
  character     Character    @relation(fields: [characterId], references: [id], onDelete: Cascade)
  userId        String                             // the character's owner, so one member is core once per raid
  user          User         @relation(fields: [userId], references: [id], onDelete: Cascade)
  createdAt     DateTime     @default(now())
  releasedAt    DateTime?                          // the hold ended; it never comes back by itself
  releaseReason CoreRelease?                       // set with releasedAt
  @@unique([raidId, characterId])
  @@unique([raidId, userId])
}

/// New (609). Why a core hold ended. A new enum: no older code reads it.
enum CoreRelease { DECLINED SWITCHED NO_ANSWER NOT_BROUGHT OFFICER LEFT_GUILD }

/// New (808). Who a raid's first Discord post pings (§5 `raid.post`, §8): the Raider role, the
/// raid's core members in its thread, or nobody. A new enum: no older code reads it. `postPing`
/// is null on a raid not yet queued for posting, and on one queued before 808, which reads as
/// RAIDER. NONE is for a linked night whose uncancelled partner already posted for the pair
/// (postedAt set, postPingAlone false; §6 step 2), not necessarily the follow-up by date.
enum PostPing { RAIDER CORE NONE }

/// New (609). A series' core list, copied to each raid the series makes (§6 step 1).
model RaidSeriesCore {
  id            String       @id @default(cuid())
  seriesId      String
  series        RaidSeries   @relation(fields: [seriesId], references: [id], onDelete: Cascade)
  characterId   String
  character     Character    @relation(fields: [characterId], references: [id], onDelete: Cascade)
  userId        String
  user          User         @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@unique([seriesId, characterId])
  @@unique([seriesId, userId])
}

enum InterviewStatus    { AWAITING_TIMES TIMES_RECEIVED PROPOSED BOOKED DONE CANCELLED NO_TIME CLOSED }
enum InterviewEndReason { DECLINED EXPIRED PROPOSAL_LAPSED }   // only with NO_TIME

/// One row per interview attempt (§12).
model Interview {
  id                String   @id @default(cuid())
  applicationId     String
  application       Application @relation(fields: [applicationId], references: [id])
  attempt           Int                              // 1, 2, … per application
  status            InterviewStatus @default(AWAITING_TIMES)
  endReason         InterviewEndReason?
  activeKey         String?  @unique                 // = applicationId while active, null once ended
  requestedById     String                           // officer
  requestedAt       DateTime @default(now())
  windowStart       DateTime                         // earliest pick: requestedAt + 2 h, rounded up to the half hour
  windowEnd         DateTime                         // latest pick: requestedAt + 7 d, rounded down
  timeZone          String?                          // applicant's IANA zone, display only
  slots             DateTime[]                       // absolute instants, half-hour starts
  timesRevision     Int      @default(0)             // +1 on every submit that changes slots
  timesSubmittedAt  DateTime?
  timesUpdatedAt    DateTime?
  proposedStart     DateTime?
  proposedById      String?
  proposedAt        DateTime?
  bookedStart       DateTime?
  bookedById        String?                          // for an accepted proposal, the proposer
  bookedAt          DateTime?
  endedAt           DateTime?
  endedById         String?                          // null when the system ended it
  remindedAt        DateTime?                        // 5-minute reminder enqueued
  joinedNotifiedAt  DateTime?                        // voice-join notice enqueued
  headsUpAt         DateTime?                        // 3-day heads-up enqueued
  requestDmId       String?                          // DM message holding the link button
  timesMessageId    String?                          // thread: the times message (embed + controls)
  proposalMessageId String?                          // thread: the "proposed" line
  proposalDmId      String?                          // DM message holding Accept / Decline
  bookedMessageId   String?                          // thread: the booking confirmation
  @@unique([applicationId, attempt])
}

/// Work for the bot. The site writes; the bot polls, runs, acks.
model OutboxJob {
  id          String    @id @default(cuid())
  type        String                            // see §5
  payload     Json
  status      JobStatus @default(PENDING)
  attempts    Int       @default(0)
  runAfter    DateTime  @default(now())         // backoff
  lockedAt    DateTime?
  lastError   String?
  result      Json?                             // what the bot reported on ack
  createdAt   DateTime  @default(now())
  @@index([status, runAfter])
}

/// Replay protection for bot writes.
model BotRequest {
  key        String   @id
  statusCode Int
  body       Json
  createdAt  DateTime @default(now())
}
```

Seed `RaidTemplate` with the raid templates configured in production:
Barrow Deeps 10 (2/2/6), Hyjal Summit 20 (2/3/15), Onyxia's Lair 40 (3/12/25).
Order is tank/healer/dps.

Roster derivation (amended 2026-09-27, Robert's decision): Discord is the source for who is
in the guild. `User.inGuild` is true for anyone holding Guild Member or Officer; only they
appear on the web roster, with or without a main character. `User.rank` is the roster rank
and goes **both ways**: the Discord roles Officer > Raid Lead > Trial > Raider set it (anyone
else is `SOCIAL`), and a rank set on the web roster editor pushes the matching roles back through
`member.roles.sync` (Raider for raiders and officers, Raider + Raid Lead for raid leads, Raider +
Trial for trials, Social for socials; every rank but `RAID_LEAD` takes Raid Lead off; Officer is
never touched). Whichever side wrote last wins; a snapshot arriving while
a web-set rank still has an open `member.roles.sync` job leaves that rank alone. The main
character's `rank` column mirrors `User.rank`. A user is on the roster of every generated raid
if `inGuild` and `rank` is `RAIDER`, `RAID_LEAD`, `TRIAL` or `OFFICER`; a main is not required.
Rank values are `OFFICER`, `RAID_LEAD`, `RAIDER`, `TRIAL` and `SOCIAL` (lowercase in replies to the
bot, so `raid_lead`). **Raid Lead (802):** a Raid Lead counts as a raider everywhere a Raider does
and may schedule raids on the site; nothing else. While the site's `DISCORD_ROLE_RAID_LEAD` is
unset, nobody reads as Raid Lead and a snapshot leaves a stored `RAID_LEAD` alone unless the member
now holds Officer or has left the guild.

Class roles (amended 2026-10-31, Robert's decision): Discord class tags (`<Class>`) and
`<Class> Main` roles follow the website's characters through `member.classes.sync` (§5), which the
site sends for character changes made by the member, an officer or the bot's panel. The main's
group-finder role (Tank, Healer or DPS, from its raid role) follows the main the same way (amended
2026-11-28, Robert's decision); picks made on the panel stay, except a pick of the role the main
already filled, which then follows the main. The panel
still sets its own roles first (§9.7); the job then makes Discord match the website.

The bot sends `POST /members/sync` with every guild member's id, display name, avatar and
role ids every `SNAPSHOT_SECONDS` (`full: true`, only from a complete member cache) and for one
member, in order, on every roster-relevant role change, join or leave. Members missing from a full
snapshot have left and get `inGuild = false`. Role changes the bot makes itself go out as one
`member.edit`, so Discord reports one state, not two halves.

Trials: accepting a raider application sets `rank = TRIAL`, `trialStartedAt = now`, and the
decide job adds Guild Member, Raider and Trial and removes Guest and Social. Anyone who gets
the Trial role another way (the #new-users triage, an officer by hand) starts the same clock
through the snapshot. The check-in is due at `User.trialCheckInAt`, or fourteen days after
`trialStartedAt` while that is unset; tick then enqueues one `trial.checkin` and sets
`trialNudgedAt`. The bot posts it to `#officers`, mentioning the Officer role, with **Promote to
Raider** and an **Extend trial** menu (1 to 7 days), both answered through
`POST /members/:discordId/trial`. Promote sets rank RAIDER the way the roster editor does (the
Trial role comes off through `member.roles.sync`); extend sets `trialCheckInAt = now + days` and
clears `trialNudgedAt`, so the check-in comes back then. Leaving Trial by any route clears
`trialStartedAt`, `trialNudgedAt` and `trialCheckInAt`. This is the only trial reminder;
officers and Raid Leads may still end a trial on the roster editor (a Raid Lead only by promoting a Trial to Raider). The trial DM text is a placeholder until
Robert writes the real one.

### Stand-by data and compatibility (new 609)

What each sign-up row means from 609 (the rules are in §7):

| Row | Meaning |
|---|---|
| `ROSTER`, `ACCEPT` | Holds a slot |
| `ROSTER`, `TENTATIVE` | Holds a slot: a core member whose hold is active, or someone an officer moved in |
| `ROSTER`, `null` | A core member who hasn't answered (**changed (731):** before, any roster-rank member, or anyone an officer moved off who withdrew, §7); holds no slot (a core character's held slot lives on `RaidCore`) |
| `ROSTER`, `ABSENT` | Declined; holds no slot |
| `BENCH`, `ACCEPT` or `TENTATIVE` | On **stand-by** |

So a slot is exactly a `ROSTER` row with `ACCEPT` or `TENTATIVE`; there is no separate slot
flag. A `BENCH` row is never `null` or `ABSENT`: Decline and withdrawing set `ROSTER` (§7).
A role's **taken** slots are its slot rows (by the role the sign-up counts in, below; before 713
the brought character's current role, melee and ranged counted as DPS) plus its active core holds whose member hasn't answered; its **free**
slots are its number from `requirements` minus taken, never below 0. Taken above the number is
"over by N".

**Compatibility rule.** The code on `main` before the 609 package must still run against the
migrated database, so the package can be rolled back without undoing a migration
(https://github.com/robpaolella/bureaucracy-forever/issues/622; the rollback notes are S7's).
- No new value in an enum older code reads. `Standing` stays `ROSTER | BENCH` and `Response`
  is unchanged. `CoreRelease` is new, so no older code reads it.
- `standing` keeps a meaning the old page can show: the old page's role groups (ROSTER rows
  that accepted or are tentative) are exactly the slot holders, its Bench card is stand-by, and
  its No response and Absent lists are the unanswered and declined `ROSTER` rows. **Changed (731):**
  the new page has no No response list, and the tick creates unanswered `ROSTER` rows only for core
  members (§6, §14), so the old page's No response list shows only them, apart from the old unanswered rows
  §6 says are kept.
- `counts.bench` in `GET /raids/:id` stays, as a copy of `counts.standby`, for older bots.
- Every other change is a new nullable or defaulted column, or a new table, which older code
  ignores. `remind72At` and `remind24At` stay.

**Launch conversion** (decision 25), run once inside the migration that adds the Signup
columns, queuing nothing: every `ROSTER` + `ACCEPT` row keeps its slot, even past a role's
number; `ROSTER` + `TENTATIVE` rows move to `BENCH`; `BENCH` rows stay `BENCH`, and a `BENCH`
row whose member has a roster rank (an officer benched them) gets `movedOffAt` set; a `BENCH`
row that is `null` or `ABSENT` becomes `ROSTER`. `queuedAt` is set from each answered row's
`updatedAt`. The migration that adds the core and lock-in columns sets `lockedInAt` on every
raid already past its lock-in time, with no messages.

### Linked raid nights (new 810)

- A pair contains exactly two raids. Only scheduling (`POST /api/raids`) creates a link,
  making both nights in one transaction; existing raids cannot be linked. The follow-up's
  nullable, unique `firstNightId` points to the first night. Neither night may belong to a
  series, be its own other night, or belong to another pair (no chains or third night).
  A database check rejects a self-link; the site enforces the remaining pair rules.
- Deleting the first night sets the follow-up's link to null; deleting the follow-up removes
  its link. Either way the survivor is an ordinary raid, with its answers untouched.
  Cancelling either night keeps the link and does not cancel the other night.
- The follow-up must start **strictly after** the first night's end (`startsAt + durationMin`),
  and both starts must be in the same **raid week**: Tuesday 7:00 AM guild time, inclusive,
  to the next Tuesday 7:00 AM, exclusive (`GUILD_TZ`). Each night is judged by its start;
  exactly 7:00 AM Tuesday belongs to the new week. Reset follows daylight saving: 7:00 AM on
  the guild's clock all year, not a fixed UTC offset or a fixed 168-hour interval.
- Scheduling or editing a pair refuses a result outside that shape, before writing either
  night. Date and start-time edits affect only the selected night but validate the resulting
  pair; duration edits also recheck its order. Order failure takes precedence over week
  failure. The site uses the same check for scheduling and editing; the bot checks nothing.
  Example (2026, guild time, evening starts): Tue Dec 15 and Thu Dec 17 are valid; Mon Dec 21
  and Wed Dec 23 are refused because reset is Tue Dec 22 at 7:00 AM.
- Compatibility: the link is additive and nullable, every existing raid is unlinked, and
  older site code ignores it. The API additions below are optional for older bots; missing
  `linked` means no both-nights control. This contract precedes the site's implementation
  (https://github.com/robpaolella/bureaucracy-forever/issues/811 through
  https://github.com/robpaolella/bureaucracy-forever/issues/814).

### Chosen role data and compatibility (new 713)

Plan: https://github.com/robpaolella/bureaucracy-forever/issues/713 (decisions and critique
findings below are numbered as there).

- **The role a sign-up counts in** is `chosenRole` when set, otherwise the brought character's
  own `raidRole` converted (tank → Tank, healer → Healer, melee and ranged → DPS), or none when
  the sign-up brings no character. One site helper computes it, and everything that counts
  roles uses it (§7, Counts).
- `chosenRole` null means **the default**: the sign-up follows the character's own role,
  including later edits to it (decision 8). A set value is a choice and stays when the
  character's own role later changes, even if it comes to match the choice (critique finding 2).
  Choosing the entry marked default stores null, never the matching value.
- A choice is always one the brought character's class can play (§7, Chosen role); the site
  checks it on every write and clears it whenever the brought character changes (except a
  member's own switch that keeps the held role, §7, Chosen role, Switching character).
- **Compatibility.** The migration adds one nullable column and one new enum, and converts
  nothing: every existing sign-up starts on the default. Code from before 713 ignores the column,
  so the site can be rolled back without undoing the migration. After a rollback, chosen roles
  count as the character's own role again, so a role can show over its number until officers
  sort it.
- **Coming back after a rollback.** Old code can switch a sign-up's character without clearing
  `chosenRole`, which would then count on the wrong character. So the 713 code ignores a stored
  choice the brought character's class can't play, and returning to it after a rollback during
  which the old code ran starts with a one-off step: clear `chosenRole` on every sign-up, so
  everyone is back on the default and members who want another role choose again. (Old code
  can move a sign-up's character without touching it, for example when a deleted alt falls
  back to the main, so no narrower rule is safe.) S7's rollback notes
  (https://github.com/robpaolella/bureaucracy-forever/issues/721) carry the step.

---

## 4. Site API for the bot

All under `/api/bot/`. JSON in, JSON out (204 has no body). 401 on bad secret. 409 on a state
conflict with a `reason` string the bot shows verbatim to the user who clicked, except the
character routes below: their `reason` is a stable code and `error` is the message to show.
Any route that takes `Idempotency-Key` may also answer `409 { reason: "in_progress", error }`
(§1.6): retry with backoff under the same key rather than showing it.

**Actor authority (831).** The routes below marked **Officer or Raid Lead** use the site's
shared rule: stored `role = OFFICER`, or stored `role = MEMBER`, `rank = RAID_LEAD` and
`inGuild = true` while `DISCORD_ROLE_RAID_LEAD` is configured. The current row is read for
each action. With the setting missing, only officers pass. Other actors receive 403.
Application decisions, reopening and trial check-ins remain **officer-only**. Bearer-only
reads (including application/log lookups and upcoming interviews) remain bearer-only; the
bot checks command access for `/broadcast`, `/interviews`, `/reschedule`, `/logs`,
`/recruitment`, `/interview` and `/message` (bot follow-up 544).

| Method | Route | Purpose |
|---|---|---|
| GET | `/outbox?limit=20` | Next pending jobs whose `runAfter` has passed. Marks them RUNNING with `lockedAt`. Jobs locked > 5 min are returned again. |
| POST | `/outbox/:id/ack` | `{ ok: true, result? }` → DONE, store result, apply it (see §5). `{ ok: false, error }` → attempts+1, PENDING with `runAfter = now + 2^attempts min`, FAILED after 5. |
| POST | `/tick` | Runs everything due (§6). Idempotent. Returns counts of what it did. |
| GET | `/applications/:id` | Full application + notes, for rendering, plus `interview`: the latest attempt in the `GET /interviews/:id` shape without `slots`, or `null` if there is none, `reminder`: `{ pending, live }` (§6 step 14, Fresh check), `switched`: boolean (true once `switchedAt` is set), and `declineMessage`: the standard decline message for this applicant (text below), for the Discord preview. It is built by the same function the decision uses, so the preview is what a standard decline sends. |
| POST | `/applications/:id/decision` | `{ status: ACCEPTED\|DECLINED, byDiscordId, reason?, message?, acceptAs? }`. `message` (Decline only) and `acceptAs` (Accept only) are described under [Decision request](#decision-request), with every 400 and 409. Officer-only (`byDiscordId` must resolve to an OFFICER, else 403). 409 if not PENDING. The unused `reason` field is unchanged. |
| POST | `/applications/:id/reopen` | `{ byDiscordId }`. Officer-only (403 for a Raid Lead). 409 if PENDING. Clears the decision message fields and `decisionId`; `switchedAt` stays. |
| POST | `/applications/:id/notes` | `{ discordMessageId, authorDiscordId, body, createdAt, mentions? }` ([Mentions](#mentions)). Officer or Raid Lead author; otherwise 403 and the bot ignores the message. |
| PATCH | `/notes/by-message/:discordMessageId` | `{ body, mentions? }` ([Mentions](#mentions)): replaces the stored `mentions`; omitted, it clears them. |
| DELETE | `/notes/by-message/:discordMessageId` | soft delete |
| GET | `/raids/:id` | Raid + template + counts + `requirements` and `bars` + `viewer` block when `?discordId=` is given. `requirements` (needed) and `bars` (roster acceptances) are `{ tank, healer, dps }`; `bars` counts ROSTER + ACCEPT by the brought character's role, with melee and ranged counted as DPS (**changed (713):** by the role the sign-up counts in, §3). A site from before this change sends `{ tank, healer, melee, ranged }` instead, and the bot must accept both: it draws three lines (Tanks, Healers, DPS) when `requirements` has a `dps` key, otherwise four. A missing `bars` key counts as 0. Stored values in the older shape are read by the site as DPS = melee + ranged. A character's `raidRole` stays tank, healer, melee or ranged. The `viewer` block is `{ standing, response, character, characters?, lootTable, reservesLocked, reservesComplete, reservesUrl }`, or `null` when that member has no sign-up (so cannot reserve). `lootTable` is true when loot is on, the raid allows reserves (officers can switch reserves off for one raid), the raid's template has at least one loot-table item and the member can reserve; it is false for a member on the Trial rank, who can't set reserves, so the bot shows them no reserve prompt; `reservesLocked` is true from `startsAt − 120 min` (for a linked pair that shares reserves, from 120 minutes before its first night that is not cancelled, the same on both nights) (the reserve lock, not the sign-up lock; with `OPEN_UNTIL_START` on, which only staging sets, the reserve lock is the start, and the bot keeps using the lock times and flags the site sends); `reservesComplete` is true only when the member has all the loot reserves the raid allows (the raid's reserves per member, one to five, two by default; for a linked pair that shares reserves one set covers both nights, while an older pair that predates sharing completes each night separately), as for `raid.reserves.remind`; `reservesUrl` is `<site>/members/calendar/<raidId>?reserves=1`, which opens that member's own reserves window after sign-in when they are Accept or Tentative with a character, the raid is not cancelled and reserves aren't locked, and otherwise just shows the raid page. `character` is the brought character `{ id, name, wowClass, spec, raidRole, level, underRaidLevel }` (the sign-up's saved character, otherwise the main), or `null`; `level` is the character's level from Blizzard's WoW Forever profile, or `null` when unknown (never looked up, not found, or last confirmed over 30 days ago), and `underRaidLevel` is true only when `level` is known and under 60 (the site decides the threshold; the bot shows it, never compares levels itself); the bot must tolerate both fields missing on older sites; a first Accept or Tentative saves the member's default character when they have set one (see `/respond`); `wowClass` and `raidRole` are lowercase. `characters` is the member's list in the `/members/:discordId` format, main first then alts by name, sent only when the member has alts (**changed (713):** whenever the member has more than one choice, each character with its `roles`; see [Chosen role](#chosen-role-new-713)). `POST /raids/:id/respond` answers with the same `viewer` block. The bot must tolerate a missing `character` on older sites and show no character menu without `characters`. Character names are private to this viewer block, never added to the embed (§8). **New (609)**, all of which a site from before 609 doesn't send (the bot then keeps today's behaviour, §8): `counts.standby`, the stand-by count (`BENCH` rows, §3), with `counts.bench` kept as a copy of it; `slotsLeft`, true while at least one role has a free slot for a member who isn't core (§3), which the post uses for the invite line (§8); `lockInAt` (ISO, `startsAt − lockInHours`) and `lockedInAt` (ISO or `null`); `officerThreadId` (`null` until the officers' thread exists, §8); and in the `viewer` block `place` (`"roster"` when the sign-up holds a slot, `"standby"` when it is on stand-by, `null` when unanswered or declined), `core` (`{ characterId, characterName, held }` when one of the viewer's characters is on this raid's core list, `held` true while the hold is active; otherwise `null`) and `placement` (the placement sentence, §8, or `null` when unanswered or declined, except a held core slot, which has its own sentence). The bot shows `placement` as the site sends it and never builds one. **New (713):** the `viewer` block adds `role` and `roleChosen` ([Chosen role](#chosen-role-new-713)). **New (808):** `postPing`, who the raid's first post pings: `"raider"`, `"core"` or `"none"` as tick recorded it (§6 step 2), or `null` while the raid hasn't been queued for posting and for a raid queued before 808 (the bot reads `null`, a missing field or a value it doesn't know as `"raider"`); and `postPingDiscordIds`, for `"core"` the Discord ids of the raid's active core members (`RaidCore` rows with `releasedAt` null) as they are when the bot asks, oldest core entry first, so someone taken off the core list before the job runs isn't pinged; `[]` for any other value. A site from before 808 sends neither. **New (868):** `standbyAllowed`, `false` when officers have switched stand-by off for the raid (§7, Stand-by off), when the post shows no stand-by invite line (§8). A site from before 868 doesn't send it; the bot reads a missing value as `true`. |
| GET | `/raids?byDiscordId=` | For `/broadcast` (§14). Officer or Raid Lead. `{ raids: [{ id, name, startsAt, status }] }`: every raid whose `startsAt` is at or after now minus 7 days, any `status` (including `CANCELLED` and `DONE`), earliest first, at most 25 (the furthest-future drop off). `name` is the stored raid name (`Template — Ddd Mon D`, or `Template: <addition> — Ddd Mon D` when officers added words to the title, such as "Upper Blackrock Spire: Key Run — Tue Nov 24"; at most 100 characters); `startsAt` is ISO; `status` is the `RaidStatus`. None: `{ raids: [] }`. Read-only. |
| GET | `/raids/:id/signups?byDiscordId=` | For `/broadcast` (§14). Officer or Raid Lead. `{ raid: { id, name, startsAt, status }, signups: [{ discordId, response, standing }] }`, one entry per sign-up row: `response` is `ACCEPT`, `TENTATIVE`, `ABSENT` or `null`; `standing` is `ROSTER` or `BENCH`. From 609 `BENCH` means on stand-by (§3), so the shape is unchanged and `/broadcast` reads stand-by from it (§14). Checks run in this order: bad bearer 401; missing or malformed `byDiscordId` 400 `{ reason: "invalid", error }`; not an officer or Raid Lead (or unknown id) 403 `{ reason: "forbidden", error: "Only officers can send broadcasts." }`; unknown raid 404 `{ error }`. Both routes share the 400 and 403 rules. Read-only. |
| POST | `/raids/:id/respond` | `{ discordId, response: ACCEPT\|TENTATIVE\|ABSENT, reason?, characterId? }`. Optional `characterId` must belong to the member; invalid/not theirs, or any character with ABSENT, returns 400. Omitted: on a first Accept or Tentative (the sign-up had no answer, was withdrawn, or was ABSENT) bring the member's default character, which they set on the site; without a default, or on any other answer, preserve the saved choice, or use the main for a new sign-up. Changing the default later never changes existing sign-ups, and a deleted default means none. `/bench` follows the same rule. A new sign-up can choose an alt directly. For a chosen or default character that differs from the saved one, write the answer then switch character in the same transaction using the shared reserve rule; a switch refusal rolls back the entire answer and returns its status and `{ reason }`. Success includes `removedReserves: [{ kind, itemName, reason }]` (no item ids; `[]` when none or no switch), so the bot can explain reserves the new character cannot take. Uses `Idempotency-Key`, replaying the original status and body except `viewer.character.level` and `viewer.character.underRaidLevel`, which are omitted (**changed (728):** and the same two fields on each `viewer.characters` item). Rules in §7, including the sign-up lock. `/bench` does not accept character choice. **New (609):** an optional `confirm` (boolean; anything else is 400) is the member's go-ahead. A change that would give up the member's slot or core slot (§7, Go-ahead) is refused unless `confirm` is `true`, with `409 { reason, needsConfirm: true }` where `reason` is the warning text (§8) the bot shows above **Confirm** / **Keep my slot**; nothing is changed. **New (736):** an overlap warning (§7, Go-ahead) is the same 409 with `overlap: true` added, `{ reason, needsConfirm: true, overlap: true }`; a bot that ignores `overlap` still works with the old labels, and one that reads it labels the buttons **Answer anyway** / **Go back**. Confirm sends the same request again with `confirm: true` under the Confirm click's own `Idempotency-Key`. A `confirm` on a change that needs none is ignored. Success echoes the `viewer` block with its new `place`, `core` and `placement`. With no `characterId`, an answer from a member with an active core hold brings the core character, ahead of the default (§7). **New (713):** an answer keeps a chosen role unless it changes the character ([Chosen role](#chosen-role-new-713)); `/respond` takes no `role`. **New (868):** on a raid with stand-by off (§7, Stand-by off), a new Accept or Tentative from a member with no core entry on the raid and no Accept or Tentative there is `409 { reason }`, `reason` being "This raid is core list only. Ask an officer if you'd like to join.", which the bot shows as it shows other refusals; nothing changes. A Decline is never refused for it. `/bench` follows the same rule. |
| POST | `/raids/:id/bench` | `{ discordId }`. Before 609: opt onto the bench, 409 if already on roster. **Changed (609):** kept only for a click on an old **Join bench** button; it answers exactly as `/respond` with `response: ACCEPT` and no `characterId`, including its reply body (`removedReserves` too). An Accept never needs the go-ahead, so it is never refused for one. |
| POST | `/raids/:id/attendance` | `{ byDiscordId, attended: [discordId], absent: [discordId] }`. Officer or Raid Lead, after `startsAt + durationMin`. |
| PUT | `/raids/:id/character` | `{ discordId, characterId }` changes the character on an Accept/Tentative sign-up using the shared switch/reserve rule. 200 `{ character: { id, name, wowClass, spec, raidRole, level, underRaidLevel }, removedReserves: [{ kind, itemName, reason }] }`; class and role are lowercase, removed reserves omit item ids; `level` and `underRaidLevel` are as in the `GET /raids/:id` viewer block, and the bot must tolerate both missing. Choosing the character already brought returns 200 with `removedReserves: []`, even after the sign-up lock. Otherwise `locksAt` governs (not the reserve lock); no officer override. 400 `{ reason: "invalid", error }` for a malformed body or a character not owned by the member; 409 `{ reason: "no_signup"\|"cancelled"\|"done"\|"locked", error }` for no Accept/Tentative sign-up or a closed raid; 403 `{ reason: "forbidden", error }` for a social member. `error` is the site's refusal message, including the sign-up lock message for `locked`. Unknown member or raid: 404 `{ error }`; oversized body: 413 `{ error }`. Uses `Idempotency-Key`, replaying the original status and body (including removed reserves) except `character.level` and `character.underRaidLevel`, which are omitted. **New (609):** the same optional `confirm` as `/respond`. A switch that gives up the slot or core slot without it is `409 { reason: "needs_confirm", error, needsConfirm: true }`, `error` being the warning text (§8), and changes nothing; the "Which character?" menu then shows **Confirm** / **Keep my slot**. The 200 reply adds `place` and `placement`, as in the viewer block. **New (713):** an optional `role`, and the reply adds `role` and `roleChosen` ([Chosen role](#chosen-role-new-713)). |
| GET | `/members/:discordId` | role, rank, guild membership, main character (existing fields unchanged), plus `characters: [{ id, name, wowClass, spec, raidRole, isMain }]`, main first then alts by name. `wowClass` and `raidRole` are lowercase. 404 if unknown. |
| POST | `/members/:discordId/characters` | `{ name, wowClass, spec, raidRole }` adds an alt; `name` must be two parts, a first and a second name ("Red Tape"), 2–12 letters each, else 400 `invalid`; using the site's character rules; `raidRole` maps to the rules' `role`. 201 `{ character: { id, name, wowClass, spec, raidRole, isMain } }`; same-name alt for this member returns 200 with the existing character, without changing it. 404 unknown member; 400 `{ reason: "invalid", error }`; 413 `{ error }` for an oversized body; 409 `{ reason: "name_taken"\|"limit"\|"no_main"\|"busy", error }` (`busy` means retries lost a race; retry with a new interaction/key, since the same key replays the same failure). Maximum eight characters including main. Uses `Idempotency-Key`; a replay preserves the original status and body. Queues `member.classes.sync` (§5) when a character was added or removed. |
| DELETE | `/members/:discordId/characters/:characterId` | Removes an alt, never a main (including a lone main). 204 with no body when removed or already gone, including a concurrent removal. 404 unknown member or another member's character; 409 `{ reason: "main"\|"busy", error }` if main or retries exhausted (`busy` requires a new interaction/key to retry; the same key replays the failure). Uses `Idempotency-Key`, including bodyless 204 replay. Queues `member.classes.sync` (§5) when a character was added or removed. |
| PUT | `/members/:discordId/main` | `{ firstName, secondName, wowClass, spec, raidRole }`, both names required (non-blank, 2–12 letters each, else 400), from the "Set my main" flow (§9.7). Creates or replaces the member's main on the roster; rank untouched. 404 unknown member, 409 name taken. Queues `member.classes.sync` (§5) for the main's new class only. |
| GET | `/classes` | Classes, specs and the raid roles each spec fills, for the bot's menus. |
| POST | `/members/:discordId/trial` | `{ action: promote\|extend, days?, byDiscordId }` from the trial check-in (§3). `byDiscordId` must be an OFFICER, else 403. `days` is 1–7 for extend. 404 unknown member; 409 with `reason` when they are not a trial any more. Answers `{ action, rank, checkInAt? }`. |
| GET | `/needs` | Recruitment needs for `/recruitment` (§9.8): `{ statuses: [high, medium, closed], classes: [{ key, label, specs: [{ name, status }] }] }`, every spec listed, closed unless an officer set it. A spec that fills two raid roles is listed once per role, each with its own status: Feral is `Feral Tank` and `Feral Melee DPS`. |
| PUT | `/needs` | `{ wowClass, spec, status, byDiscordId }` from `/recruitment`; `spec` is a name from `GET /needs`. Officer or Raid Lead `byDiscordId`, else 403; 400 for an unknown class, spec or status. The same write as the web needs editor, so the recruitment page, the home teaser and the officer editor show it within a minute. Anything but high also takes the spec's home-page star away. Answers `{ wowClass, spec, status }`. |
| POST | `/members/sync` | `{ members: [{ discordId, name, avatarUrl, roles }], full }`. Upserts every member's name, avatar, site role, `inGuild` and rank from their Discord roles (§3). With `full`, anyone not listed gets `inGuild = false`. Idempotent; no Idempotency-Key needed. |
| POST | `/applications/:id/messages` | Officer or Raid Lead → applicant relay (§13). `{ byDiscordId, body }`, key = the popup's interaction id. 201 `{ message }` with status `QUEUED`; enqueues `application.message.send`. |
| POST | `/applicant-messages` | An applicant's DM to the bot (§13). `{ discordId, dmChannelId, dmMessageId, body, createdAt, attachments, mentions? }` ([Mentions](#mentions)), key = the DM message id. `{ stored: true, applicationId, messageId }` and enqueues `application.message.copy`, or `{ stored: false }`. |
| PATCH | `/applicant-messages/:dmMessageId` | `{ body, mentions? }` ([Mentions](#mentions)). Edit of a stored DM (§13). `{ changed, … }`. |
| DELETE | `/applicant-messages/:dmMessageId` | Delete of a stored DM (§13): marks it deleted, keeps the text. `{ changed, … }`. |
| GET | `/applicant-messages/open` | For the bot's catch-up (§13): one entry per `PENDING` application. |
| GET | `/messages/:id` | One relay message for rendering (§13), with `ping`. |
| POST | `/applications/:id/interview` | Start an interview (§12). Officer or Raid Lead. `{ byDiscordId, confirmSecond? }`. 201 `{ interview }` (the read shape below). Enqueues `interview.request`. |
| GET | `/interviews/upcoming` | Every `BOOKED` interview whose `bookedStart` is after now, for the bot's `/interviews` command (§8): `{ interviews: [{ interviewId, applicationId, startsAt (ISO), characterName, bookedBy: { discordId, name } \| null, threadId \| null }] }`, in start order; the same item shape as the `interview.digest` payload (§5). Interviews still arranging a time are not listed. Matched before `/interviews/:id`. |
| GET | `/interviews/:id` | Read an interview for rendering (§12): `{ id, applicationId, attempt, status, endReason, applicant: { discordId, characterName }, threadId, timeZone, timesRevision, slots: [ISO], requestedAt, timesUpdatedAt, requestedBy, proposedStart, proposedBy, bookedStart, bookedAt, bookedBy, endedAt, pageUrl, requestDmId, timesMessageId, proposalMessageId, proposalDmId, bookedMessageId }`. `bookedAt` is the booking token (§12, Lifecycle), ISO or `null`. `requestedBy`, `proposedBy` and `bookedBy` are `{ discordId, name }` or `null`; `pageUrl` is `<site>/apply/interview`. 404 `{ error }` if unknown. |
| POST | `/interviews/:id/book` | `{ startsAt, timesRevision, byDiscordId }`. Officer or Raid Lead. 200 read shape. |
| POST | `/interviews/:id/reschedule` | `{ startsAt, bookedAt, byDiscordId }`: Officer or Raid Lead; move a `BOOKED` interview to another of the applicant's bookable starts (§12, Reschedule). `bookedAt` is the booking token read when the officer's `/reschedule` ran. 200 read shape. Enqueues `interview.moved`. |
| POST | `/interviews/:id/propose` | `{ startsAt, byDiscordId }`. Officer or Raid Lead. 200 read shape. |
| POST | `/interviews/:id/answer` | `{ discordId, answer: accept\|decline }`. 200 read shape. |
| POST | `/interviews/:id/cancel` | `{ byDiscordId }`. Officer or Raid Lead. 200 read shape. |
| POST | `/interviews/voice-join` | `{ discordId, channelId }`. 200 `{ notified: boolean, interviewId? }`. |
| GET | `/health` | `{ ok: true, version }` |

Every write here that changes something Discord shows **also enqueues the matching
`*.update` job**. That is how a click in Discord ends up re-rendering the embed: the bot
posts the response, the site stores it and enqueues `raid.update`, the bot picks that up on
its next poll and re-renders from `GET /raids/:id`. The bot must not update the embed
directly from the click; it may reply ephemerally ("You're set to Accept") immediately.

### Linked nights API (new 810)

**`GET /raids/:id`** adds `linked`, null for an unlinked raid, otherwise:

```json
{
  "linked": {
    "id": "other-night-id",
    "name": "Onyxia's Lair — Thu Dec 17",
    "startsAt": "2026-12-18T04:00:00.000Z",
    "night": "first",
    "bothOpen": true,
    "sharedReserves": true
  }
}
```

`id`, `name` and ISO `startsAt` describe the **other** night. `night` describes the
**requested** night: `"first"` or `"follow_up"`. `bothOpen` is true only while both raids
accept a member's answer under the site's actual single-night write rule: neither cancelled
nor done, and neither past its effective sign-up closing time, including the site's
`OPEN_UNTIL_START` setting. It is not an officer override or a prediction from the bot's clock.
The site computes it even without `?discordId=`. **New (reserve count):** `sharedReserves` is true when the two nights share one set of loot
reserves, and false for a pair scheduled before shared reserves, which keeps one set per night until it ends. A bot names both nights in a
reserve message only when it is true, and treats a missing value as false. A bot from before 810 ignores `linked`;
a new bot treats a missing or null block as unlinked and never guesses a pair.

**`POST /raids/:id/respond`** adds optional `bothNights` (boolean; other types are 400).
Omitted or false leaves today's request, reply and rules unchanged. True is allowed only with
`response: ACCEPT`, from the member themselves (`discordId` is the clicking member), without
`characterId`; invalid combinations are 400 `{ reason: "invalid", error }`. This is not an
officer action for another member, and carries no character or role choice.

- The link is resolved and both nights are locked by id in ascending order and re-read in one
  database transaction (§7, Both nights). If the requested raid is gone, 404 `{ error }`;
  if it exists but is no longer linked, 409
  `{ reason: "These raids are no longer linked. Answer for this night on its raid post." }`,
  with nothing changed. As for the other `/respond` 409s, the bot shows `reason` verbatim.
- Each night independently gets Accept by today's member rules. An existing answer keeps that
  night's saved character and chosen role; an already accepted night is unchanged. A night
  with no answer yet uses the ordinary first-Accept character rule (active core character,
  then default, then saved choice/main as applicable), and its ordinary role rule. No choice
  is copied between nights. All ordinary reserve checks and effects still apply per night, except that a pair scheduled as linked nights shares one set of loot reserves: a pick set on either night is the same pick on both, the reserve lock counts from the first night that is not cancelled, and a character bringing a different character on the second night keeps their picks.
- Before writing **either** night, gather every go-ahead required by either single-night
  action (in practice, the core-overlap warning). Return one 409
  `{ reason, needsConfirm: true, overlap: true }` for overlap, with `reason` combining the
  site's warning for each affected night, prefixed by that night's name, in start order.
  Nothing changes, including on a night needing no warning. A confirm click sends the same
  pair request with `confirm: true` under that click's own idempotency key. Go back writes
  nothing. Confirmation rechecks both nights' current rules; it does not force a closed night.
- Otherwise return 200 `{ results: [...] }`, exactly one result per night in start order
  (id breaks ties). Each has `raidId`, `name`, ISO `startsAt`, `outcome`
  (`"saved"`, `"unchanged"` or `"skipped"`), `reason` (null, `"closed"` or `"refused"`),
  `message` (the site's plain refusal sentence for a skipped night, otherwise null), `place`
  and `placement` (as in `viewer`), and `removedReserves` (as for a single answer).
  `closed` includes locked, cancelled and done; `refused` is any other refusal under the
  single-night rules. A skipped result describes the unchanged place, or null if none,
  and has `removedReserves: []`. A repeated Accept is `unchanged`, never a new place in line.
  Even when both nights are skipped the reply is 200 with two results; request/authentication,
  missing-raid and missing-link failures above are not per-night results.
- Save each permitted answer, its normal side effects and outbox jobs, and the complete
  idempotency status/body in **the same database transaction**. A refused night is skipped,
  not a rollback of the other night's permitted action. Unexpected database errors roll back
  everything and store no success. A retry of the interaction id replays the original two
  results, never applies either night twice, including after the bot or site restarts (§1.6).
  Go-ahead replies are replayed too; a confirmed request always has its own key.

**Pair ping data.** `postPing` remains the immutable enqueue-time decision (§6 step 2).
For a pair's `"core"` post, `postPingDiscordIds` is the union of both nights' active core
members when read, each Discord id once (oldest core entry first, entry id breaks ties).
With `postPingAlone` true it uses this night's active members only, even after the other
night is restored. With the other night cancelled or deleted it also uses this night's
active members only. **New (834):** `GET /raids/:id` also sends `postPingPair`, a boolean
true only when this post's `"core"` decision supplies both nights' members (the other night
exists, is not cancelled, and this post did not decide alone). It is false for a single-night
list, `"raider"`, `"none"`, or null. The bot uses pair wording (§8) only when this field is
true; absent means single-night wording for compatibility with older sites. The bot
still filters members who left the server (§5). No new outbox job type is needed.

### Chosen role (new 713)

What the bot reads and sends for the role a sign-up brings. The rules are in §7 (Chosen role),
Discord's menu in §8. Roles on the wire are lowercase: `tank`, `healer`, `dps`.

**`GET /raids/:id` viewer block**, and so the `/respond` echo:
- `role`: the role the sign-up counts in (§3), or `null` when it brings no character. An
  unanswered or declined sign-up shows the role it would count in.
- `roleChosen`: true when a role is chosen for this raid, false on the default.
- `characters` is sent whenever the member has more than one **choice**, a choice being one
  character with one role it can play. A member with one Druid now gets it; a member with one
  Mage still doesn't. Each item adds `roles`: the roles that character can play (§7), its own
  role (converted) first, then the others in the order Tank, Healer, DPS. A Mage has `["dps"]`,
  a healer Druid `["healer", "tank", "dps"]`, a melee Warrior `["dps", "tank"]`. At most
  8 characters × 3 roles = 24 choices. **Changed (728):** each item also carries `level` and
  `underRaidLevel`, as `character` does, for §8's character menu; a site from before 728 sends
  neither, which the bot reads as unknown.

**`PUT /raids/:id/character`** takes `{ discordId, characterId, role?, confirm? }`:
- `role` is `tank`, `healer`, `dps` or `null`. Anything else (`melee`, another string, a number)
  is 400 `{ reason: "invalid", error }`.
- A role the character's class can't play (§7) is 400 `{ reason: "invalid", error }`, `error`
  "<character> is a <Class> and can't play <Role>." ("Paper Trail is a Mage and can't play
  Tank."). The character's own role is always allowed. Like the other 400s it comes before any
  state check.
- `null` means the character's own role (the default). A role equal to the character's own role
  (converted) is the default entry too, and stores no choice.
- Omitted: with a different character, that character's own role (decision 5: a switch resets
  the role), except on a member's own change when that role is full: the switch then keeps the
  role the sign-up counts in now, if the new character can play it (§7, Chosen role, Switching
  character; changed in 728). With the character already brought, the role stays as it is. So
  a bot that never sends `role` changes a role only by switching character.
- The same character and the same role it counts in now is a no-op: 200 with
  `removedReserves: []`, nothing queued and the slot, place and reserves untouched, even after
  sign-ups close. The one write it can make: when the request **sends** `role` as `null` or as
  the character's own role, and a choice is stored that equals it (the character's own role
  changed to match it), the choice is cleared, so the sign-up follows the default again
  (decision 3). An omitted `role` never clears a choice. Any other
  request is a change and follows `locksAt` and the go-ahead as a character switch does (§7):
  `409 { reason: "needs_confirm", error, needsConfirm: true }` with §8's warning text when it
  gives up the slot or a core slot. A role-only change never touches reserves.
- An old sign-up with no saved character brings the main; choosing a role for the main saves
  the main on the sign-up with it.
- 200 adds `role` and `roleChosen`, as in the viewer block. The replay rule is unchanged.

**`POST /raids/:id/respond`** takes no `role`. An answer that keeps the character brought keeps
the chosen role; one that changes it (a `characterId`, the default character on a first Accept,
or the core character) clears it, as a switch does.

**Compatibility, both ways** (critique finding 5). The bot's 713 package goes live before the
site's.
- New bot, site from before 713: the viewer has no `role`, and `characters` items have no
  `roles`. The bot shows today's "Which character?" menu and never sends `role`.
- Bot from before 713, new site: it never sends `role`, so it never changes a role except by
  switching character, which brings the new character's own role or keeps the held one (§7).
  It ignores `role`, `roleChosen` and `roles`; a member with one character that plays several
  roles now gets a one-item `characters`, so that bot shows a one-option "Which character?" menu whose only option changes nothing. It fails the new
  `raid.signup.changed` job (§5) as "unknown type", which is why the bot goes first.

Officers or Raid Leads change someone else's character or role on the site's raid page only (§9.5); the
bot's API has no officer or Raid Lead route for it.

### Decision request

Both `POST /api/bot/applications/:id/decision` (uppercase `status`, `byDiscordId`) and the web
`PATCH /api/applications/:id` (lowercase `status`, or `{ path: "social" }` for Move to social)
take the same two optional fields and follow the same rules. The route keeps its own `status`
case; the unused `reason` is unchanged. The site owns every rule and every message text.

- `message?: { kind: "standard" | "custom" | "none", text? }`, on Decline only.
  - Omitted means `standard`, which is today's behaviour.
  - `custom` needs `text`: trimmed, 1–2,000 characters, counted as Unicode code points (never
    UTF-16 units or bytes) on the site and the bot alike. The trimmed text is stored and sent;
    line breaks inside it stay.
  - `standard` and `none` take no `text`.
- `acceptAs?: "raider" | "social"`, on Accept only.
  - Omitted means accept on the application's current path. Only clients from before this
    change omit it. New clients always send it: Confirm sends `raider`, Accept as Social sends
    `social`, from the web and from Discord.
  - `raider` on an application that is on the social path now is 409 (below).
  - `social` on a raider-path application switches the path, records the switch (`switchedAt`
    set if null) and accepts as social, all in one transaction. On a social-path application it
    is a plain accept.

**Malformed requests.** Each is a 400 with `error` (the message to show). On the bot route it
is `{ reason: "invalid", error }`, as for its other fields; on the web route `{ error }`.
Validation runs before any state check, so a malformed request is a 400 whatever the
application's state.

| Request | Answer |
|---|---|
| `message` on Accept | 400 |
| `acceptAs` on Decline | 400 |
| `message.kind` or `acceptAs` not one of the values above | 400 |
| `message` present but not an object (a string, array, number or `null`) | 400 |
| `text` with `standard` or `none` (even an empty string) | 400 |
| `custom` with `text` missing, empty, whitespace-only or not a string | 400 |
| `custom` text over 2,000 characters after trimming | 400 |

**409s.**
- Not `PENDING`: as today (the route's existing "already decided" `reason` on the bot route,
  `error` on the web route).
- `acceptAs: "raider"` on an application that is now on the social path: `reason` (web:
  `error`) "This application was moved to the social path in the meantime. Check it and
  decide again." Nothing is changed.
- The decision update is guarded on `PENDING` **and** on the path that was read. When the guard
  fails, the site re-reads once: no longer `PENDING` is the first 409; a changed path gives the
  `raider` request the second 409, and any other request is re-evaluated on the new path.

**Message texts** (approved by Robert, 2026-10-24; `{name}` is the application's character
name; everything people see says "message"):
- Standard decline, unchanged: "Thanks for applying to Bureaucracy with {name}. We're not able
  to take you on right now. You're welcome to stay in the Discord and apply again later;
  officers will say if anything changes."
- Raider acceptance, new: "Your application to Bureaucracy for {name} was accepted. Your
  two-week trial starts today. You now have the Guild Member role; the raid calendar and
  roster are on https://www.bureauguild.com. Welcome aboard."
- Social acceptance, new: "Your application to Bureaucracy for {name} was accepted as a social
  member. You now have the Guild Member role. Welcome aboard."

An Accept always sends its standard message (raider or social by the path it ends on). A Decline
sends the standard message, the custom text, or nothing.

**What is stored** (§3), set in the decision's own transaction together with a new
`decisionId` and the `application.decide` job:
- kind: `STANDARD` (every Accept, and a standard or omitted Decline), `CUSTOM` or `NONE`;
- text: the exact text queued (null for `NONE`);
- status: `QUEUED` when decided, then `SENT`, `NOT_DELIVERED` or `UNCONFIRMED` from the bot's
  ack (§5). `UNCONFIRMED` means the bot started the DM and cannot tell whether it arrived.
  `NONE` has no status.

Meaning of each combination, for the site's page and for anything that reads it:
- Nothing stored (kind null): a decision from before this change. Show no message line; never
  "No message sent".
- `NONE`: "No message sent". No status line.
- `QUEUED`: the bot has not reported yet.
- `SENT`: delivered.
- `NOT_DELIVERED`: Discord refused the DM (DMs closed, or the applicant isn't in the server).
- `UNCONFIRMED`: the bot started the DM and cannot tell whether it arrived ("Delivery not
  confirmed").

Reopen clears the kind, text, status and `decisionId`. `switchedAt` stays. A later decision
stores its own.

**Move to social** (web `PATCH { path: "social" }`) changes the path, sets `switchedAt` if null
and enqueues `application.update`, all in one transaction, so the Discord tag follows. Before
this change it queued nothing and the tag stayed Raider until a decision. Applications moved
before this ships have no `switchedAt` and so no `Switched` tag.

### Mentions
The four routes that carry a Discord message's text (`POST /applications/:id/notes`,
`PATCH /notes/by-message/:discordMessageId`, `POST /applicant-messages`,
`PATCH /applicant-messages/:dmMessageId`) take an optional `mentions`: what the text's tags
point to, from discord.js's resolved mentions on that message, so the site can show names.

```
mentions: {
  users?:    { [discordId]: { name } },          // the member's server display name
  roles?:    { [roleId]:    { name, color } },   // color: Discord's integer role colour, 0 = none
  channels?: { [channelId]: { name } },
}
```

- Ids are Discord ids (digits). `name` is 1–100 characters; `color` is an integer from 0 to
  16777215. At most 50 entries per kind. Anything else, `null` included, is a 400 with an `error` (with
  `reason: "invalid"` on the relay routes, as for their other fields). Unknown keys are ignored.
- Optional: without it the note or message is stored as before, and the site shows tags with
  its own fallback. Notes and messages stored before this field have none.
- A create stores it. An edit replaces it with what was sent, and an edit without it clears
  it, so send it on every edit. An applicant edit whose text is unchanged answers
  `{ changed: false }` and keeps the stored `mentions`.
- Not on `POST /applications/:id/messages`: that text comes from a popup, where Discord
  resolves no tags.

---

## 5. Outbox job types

`payload` always includes the entity id. The bot handles each type; unknown types are acked
`ok: false` with `error: "unknown type"` so they surface as FAILED.

| Type | Bot does | Ack `result` | Site applies result |
|---|---|---|---|
| `application.post` | Create forum post in `APPLICATIONS_FORUM_ID`: title `Name — Class (Spec) — Path` (Social: `Name — Social`), tags `[path, Pending]`, starter = embed of all answers + buttons Accept / Decline / Open on web (link). | `{ threadId, messageId }` | store on Application |
| `application.message.send` | `{ applicationId, messageId }`. DM the applicant an officer's relay message (§13). | `{ dmChannelId, dmMessageId }`, `{ dmDelivered: false }` or `{ notSent: true }` | `SENT` and store the DM ids; `NOT_DELIVERED`; `NOT_SENT`. The site then enqueues `application.message.copy` |
| `application.message.copy` | `{ applicationId, messageId }`. Post the relay message's thread copy, or edit it in place (§13). | `{ channelId, messageId, pinged }`, or `{ skipped }` | store the copy ids; `pinged` sets `relayPingAt`. `skipped` stores nothing |
| `application.update` | Re-render starter embed and tags from `GET /applications/:id` (path tag, status tag, `Interview` (§8), and `Switched` while `switched` is true). | — | — |
| `application.note.post` | Post `**Name** (web) · body` in the thread. | `{ messageId }` | store on OfficerNote |
| `application.note.edit` | Edit that message. | — | — |
| `application.note.delete` | Delete that message. | — | — |
| `application.decide` | `{ applicationId, status, path, roles, character, applicantDiscordId, applicantName, decidedBy, source, reason, dm, decisionId, message, switched }`. `path` is the path **after** any switch. `message` is `{ kind: "standard"\|"custom"\|"none", text: string \| null }`, the exact text queued (null for none); `dm` stays, set to that text or `null` for none, so a bot from before this change keeps working. `switched` is true when `switchedAt` is set. In this order: strip the buttons from the live reminder (`reminder.live`, §6 step 14), if any; on ACCEPTED apply `payload.roles` (`{ add, remove }`, computed by the site: Guild Member, Raider and Trial in, Guest and Social out for the raider path; Guild Member and Social in, Guest out for social); send the DM from `payload.message` (none: no DM at all); post the decision notice (§8, Decision notice) with what was sent and the result; retag (path, Accepted or Declined, and `Switched` when `switched`); archive + lock the thread. With no reachable thread (none recorded, deleted, or no access), the bot still applies the roles and sends the DM, skips the thread steps and posts nothing in `#officers`; a transient Discord error still retries. **A retried job never DMs twice and never posts a second notice**: see [Decision messages](#decision-messages) below. | `{ dmDelivered: true\|false\|null }` | Only while the payload's `decisionId` equals the application's current `decisionId`: `true` → `SENT`, `false` → `NOT_DELIVERED`, `null` → `UNCONFIRMED`. A stale ack (the application was reopened and decided again) or a repeated one changes nothing. Ignored for kind `NONE`. |
| `application.reopen` | Unarchive, unlock, retag Pending, post "Reopened by X". | — | — |
| `application.nudge` | `{ applicationId, key }`. A pending-application reminder (§6 step 14, §8 Reminders): re-read `GET /applications/:id`, compare keys, post one line with buttons in the application's thread. The site no longer queues the old once-only nudge (a job **without `key`**, §6 step 7); one still in the queue from before the switch is handled as before: message in `OFFICERS_CHANNEL_ID`, "Application from X has been pending 24h" + link. | `{ channelId, messageId }`, or `{ skipped: "<reason>" }` | applied only if `key` still equals `reminderKey`: store `reminderChannelId` / `reminderMessageId`, count it, set `reminderLastOn`, clear `reminderKey`. Skipped: clear `reminderKey`, count nothing |
| `raid.post` | Post one message in `RAID_SIGNUPS_CHANNEL_ID`: embed (§8) titled `🟢 Template — Ddd Mon D` (+ " · added late" when `payload.late`) + buttons Accept / Tentative / Decline / Join bench / View roster (link); open a thread on it named like the title minus the state marker. **Changed (609):** when `GET /raids/:id` carries `counts.standby`, there is no Join bench button, and the embed shows Stand-by and the invite line (§8); without it, as before. **Changed (513):** the post's text above the embed is one line that mentions the Raider role (`ROLE_RAIDER_ID`), on the first post only, and pings only that role (no users, no @everyone); a retry that finds `messageId` stored posts and pings nothing, and `raid.update` keeps the line but never pings. With `ROLE_RAIDER_ID` unset there is no line. **Changed (808):** the line follows `postPing` from `GET /raids/:id`. `"raider"`, `null`, missing or unknown: the Raider line, as above. `"core"`: no line above the embed; once the thread is open, the core ping (§8) in the thread, mentioning each id in `postPingDiscordIds` whose member is still in the server, with allowed mentions limited to exactly those users (no roles, no @everyone); when the mentions don't fit one message (2,000 characters), as few messages as needed, each limited to its own users; nobody left to mention, no thread message. `"none"`: no line and no thread message. A retried job never posts twice and never pings anyone twice: the bot keeps a per-job record of the post, the thread and each ping message, as for `raid.remind`, so a retry reuses them and sends only the ping messages not yet recorded. A ping message Discord refuses (an error, not a member who left) fails the job, and the retry sends only what is missing. | `{ threadId, messageId }` | store on Raid |
| `raid.update` | Re-render the embed (title prefix and colour carry the state) from `GET /raids/:id`. **Changed (808):** every re-render (`raid.update`, `raid.lock`, an edit, a restore) keeps the line `postPing` gives (`"raider"`, `null`, missing or unknown: the Raider line; `"core"` or `"none"`: none), so a post that went out without the Raider line never shows it later, and no re-render pings anyone. | — | — |
| `raid.remind` | DM each member in `payload.discordIds` (`{ raidId, discordIds, hours }`) once: "**<raid title>** is in about <hours> hours and you haven't answered yet. Answer on the raid post: <link to the raid message in `RAID_SIGNUPS_CHANNEL_ID`>, or on the web: <raid page URL>". That wording is for a positive-number `hours` (the scheduled reminders). When `hours` is `null` (the manual **Nudge in Discord**), missing, or not a positive number, there is no default: the line reads "**<raid title>** starts <t:START:R> and you haven't answered yet. …", START being the raid's `startsAt` as a Discord relative timestamp. A member whose DM Discord refuses (closed, blocked) is pinged in the raid's thread instead, in one message with the old reminder wording ("The raid is in about <hours> hours …", or "The raid starts <t:START:R> …" under the same null-hours rule) that mentions only them. Then one thread line that pings nobody counts both ("Sign-up reminder sent by DM to 5 members; 1 pinged here instead."). Skip members who left the server; post nothing when none are reachable. A retried job never DMs or pings anyone twice (the bot keeps a per-job record in its own SQLite file under `/data`, so this also holds across a restart). **Changed (609):** the new site no longer queues it, neither the 72 and 24 hour reminders nor Nudge, which become `raid.core.remind`; the bot keeps handling it for jobs already in the queue and for a site from before 609. | — | — |
| `raid.reserves.remind` | DM each member in `payload.discordIds` once: "You haven't picked all your loot reserves for **<raid title>**. Choose them before <t:lock:F>: <link to the raid page's Loot reserves section>". Fallback ping, thread line ("Loot reserve reminder sent by DM to 4 members.") and retry rule as for `raid.remind`. Skip members the bot cannot reach. Payload: `{ raidId, discordIds: string[], reservesLockAt: ISO timestamp }`. Ordered with other jobs for this raid. | — | — |
| `raid.lock` | Re-render as 🔒 Locked, post "Sign-ups are locked. Officers or Raid Leads can still change answers on the web." in the thread. | — | — |
| `raid.cancel` | Edit the message to the compact ❌ line with `payload.reason`, remove buttons, DM everyone who ACCEPTed, archive the thread. **New (609):** the site queues the officers' closing post (`raid.officers.post`, kind `closed`) in the same transaction. | — | — |
| `raid.close` | Edit the message to the compact ✅ line with the attended count, remove buttons, archive the thread. **New (609):** as for `raid.cancel`, with the closing post. | — | — |
| `raid.delete` | `{ raidId, threadId, messageId }`: the raid row is already gone, so nothing is fetched. Delete the thread (archive it when the bot lacks Manage Threads), then the message. Quiet: no thread notice, no DMs. Missing objects count as done. **New (609):** the payload adds `officerThreadId` (or `null`); the bot archives that thread too, quietly. A bot from before 609 ignores it, and the thread archives itself after a week. | — | — |
| `raid.slot.given` | **New (609).** "You're in" (§8, Raid DMs). `{ raidId, discordId, characterName, role, byOfficer }`; `role` is `tank`, `healer` or `dps`, and `characterName` and `role` are `null` only for an officer or Raid Lead's move of a sign-up with no character (§8); `byOfficer` is true when an officer or Raid Lead moved them in, false for an automatic fill (§7). First re-read `GET /raids/:id?discordId=`: unless `viewer.place` is `"roster"`, send nothing and ack `{ skipped: "not on the roster" }`. Otherwise DM the member; a refused DM pings them in the raid's thread instead, in one message that mentions only them. | `{ dmDelivered: true\|false }` (false: pinged in the thread), or `{ skipped }` | — |
| `raid.standby.moved` | **New (609).** "Moved to stand-by" (§8, Raid DMs). `{ raidId, discordId, characterName, role }`, both nullable as for `raid.slot.given`. Re-read as for `raid.slot.given`; unless `viewer.place` is `"standby"`, ack `{ skipped: "not on stand-by" }`. DM, with the same thread fallback. | as `raid.slot.given` | — |
| `raid.signup.changed` | **New (713).** "An officer or Raid Lead changed your sign-up" (§8, Raid DMs). `{ raidId, discordId, characterId, characterName, role, place, slotGiven, removedReserves }`: `role` is the role the sign-up now counts in (`tank`, `healer` or `dps`); `place` is `"roster"` or `"standby"` after the change; `slotGiven` is retained for compatibility and is false for officer changes (they never move a stand-by member onto the roster); `removedReserves` is `[{ kind, itemName, reason }]` as in the `PUT /raids/:id/character` reply, `[]` for a role-only change. First re-read `GET /raids/:id?discordId=`: unless `viewer.character.id` equals `characterId`, `viewer.role` equals `role` and `viewer.place` equals `place`, send nothing and ack `{ skipped: "changed since" }` (a later change or move sends its own message). Otherwise DM the member, with the same thread fallback. | as `raid.slot.given` | — |
| `raid.core.released` | **New (609).** "Core slot released" at lock-in (§8, Raid DMs). `{ raidId, discordId, characterName, role }`. Re-read as for `raid.slot.given`; when `viewer.response` is no longer `null` (they answered meanwhile), ack `{ skipped: "answered" }`. DM, with the same thread fallback. | as `raid.slot.given` | — |
| `raid.core.remind` | **New (609).** Core members' sign-up reminder (§8, Raid DMs), scheduled (§6 step 3a) or from **Nudge in Discord**. `{ raidId, members: [{ discordId, characterName }], hours, lockInAt }`: `hours` is 48 or 24 for a scheduled reminder and `null` for Nudge (the wording is the same; `hours` is only for the bot's log); `lockInAt` is ISO. DM each member once, naming their character; refused DMs are pinged in the raid's thread, then one thread line that pings nobody counts both, skip members who left the server, post nothing when none are reachable, and never DM or ping twice, all as for `raid.remind`. | — | — |
| `raid.officers.post` | **New (609).** A post in the officers' raid thread (§8, Officers' raid threads). `{ raidId, kind, … }`, `kind` one of `core_slot`, `lockin`, `slot_free`, `closed`, with the fields §8 lists for each, and `mentionOfficers` (boolean). The bot reads `officerThreadId` from `GET /raids/:id` when the job runs, never from the payload, so a thread made by an earlier job is reused. No thread yet (or it was deleted): post the message in `OFFICERS_CHANNEL_ID` and open a thread on it, named after the raid, set to auto-archive after a week; otherwise unarchive the thread if needed, rename it if the raid's name changed, and post there. Kind `closed` with no thread posts nothing and acks `{ skipped: "no thread" }`; otherwise it posts the closing line, then archives the thread. Missing permission to make or post in the thread: post in the channel itself, log a warning, and ack `threadId: null`. | `{ threadId, messageId, replacesThreadId? }` (`threadId` `null` for the channel fallback), or `{ skipped }`. **New (652):** `replacesThreadId` is the thread id the bot read from `GET /raids/:id` and found gone, sent only when it then opened a new thread. | store a non-null `threadId` as `Raid.officerThreadId` while it is empty, and never overwrite a stored one. **New (652):** with `replacesThreadId`, replace `Raid.officerThreadId` with `threadId` only when it still equals `replacesThreadId`; otherwise (a stale or repeated ack, a `threadId` of `null` or missing, or a `replacesThreadId` equal to `threadId`) change nothing. The next officers' post for that raid then reads the new thread. The field is additive: a bot from before this change never sends it, and a site from before it ignores it, so each keeps working with the other. |
| `member.roles.sync` | `{ discordId, add: [roleId], remove: [roleId] }`. Only ever touches Guild Member, Guest, Raider, Raid Lead, Trial and Social. **Never Officer** — that role grants site access and is managed by humans. | — | — |
| `member.classes.sync` | `{ discordId, classes, main }`. `classes`: lowercase class names (`druid`, `hunter`, `mage`, `paladin`, `priest`, `rogue`, `shaman`, `warlock`, `warrior`), without repeats, whose class tag the change may affect: every class a changed character had before the change or has after it, except that a change from "Set my main" (`PUT /members/:discordId/main`) lists only the main's new class, so the panel's choice to leave the old class tag in place is kept. Empty only when `main` is true. `main`: true when the change may affect the main's class or raid role (a main added, edited, swapped or removed), else false. Entity `member:<discordId>`, so it runs one at a time and in order with that member's `member.roles.sync` and `trial.checkin` jobs. The bot looks the member up in the server; not there: ack `{ ok: true, result: { skipped: "not in server" } }`. It re-reads `GET /members/:discordId` and acts on its `characters`, never on the payload's idea of them; 404: ack `{ ok: true, result: { skipped: "unknown member" } }`. For each class in `classes`, the `<Class>` tag (the role named e.g. `Warrior`) is held if any of the member's characters has that class, and removed otherwise. When `main` is true, the member holds exactly the `<Class> Main` role of their current main's class (e.g. `Warrior Main`), or no `<Class> Main` role when they have no main. When `main` is true, the main's group-finder role follows it too: a character's group role is Tank for `raidRole` `tank`, Healer for `healer`, DPS for `melee` or `ranged`. The member is given their main's group role if they lack it. The bot keeps, per member, the group roles it gave from the main and has not yet taken away (in its own store), and records the main's group role whenever the job leaves the member holding it, whether the bot added it or the member already had it. When a recorded role is no longer the main's (the main changed raid role, was swapped, or removed), the bot removes it unless one of the member's characters (main or alt) has that group role. A recorded role the bot could not remove (Discord refused, or a character still has it) stays recorded, so a later `main: true` job removes it once it can. A group role the member picked on the panel and the bot never recorded is never removed; a pick held while the main had that same role counts as recorded, since the bot cannot tell the two apart. A main with no or an unknown `raidRole` changes no group role and keeps the record. Before the bot's first record for a member nothing is removed. Only the nine class tags, the nine `<Class> Main` roles and the three group-finder roles (Tank, Healer, DPS) are ever touched: the tags only for the classes listed, the Main and group roles only when `main` is true. Roles are added and removed one at a time (one request per role), never by replacing the member's whole role list, so a role someone else changes at the same moment is never overwritten. A needed role missing from the server, or Discord refusing a change (the bot's role below the class or group roles, or no Manage Roles), acks `ok: false` with an error naming the role; like any failed ack, the site retries it and marks it FAILED once its attempts run out. Transient errors retry the same way. Success acks `{ ok: true, result: {} }`. The site enqueues it in the same database transaction as every character change that alters a class or the main: through the members' Manage characters routes, the officers' roster routes, and the bot's signed API (`PUT /members/:discordId/main`, `POST` and `DELETE /members/:discordId/characters…`). When the main's `raidRole` changes without a class change (a spec change from Protection to Arms, say), the site enqueues it with `classes: []` and `main: true`, in every route that edits characters, so the main's group role moves. Each job re-reads the website, so the last job after the last change always leaves Discord matching the website, even if the panel or another job changed roles in between. A change that alters no class, no main and not the main's raid role (a name or an alt's spec or raid-role edit, a main's spec edit keeping its raid role, a repeat that changed nothing) sends nothing. Once, after the bot first starts with this rule, it gives every server member with a main on the website their main's group role and records it, by the same rule as a `main: true` job (Main roles and tags untouched; members without a main untouched). The site applies nothing. | — | — |
| `officers.notify` | Free-text message to `#officers`. Used for FAILED jobs and reconcile findings. | — | — |
| `trial.checkin` | `{ discordId, name, startedAt, extended }` (§3). Message in `#officers` mentioning the Officer role: whose trial is up and since when, with **Promote to Raider** (button) and **Extend trial** (menu, 1–7 days). Both call `POST /members/:discordId/trial` and survive restarts; the answer edits the message to the outcome and removes them. Entity `member:<discordId>`. | — | — |
| `interview.request` | `{ applicationId, interviewId }` (all interview jobs carry these two; §12 has the rules, copy and preconditions). DM the request with the **Share my availability** link button, then one thread message. | `{ dmDelivered, dmMessageId? }` | store `requestDmId` |
| `interview.times` | Post the times message pinging the Officer role and DM the thanks; on later revisions edit that message in place. | `{ messageId }` first time | store `timesMessageId` |
| `interview.booked` | `+ startsAt, bookedAt`. DM the booking, post the confirmation in the thread. | `{ messageId, dmDelivered }` | store `bookedMessageId`, only while the interview is still `BOOKED` with `bookedStart` = `payload.startsAt` and `bookedAt` = `payload.bookedAt`. A job queued before the booking token has no `bookedAt` and checks `BOOKED` and the start alone. A stale ack, or one whose `bookedAt` is not an ISO time, stores nothing |
| `interview.moved` | `+ startsAt, bookedAt, previousStart, previousBookedBy`: the new start and booking token, the start moved from (ISO) and the officer who held the booking before (`{ discordId, name }` or `null`). Mark the previous booked thread message moved, DM the new time, post the moved line with **Cancel interview** (§8, §12). | `{ messageId, dmDelivered }` | store `messageId` as `bookedMessageId`, only while the interview is still `BOOKED` with `bookedStart` = `payload.startsAt` and `bookedAt` = `payload.bookedAt`. A stale ack, or one without an ISO `bookedAt`, stores nothing |
| `interview.proposed` | `+ startsAt`. DM the proposal with **Accept** / **Decline**, post the proposal line. | `{ messageId, dmMessageId?, dmDelivered }` | store `proposalMessageId`, `proposalDmId` |
| `interview.ended` | `+ outcome: declined\|expired\|lapsed\|cancelled\|closed`. DM the outcome (none for `closed`), post the thread notice, remove live controls. | `{ dmDelivered? }` | — |
| `interview.headsup` | One thread message: no times yet after 3 days. | — | — |
| `interview.remind` | `+ startsAt, bookedAt`. DM the applicant and ping the booking officer in the thread, 5 minutes before. | — | — |
| `interview.joined` | `+ bookedStart, bookedAt`. Thread notice with **Move to Raider Interviews**, pinging the booking officer. | — | — |
| `interview.digest` | `{ date, interviews: [{ interviewId, applicationId, startsAt, characterName, bookedBy: { discordId, name } \| null, threadId \| null }] }`: `date` is the Pacific date `YYYY-MM-DD`, `interviews` are in start order. **Not an application job** (§12, Outbox jobs): the bot renders from the payload alone. One message in `OFFICERS_CHANNEL_ID`, content pinging the Officer role (allowed mentions limited to that role; with `ROLE_OFFICER_ID` unset, no ping and a logged warning), and one embed titled "Today's interviews": a bullet per interview, in start order, with the start as a Discord timestamp (`<t:…:t>`), the character name (Markdown escaped), "booked by <name>" (a name, never a mention; left out without `bookedBy`) and a link to the application's thread (without `threadId`: `<SITE_PUBLIC_URL>/officers/applications/<applicationId>`). Interviews whose start has already passed when the bot handles the job are left out; when none remain it posts nothing and acks `{ skipped: "no interviews left today" }`. A list that would overflow the embed description ends with "…and N more". An unreachable `OFFICERS_CHANNEL_ID` fails the job so it retries. Entity `officers`. | `{ channelId, messageId }`, or `{ skipped: "no interviews left today" }` | — |
| `interview.clash` | `{ applicationId, interviewId, startsAt }`: `startsAt` is ISO, the new booking's start. Enqueued whenever an interview becomes `BOOKED` (an officer books, or the applicant accepts a proposal, in Discord or on the page) while at least one *other* `BOOKED` interview has the same `bookedStart`; one job per such booking. Only `BOOKED` interviews count (not proposals, `DONE` or ended ones), and a different start (9:00 and 9:15) is not a clash. It never blocks or changes the booking. **Not an application job** (§12, Outbox jobs): the bot re-reads `GET /interviews/upcoming`, not `GET /interviews/:id`. Posts the officers' notice (§8). Entity `officers`. | the whole ack body is `{ ok: true }` or `{ ok: true, result: { skipped: "<reason>" } }`; nothing is stored | — |

The `raid.post` / `raid.update` / `raid.lock` / `raid.cancel` / `raid.close` rows describe
the forum-era mechanism; since #raid-signups became a text channel (§8) the bot posts one
message plus a thread instead of a forum post, and state is the embed's title prefix and
colour instead of tags. The site-facing contract is identical: payloads, the ack result
`{ threadId, messageId }`, and what the site stores (`Raid.discordMessageId` is the channel
message, `Raid.discordThreadId` the thread).

**Keeping linked posts current (new, 810).** Whenever a night's open state or date changes,
queue exactly one `raid.update` for the other night in the **same transaction** as that change
(reuse its update if a both-nights edit already queues it, rather than adding a duplicate):
when tick locks it (or closes it), an edit moves or reopens it, it is cancelled, restored or
deleted. Unlinked raids queue none. On deletion, capture the other id before removing the
link, then queue its update so its post becomes an ordinary raid post. The changed night
still gets its normal job (`raid.lock`, `raid.cancel`, `raid.delete`, or `raid.update`). Every
re-render reads `linked.bothOpen` afresh and adds or removes the fifth button (§8), without
pinging. Between closure and delivery the old button may still show: a click runs the same
per-night rules and replies that the closed night was skipped (§4), rather than trusting it.

The bot processes jobs **in order per entity** (same `applicationId`/`raidId` never in
parallel) and up to 4 entities concurrently. The 609 jobs are raid jobs (entity the
`raidId`), so an officers' post always sees the thread an earlier one made.

**609 jobs and older bots.** A bot from before 609 acks each new type `ok: false`,
`error: "unknown type"`, so it fails, is retried and ends FAILED in `#officers`; nothing is
delivered. That is why the bot's 609 package goes live before the site's (decision 27). The
new bot keeps working with a site from before 609: it shows the new wording only when
`GET /raids/:id` sends the new fields, and still handles `raid.remind` jobs.

The site queues each 609 job in the same database transaction as the change it reports
(critique finding 9), and a retried job never messages twice (the bot's per-job record, as for
`raid.remind`). Before sending "You're in", "moved to stand-by" or "core slot released", the
bot re-reads the member's place (above) and skips a message that is no longer true.

**The 713 job** (critique finding 8). The site queues `raid.signup.changed` only in the same
transaction as a real change an officer makes to someone else's sign-up (§7, Chosen role): one
job per change, none for a change that changes nothing, and none on the officer's own row, which
follows the member's rules (members get no message for their own change). Officer changes keep
stand-by members waiting and leave freed slots open: `slotGiven` is false, and no
`raid.slot.given` is queued. It is a raid job (entity the
`raidId`), and a retry never messages twice (the bot's per-job record).

### Decision messages

- **Ack values.** `dmDelivered: true` means Discord accepted the DM. `false` means Discord
  refused it (error 50007: DMs closed, or the applicant isn't in the server). `null` means an
  attempt started and its outcome is unknown. Kind `none` sends no DM, and its ack is ignored.
- **No second DM.** The bot keeps per-job progress in its own SQLite file under `/data`, so
  this also holds across a restart: whether the DM attempt was started and its result, and the
  id of the notice it posted. A retry skips a DM already attempted, and **edits** the notice
  instead of posting another. It never resends after an attempt started with an unknown
  outcome: it acks `dmDelivered: null` instead. Roles, retag and archive are idempotent and
  simply run again. Records are kept at least 30 days, far past the job's retry window.
- **Order.** Roles, then the DM, then the notice, so the notice can say how the DM went. With
  no thread, roles and the DM still go ahead.
- **Deploy order.** The site ships first and keeps today's behaviour when a request carries no
  choice. Until the new bot runs, an old bot handles the new payloads this way: `none` arrives
  as `dm: null`, so it tries an empty DM, Discord refuses it and nothing is sent; a custom
  message goes out normally, as `dm`; the thread notice lacks the message line, but the site's
  page shows what was sent. The site package therefore merges first, and the bot package as
  soon as the site is in production.

---

## 6. What `tick` does

Runs every 60 s, called by the bot. Each step is idempotent and bounded.

1. **Generate instances.** For every active series, ensure a Raid exists for each occurrence
   from now to `horizonWeeks` ahead. Compute `startsAt` from weekday + `startTime` in
   `GUILD_TZ` for that date (this is what keeps 8 PM at 8 PM across DST). `locksAt =
   startsAt − lockMinutesBefore`. Create Signup rows (`standing ROSTER, response null`) for
   every roster-derived user. **Changed (731):** only for those who are on the new raid's core list;
   anyone else has no row until they answer. Skip dates that already have a raid for the series.
   **New (609):** a new raid copies the series' `lockInHours` and its core list (one
   `RaidCore` row per `RaidSeriesCore` row).
2. **Post.** Raids with `postedAt null` and `startsAt − now ≤ postAheadDays` → enqueue
   `raid.post`, set `postedAt`. **New (808):** in the same transaction, under the raid's slot
   lock (the one an officer's edit and core list change take), the raid is read again and
   skipped unless still due; then, conditional on `postedAt` still null (so an overlapping tick
   queues no second post), set `postPing`:
   `CORE` when the raid's active core entries (`RaidCore` rows with `releasedAt` null) number at
   least its slots (Tanks + Healers + DPS from `requirements`), whatever their roles; otherwise
   `RAIDER`. An empty core list, or a raid with no slots, is `RAIDER`. Series raids alike, from
   the core list copied onto them. Decided once and never recomputed: a later core list change
   leaves it as it is.
   **Changed (810), linked pairs:** take both raid slot locks in ascending id order and
   re-read both raids in this transaction, so overlapping ticks cannot each decide to ping.
   If the other night's `postedAt` is already set, it is not cancelled, and its
   `postPingAlone` is false, set this night's `postPing = NONE`. Otherwise this post decides:
   with an uncancelled, unposted other night, `CORE` only when **both** nights individually
   meet the full-active-core test above (neither has zero slots); otherwise `RAIDER`.
   For `CORE`, the API supplies both lists, deduplicated (§4). With the other night cancelled
   or already posted alone, decide for this night alone by 808's rule above and set
   `postPingAlone = true`. Its `CORE` recipients are this night's members only, even after
   a restore. With no other night, decide as a single raid. `postPingAlone` is false for a
   pair decision, `NONE`, or an unlinked raid (new additive boolean, default false).
   Thus whichever post is **queued first** decides for the pair unless it decides alone;
   a restored partner then gets its own decision, without re-pinging the earlier post.
   Each night still posts on its own schedule. Set `postedAt`, `postPing`, `postPingAlone`
   and enqueue the job atomically, once; later core,
   date, cancellation or link changes never recompute that stored decision.
3. **Remind (removed, 609).** Before 609: raids posted, not locked, `startsAt − now ≤ 72h`
   and `remind72At null` → enqueue `raid.remind` with the ROSTER users whose response is null;
   set `remind72At`; same at 24h. From 609 this step is gone and nothing sets `remind72At` or
   `remind24At`; a raid without core members sends no sign-up reminders (decision 15).
3a. **Core reminders (new, 609).** For raids posted, `SCHEDULED`, `lockedInAt null`, with
   `lockInAt = startsAt − lockInHours`: when `now ≥ lockInAt − 24h` and `coreRemind24At null`,
   conditionally set `coreRemind24At` (and `coreRemind48At` if still null, so a missed 48-hour
   reminder is never sent late) and enqueue `raid.core.remind` (`hours: 24`); otherwise when
   `now ≥ lockInAt − 48h` and `coreRemind48At null`, the same with `hours: 48`. Recipients are
   the members with an active core hold who haven't answered, with their core character. Nobody
   owed: set the marker, no job. Never after `lockInAt`. Moving a raid doesn't reset the
   markers, as before. Reply count `coreReminded` (jobs enqueued).
3b. **Lock-in (new, 609).** `lockedInAt null`, status `SCHEDULED` or `LOCKED`, and
   `now ≥ lockInAt` → in one transaction, guarded on `lockedInAt` still null: set `lockedInAt`;
   release every active core hold whose member hasn't answered (`NO_ANSWER`), queuing
   `raid.core.released` for each; end every pending hold (§7, Core characters) quietly, with
   no message or post; fill the freed slots (§7, When a slot opens); queue the lock-in
   summary (`raid.officers.post`, kind `lockin`). Released slots appear in the summary, not in a
   `core_slot` post each. A raid created, moved or given a new lock-in time that puts lock-in in
   the past locks in on the next tick. Lock-in happens once: moving the raid later afterwards
   never brings a released hold back. Runs before step 4. Reply count `lockedIn`.
4. **Lock.** `now ≥ locksAt` and status SCHEDULED → LOCKED, `lockedAt`, enqueue `raid.lock`.
5. **Close.** `now ≥ startsAt + durationMin + 60min` and status LOCKED → DONE, enqueue
   `raid.close`. Attendance can still be entered afterwards.
6. **Reserve reminder.** Only with `LOOT_ENABLED` on: posted SCHEDULED or LOCKED raids
   that allow reserves and whose template has at least one loot-table item, in the two hours before reserves lock
   (`startsAt − 120 min`, independent of sign-up `locksAt`; with `OPEN_UNTIL_START` on, which only staging sets, the reserve lock is the start, so the window is the two hours before the start, and the bot uses the `reservesLockAt` the site sends). Include the window's start,
   exclude its end; never catch up after reserves lock. With `remindReservesAt null`,
   conditionally set it and enqueue one `raid.reserves.remind` in the same transaction.
   Recipients are ACCEPT or TENTATIVE signups with a character on the roster (`ROSTER`;
   **changed (609)**, decision 23: before 609 regardless of standing, so stand-by gets none),
   with fewer loot reserves than the raid allows (officer-placed picks count for their holder). A linked pair that shares reserves gets one reminder, queued from the first night that is not cancelled, to the sign-ups of nights that are not cancelled (a member rostered only for a cancelled night is not named), and `remindReservesAt` is set on both nights. Compute ids at enqueue
   time. If nobody is owed, mark done without a job. Overlapping ticks cannot enqueue twice.
   Returned `reservesReminded` counts jobs enqueued, not empty evaluations.
7. **Nudge (retired).** The old once-only nudge (PENDING > 24h → `application.nudge` without
   `key`, set `nudgedAt`) is switched off; step 14 replaced it. Nothing reads or writes
   `nudgedAt` any more. The reminder rules are step 14 so they run after the interview steps.
8. **Reconcile (once per hour).** For every raid and application with a thread id and
   status that implies archived/locked, enqueue `*.update` (the bot's update handler also
   fixes archive/lock/tag state). Cheap insurance against drift.
9. **Interview reminder.** `BOOKED`, `bookedStart − 5 min ≤ now < bookedStart`, `remindedAt null` →
   conditionally set `remindedAt` (matching the `bookedStart` and `bookedAt` it read) and enqueue
   `interview.remind`. A bot back from a restart
   before the start still sends it; after the start, never.
10. **Interview expiry.** `AWAITING_TIMES` or `TIMES_RECEIVED` with `requestedAt + 7 d ≤ now` →
    `NO_TIME`/`EXPIRED`, enqueue `interview.ended` (`expired`).
11. **Interview heads-up.** Still `AWAITING_TIMES`, `requestedAt + 3 d ≤ now`, `headsUpAt null` →
    set `headsUpAt`, enqueue `interview.headsup`. Runs after step 10, so an expired one gets none.
12. **Proposal lapse.** `PROPOSED` with `proposedStart ≤ now` → `NO_TIME`/`PROPOSAL_LAPSED`, enqueue
    `interview.ended` (`lapsed`).
13. **Interview done.** `BOOKED` with `bookedStart + 60 min ≤ now` → `DONE`, no job.

Steps 9–13 are each a conditional update on status (and on the field that makes them due), so
overlapping ticks do one thing once; ending an interview also sets `endedAt` and clears
`activeKey`. The reply counts them as `interviewsReminded`, `interviewsExpired`,
`interviewsHeadsUp`, `interviewsLapsed`, `interviewsDone`.

15. **Interview digest.** Once per Pacific date (`America/Los_Angeles`), at or after 08:00
    America/Los_Angeles, if any `BOOKED` interviews have `bookedStart` later that same Pacific day and
    `bookedAt` before that day's 08:00 Pacific, enqueue one `interview.digest` with them; record the
    handled date (e.g. a dated key) so it never enqueues twice for a day, even across restarts or
    concurrent ticks; with none, record the date and enqueue nothing. Because the bot drives ticks, a bot
    that was down runs this step on its return with a fresh list, leaving out interviews that have
    started. The reply counts it as `interviewDigests` (jobs enqueued, not empty days).

14. **Application reminders.** Switched on, replacing step 7; reply count
    `remindersQueued` (the old `nudged` count is gone). Rules below.

16. **Character levels.** Keeps stored levels inside Blizzard's 30-day limit. Always first clears any
    level whose last success is over 30 days old (`level` and its check time set to null), with or
    without Blizzard keys. Then, with `BLIZZARD_CLIENT_ID` and `BLIZZARD_CLIENT_SECRET` set (without
    them the step does nothing more), looks up at most 5 due characters: those under level 60 or
    with no known level whose last success is over 24 hours old, any whose last success is over
    25 days old, and any that never succeeded. Oldest last-attempt first (never attempted first), so
    a character that keeps failing cannot hold the front of the queue. A result is written only if
    the character's name is still the one looked up, so overlapping ticks write nothing stale. The
    first failed lookup (429, 5xx, timeout) stops the step for this tick; its attempt time is
    stored, which backs that character off. The reply counts it as `levelsRefreshed` (lookups where
    Blizzard answered found or not found). The bot sends nothing new and may ignore the count.
    So no stored copy outlives 30 days, replies stored for `Idempotency-Key` replay are saved without
    `level` and `underRaidLevel` (the `PUT /raids/:id/character` reply, and the `viewer.character` of
    `respond` and `bench`); the first response carries them, a replay of the same key reads the level
    as unknown, which the bot already tolerates. No outbox job carries a level.

17. **Loot tables.** Keeps every live loot table current with nobody's click, adding only, and only
    when the loot switch is on (with it off the step reads and writes nothing). Only a tier that
    already has a table (at least one item on one of its bosses) gets additions; an empty tier is
    never filled. A boss is never created, removed, moved or reordered, no entry is removed, moved
    or reordered, and reserve settings never change. Three inputs: the tier's foreverchanges.pro
    page (tiers are matched to pages by a fixed list in the site, not by name; a tier not on the
    list is not read), the checked-in Wowhead additions file for that page (read from the site's
    own files, never from Wowhead, and used even when the web is blocked or the page cannot be
    read; where both name an item the page's boss wins, so a tier's additions wait until its page
    has been read today, or until a block means no read will start today; a new Pacific day starts a new set of pending pages, it does not release them), and awards: items awarded on the tier's raids
    that are on none of the tier's bosses, checked again under the tier lock when the item is
    placed (the site's void and the add-on's void both take that lock) so an award voided
    meanwhile, or made in practice, adds nothing, and the boss comes from the newest award still
    counting. Only an item whose details the site already
    holds (its item cache) is added; any other waits until something else saves its details, and
    Wowhead is never asked. A new item goes under the tier's existing boss of the same name (an
    additions file's Wowhead names go through the checked-in boss map), else on the tier's Trash
    row; with neither it waits. The only outside requests are foreverchanges.pro page reads. The
    whole step ends 9 seconds after the tick began (the bot gives the tick 15): every database step
    is a transaction that cannot outlast that deadline (it is rolled back, never left running), the
    database's statement time limit is set again from the time left before each database call (the
    tier's table is read one statement per table, so each call is one statement), a page request is
    sent only if time remains for it and the Pacific day it was admitted on has not ended, and
    unstarted work waits for a later tick. A tier's placement holds its tier lock for at most 3 seconds, so an officer's save or
    void waits briefly at most. Each tier's page is read at most once per Pacific day, at most 2
    pages a tick, each cut off after 3 seconds. Before a request is sent, one transaction (under one
    lock) checks that time and the day allow it, checks that no block and no other read is open, then commits the tier's claim for the day,
    marked as a result not yet saved, and one shared "open" row. The request holds no lock or transaction. A second
    transaction under the same lock then removes the open row, records a block if the answer is one,
    and notes the page's drops. While the open row is there no tick starts a read, so a request
    whose answer could not be saved (the second transaction failed or ran out of time, or the tick
    died) leaves reads closed until the next Pacific day and never causes a second request. A
    request that fails or times out keeps the day's claim (it is not asked again that day); a step
    that fails before its admission commits leaves no claim and is tried again; one declined after the admission committed (no time left) sends nothing and leaves that day's reads closed. A page read is deferred to a later tick when the step could end after Pacific midnight (the step ends within 9 seconds), so a request and its answer never span two days. A tier whose claim is
    still marked as not yet saved (its request is out, its answer was lost, or its page was read but
    its drops could not be saved) keeps its checked-in additions waiting; an open row more than a
    minute old belongs to a dead tick, so tiers never read stop waiting. The first 403 or 429, or a
    page with no site data, stops every page read, in every tick, until the next Pacific day (awards
    and the checked-in additions need no request and go on, and a failing page step does not stop them). A page the site cannot read (Barrow Deeps today) adds
    nothing from that page and does not stop other tiers. One row per tier and item records each
    find the step is waiting on, added or has put on Trash (status waiting, added, on Trash or
    removed by an officer); an item the step added that an officer later takes off the table, even
    the last one, is marked removed and never added again by this step. A tier's additions are
    applied under the same tier lock an officer's load takes, so overlapping ticks add nothing
    twice. A run that adds items writes a Load history row (merge, officer name "Automatic
    update"). The reply counts the added items as `lootItemsAdded` (0 with the switch off). The bot
    sends nothing new and may ignore the count; a failure here never fails the tick. This step
    needs one additive table, `LootTableFind`.

### Application reminders (step 14)

An application that sits PENDING gets a reminder in its thread, at most once per Pacific day,
in the evening, with the buttons that fit where it stands. Raider and social alike. All dates
and times of day are in `America/Los_Angeles` ("Pacific"), by calendar day, so DST never
shifts a cadence. The reminder is the only thing that nudges; there is no digest.

**Activity time** of an application is the latest of: `createdAt`; `reopenedAt`; the
`createdAt` of every officer note, soft-deleted ones included (edits don't count); the
`createdAt` of every officer relay message (`TO_APPLICANT`, §13), whatever its status or the
application's status (applicant messages never count); and, from
its **latest** interview attempt (highest `attempt`), `requestedAt`, `timesUpdatedAt` (set when
times are submitted or really changed; an identical set changes nothing, §12), `proposedAt`,
`bookedAt` and `endedAt`. Messages the bot posts don't count. It never runs backwards. An
interview ended late after downtime only delays a reminder.

**Quiet.** While the latest attempt is `AWAITING_TIMES`, `PROPOSED` or `BOOKED`, nothing is
due: the interview flow owns the thread. `TIMES_RECEIVED` is not quiet (a booking is owed).

**Due.** In the evening window (5 PM to midnight Pacific), on Pacific day D, an application is
due when all of these hold:
- it is `PENDING` and not quiet;
- its activity time is at least 24 h before D's 5 PM (elapsed time, so a 23- or 25-hour day
  counts as it is);
- `reminderTriedOn` is not D (one try per application per Pacific day);
- the cadence allows. With `n` = `reminderCount` when `reminderActivityAt` equals the current
  activity time, else 0: `n = 0`; or `n < 3` and `reminderLastOn` ≤ D−1; or `n ≥ 3` and
  `reminderLastOn` ≤ D−3. A new activity time therefore restarts the count.

Applications pending when the schedule is switched on follow the same rules with every count at
0 (the new fields start empty). A day is never made up: a tick after midnight sees the next day.

**Tick.** For each due application, in one transaction and as a conditional update on
`reminderTriedOn`, set `reminderTriedOn = D`, set `reminderKey`, and enqueue
`application.nudge` `{ applicationId, key }`, so overlapping ticks do one thing. `key` is
`<activity time ISO>@<D>`; the bot treats it as opaque. Skipped, expired or failed tries don't
count toward the cadence (only `reminderTriedOn` records them), so the next day tries again.

**Line.** The site picks the line from the latest attempt and returns a code; the bot renders
the copy (§8 Reminders):

| Code | When | `at` |
|---|---|---|
| `booking_owed` | latest is `TIMES_RECEIVED` | `timesUpdatedAt` |
| `time_passed` | latest is `DONE` | `bookedStart` |
| `no_time` | latest is `NO_TIME` | `endedAt` |
| `cancelled` | latest is `CANCELLED` | `endedAt` |
| `waiting` | no interview, or latest is `CLOSED`, or latest ended before the latest `reopenedAt` | the activity time |

A `DONE`, `NO_TIME` or `CANCELLED` attempt that ended before `reopenedAt` is history, so a
reopened application gets `waiting`.

**Fresh check.** `GET /applications/:id` adds `reminder: { pending, live }`:
- `pending` is `{ key, line, at, interviewId }` (`line` a code above, `at` ISO, `interviewId`
  the latest attempt's id or `null`) only while the outstanding key is still valid: the
  application is `PENDING`, the activity time inside the key is unchanged, it is not quiet, and
  it is before midnight Pacific of the key's day. Otherwise `null`.
- `live` is `{ channelId, messageId }` of the last reminder sent, or `null`.

The ack of an `application.nudge` job with a `key` is applied only if that key still equals
`reminderKey`: store the ids, `reminderCount` +1 (reset to 1 and `reminderActivityAt` set to the
key's activity time when it differs), `reminderLastOn = D`, clear `reminderKey`. A stale ack is
ignored. `{ skipped: "<reason>" }` clears the key without counting.

**Worked examples** (October 2026, Pacific, PDT unless noted; "ticks" means the tick that
runs in the window):

| Case | Activity / events | Result |
|---|---|---|
| Before the cut-off | Created Mon Oct 12 4:00 PM | Due Tue Oct 13 (Tue's threshold is Mon 5 PM and 4 PM is before it). First reminder Tue from 5 PM |
| After the cut-off | Created Mon Oct 12 6:00 PM | Not due Tue (6 PM is after Mon 5 PM). First reminder Wed Oct 14 |
| Daily, then every third day | Created Mon Oct 12 4 PM, nobody acts | Reminders: Tue 13 (1st, D), Wed 14 (2nd), Thu 15 (3rd, D+2), Sun 18 (4th, D+5: last was D−3), Wed 21 (5th) |
| A note restarts the count | Reminders sent Tue 13 and Wed 14 (count 2); an officer adds a note Wed 9 PM | The activity time changed, so the count is 0. Not due Thu (threshold Wed 5 PM), due Fri Oct 16 (threshold Thu 5 PM). Fri's reminder is the 1st, so the daily cadence runs again |
| Downtime, caught up | Due Tue 13 5 PM; bot or site down 5 PM to 9 PM | The 9 PM tick tries Tue and the bot posts it. Next day the cadence continues normally |
| Downtime past midnight | Due Tue 13; down until 12:30 AM Wed | Tue is lost: a key issued at 11:55 PM is refused by the bot after midnight (fresh check `null`). Wed 14 is a new day with the same state, so it is due Wed 5 PM |
| Fall back | Activity Sat Oct 31 5:30 PM PDT; Sun Nov 1 is 25 h long | Sun 5 PM PST minus 24 h is Sat 6:00 PM PDT, so due Sun Nov 1. Activity Sat 6:30 PM is not due until Mon |
| Spring forward | Activity Sat Mar 13 2027 4:00 PM PST; Sun Mar 14 is 23 h long | Sun 5 PM PDT minus 24 h is Sat 4:00 PM PST, so due Sun. Activity 4:30 PM waits until Mon. A reminder Sat Mar 13 followed by Sun Mar 14 is "last on D−1", so Sun is allowed |
| Reopened, earlier interview `DONE` | Interview `DONE` Oct 6; decided Oct 7; reopened Mon Oct 12 2 PM | Activity time is `reopenedAt`, so not due until Tue Oct 13. The `DONE` attempt ended before `reopenedAt`, so the line is `waiting` ("Last activity"), not `time_passed` |

New roster members: when a user's `rank` becomes a roster rank while `inGuild`, `tick` step 1 also
adds them to every SCHEDULED future raid. Rank leaving the roster removes their unanswered
rows only; answered rows are kept. **Changed (609):** an unanswered row with `movedOffAt` set is kept
too, so an officer's move off is never lost (§7, Who answers).

**Changed (731): unanswered rows are for core members only.** On every future `SCHEDULED` raid the
same tick step gives an unanswered `ROSTER` row (`response null`) to each roster member who has a
`RaidCore` row on that raid, and only to them, so a member newly added to a raid's core gets theirs on
the next tick. It also deletes the unanswered `ROSTER` rows (`response null`, `movedOffAt null`) of
every member with no `RaidCore` row on the raid. Answered rows, Absent rows, rows an officer moved off
and the row of a core member whose hold was released are never touched, and past, cancelled and
`LOCKED` raids are not changed, so an unanswered row that predates this change and is kept for
one of those reasons (an officer's move off, or a raid that isn't future and `SCHEDULED`) stays as it is. A non-core member who withdraws their answer has their row deleted, an officer's move off included,
instead of reset to unanswered; a core member's withdraw still resets it (§7, Who answers). Nothing
else changes, so a missed or doubled tick changes only timing.

**Free-slot officer post (new, 609)** is not a tick step, so it goes out once per change and
never on every tick. After lock-in and before the start, a change that frees a slot in a role,
or adds someone to that role's stand-by, queues `raid.officers.post` (kind `slot_free`) in its
own transaction when, after the fill (§7), that role still has a free slot and everyone waiting
in it is a Tentative or a social (at least one waiting). Lock-in itself reports through its
summary instead.

---

## 7. Sign-up rules (site enforces, bot displays)

Changed in 609: Stand-by replaces the bench, and raids gain core characters and a roster
lock-in. Decision and finding numbers refer to the plan in
https://github.com/robpaolella/bureaucracy-forever/issues/609. "Sign-ups close" is `locksAt`
(2 hours before the start), unchanged; "lock-in" is `startsAt − lockInHours`.
**Changed in 713:** a sign-up can bring a role other than its character's own (Chosen role,
below); there, decision and finding numbers refer to
https://github.com/robpaolella/bureaucracy-forever/issues/713.

**Who answers**
- Only `MEMBER` or `OFFICER` role may respond. `SOCIAL` gets 403 and the bot replies
  "The calendar is view-only for social members."
- **Changed (609):** everyone who can answer gets Accept, Tentative and Decline, on the site
  and in Discord, whether or not the raid is full (decision 1). There is no Stand-by button and
  no Join bench button; an old Join bench click answers Accept (§4). Decline from someone with
  no sign-up row stores an Absent row; "You're not on this roster" is gone.
- Members may change their answer any time before `locksAt`. After it, members get 409
  "Sign-ups are locked"; officers may still change anyone via the web (`setByUserId`
  recorded, shown as "set by X"), and an officer answering for someone follows the same rules
  as the member, without the go-ahead.
- Withdrawing an answer (the site's Undo, `response: null`) sets a core member's row to
  `ROSTER` + `null` and deletes anyone else's row. **Changed (731):** before, a roster-rank
  member's row also went back to unanswered, and a row with `movedOffAt` set always stayed; now
  only a core member's row stays, so nobody who isn't core is left listed without an answer (§6,
  §14). An officer's move off lasts while the member's answer stands. It never needs the
  go-ahead. A slot it gives up fills; for a core member, see Core characters.
- Every response records `source` (WEB or DISCORD). Shown on every row on the web.

**Both nights (new, 810; plan 804, critique finding 7)**
- Every Both nights action, on the site or from Discord, applies its existing single-night
  action separately to each raid, under that action's existing permissions, closing rules,
  core, character, chosen-role, reserve, placement and fill rules. It grants no extra officer
  override. Discord offers only the member's own Accept both nights; the site's edit and
  officer-answer flows keep their own permitted actions.
- Lock both raids in fixed ascending id order in one transaction, using the same locks as
  the single-night operations. Gather all required go-aheads before any write. After any
  required confirmation, a night the ordinary rules refuse is skipped, the other still
  changes, and the reply names each skipped night and why. Both permitted changes and their
  side effects commit together; unexpected failures roll back the transaction. Never call
  two independent single-night requests from the bot or the browser.
- Accept both nights changes only the answer. Each night keeps its own character and role;
  a night with no answer yet gets what its first Accept normally brings (§4). Neither a
  shared character picker nor copying one night's choices to the other is part of this action.

**Slots and stand-by** (decisions 2–5, finding 3)
- A raid's roster has slots for each role, from its Tank, Healer and DPS numbers. A slot
  counts in the role of the character the member brings now (melee and ranged both count as
  DPS). **Changed (713):** it counts in the role the sign-up counts in (§3): the chosen role,
  otherwise the brought character's own. What a row means, and how free slots are counted, is in §3.
- "Raiders" are the Raider, Raid Lead, Trial and Officer ranks; "socials" are everyone else who can
  answer.
- Where each answer goes:

  | Answer | Core character (hold active) | Raider | Social |
  |---|---|---|---|
  | No answer | Slot held until lock-in, shown on the roster as not answered | not listed (**changed (731):** no row, so no No response list) | not listed |
  | Accept | Roster, always, even past the role's number | Roster if the role has a free slot, otherwise stand-by | Stand-by; officers or Raid Leads move them in |
  | Tentative | Keeps the slot until an officer or Raid Lead decides, even after lock-in | Stand-by, below raiders' Accepts | Stand-by |
  | Decline | Absent; the hold ends and the slot fills | Absent; any slot it held fills | Absent |

- **Changed (868):** on a raid with stand-by off, the Raider and Social columns apply only to
  someone who already has an Accept or Tentative there; anyone else's new Accept or Tentative is
  refused (Stand-by off, below).
- Only an Accept takes a slot by itself. The exceptions are a core member's Tentative, and a
  Tentative an officer moved in.
- An Accept or Tentative with no character (the member has none) has no role: it waits on
  stand-by and is never moved in automatically. Officers or Raid Leads may still move it in; it then counts
  in no role.
- A member who already holds a slot keeps it when their answer changes from Tentative to
  Accept, or when they give the same answer again.

**Stand-by off (new, 868)**
- Officers or Raid Leads choose per raid, when scheduling or editing it, whether it takes
  stand-by (**Allow stand-by**, on by default). A raid made by a series starts with it on; the
  series doesn't carry it. Scheduling linked nights applies the choice to both; each night can
  then be edited on its own, and a Both nights edit carries it like the other per-night settings.
  The change is saved under the raid slot lock.
- With it off, the raid is core list only. Anyone with a core entry on the raid (listed, even
  after their hold ended) answers exactly as above. A member who already has an Accept or
  Tentative there (for example one an officer added) may still switch between them, and Decline.
  Anyone else's new Accept or Tentative, on the site or from Discord, is refused (409 "This raid
  is core list only. Ask an officer if you'd like to join."), checked under the raid slot lock.
  A Decline is never refused. An officer or Raid Lead answering for someone, adding them or
  moving them is never refused by it, and may still move anyone onto the roster.
- With it off, no fill runs (When a slot opens): a slot a member's own change frees, a raised
  role number or a hold ending at lock-in stays open, and only an officer or Raid Lead moves someone in. The
  officers' posts still go out. Accept both nights skips a night that refuses (Both nights above).
- Switching it off keeps everyone already on stand-by where they are, and switching it on again
  moves nobody; later changes fill as usual.

**Place in line** (decision 5, finding 4)
- Stand-by is ordered per role, by the brought character's role (**changed (713):** by the role
  the sign-up counts in): raiders' Accepts first, then
  raiders' Tentatives, then socials (Accept or Tentative); within each group by `queuedAt`,
  then by row id. A later Accept therefore moves ahead of an earlier Tentative.
- `queuedAt` is set to now when the answer changes to Accept or to Tentative, or when the member
  switches to a character with a different role. Giving the same answer again, or switching to
  a character with the same role, keeps it. An officer answering for someone counts the same.
  **Changed (713):** it is set to now whenever a member's or an officer's change moves the role
  the sign-up counts in (a switch, a chosen role, a choice cleared); a change that keeps that
  role keeps it.
- A rank change moves the member between the raider and social groups without changing
  `queuedAt`.
- Members see who is on stand-by but not the order; officers and Raid Leads see the order. The order rule is
  never explained to members, in any reply or message.

**When a slot opens** (decisions 9–11, 16, 20, findings 2 and 10)
- A **fill** gives each free slot in a role, in turn, to the first sign-up on that role's
  stand-by that is a raider's Accept, whose member is in the guild, and whose `movedOffAt` is
  null. It becomes `ROSTER` and `raid.slot.given` (`byOfficer: false`) is queued. Tentatives,
  socials, members an officer moved off and sign-ups with no character are never moved in
  automatically: an officer or Raid Lead moves them, or a Tentative switches to Accept.
- A member's own change that frees or adds a slot runs a fill for the affected roles in the same
  transaction, from the raid's creation until its start, also after `locksAt` and after lock-in
  (decision 20): a Decline or a Tentative giving up a slot, a switch to another role, a core hold
  ending, a raised role number, a character whose role changes or that is deleted, and a member
  who leaves the guild. An officer or Raid Lead action that removes someone or frees their slot
  leaves it open instead, while still making the officers' posts below. Never for a `CANCELLED`
  or `DONE` raid, and never while the raid has stand-by off (**new (868)**, Stand-by off below). Concurrent changes to one raid's sign-ups are serialised (two Accepts racing
  for the last slot: one gets it, the other goes on stand-by).
- An answer that takes a free slot at once (a raider's Accept) gets no "You're in" message:
  the reply's placement sentence says it.
- **Officers or Raid Leads** may move anyone onto the roster, even past the role's number
  (`raid.slot.given` with `byOfficer: true`; `movedOffAt` cleared), or onto stand-by. Moving
  someone off is one action: the officer or Raid Lead may choose a member on stand-by to take the
  slot, or leave it open; the window defaults to **Leave the spot open** and still tags the next
  raider Accept as **Next in line**. The member moved off gets `movedOffAt` and
  `raid.standby.moved`, and is never moved back automatically for that raid. Moving off a core
  member ends their hold (`OFFICER`).
- **New (734):** **Officers or Raid Leads** may also remove anyone from a raid, from any list (roster, a core
  member who hasn't answered, stand-by, Absent), until it is marked done (`DONE`), so also after
  it starts or ends; a `DONE` or cancelled raid is refused (409 "This raid is over."). Officer or Raid Lead route,
  `DELETE /api/raids/:id/signups/:userId` (401 signed out, 403 not an officer or Raid Lead, 404 unknown raid or
  member, `200 { raidId, userId, removed }`). In one transaction, under the member's sign-up lock,
  the reserve tier lock and the raid slot lock, it deletes the member's sign-up on that raid, their
  reserves on it and their core entry on it, released or not (that raid only: the series' core list
  and other raids are untouched). A slot they held, or held for them, stays open; an occupying core
  hold gets the officers' `core_slot` post with reason `removed`; the raid's post refreshes
  (`raid.update`) when posted. Nobody is told about the removal itself: no DM and no new job. A
  member with no sign-up and no core entry there returns `removed: false` and changes nothing.
  The member may answer again like anyone not on the raid, or an officer or Raid Lead adds them back; since the
  core entry is gone they answer as an ordinary member and the tick gives them no unanswered row
  (§6 step 1b). A later officer or Raid Lead save of the series' core list for future raids (Core-list edits
  below) can put the core entry back on this raid, since that list is its source.
- Changing role numbers or the core list never moves anyone off by itself, with one
  exception below (removing a Tentative core member). A role over its number shows "over by N"
  for officers to sort out. Raising a number fills the new slots.
- A slot follows the role of the character brought now (**changed (713):** the role the sign-up
  counts in; a sign-up on the default follows the character, a chosen role doesn't). If a
  character's role changes, its
  slot moves with it without bumping anyone (the new role may go over), and any slot freed in
  the old role fills.
- A deleted character: the sign-up keeps its answer, loses its slot and goes on stand-by with
  the character it now brings (`queuedAt` set then); its `RaidCore` rows go with it, ending the
  hold. The freed slot fills.
- A member who leaves the guild: their sign-ups in future raids keep their answers but move to
  stand-by, and their core holds end (`LEFT_GUILD`). The freed slots fill.

**Go-ahead** (decisions 7, 8, 17, finding 12)
- A member's own change that gives up a slot or a core slot is refused, with the warning text
  (§8), unless the request says to go ahead (`confirm: true`, §4). That is: a non-core slot
  holder switching to Tentative; any slot holder or active core member declining (an
  unanswered core member included); switching to a character in a role that is full (**new
  (713):** or choosing a role that is full, Chosen role), which
  gives up the slot; and switching away from the core character, whatever its role.
- **New (736): overlap.** A member's own Accept or Tentative that is their first answer, or follows
  Absent, on a raid that overlaps another is refused too, when the member has an active core hold
  (`releasedAt` null, answered or not) on another raid that is not cancelled and overlaps this one
  (`startsAt` to `startsAt + durationMin`; a raid that ends as this one starts doesn't overlap), and
  no active core hold on this raid. The refusal is `409` with `needsConfirm: true` and
  `overlap: true`; sent again with `confirm: true` the answer saves as usual. A released hold
  (declined, lost at lock-in, moved off) gives no warning; a Decline, a change between Accept and
  Tentative, an officer answering for the member, `/bench` and Undo never ask. Several overlapping
  raids are named in one warning. The give-up warning comes first; the two never stack, because an
  overlap warning needs an answer that held no slot.
- A change that keeps the slot needs none: Accept, a core member's Tentative, a switch to a
  role with a free slot (the slot moves with it). Withdrawing an answer never needs it.
- The site's page warns before sending the change; Discord shows the warning with **Confirm**
  / **Keep my slot** (§8).

**Core characters** (decisions 12–17, findings 1 and 5)
- A raid's core list is characters, at most one per member (`RaidCore`, §3). A core
  character's hold is **active** from when it is added until it ends. An active hold
  **occupies** a slot while its member hasn't answered or answers Accept or Tentative with the
  core character. It is **pending**, occupying nothing, while the member is signed up with
  another character, or declined before the character was added (core-list edits below). A
  pending hold starts occupying if, before lock-in, the member answers Accept or Tentative with
  the core character; at lock-in it ends quietly (§6 step 3b).
- An occupying hold keeps a slot in the character's role until lock-in, even before the member
  answers. A Tentative core member keeps it after lock-in too, until an officer or Raid Lead decides. Core
  members whose hold occupies a slot always get in, even past a role's number; the form warns when a
  role's core characters outnumber its slots.
- Members not on the core list fill whatever slots are left. When none are left
  (`slotsLeft` false), the raid page and the Discord post show the invite line (§8).
- Answering with no character chosen, while one of your characters has an active hold,
  brings that character: no character question, and it overrides your default character.
  Switching to another character gives up the core slot after the go-ahead; the new character
  signs up like anyone else.
- **A hold ends** when the member declines (`DECLINED`), switches to another character
  (`SWITCHED`; **new (713):** also a confirmed change of role into a full role, or an officer
  moving them to another character, Chosen role), hasn't answered by lock-in (`NO_ANSWER`), is still pending at lock-in
  (`NOT_BROUGHT`, or `DECLINED` when they declined), an officer or Raid Lead moves them to stand-by
  (`OFFICER`), they leave the guild (`LEFT_GUILD`), or the character is removed from the core
  list or deleted (the row goes). Withdrawing an answer (Who answers, above) before lock-in keeps
  the hold, unanswered again, so lock-in still applies to it; after lock-in it ends the hold
  (`NO_ANSWER`) in the same transaction, with no go-ahead and no message to the member (the officers still get the `core_slot` post,
  reason `withdrew`), and the slot fills. Once ended it never comes back by itself: a later Accept is an
  ordinary Accept (a slot if one is free, otherwise stand-by), and only an officer or Raid Lead can put them
  back, by moving them in or adding the character to the list again (which replaces a released
  row with an active one).
- **Core-list edits** (an officer's edit, on a raid or for the series' future raids):
  - Adding a character whose member already accepted with it puts them on the roster, with
    `raid.slot.given` if they were on stand-by.
  - If the member signed up with another character, they keep it and hold nothing extra (a
    pending hold); they become core if they switch to the core character before lock-in. The
    form warns about this.
  - If the member declined, nothing changes (a pending hold), and the form shows that they
    declined.
  - **After lock-in** (Robert's answer,
    https://github.com/robpaolella/bureaucracy-forever/issues/609#issuecomment-7305909200), a
    newly added core character takes a slot only if its member already accepted or is
    Tentative with that character (the first rule above, a Tentative included). Otherwise the
    hold ends at once, in the same transaction (`NO_ANSWER` when they haven't answered,
    `NOT_BROUGHT` or `DECLINED` for a pending hold), with no message to the member and no
    officers' post, since it never occupied a slot.
  - Removing an unanswered core character frees its slot and leaves it open.
  - Removing a core member who accepted leaves them on the roster as an ordinary Accept.
  - Removing a Tentative core member moves them to stand-by, after a warning in the form (the
    one exception to "never moves anyone off by itself": a non-core Tentative never holds a
    slot).
  - Replacing a character with another of the same member is a removal plus an addition.
- **Call-out:** every way an occupying hold ends or is removed (any of the above, officers'
  edits included) queues a `core_slot` post in the officers' thread saying what became of the
  slot: someone got it, it's open, the member keeps it as an ordinary slot (an accepted member
  taken off the list), or no slot opened because the role was over its number. Releases at
  lock-in are listed in the summary instead, and a pending hold ending queues nothing, since it
  occupied no slot.
- **Reminders and Nudge** reach only members with an active hold who haven't answered, naming
  the character (§6 step 3a, 48 and 24 hours before lock-in). A raid with none sends no sign-up
  reminders, and the page hides Nudge. A member core on two raids with different characters
  gets each raid's messages separately.

**Roster lock-in** (decisions 18–20, finding 6)
- Each raid has `lockInHours`, 24 by default; each series sets its own for the raids it
  makes (following the series as its other fields do), and any raid can be changed on its own.
  Whole hours; lock-in can't be later than `locksAt` (so at least `lockMinutesBefore`) and at
  most 168 hours before the start. The core reminders move with it.
- Lock-in doesn't lock anything: it is the core members' deadline and when officers get the
  roster summary (§6 step 3b). Sign-ups carry on as before until `locksAt`.
- At lock-in, core members who haven't answered lose their held slot and get
  `raid.core.released`; their slots fill. Tentative core members keep theirs.
- After lock-in, a slot freed by a late member decline fills automatically until the raid starts;
  an officer or Raid Lead change leaves it open. When it can't (only Tentatives or socials wait),
  officers get a `slot_free` post (§6).

**Chosen role** (new, 713; decisions 1–11, Q1 to Q3, critique findings 1–4 and 6–8)
- **What can be chosen** (decisions 1–2). Tank, Healer or DPS, the three roles a raid's slots
  count; never melee or ranged, never a spec. By class:

  | Class | Roles it can play |
  |---|---|
  | Warrior | Tank, DPS |
  | Paladin, Druid | Tank, Healer, DPS |
  | Priest, Shaman | Healer, DPS |
  | Hunter, Mage, Rogue, Warlock | DPS |

  Checked for WoW Forever against foreverchanges.pro (its tier list and class pages); not
  checked against Wowhead's Forever pages or wago.tools. A character can always play its own
  role, the default, even where the table doesn't list it.
- **Default and chosen** (decision 3, finding 2). Every sign-up starts on the default, the
  brought character's own role. Choosing the entry marked default goes back to it and stores
  no choice (§3). A chosen role stays when the character's own role later changes (decision 8);
  a sign-up on the default follows it, as before (When a slot opens).
- **The choice belongs to the brought character** (decision 5, finding 7). It is cleared, back
  to the default, whenever the brought character changes for any reason (except a member's own
  switch that keeps the held role, Switching character below): a switch by the member
  or an officer, an answer that brings another character (§4), a deletion that falls back to
  the main, or a class change that leaves the chosen role one the new class can't play (a class
  change that still allows it keeps it). A deletion follows the deleted-character rule (When a
  slot opens: the slot is lost and the sign-up goes on stand-by in the main's own role); a
  choice cleared by a class change is handled as a character's role change is (the slot moves
  without bumping anyone). Choosing a role on a sign-up with no saved
  character saves the main with it. A role-only change never touches loot reserves
  (decision 11); a character change follows the shared reserve rule, as before.
- **A member's own change** (decisions 4, 6 and 7, finding 1). On the raid page and in Discord,
  after Accept or Tentative, until sign-ups close, as for a character. A role change is a
  switch, with the rules of switching to a character in that role:
  - Holding a slot, and the new role has a free slot: the slot moves to the new role, with no
    go-ahead. The old role's slot fills.
  - Holding a slot, and the new role is full: the go-ahead (warning in §8), then stand-by in
    the new role's line. The old role's slot fills.
  - On stand-by: they move to the new role's line and the ordinary fill runs, so a raider's
    Accept takes a free slot in the new role at once, with no "You're in" message (the reply's
    placement sentence says it).
  - Place in line: `queuedAt` is set to now when the role counted changes (Place in line).
  - A core member bringing the core character: a new role with a free slot keeps the hold, and
    the held slot moves to the new role. A full role needs the go-ahead, and a confirmed change
    ends the hold (`SWITCHED`), puts them on stand-by in the new role and fills the old slot;
    officers get a `core_slot` post, reason `role_changed` (§8). The hold never comes back by
    itself: changing back later is an ordinary change (a slot if one is free, otherwise
    stand-by).
  - An officer changing their **own** sign-up follows these member rules, go-ahead and
    sign-up close included (finding 3).
  - **Switching character** (changed in 728; design 714 decision D). A switch to another
    character starts on that character's own role. Second priority, for a member's own change
    only: when that own role is full, so the switch would give up the slot the member holds,
    and the new character can play the role the sign-up counts in now, the switch keeps that
    role instead (stored as a chosen role, since it isn't the new character's own), with no
    go-ahead for the role. The member can then choose the full role deliberately, with its
    warning. The site applies this when `PUT /raids/:id/character` omits `role` (§4), from the
    raid page and the bot alike; a `role` sent is always taken as sent. Other go-aheads still
    apply: leaving the core character still asks first, with its own sentence (§8). An
    officer's change to someone else's sign-up gives up no slot, so there an omitted `role` is
    always the new character's own role. `/respond` is unchanged: an answer that brings another
    character clears the choice (§4).
- **An officer's change to someone else's sign-up** (decision 9, Q2, findings 3, 6 and 8).
  With Manage sign-ups on, on another member's Accept or Tentative row, on the roster or on
  stand-by: the character and the role, from the row's **Change** window (§9.5), until the raid
  starts (`startsAt`), after sign-ups close too; never on a `CANCELLED` or `DONE` raid. No go-ahead,
  and nobody is bumped:
  - A slot holder keeps the slot in the new role, even past its number (officers see "Over by
    N"). The old role's slot stays open; nobody moves in from stand-by.
  - Someone on stand-by moves to the new role's line and stays on stand-by, even if that
    role has a free slot and they are first in line. To give them a slot, the officer must
    explicitly move them onto the roster or choose them as a replacement in Move to stand-by. A change that keeps the role they count in (another
    character in the same role) keeps their standing and place in line.
  - `queuedAt` is set to now when the role counted changes, as for members.
  - A core member an officer moves to another character loses the hold (`SWITCHED`) and keeps an
    ordinary slot, a Tentative too (as someone an officer moved in); officers get a `core_slot`
    post, reason `switched`, whose outcome is `kept` when the new character counts in the same
    role, and otherwise what became of the old role's slot (`open` or `over`), as for
    any hold that ends. A role-only change by an officer keeps the hold, and the held slot
    counts in the new role.
  - The answer, its source, "set by" and `movedOffAt` stay as they were. `raid.update` is
    queued when the post's counts change, as for any sign-up change.
  - Each real change queues one `raid.signup.changed` (§5) in the same transaction, saying
    what they bring now and where they stand; `slotGiven` is false because the change never
    moves a stand-by member onto the roster. The same character and role changes nothing and queues
    nothing.
  - A member's and an officer's change to one raid at the same moment are serialised, as every
    sign-up change is (When a slot opens): the second sees the first's result, and the
    go-ahead is checked again against it.
- **What follows the chosen role** (decision 10): everything that counts roles (below), the
  placement sentences and the "You're in … as a Healer" messages, the officers' posts and the
  calendar counts. Discord roles don't: the main's group-finder role comes from the main's own
  role (§5, `member.classes.sync`).

**Worked examples** (sample names; a Hyjal Summit 20 with 2 Tanks, 3 Healers and 15 DPS):

| Case | Before | Change | Result |
|---|---|---|---|
| A Druid healer chooses Tank, Tanks full | Red Tape (Druid, Healer) holds a Healer slot; Tanks 2/2; Ink Well, a raider's Accept, is first on the Healer line | Red Tape chooses Tank | Warning: "Tanks are full. Switching to Tank gives up your Healer slot, and you'll go on stand-by for Tanks." **Keep my slot**: nothing changes. **Confirm**: chosen role Tank, stand-by on the Tank line with `queuedAt` now; the Healer slot goes to Ink Well (`raid.slot.given`). |
| The same with one Tank slot free | Tanks 1/2 | The same pick | No warning. The slot moves: Red Tape is on the roster as a Tank, `queuedAt` now, placement "You're on the roster as a Tank."; Ink Well gets the Healer slot. |
| Back to the default | Red Tape on a Tank slot by choice | Chooses Healer, the Druid's own role | No choice stored; a switch into Healers, by the rules above (the slot moves if one is free, otherwise the warning). |
| A core Paladin, a free slot | Rubber Stamp (Paladin, Tank) is core and Accepted, holding a Tank slot; Healers 2/3 | Chooses Healer | No warning. The hold stays, now in a Healer slot; the Tank slot fills from the Tank line. |
| A core Paladin, role full | The same, Healers 3/3 | The same pick | Warning: "Switching to Healer gives up your core slot with Rubber Stamp. Healers are full, so you'll go on stand-by for Healers, and the core slot won't come back if you change your mind." **Confirm**: the hold ends (`SWITCHED`), Rubber Stamp goes on the Healer line, the Tank slot fills, and officers get "Core slot given up: Rubber Stamp (Tank) chose to play Healer instead. …". Picking Tank again later is an ordinary change. |
| An officer moves a Shaman healer to DPS, DPS full | Ink Well (Shaman, Healer) holds a Healer slot; DPS 15/15; Paper Trail, a raider's Accept, is first on the Healer line | An officer chooses DPS for Ink Well in the row's Change window | No warning. Ink Well keeps a slot, now DPS: 16/15, "Over by 1" for officers. The Healer slot stays open and Paper Trail stays on stand-by. Ink Well gets `raid.signup.changed`: "An officer or Raid Lead changed your sign-up for **Hyjal Summit — Tue Nov 24**: you're bringing Ink Well as DPS. You're on the roster. …" |
| The same, Ink Well on stand-by | Ink Well on the Healer line | The same change | Ink Well moves to the DPS line, `queuedAt` now. DPS is full, so they stay on stand-by: "… You're on stand-by; we'll message you if you get a slot. …". Even with a DPS slot free and Ink Well a raider's Accept, they stay on stand-by. The officer must explicitly give them a slot; the role change fills nothing. |
| Switching character, its own role full | Wax Seal (Warrior, Tank) holds a Tank slot; DPS 15/15 | The member brings their alt Quill Case (Druid, own role DPS) | No warning. Quill Case comes as a Tank by choice and keeps the Tank slot. Choosing DPS afterwards is a change into a full role, with its warning. |
| The same, the new character can't play the held role | The same; Healers 3/3 | Brings Ink Tray (Shaman, own role Healer) | Warning: "Healers are full. Bringing Ink Tray gives up your Tank slot, and you'll go on stand-by for Healers." **Confirm**: Ink Tray goes on the Healer line in its own role; the Tank slot fills. |
| A deleted character | A member's main is Wax Seal (Warrior, Tank); their sign-up brings the alt Blot Paper (Priest, Healer) as DPS by choice, holding a DPS slot | Blot Paper is deleted | The sign-up falls back to the main and the choice is cleared, so it counts as Tank. As for any deleted character it loses its slot and goes on the Tank line (`queuedAt` now); the DPS slot fills, and the ordinary fill gives Wax Seal a free Tank slot if there is one. |
| A class change | Paper Clip (Druid) brings a chosen Healer | The member makes Paper Clip a Warrior | Warriors can't play Healer, so the choice is cleared and the sign-up follows the Warrior's own role, moving its slot without bumping anyone, as a role change does. A change to Paladin would keep it. |

**Counts:** composition bars (Tanks, Healers, DPS) count `ROSTER + ACCEPT` only, by the brought
character's role (melee and ranged both count as DPS; **changed (713):** by the role the sign-up
counts in, §3). Tentative shows in counts but never in
the bars. Stand-by counts `BENCH` rows.

**Other messages** (decisions 23–24): loot reserve reminders go only to the roster (§6 step 6);
stand-by members can still pick reserves. The cancellation message is unchanged (everyone who
accepted, roster or stand-by).

---

## 8. Discord rendering

### `#applications` (forum, visible to Officer role + bot)
- Tags: `Raider`, `Social`, `Pending`, `Accepted`, `Declined`, `Interview` (§8, Interviews)
  and `Switched`. Bot creates missing tags on startup and caches ids. `Switched` shows beside
  the path tag from the application's first switch to the social path (Move to social on the
  web, or Accept as Social), through a decision and a reopen, while `switched` is true on
  `GET /applications/:id`. Applications switched before this shipped have no record and no
  tag. The post's title is not renamed after a switch.
- Starter embed: title `Name · Class · Spec · Role`; one field per answer (long answers as
  full-width fields); footer "Submitted on the web". Buttons: **Accept** (green), **Decline**
  (red), **Open on web** (link). Buttons persist across restarts.
- Accept/Decline click → the steps below, then `POST /applications/:id/decision` → ephemeral
  confirmation. 409 → ephemeral with the reason. The visible changes come from the
  `application.decide` job. **Only the clicking officer sees these steps**, as ephemeral
  replies, and closing them leaves the application undecided. The first click checks the
  application is still pending (`GET /applications/:id`); if not, it answers as for a 409 with
  the site's reason and strips the buttons from the reminder that was clicked. Later steps
  only show a refusal's reason. A second officer's decision gets the site's 409 as today.
  - **Decline.** Reply "Decline **<name>**? This message will be sent to them by DM:" with the
    standard message (`declineMessage` from `GET /applications/:id`) in an embed, and three
    buttons: **Decline and send this message** (red), **Write my own message** (grey) and
    **Decline with no message** (grey). The first sends `message: { kind: "standard" }`, the
    last `{ kind: "none" }`.
  - **Write my own message.** A popup, title "Message to <name>" (the name cut to fit Discord's
    45 characters), one paragraph box labelled "Message to send as a DM", 1–2,000 characters,
    hint "Sent to <name> by DM from the bot when you decline." The popup callback answers with
    the popup and never defers first. Submitting shows a preview: "Decline **<name>** and send
    this message?" with the text in an embed, and **Decline and send** (red) and **Edit
    message** (grey; reopens the popup filled with the text). The text lives in the preview's
    embed, so both buttons read it back from there; no draft is stored and it survives a
    restart. Decline and send sends `{ kind: "custom", text }`.
  - **Accept, raider path.** Reply "Would you like to accept this member as a Raider and begin
    their trial?" with **Confirm** (green, sends `acceptAs: "raider"`) and **Accept as Social**
    (grey, sends `acceptAs: "social"`). On a social-path application, Accept is one click and
    sends `acceptAs: "social"`.
  - **Reminders** (below) have the same Accept and Decline, with the same steps.
  - **Confirmations** replace the step message: "Declined <name>. The message is on its way.";
    "Declined <name>. No message was sent."; "Accepted <name> as a Raider. The message is on
    its way."; "Accepted <name> as Social. The message is on its way."
  - **Long text.** A message of up to 2,000 characters is shown in an embed description (limit
    4,096), with the explanation in the message text, so it always fits. Characters are
    counted as Unicode code points, as on the site.
  - **A failed decision.** Any failure (409, 5xx, timeout) replaces the step with "I couldn't
    decide <name>: <reason>. Nothing was changed." (the site's reason when it gave one,
    otherwise "Something went wrong. Try again in a moment."). For a custom message it adds
    "Your message, so you can send it again:" and shows the text back in an embed to its writer.
- **Decision notice** (`application.decide`). The decision embed shows the outcome ("Accepted",
  "Accepted as Social" for a social accept, or "Declined"), by whom, via web or Discord, and:
  - the message's text, under "Message sent", or "No message sent";
  - when the DM was refused: "Message not delivered: their DMs are closed or they've left the
    server.";
  - when the result is unknown: "Delivery not confirmed."
  A retry edits this notice (§5, Decision messages); it never posts a second one.
- **Thread messages**: on `on_message` in an application thread, if the author is not the bot
  and the site says they're an officer or Raid Lead, `POST /notes`. On edit/delete, PATCH/DELETE. Messages
  from anyone else are ignored (they can't see the channel anyway). Webhook posts
  (`webhook_id` set, §13) are ignored too. Requires the
  **Message Content** privileged intent — enable it on the bot in the developer portal.
- Web notes arrive as `application.note.post` and are posted by the bot as
  `**Robert** (web) · text`. The bot ignores its own messages when ingesting.

### Reminders (§6 step 14)
- **Copy** (approved by Robert on 2026-10-16). `@Officer` is a ping of the Officer role;
  `<character name>` is the applicant's character name (§12); `<t:unix:R>` is a Discord
  relative timestamp (shown here as "1 day ago") of the line's `at`. Plain, no exclamation marks.
  - `booking_owed`: "@Officer <name> sent interview times <t:R> and none is booked yet." Buttons: **Book a time**, **Propose another time**.
  - `time_passed`: "@Officer <name>'s interview time was <t:R> and there's no decision yet." Buttons: **Accept**, **Decline**.
  - `no_time`: "@Officer No interview time was found with <name> <t:R>. An officer still needs to reach out to arrange one." Buttons: **Set up an interview**, **Accept**, **Decline**.
  - `cancelled`: "@Officer <name>'s interview was cancelled <t:R>. An officer still needs to get in touch." Buttons: **Set up an interview**, **Accept**, **Decline**.
  - `waiting`: "@Officer <name>'s application is still waiting for a decision. Last activity: <t:R>." Buttons: **Accept**, **Decline**, **Set up an interview**.
- **Before posting**, the bot re-reads `GET /applications/:id`. It acks `{ skipped }` and
  posts nothing when: `reminder.pending` is `null` or its key differs from the job's `key`, or
  it is past midnight Pacific; or a human (not the bot, not a webhook post, §13) posted in the
  thread in the last 24 h.
  The site never sees messages sent while the bot was down, nor image-only ones, so this check
  is the bot's alone.
- **Post** in the application's thread; unarchive an archived pending thread first. Only the
  Officer role is pinged. Fall back to `#officers`, with the same line and buttons plus **Open
  on web** (link), only when the thread is missing or the bot can't post there (not found,
  forbidden); any other error fails the job so it retries (§4 backoff).
- **Strip** the previous live reminder's buttons (`reminder.live`) after the new one is posted.
  `application.decide` strips the live reminder's buttons too. Failing to strip is logged and
  never retried as a new ping. Ack `{ channelId, messageId }` of the new message.
- **Buttons** carry the application id, the line's interview id when it has one, and survive
  restarts. They call the same routes as the thread's own controls (decision, with the same
  Accept and Decline steps as the starter message's buttons, interview start
  with its `second_not_confirmed` flow, book, propose). A reminder that was missed and is old
  still works while its action applies; once it doesn't, the click gets the site's refusal
  `error` ephemerally and the bot strips the buttons from that message.
- A rare duplicate reminder after a lost ack is accepted, as for interview jobs (§12).

### `#raid-signups` (text channel, read-only for members, chat in threads)
- Permissions: Guild Member — deny Send Messages, allow Send Messages in Threads,
  allow Add Reactions off. Bot — Send Messages, Create Public Threads, Send Messages
  in Threads, Manage Messages, Manage Threads.
- One message per raid. tick enqueues `raid.post` in `startsAt` order, so the channel
  reads chronologically. A raid created inside the `postAheadDays` window is posted at
  the bottom and its embed title is suffixed " · added late" (the site marks it
  `late: true` in the `raid.post` payload).
- The embed title is the raid's stored `name`: `Template — Ddd Mon D`, or
  `Template: <addition> — Ddd Mon D` when officers added words to the title ("Upper
  Blackrock Spire: Key Run — Tue Nov 24"); at most 100 characters.
- The bot opens a thread on each post named exactly like the embed title minus the
  state marker, e.g. "Molten Core — Thu Nov 19". When the title changes (an edit moves
  the date or changes the added words), `raid.update` renames the thread to match. Sign-up and loot reserve reminders go to each member by DM; the thread gets one line that pings nobody, plus a ping only for members whose DMs are closed.
- **Core ping (new, 808).** When `postPing` is `"core"` (§5 `raid.post`), the post has no
  Raider line, and the bot posts this in the thread once it is open, the mentions first:
  "<@member> <@member> … You're on the core roster for this raid. Your core slot is held until
  <t:LOCKIN:F>, so answer with the buttons below before then." LOCKIN is `lockInAt` from
  `GET /raids/:id`. When `lockedInAt` is set or `lockInAt` has passed, the sentence after the
  mentions is "You're on the core roster for this raid. Answer with the buttons below." When the
  mentions are split over several messages, the sentence goes at the end of the first and the
  rest carry mentions only. With `"none"` there is no line and no thread message.
  **Changed (thread link):** Discord draws the thread's starter copy of the post with its buttons
  greyed out, so the sentence, single-night or pair, is followed by " Jump to the post: <link to
  the raid message in `RAID_SIGNUPS_CHANNEL_ID`>", where the buttons work. The message that ends
  with the sentence also carries the raid post's buttons (Accept, Tentative, Decline, and Accept
  both nights when `linked.bothOpen` is true; same custom ids, so clicks route as on the post), and
  no later mentions-only message does. `raid.update` re-draws that message's buttons exactly as the
  post's (so Accept both nights goes when `linked.bothOpen` is no longer true; a message already as
  wanted is not edited). `raid.cancel`, `raid.close` and a `raid.update` for a finished raid take
  them off before the thread is archived, as they take the post's, and so does the archive the bot
  falls back to when `raid.delete` cannot delete the thread; a `raid.update` for a restored raid
  puts them back. An archived thread is opened to edit the message and archived again as it was.
  The bot records the id of the message that carries the sentence and the buttons, per raid, and
  edits that message, reading no history. Only when no id is recorded, or the recorded message is
  gone, it looks in the thread for its own messages ending with " Jump to the post: <link>" (a
  notice that only carries the link is not one). It takes the buttons off every copy but the oldest
  and records the oldest only once that has succeeded, so a failed edit is looked up again. A lookup
  that finds nothing is recorded as a confirmed absence and not repeated. A ping sent again after a
  send the bot lost track of first clears the earlier copy, then forgets the recorded id (and any
  confirmed absence) before sending, so a second send whose id was never saved is found by the
  lookup. This applies only to a `postPing` of `"core"`; none found, nothing is edited. A Discord or network failure while
  refreshing never stops the job's other work (the post's edit, the thread's rename, the lock
  notice, the post's and the thread's deletion); the job then fails so it is retried. So does a
  failure to archive the thread again, or to clear the ping when `raid.delete` could not delete
  the thread, or a Discord 5xx while fetching the thread for `raid.update`, `raid.lock`,
  `raid.cancel`, `raid.close` or `raid.delete` (a missing or inaccessible thread is still nothing to
  refresh). A retried `raid.cancel` does nothing once the raid is no longer cancelled (a Restore came
  first), and a retried `raid.lock` announces nothing once it is no longer locked.
  **Changed (810, 834), pair core ping:** only when `postPingPair` is true,
  mention the deduplicated union the site sends, then "You're on the core roster for
  <first night's name> and <follow-up night's name>. Answer for each night on its raid post."
  Names include their dates, so both nights are named even if this is the follow-up's thread.
  This replaces the single-night sentence (and its single deadline); each post still shows
  its own lock-in time. When `postPingPair` is false or absent, use the single-night
  wording, including a post that decided alone even after its partner is restored. Splitting, allowed mentions and retry records stay as in §5; a pair is not a
  reason to ping again on the second post.
- State lives in the embed, not tags: title prefix 🟢 Open / 🔒 Locked / ✅ Done /
  ❌ Cancelled, and embed colour teal / sand / green / red. Store nothing about state
  in the message itself; always re-render from `GET /raids/:id`.
- Embed body is unchanged from the previous spec: `<t:>` timestamps, monospace
  composition bars, six inline fields (Accepted, Tentative, Declined, Not answered,
  Bench, Locks at), footer "Updated <t:R> · Full roster, bench and who hasn't
  answered are on the web". No names on the embed.
  **Changed (609)**, when `GET /raids/:id` carries `counts.standby` (otherwise as above):
  - the Bench field becomes **Stand-by**, showing `counts.standby`;
  - the footer reads "Updated <t:R> · Full roster, stand-by and who hasn't answered are on
    the web";
  - while the raid is open and `slotsLeft` is false, the embed description ends with the
    invite line: "Accept to join stand-by; we'll message you if a slot opens."
    **Changed (868):** only while `standbyAllowed` is not `false`; a core-list-only raid has no
    invite line.
- Buttons unchanged: **Accept** / **Tentative** / **Decline** / **Join bench** / **View
  roster** (link). Decline opens a modal with one optional "Reason" field. Every click
  gets an ephemeral reply stating the user's new state. **Changed (609)**, with the new
  fields: no **Join bench** button (re-rendering an old post removes it; a click on one still
  works, §4), and the ephemeral reply adds the site's `placement` sentence on its own line.
- **Accept both nights (new, 810).** While `linked.bothOpen` is true, the row is **Accept** /
  **Tentative** / **Decline** / **Accept both nights** / **View roster** (link): five controls.
  The new button's custom id is `sync:raid:accept_both:<raidId>`, following
  `sync:raid:<action>:<raidId>`. It carries the id of the post clicked, not a cached other id,
  survives a restart, and sends `{ discordId, response: "ACCEPT", bothNights: true }` to that
  raid's `/respond`, keyed by the interaction id. Every re-render uses the latest API block;
  false, null or missing means no button. A stale click still goes to the site, which may
  return a partial save or the missing-link refusal (§4). For the latter, show `reason`
  verbatim: "These raids are no longer linked. Answer for this night on its raid post."
  - Reply ephemerally, one line per `results` item in the site's order. Saved:
    "<name>: You're set to Accept. <placement>"; unchanged:
    "<name>: You're already set to Accept. <placement>". Omit a null placement, otherwise
    show it verbatim. Skipped: "<name>: Nothing changed. <message>". The site supplies the
    refusal text, e.g. "Sign-ups are locked. Officers can still change answers on the web."
    Explain any removed reserves for that night in the same "• <item> (<reason>)" format as Bringing, without `kind`. Do not imply both saved
    when one did not.
  - Worked partial-save reply (sample raids):
    > Onyxia's Lair — Tue Dec 15: Nothing changed. Sign-ups are locked. Officers can still change answers on the web.
    >
    > Onyxia's Lair — Thu Dec 17: You're set to Accept. You're on the roster as a Healer.
  - A combined overlap go-ahead shows the site's full `reason`, then **Answer anyway** /
    **Go back**, as for Accept. Answer anyway retains `bothNights: true` and sends
    `confirm: true` under its own interaction id; the confirmation control carries the
    pair-request flag and requested raid id so it also survives a restart. Go back replies
    "Nothing changed." No night changes before confirmation.
  - No character menu or role buttons in this reply or its confirmation. Changing character
    or role remains per night through that night's ordinary Accept/Tentative reply.
- **Confirm / Keep my slot (new, 609).** When `/respond` or `PUT /raids/:id/character`
  answers `needsConfirm: true`, the bot replies ephemerally with the warning text the site sent
  (`reason` for `/respond`, `error` for the character route) and two buttons: **Confirm**
  (red) and **Keep my slot** (grey). Confirm sends the same request again with
  `confirm: true`, under the Confirm click's interaction id as `Idempotency-Key`, and replaces
  the message with the usual reply. Keep my slot replaces it with "Nothing changed. You keep
  your slot." For a Decline, the reason the member typed travels in the warning message
  (shown under it as "Your reason: <reason>"), so Confirm reads it back from there, with no
  stored draft, and it survives a restart. The same applies in the "Which character?" menu:
  picking a character that gives up the slot or core slot shows the warning and the two
  buttons before anything changes.
- **Bringing (new, 713; reworked in 728).** A character menu and role buttons replace the
  "Which character?" menu when the site sends `roles` on `viewer.characters` (§4, Chosen role);
  without them the bot shows today's menu. Like that menu they appear in the ephemeral reply to
  Accept or Tentative, whenever `characters` is sent (more than one choice), each on its own row:
  - **Character menu**, only when `characters` has two or more items. One select menu.
    Placeholder: "Bringing: <character>", from `viewer.character`; "Which character?" when it is
    `null`. One option per character, in `characters` order (main first, then alts by name),
    labelled "<character> · <Class>" ("Paper Trail · Mage"), plus " · Level <N>" when the item's
    `underRaidLevel` is true ("Wax Seal · Warrior · Level 54"). The value is the character id.
    Option description, when one applies: "Bringing now" on the brought character, and "Core for
    this raid" on the core character while `viewer.core.held` is true; both together are joined
    by " · ". The brought character is marked, not pre-selected: Discord sends nothing when a
    pre-selected option is picked again. At most 25 options, Discord's limit; the site never
    sends more than 8 characters, and should a list ever be longer the bot shows the first 25
    and logs a warning.
  - **Role buttons**, only when the brought character's item in `characters` has two or more
    `roles`: one button per role it can play, labelled Tank, Healer and DPS, always in that
    order. The role the sign-up counts in (`viewer.role`) is the blue (primary) button, the
    others grey. A lone Druid gets only the role buttons; a lone Mage gets neither (no
    `characters`); a member whose brought character is a Mage, with a Druid alt, gets only the
    character menu.
  - Each control's id carries the raid id, and each value or button id the character id (and
    the role), so a pick survives a restart. A character pick sends `PUT /raids/:id/character`
    `{ discordId, characterId }` with no `role`, so the site applies §7's switching rule (Chosen
    role, Switching character). A role button sends the brought character's id with `role`.
    Both go under the interaction id as `Idempotency-Key`.
  - A go-ahead refusal shows the warning with **Confirm** / **Keep my slot** as above; Confirm
    sends the same body again with `confirm: true` (a character pick still without `role`).
  - Success replies "You're bringing <character> as <a Role>." ("as a Tank", "as a Healer",
    "as DPS"), from the reply's `character` and `role`, with the placement sentence on its own
    line and any removed reserves under "These reserves were removed because they can't be taken on this character:" as one "• <item> (<reason>)" line each, without `removedReserves[].kind`; picking the current character or role
    again replies the same way. The bot then reads `GET /raids/:id?discordId=` and draws both
    controls again under the reply from the new `viewer`, so a member can switch character and
    then choose its role in the same message; if that read fails, the reply has no controls. A
    400 or 409 shows `error`.
- **Placement sentences (new, 609).** The site writes them, and the bot shows them as sent
  (`viewer.placement`). Role words are Tanks, Healers and DPS ("a Tank", "a Healer", "DPS").
  Examples, with sample names:
  - roster: "You're on the roster as a Healer."
  - roster, core: "You're on the roster in your core slot with Red Tape."
  - core, not answered: "Your core slot with Red Tape is held for you until roster lock-in.
    Accept to keep it."
  - core, Tentative: "You're Tentative and keep your core slot with Red Tape until an officer
    decides."
  - stand-by, a raider's Accept, role full: "Healers are full. You're on stand-by; we'll
    message you if a slot opens."
  - stand-by, Tentative: "You're Tentative, so you're on stand-by. Switch to Accept when you
    can make the whole raid."
  - stand-by, a social, or someone an officer moved off: "You're on stand-by; we'll message
    you if an officer gives you a slot."
    **Changed (868):** also a raider's Accept on a raid with stand-by off (§7), where nothing fills.
  - stand-by, no character: "You're on stand-by until you add a character on the site."
- **Answer anyway / Go back (new, 736).** When the 409 carries `overlap: true`, the bot labels the
  buttons **Answer anyway** (red, sends the request again with `confirm: true`) and **Go back**
  (grey, "Nothing changed."), in place of **Confirm** / **Keep my slot**. Without the flag the
  labels stay as above.
- **Warning texts (new, 609)**, sent by the site with the go-ahead refusal:
  - giving up a slot by Tentative: "Switching to Tentative gives up your Healer slot. It may
    go to someone on stand-by."
  - giving up a slot by Decline: "Declining gives up your Healer slot. It may go to someone on
    stand-by."
  - declining with a core hold: "Declining gives up your core slot with Red Tape. It may go to
    someone else, and it won't come back if you change your mind."
  - switching away from the core character: "Bringing Paper Trail gives up your core slot
    with Red Tape. Paper Trail signs up like anyone else, and the core slot won't come back if
    you change your mind."
  - switching into a full role: "Healers are full. Bringing Paper Trail gives up your Tank
    slot, and you'll go on stand-by for Healers."
  - **New (736).** Answering a raid that overlaps one the member is core in: "You're also core
    in Onyxia's Lair, Sat, Nov 30 · 8:00 PM guild time. It overlaps this raid, so you may not
    make both." For several: "You're also core in Onyxia's Lair, Sat, Nov 30 · 8:00 PM guild
    time, and Molten Core, Sat, Nov 30 · 9:00 PM guild time. They overlap this raid, so you may
    not make more than one." The raid name drops its date; the time is guild time
    (`GUILD_TIMEZONE`), labelled so.
  - **New (713).** Choosing a full role for the character already brought: "Tanks are full.
    Switching to Tank gives up your Healer slot, and you'll go on stand-by for Tanks." (for
    DPS: "DPS are full. Switching to DPS … stand-by for DPS.")
  - **New (713).** Another character in a chosen role that is full: "Tanks are full. Bringing
    Rubber Stamp as a Tank gives up your Healer slot, and you'll go on stand-by for Tanks." On
    its default role the sentence above ("Bringing Paper Trail gives up …") stays.
  - **New (713).** A core member choosing a full role for the core character: "Switching to
    Healer gives up your core slot with Rubber Stamp. Healers are full, so you'll go on stand-by
    for Healers, and the core slot won't come back if you change your mind." Switching away
    from the core character keeps its sentence above, whatever role is chosen.
- If the approved design for the site's screens
  (https://github.com/robpaolella/bureaucracy-forever/issues/613) words a sentence
  differently, the build that adopts it changes it here and in the bot's copy.
- `raid.close` and `raid.cancel` edit the message to a single compact line
  ("✅ Molten Core — Thu Nov 19 · 38 attended" or "❌ … · cancelled: <reason>"),
  remove all buttons, and archive the thread. The message is not deleted.

### Raid DMs (new, 609)

Each goes by DM to one member and, when Discord refuses it, to the raid's thread instead as
one message mentioning only them, with the same text (§5). `<raid title>` is the raid's
`name`, bold; `<post>` is the link to the raid message in `RAID_SIGNUPS_CHANNEL_ID`; `<web>`
is the raid page URL (`url`). `<role>` is "Tank", "Healer" or "DPS" from the payload; Markdown
in names is escaped. Plain, no exclamation marks.

- `raid.slot.given`: "You're in for <raid title> with <character> as <a role>. A slot opened
  and it's yours. If you can't make it any more, change your answer on the raid post: <post>,
  or on the web: <web>". With `byOfficer`, the second sentence reads "An officer or Raid Lead gave you a
  slot." `characterName` and `role` are `null` only when an officer or Raid Lead moved in a sign-up with no
  character (§7); the first sentence is then "You're in for <raid title>." and a sentence
  "Add a character on the site so officers or Raid Leads know what you're bringing." follows the officer or Raid Lead
  sentence.
  Example: "You're in for **Molten Core — Thu Nov 19** with Red Tape as a Healer. A slot opened
  and it's yours. If you can't make it any more, change your answer on the raid post:
  https://discord.com/channels/…, or on the web: https://www.bureauguild.com/members/calendar/…"
- `raid.standby.moved`: "An officer or Raid Lead moved you to stand-by for <raid title>. You're still
  signed up with <character>; we'll message you if an officer or Raid Lead gives you a slot. Raid post:
  <post> · Web: <web>" `characterName` and `role` may be `null` as for `raid.slot.given`; the
  second sentence then reads "You're still signed up; we'll message you if an officer or Raid Lead gives you
  a slot."
  Example: "An officer or Raid Lead moved you to stand-by for **Onyxia's Lair — Sat Nov 21**. You're still
  signed up with Paper Trail; we'll message you if an officer or Raid Lead gives you a slot. Raid post: … ·
  Web: …"
- `raid.core.released`: "You didn't answer for <raid title> by roster lock-in, so your core
  slot with <character> was released. You can still accept, but if <role>s are full you'll go
  on stand-by. Raid post: <post> · Web: <web>" (for DPS: "if DPS are full").
  Example: "You didn't answer for **Hyjal Summit — Tue Nov 24** by roster lock-in, so your core
  slot with Ink Well was released. You can still accept, but if Healers are full you'll go on
  stand-by. Raid post: … · Web: …"
- `raid.core.remind`: "You're core for <raid title> with <character>, and you haven't answered
  yet. Answer by <t:LOCKIN:F> or your slot may go to someone else. Answer on the raid post:
  <post>, or on the web: <web>" (`LOCKIN` from the payload's `lockInAt`). Thread line, pinging
  nobody: "Core sign-up reminder sent by DM to 5 members; 1 pinged here instead."
  Example: "You're core for **Molten Core — Thu Nov 19** with Red Tape, and you haven't answered
  yet. Answer by Wednesday, November 18, 2026 8:00 PM or your slot may go to someone else.
  Answer on the raid post: …, or on the web: …"
- `raid.signup.changed` (**new, 713**): "An officer or Raid Lead changed your sign-up for <raid title>:
  you're bringing <character> as <a role>. <place sentence> <reserves sentence> Raid post:
  <post> · Web: <web>". `<a role>` is "a Tank", "a Healer" or "DPS". The place sentence:
  "You're on the roster." for `place` `roster`; "That gave you a slot on the roster." when
  `slotGiven` (legacy compatibility only; current officer changes always send false);
  "You're on stand-by; we'll message you if you get a slot." for `standby`. The
  reserves sentence only when `removedReserves` isn't empty: "<character> can't take some of
  your loot reserves, so they were removed: <item>, <item>."
  `removedReserves[].kind` remains a slot identifier and is not shown. There is no DM when members change their own
  sign-up.
  Example: "An officer or Raid Lead changed your sign-up for **Hyjal Summit — Tue Nov 24**: you're bringing
  Ink Well as DPS. You're on the roster. Raid post: https://discord.com/channels/… · Web:
  https://www.bureauguild.com/members/calendar/…"
  Example, a character change that removed a reserve and kept a slot: "An officer or Raid Lead changed your
  sign-up for **Onyxia's Lair — Sat Nov 21**: you're bringing Red Tape as a Tank. You're on
  the roster. Red Tape can't take some of your loot reserves, so they were removed:
  <item>. Raid post: … · Web: …"
  When Discord refuses the DM, the raid's thread gets one message mentioning only the member,
  then the same text: "@Inky An officer or Raid Lead changed your sign-up for **Hyjal Summit — Tue Nov
  24**: you're bringing Ink Well as DPS. You're on the roster. Raid post: … · Web: …"

### Officers' raid threads (new, 609)

One thread per raid in `OFFICERS_CHANNEL_ID` (#officer-chat), opened by its first
`raid.officers.post` and named after the raid, exactly like the raid's #raid-signups thread
("Molten Core — Thu Nov 19"). The site stores its id from the ack, so "one thread per raid"
never depends on the name. It auto-archives after a week; a later post unarchives it. It gets a
closing line and is archived when the raid is cancelled or finishes.

- **Permissions.** The bot needs Create Public Threads and Send Messages in Threads in
  #officer-chat (Robert sets them before the site's package goes live). Without them it posts
  the message in the channel itself, prefixed with the raid's name in bold, and logs a warning,
  so nothing is lost.
- **Mentions.** `@Officer` is a ping of `ROLE_OFFICER_ID` (allowed mentions limited to that
  role; unset: no ping and a logged warning), sent only when `mentionOfficers` is true. The site
  sets it: on a lock-in summary that lists something only an officer or Raid Lead can settle (a free slot
  with only Tentatives or socials waiting, a core member still Tentative, a role over its
  number); on every `slot_free` post; and on a `core_slot` post only when the slot is left open
  after lock-in. Members are named by character, never mentioned; an entry with no character
  (`character: null`) is named by its `name`, the member's server display name.
- Every post ends with "Raid page: <web>", where officers act (decision 22). Lists longer than
  10 names end "…and N more", keeping a post under 2,000 characters. Names are
  Markdown-escaped.

Payloads and wording, by `kind` (all carry `raidId`, `kind` and `mentionOfficers`; `role` is
`tank`, `healer` or `dps`):

- `core_slot`: `{ character, role, reason, outcome, filledBy: { character, name, byOfficer } |
  null }`. `reason` is one of `declined`, `switched`, `withdrew`, `removed`, `moved_off`,
  `deleted`, `left_guild`, and **new (713)** `role_changed`, which adds `toRole` (`tank`,
  `healer` or `dps`, the role they chose instead; absent for every other reason); `outcome` one of `filled` (with `filledBy`), `open`, `kept` and
  `over` (`filledBy` `null` for the last three).
  "Core slot given up: <character> (<Role>) <reason words>. <outcome words> Raid page: <web>".
  Reason words: "declined", "switched to another character", "withdrew their answer after
  lock-in", "was taken off the core list", "was moved to stand-by by an officer", "was
  deleted", "left the guild", and for `role_changed` "chose to play <ToRole> instead" (new,
  713). Outcome words:
  - `filled`: "<filledBy> got the slot from stand-by." (with `byOfficer`, "An officer or Raid Lead gave the
    slot to <filledBy>.");
  - `open`: "Nobody on stand-by could take it, so the slot is open.";
  - `kept`: "They keep their place on the roster as an ordinary slot." (an accepted member
    taken off the list, so no slot opened);
  - `over`: "<Role>s were over their number, so no slot opened." (for DPS: "DPS were").
  Example: "Core slot given up: Red Tape (Healer) declined. Ink Well got the slot from stand-by.
  Raid page: https://www.bureauguild.com/members/calendar/…"
  Example (`kept`): "Core slot given up: Paper Trail (Tank) was taken off the core list. They
  keep their place on the roster as an ordinary slot. Raid page: …"
- `lockin`: `{ roles: [{ role, taken, needed }], released: [{ character, role }],
  coreTentative: [{ character, role }], waiting: [{ character, role, tentative, social }] }`
  (`waiting` lists only roles with a free slot). Lines:
  1. "[@Officer] Roster locked in for <raid title> (starts <t:START:F>)."
  2. One line of roles: "Tanks 3/3 · Healers 11/12 (1 free) · DPS 26/25 (over by 1)".
  3. When any: "Core slots released (no answer): Red Tape (Healer), …"
  4. When any: "Core members still Tentative: Paper Trail (Tank), …"
  5. When any: "Waiting for an officer: Ink Well (Healer, Tentative), Rubber Stamp (Healer,
     social), …"
  6. "Raid page: <web>"
  Example: "@Officer Roster locked in for **Molten Core — Thu Nov 19** (starts Thursday, November
  19, 2026 8:00 PM). / Tanks 3/3 · Healers 11/12 (1 free) · DPS 25/25 / Core slots released (no
  answer): Red Tape (Healer) / Waiting for an officer: Ink Well (Healer, Tentative) / Raid page:
  …" (one line per "/").
- `slot_free`: `{ role, waiting: [{ character, tentative, social }] }`. "@Officer A <Role> slot
  is free and only Tentatives or socials are waiting: <list>. Raid page: <web>"
  Example: "@Officer A Healer slot is free and only Tentatives or socials are waiting: Ink Well
  (Tentative), Rubber Stamp (social). Raid page: …"
- `closed`: `{ outcome: "cancelled" | "finished" }`. "<raid title> was cancelled. This thread
  is now archived." or "<raid title> has finished. This thread is now archived." Then the bot
  archives the thread.
  Example: "**Molten Core — Thu Nov 19** has finished. This thread is now archived."

### Interviews (§12)
- Forum tag `Interview` joins `TAG_NAMES` (it already exists in Discord). `tags_for` adds it
  while the application's latest attempt is `BOOKED` or `DONE` and the application is
  `PENDING`, so `application.update` keeps it. The site enqueues `application.update` in the
  same transaction whenever that condition can flip: an interview becoming `BOOKED`, a `BOOKED`
  one being cancelled, and a new attempt starting after a `DONE` one. Ending by `CLOSED` rides
  on the decision's own retag. Interview jobs never unarchive or unlock a
  decided thread: in an archived thread they skip thread posts and edits.
- **Times message** (`interview.times`): an embed with one field per day (in `GUILD_TZ`) of
  time blocks as `<t:unix:t>` ranges so each officer sees their own zone, kept inside Discord's
  field and embed limits with an overflow line ("and N more times, see the web"). Controls:
  **Book a time**, **Propose another time**.
- **Book a time:** a day menu, then a time menu of that day's bookable starts (split by Pacific
  clock into up to three menus when there are more than 25: before 3:00 PM, 3:00 PM to 8:45 PM,
  from 9:00 PM; at most 24 each), then a private confirm showing the time in
  the clicking officer's zone. A day's choices are its **bookable starts**: each applicant slot and
  each slot + 15 minutes. The confirm sends `POST /interviews/:id/book` with the
  `timesRevision` read when the menu opened.
- **Propose another time:** a day menu over the next 7 days, then the day's quarter-hours
  split by Pacific clock into up to three time menus (before 3:00 PM, 3:00 PM to 8:45 PM, from
  9:00 PM; at most 24 each), then a confirm. Menu labels are in
  Pacific: "Thu Oct 16 · 7:30 PM PT".
- **Same-time warning.** On the private confirm of **Book a time**, **Propose another time** and
  `/reschedule`, when another `BOOKED` interview in `GET /interviews/upcoming` (not this one) has
  the chosen start, the confirm adds one line per such interview: "Heads up: **<name>**'s interview
  is already booked for this time, by <officer name>." (", by <officer name>" left out when
  `bookedBy` is null). At most 5 such lines, then "…and N more". Names are Markdown-escaped. The
  confirm works as before, so the officer can go ahead or pick another time. When
  `GET /interviews/upcoming` can't be read, the confirm adds "I couldn't check whether another
  interview is booked at this time." and still works.
- **Officers' notice** (`interview.clash`): one message in `OFFICERS_CHANNEL_ID`: "Heads up: <N>
  interviews are booked for <t:F>:" then one line per interview at that start, in start-list
  order, "• **<name>**, booked by <@officer> · [Open application](<link>)" with the link as in
  the digest line (", booked by <@officer>" left out when `bookedBy` is null). Names are
  Markdown-escaped; at most 10 lines, then "…and N more", so the message stays under Discord's
  2,000 characters. It pings only those booking officers, each once; no role ping. Fewer than
  two left, or the payload's interview not among them: ack `skipped`, post nothing. Because
  `GET /interviews/upcoming` lists only starts still ahead, a notice handled after that start
  has passed posts nothing; that is accepted.
- The reminder and joined notice ping `bookedBy`, the officer who booked or proposed, not the
  Officer role. **Move to Raider Interviews** (on the joined notice) is answered by the bot
  alone: the clicker must be an officer or Raid Lead under §4's shared actor rule (`GET /members/:discordId`), the applicant must still be in
  voice, then the bot moves them to `INTERVIEW_VOICE_CHANNEL_ID`.
- Buttons and menus in DMs and threads carry the interview id (custom ids `interview:<id>:…`)
  and survive restarts. A click on a stale control gets the 409 `error` ephemerally and the
  bot removes the controls from that message.
- **`/reschedule`** (officers or Raid Leads, in an applicant's #applications thread, private replies):
  - Elsewhere: "Run this in an applicant's thread." Not an officer or Raid Lead: "Only officers or Raid Leads can reschedule
    interviews." Application not found: the same reply as `/interview`.
  - The application's latest interview is not `BOOKED`: "Only a booked interview can be moved."
    followed by the status line `/interview` shows. No interview at all: "<name> has no
    interview. Run /interview to set one up."
  - No bookable start is left (at least 15 minutes away, not the current start): "None of
    <name>'s times are still ahead. Cancel the interview and run /interview to ask for new
    times."
  - Otherwise: a day menu, time menus as for **Book a time**, then a confirm, "Move <name>'s
    interview to <t:F>? It's booked for <t:F> now.", with the same-time warning above.
    Confirming sends `POST /interviews/:id/reschedule` with the `bookedAt` read when
    `/reschedule` ran. Refusals show the site's `error` as Book's confirm does. Success: "Moved
    to <t:F>."
  - Thread line (`interview.moved`): "Moved by <@officer>: <name>'s interview is now <t:F> (was
    <t:F>). They've been asked to join Public Lounge then."
    - When `previousBookedBy` is a different officer, the brackets read "(was <t:F>, booked by
      <@previous>)" and that officer is pinged. No one else is.
    - A refused DM adds " I couldn't DM them, their DMs are closed."
    - The line carries **Cancel interview**.
  - Accepted limit: if a second move commits in the seconds between the bot posting a thread
    line and its ack, that ack is stale and is not stored. The line keeps a working **Cancel
    interview** button showing an older time; it still cancels this same interview, and the
    newest line sits below it. No reconciliation is built for this.
  - The bot's in-process reminder record is keyed by interview, start and `bookedAt`, so a
    booking moved back to a start already reminded still gets its reminder.
- **`/interviews`** (officers or Raid Leads, any channel; others get "Only officers or Raid Leads can see interviews."): a
  private reply, no mentions, from `GET /interviews/upcoming`. One embed titled "Upcoming interviews":
  the interviews grouped by Pacific day, each day a bold heading line ("Mon Nov 2") above its lines,
  each line exactly the `interview.digest` line (§5). Past the embed description limit the last line
  says "…and N more", counting interviews, not headings. None booked: "No interviews are booked." The
  site unreachable or answering an error: "Couldn't load interviews right now. Try again in a minute."

### Relay (§13)
Rendering rules for the officer–applicant relay (webhook, copies, files, `/message`, catch-up)
are in §13 Rendering, so the contract reads in one place.

### `#apply` message
- Replace the two component buttons with **link buttons**: `Apply as a Raider` →
  `SITE_PUBLIC_URL/apply?path=raider`, `Apply as Social` → `SITE_PUBLIC_URL/apply?path=social`.
  Remove the modal flow. Keep the message text; add "You'll sign in with Discord on the site,
  so join the server first."

---

## 9. Site UI changes

1. **`/apply`** — public route, form only. Requires Discord sign-in. On load, check guild
   membership via the existing bot-token lookup; not a member → card with the invite instead
   of the form. `?path=raider|social` preselects the path control. One pending application per
   Discord ID (existing rule). Success → existing `/recruitment/submitted`. The form on
   `/recruitment#apply` becomes two buttons that link to `/apply?path=…`.
2. **Officer application view** — notes become a conversation: compact rows, avatar, name,
   source badge (Discord / Web), time; composer at the bottom; "synced with #applications" in
   the card header; link to the thread. Accept/Decline confirmation modal lists what will
   happen (status, tag, thread closed, DM, role change, roster entry).
   - **Decline** offers the same three choices as Discord: the standard message shown (from
     `declineMessage`), a text box with a counter (1–2,000 characters, as code points), or no
     message. A failed decision keeps a custom draft instead of closing the window.
   - **Accept** on a raider-path application asks "Would you like to accept this member as a
     Raider and begin their trial?" with **Confirm** (`acceptAs: "raider"`) and **Accept as
     Social** (`acceptAs: "social"`). On a social-path application Accept is direct. The
     window lists the message that will go out, by character name.
   - **Move to social** stays. It sets the switch and queues `application.update` (§4).
   - Under the decision line the page shows which message went out (standard, custom or none),
     its text and its delivery state: Sent, "Message not delivered" (DMs closed, or not in the
     server), "Delivery not confirmed", or Queued while the bot hasn't reported. Nothing stored
     (a decision from before this change) shows no message line. After a reopen the line is gone
     until the next decision.
3. **Templates & series (officers or Raid Leads)** — `/officers/raids`: template table (editable), series
   list, "New series" form (template, weekday, time in guild zone, length, notes). Editing a
   series asks "This raid only" (detaches the instance) or "This and future raids".
   **New (609):** Schedule a raid, Edit raid and the series form gain an optional **Core
   members** list of characters, picked by name, at most one per member, and the roster
   lock-in hours (24 by default). The form warns when a member is core in another raid at an
   overlapping time, when a role's core characters outnumber its slots, and as §7's core-list
   edits say. Changing the core list on a raid from a series offers **This raid only** or
   **This and future raids**: the latter also changes the series' own list (so raids it makes
   later use it) and replaces the list on later raids, including ones changed on their own;
   earlier raids keep theirs. Changing only the core list never detaches a raid from its
   series. Lock-in hours follow the series as its other fields do.
   **New (868):** Schedule a raid and Edit raid gain an **Allow stand-by** switch, on by default
   (§7, Stand-by off); while it is off, a line under it says who can still answer and that
   nobody moves in from stand-by. The series form doesn't have it.
4. **Calendar** — month grid + list toggle (list is the mobile default). Chips show
   `short · time`, a sand edge when the viewer has answered. Upcoming list beside the grid,
   sorted with "needs your answer" first. **Changed (609):** each list line shows the viewer's place (on the roster, on stand-by, a held
   core slot, or "No slots left" when they haven't answered and every slot is taken) as a status
   pill beside the raid name (**changed (868):** on a raid with stand-by off, "Core list only" for
   someone with no core entry and no Accept or Tentative there, in place of "No slots left"), in place of the bench, and the role counts are roster Accepts only (a
   Tentative and a held core slot that hasn't answered add nothing), the same numbers as the raid page. A member's answer
   refreshes the list. The approved design
   (https://github.com/robpaolella/bureaucracy-forever/issues/613) decides the details.
5. **Raid detail** — viewer's own response control first; composition bars; roster grouped
   by role (Tanks, Healers, DPS, plus "No main set") listing only members who accepted or are
   tentative, with Answer and Via columns; below them one collapsible list, closed by
   default, **Absent** (with reasons); Bench card with "Move to
   roster"; "Answer for them" per member and "Move to roster" (officers or Raid Leads, behind a **Manage sign-ups** switch that is off whenever the page opens; **changed (731):** core members who haven't answered show in the roster as "Not answered" and "Answer for them" works on them; with the switch on, the roster heading also has **Add someone**, a window where an officer or Raid Lead picks a Raider, Trial or Officer who is on none of the raid's lists (no answer and no core slot) and sets their answer — Accept, Tentative or Absent — through `PUT /api/raids/:id/signup` with `forUserId`, under the same rules as "Answer for them"; with nobody left to add it says so, and it isn't shown on a past or cancelled raid); "Mark attendance" after the raid ends; Cancel with reason (officers or Raid Leads).
   **Changed (609):** the viewer's control shows their place: a status pill and the placement
   sentence (§8), and for a member who hasn't answered while every slot is taken, "Accept to join
   stand-by; we'll message you if a slot opens." (site only: Discord has no line before an answer).
   **Changed (868):** on a raid with stand-by off, someone with no core entry and no Accept or
   Tentative there sees the pill **Core list only** and "This raid is core list only. Ask an
   officer if you'd like to join." instead, whether or not slots are left, and never the stand-by invite, and the
   Stand-by card's line says nobody moves onto the roster unless an officer gives them a slot. A
   raider's Accept waiting on stand-by there gets the placement sentence "You're on stand-by; we'll
   message you if an officer gives you a slot." (§8), on the site and in the `viewer` block.
   The role groups show each role's slots, filled and open ("Healer 12 of 12 slots", "· 2 open"),
   with core characters tagged **Core** for everyone and core slots that haven't answered shown as
   "Not answered", and members who haven't answered and aren't core not listed at all (**changed (731):** there is no No response
   list); officers or Raid Leads also see a role holding more members than slots as "Healer 13 of 12 slots"
   with an **Over by N** pill and a warning line ("13 Healers hold 12 slots, so Healers are over by 1.
   Move someone to stand-by, or add a Healer slot in Edit raid."), and the same pill and a
   warning-coloured meter in the summary card when Accepts alone exceed the slots; members never see it. The summary card counts roster
   Accepts only, "N of 40 accepted", and says "T tentative · C core not answered" under it (each part left
   out at zero; the core part only before lock-in), with a meter per role counting Accepts too, "N on stand-by", a **Roster lock-in** block (only
   on a raid with core members, shown to everyone; after lock-in it says "Core slots nobody answered
   for have opened up.") and **Sign-ups close**, which replaces "Sign-ups lock". The roster heading reads "N of M accepted · T tentative · C core not answered" on the same rules. A **Stand-by** card
   replaces the Bench card, grouped by role: officers or Raid Leads see each role's line in order with "Place N",
   members see the names alphabetically and no order. Nudge moves from the No response list to the
   roster heading as **Nudge core members**: officers or Raid Leads only, on an open raid before lock-in, only
   while core members haven't answered; it reaches only them (enqueuing `raid.core.remind`). Before a
   change that gives up a slot (an answer, or a character change on the raid page), the page and the
   calendar list send it without `confirm`; on `409 { error, needsConfirm: true }` they open "Give up
   your slot?" ("Give up your core slot?" when the text names a core slot) with the server's text,
   showing "Answering Absent gives up…" where §8's text says "Declining gives up…" (the page maps the
   server's words; the routes and §8 are unchanged), and the raid line on the calendar list. **Keep my
   slot** (focused), Escape and the backdrop write nothing; **Confirm** sends the same change again
   with `confirm: true`. **New (736):** on `409 { error, needsConfirm: true, overlap: true }` the same
   window opens titled "Answer for an overlapping raid?" with the server's text (and the raid line on
   the calendar list), its buttons **Go back** (focused; Escape and the backdrop write nothing) and
   **Answer anyway** (sends the answer again with `confirm: true`). An answer needing no go-ahead saves at once, and Undo never asks (it sends
   `confirm: true`). With **Manage sign-ups** on, officers or Raid Leads get **Move to stand-by** on each slot row
   with an answer and **Move to roster** on each stand-by row (anyone, Tentatives and socials too, even
   past the role's number). **Move to stand-by** opens "Move <name> to stand-by?" listing that role's
   stand-by in line order, with **Leave the spot open** selected by default; the first raider Accept
   is tagged "Next in line" (no tag when only Tentatives or socials wait): **Move to stand-by** sends
   `PATCH /api/raids/:id/signups/:userId` with `{ standing: 'BENCH', replacementUserId }` for the
   chosen member, or no `replacementUserId` to leave the slot open. For a core
   member the window adds that their core slot with that character ends. **Cancel**, Escape and the
   backdrop write nothing. The approved design
   (https://github.com/robpaolella/bureaucracy-forever/issues/613) decides the details.
   **New (734):** with **Manage sign-ups** on, officers or Raid Leads also get **Remove** (a × at the row's end) on
   every row: roster, core "Not answered", stand-by and Absent. It opens "Remove <name> from this
   raid?" saying which list they come off, that their slot stays open, that a core member's core slot ends for this raid only, how many loot
   reserves are deleted (or that a shared pair's reserves stay while the member is signed up on the other night), and that they aren't told. **Remove** sends `DELETE
   /api/raids/:id/signups/:userId` (§7); a refusal shows inside the window. **Keep them**, Escape and
   the backdrop write nothing. Unlike Add someone and the moves, which end with the raid, Remove lasts
   until the raid is marked done, so the **Manage sign-ups** switch stays on offer after the raid ends,
   with only Remove left.
   **New (713; reworked in 728):** the viewer's **Bringing** choice lists one line per
   character, "Name · Class", plus " · Level N" for a character known to be under level 60,
   with a **Role** choice under it showing only the brought character's roles (Tank, Healer,
   DPS), and shows whenever there is more than one choice; after sign-ups close it reads as
   text, naming the role when it isn't the character's own. Picking another character follows
   §7's switching rule (Chosen role, Switching character). With **Manage sign-ups** on, officers
   and Raid Leads get a **Change** button (not a menu) on every other member's Accept or Tentative row, on the
   roster and on stand-by, until the raid starts (§7, Chosen role); it opens a window with the
   same character lines and Role choice, where picking a character preselects its own role.
   Their own row follows the member's rules. A row whose role isn't its character's own names
   the role it plays in place of the spec. A member's change that gives up a slot opens the
   "Give up your slot?" window above with §8's 713 warning texts. Role groups, stand-by lines,
   meters and counts use the role each sign-up counts in. The approved design
   (https://github.com/robpaolella/bureaucracy-forever/issues/714, `design/714-signup-role/`,
   revision 1) decides the look and the page's wording.
6. **Roster editor** — lists everyone in the guild on Discord; a rank change (on a main, or the
   rank select on a member without one) enqueues `member.roles.sync` for the Raider, Raid Lead,
   Trial and Social roles; Raid Lead is offered only while `DISCORD_ROLE_RAID_LEAD` is set. Officer rank is read-only, it comes from the Discord Officer role. Officers and Raid Leads edit
   characters here; a Raid Lead's rank change is limited to Trial → Raider (anything else is refused:
   "Raid Leads may only promote a Trial to Raider."). Class changes made here
   (an officer or Raid Lead editing a member's characters) enqueue `member.classes.sync` (§5).
7. **Set my main (Discord)** — the panel's "Set my main" button asks class, then spec (from
   `/classes`), then the raid role only when the spec fills two (Feral: tank or melee), then a
   modal for the first and second name (WoW Forever names are two parts, 12 letters each), and
   writes the main to the web roster through `PUT /members/:discordId/main`. The Discord class
   roles are still granted as before; the web form takes the two names too. The site then also
   queues `member.classes.sync` (§5) for the main's new class, which also gives the main's group
   role (Tank, Healer or DPS), so this flow is not the only way
   the main's roles change: Discord follows the website whenever characters change there.
   A member who already has a main gets a **Keep <Class>** button beside the class menu, so the
   same character can change spec, raid role or name. When the web main is that class, the spec
   and raid role it has are marked "your current pick" (marked, not pre-selected: Discord sends
   nothing when a pre-selected option is picked again) and the name modal opens filled in, from
   `GET /members/:discordId`. That look-up is best effort; without it the flow runs unmarked.
8. **/recruitment (Discord)** — officers and Raid Leads run it in the recruitment channel
   (`RECRUITMENT_NEEDS_CHANNEL_ID`): class, then spec (each spec shows its current status), then
   High / Medium / Closed. The bot writes it through `PUT /needs`.

---

## 10. Environment

Site (Vercel): `BOT_SHARED_SECRET`, `GUILD_TZ=America/Los_Angeles`, `DISCORD_ROLE_RAIDER`,
`DISCORD_ROLE_RAID_LEAD`, `DISCORD_ROLE_TRIAL`, `DISCORD_ROLE_SOCIAL`, `DISCORD_ROLE_GUEST` (beside the existing
`DISCORD_ROLE_OFFICER` and `DISCORD_ROLE_MEMBER`). Remove `BOT_WEBHOOK_URL`.

Bot (server env file): `DISCORD_TOKEN`, `GUILD_ID` (required by the sync now), `SITE_API_URL=https://www.bureauguild.com`,
`SITE_PUBLIC_URL=https://www.bureauguild.com`, `BOT_SHARED_SECRET`, `APPLICATIONS_FORUM_ID`,
`RAID_SIGNUPS_CHANNEL_ID`, `OFFICERS_CHANNEL_ID`, `ROLE_GUILD_MEMBER_ID`, `ROLE_GUEST_ID`,
`ROLE_RAIDER_ID`, `ROLE_RAID_LEAD_ID`, `ROLE_TRIAL_ID`, `ROLE_SOCIAL_ID`, `ROLE_OFFICER_ID` (read only, for the snapshot),
`RECRUITMENT_NEEDS_CHANNEL_ID` (where `/recruitment` runs; blank allows any channel),
`PUBLIC_LOUNGE_CHANNEL_ID` (production 1549095645153988698), `INTERVIEW_VOICE_CHANNEL_ID` (Raider
Interviews, production 1560469424115290162), `POLL_SECONDS=5`, `TICK_SECONDS=60`,
`SNAPSHOT_SECONDS=300`. The bot needs Move Members, Connect and View Channel on Raider
Interviews. Interview hours (9:00 to 22:30) and the other interview constants (§12) sit beside
`GUILD_TIMEZONE` in the site code, not in env.

---

## 11. Done means

- An application submitted on the web appears as a forum post within 10 s. A note typed in
  the thread shows on the web within 10 s, and a note typed on the web appears in the thread
  within 10 s, attributed correctly. Accept on either side produces identical results on both,
  including the role change and the DM (when one is chosen). Reopen works from both.
- Creating a Thursday series produces four raids with the correct `startsAt` across the
  November DST change (8 PM stays 8 PM Pacific). The post appears 14 days out. Clicking Accept
  in Discord updates the web within 10 s and the embed counts within 10 s. Responding on the
  web updates the embed. Lock at T−2h, close after the night. From 609: no reminders at
  72 h and 24 h; core members' reminders 48 h and 24 h before lock-in, and lock-in at T−24h by
  default.
- The bot restarted mid-way loses nothing: jobs resume, buttons still work.
- Both repos' Checks (listed in each `AGENTS.md`) pass; every PR reviewed.

---

## 12. Interviews

An officer schedules a short interview with a pending applicant. The site owns every rule
here; the bot renders and relays. A web action by an officer or applicant runs the same
transition and enqueues the same job as the bot route that matches it (the bot's
`byDiscordId` becomes the signed-in user).

### Flow
1. An officer runs `/interview` in the applicant's #applications thread (the bot resolves the
   application as it does for notes) → `POST /applications/:id/interview`. The bot posts "I'll
   reach out to set up an interview time with <character name>." and DMs the applicant the
   **Share my availability** link button to `<site>/apply/interview`.
2. There, signed in with Discord (the page finds the signed-in user's active interview; no id
   in the URL), the applicant paints half-hour start times and submits them with their browser
   time zone. `AWAITING_TIMES` → `TIMES_RECEIVED`, `timesRevision` +1, `interview.times`.
3. The thread gets the times message pinging the Officer role. An officer **books a time** or
   **proposes another time** (one proposal only). Officers can book 15 minutes into any picked
   half-hour (picked 9:00 and 9:30, shown as 9:00-10:00, so 9:00, 9:15, 9:30 or 9:45 can be
   booked) and can propose any quarter-hour; applicants still pick half-hours only. The applicant accepts or declines in the DM
   or on the page.
4. A booking DMs the applicant to join the Public Lounge voice channel at that time, posts the
   confirmation in the thread, sends both a reminder 5 minutes before, and posts a thread
   notice with **Move to Raider Interviews** when the applicant joins Public Lounge.

### Lifecycle
`Interview.status`. Active: `AWAITING_TIMES`, `TIMES_RECEIVED`, `PROPOSED`, `BOOKED`. Ended:
`DONE`, `CANCELLED`, `NO_TIME` (with `endReason` `DECLINED`, `EXPIRED` or `PROPOSAL_LAPSED`),
`CLOSED`. Only `PENDING` applications can start one (raider and social paths alike).

| From | To | When |
|---|---|---|
| `AWAITING_TIMES` | `TIMES_RECEIVED` | applicant submits at least one time |
| `TIMES_RECEIVED` | `TIMES_RECEIVED` | applicant changes times; each real change bumps `timesRevision` (an identical set changes nothing) |
| `TIMES_RECEIVED` | `BOOKED` | officer books one of the current bookable starts (`bookedBy` = that officer) |
| `TIMES_RECEIVED` | `PROPOSED` | officer proposes a time |
| `PROPOSED` | `BOOKED` | applicant accepts (`bookedBy` = the proposer) |
| `BOOKED` | `BOOKED` | an officer reschedules (`bookedBy` = that officer): sets `bookedStart` and a new `bookedAt`, clears `remindedAt` and `joinedNotifiedAt`; slots, `timesRevision` and every message id stay |
| `PROPOSED` | `NO_TIME`/`DECLINED` | applicant declines |
| `PROPOSED` | `NO_TIME`/`PROPOSAL_LAPSED` | tick step 12, the proposed start arrives unanswered |
| `AWAITING_TIMES`, `TIMES_RECEIVED` | `NO_TIME`/`EXPIRED` | tick step 10, `requestedAt + 7 d` |
| `BOOKED` | `DONE` | tick step 13, `bookedStart + 60 min`; no message |
| any active | `CANCELLED` | an officer cancels |
| any active | `CLOSED` | the application is decided, web or Discord, in the same transaction as the decision; reopening revives nothing |

**Booking token.** `bookedAt` identifies one booking: booking a time, accepting a proposal and
rescheduling set it, and nothing else changes it. It still means "booked at" for the digest (§6) and the
reminders' activity time. Jobs and updates that act on a booking carry or match it, so one that
read an earlier booking cannot act on a later one, even at the same start.
`bookedAt` strictly advances on every change of booking: a reschedule sets it, inside its
transaction, to the later of now and the matched token + 1 ms. Two changes never share a value,
even within one millisecond or when `now` was read before the transaction waited, so A → B → A
always gives a new token.

**After a reschedule** everything follows the new booking: the 5-minute reminder fires for the
new start (a queued reminder for the old one skips on its `bookedStart` and `bookedAt` check),
the joined notice can fire again in the new window, step 13 marks it `DONE` at the new start +
60 minutes, `GET /interviews/upcoming` and the reminders' activity time use the new values, and
the morning digest treats it as a booking made at `bookedAt`, so one moved after that day's
digest went out is not sent again. A reschedule enqueues no `application.update`: the interview
stays `BOOKED`, so its tag doesn't change.

**Cancel** cancels whatever the current booking is, even one just moved. A reschedule and a
cancel racing can both answer success; the cancel is final, and its DM names the time in force
when it ran.

Interview timestamps feed the reminders' activity time and quiet state (§6 step 14). Ending sets `endedAt`, `endedById` (null for the system) and clears `activeKey`, and enqueues
`interview.ended` except for `DONE`. Applicant times can only change in `AWAITING_TIMES` or
`TIMES_RECEIVED`; in every other state the page is read-only and says where things stand.

**One active attempt.** `activeKey` is set to the application id while active and is
unique, so the database refuses a second active attempt. `attempt` counts from 1.
`POST /applications/:id/interview` answers:
- 201 `{ interview }`: created (`AWAITING_TIMES`, window set, `interview.request` enqueued).
- 409 `{ reason: "not_pending", error }`.
- 409 `{ reason: "already_active", error, interview }`: the bot shows that status from
  `interview` with a **Cancel interview** button (`/interviews/:id/cancel`).
- 409 `{ reason: "second_not_confirmed", error, earlierDate }` when there is no active attempt
  but an earlier `DONE` one (`earlierDate` = its `bookedStart`, ISO). The bot asks "<name>
  already had an interview on <date>. Schedule a second one?"; on yes it sends the same body
  with `confirmSecond: true` under a **new** `Idempotency-Key` (the same key would replay the
  409). Earlier `CANCELLED`, `NO_TIME` and `CLOSED` attempts never need confirming.

### Time rules
- **Slots** are half-hour start times from 9:00 AM to 10:30 PM wall clock in `GUILD_TZ`, every
  day: 28 a day. A painted half-hour means "I can start an interview then". One shared slot
  rule on the site generates, validates and renders them; it is tested across both DST changes
  (the hours never touch the 2 AM change, so every day has 28 slots).
- **Bookable starts.** Applicants only pick slots, but an officer can book any slot or any slot
  + 15 minutes: picked 9:00 and 9:30 (shown as 9:00-10:00), 9:00, 9:15, 9:30 and 9:45 are bookable;
  9:30 alone gives 9:30 and 9:45; a 10:30 PM slot allows 10:45 PM. One shared function gives them.
- **Applicant picks** lie within `[windowStart, windowEnd]` = `[requestedAt + 2 h, requestedAt
  + 7 d]` rounded inward to the half hour. **Proposals** are quarter-hour starts, 9:00 AM to 10:45 PM, within `[now + 2 h, now + 7
  d]`. **Booking a time or accepting a proposal** needs the start to be at least 15 minutes
  away.
- A submitted set with a pick outside the window or off the half hour is refused 400
  `out_of_range`, like a proposal; an empty set is 400 `invalid`.
- **Minimum.** Sending or changing times needs at least 5 one-hour blocks on at least 2
  different guild days. A **block** is a guild-clock hour holding at least one picked half-hour
  start (the two starts of one hour count once; a window-edge block with one start still
  counts). A **guild day** is a date in `GUILD_TZ`, so an evening that crosses the viewer's
  midnight is one day. A set below it is refused 400 `{ reason: "too_few_times", error }`
  before anything is stored or enqueued; `error` says what is missing. Changing already-sent
  times is held to the same rule. One shared function counts it (`lib/interview-minimum.ts`).
- Slots are stored as absolute instants with the applicant's zone kept in `timeZone` for
  display only. These are dated one-off times, so absolute instants are correct here, unlike
  the weekly member availability (REVIEW.md), which is kept in member-local time.
- A proposal in its last 15 minutes: accepting is refused with `reason: "too_soon"`, declining
  still works, and the interview stays `PROPOSED` until step 12 lapses it at the proposed
  start. The DM, the page and the bot all show the refusal's `error`; they do not remove the
  Accept control early. The same `too_soon` refuses booking a slot less than 15 minutes away.

### Bot API rules
All routes are in §4. For start, book, reschedule, propose and cancel, `byDiscordId`
must be an officer or Raid Lead under §4's shared actor rule, else
403 `{ reason: "forbidden", error }`; unknown interview or application 404 `{ error }`. Every
write takes `Idempotency-Key`, except voice-join (idempotent by `joinedNotifiedAt`, like
`/members/sync`). Refusals are `{ reason, error }`, with `reason` a stable code and `error` the
message to show. Every change of state is one conditional update on `status` (and `timesRevision`
where it applies), so competing clicks get one winner and 409 `wrong_status` for the rest;
its `error` names the current state ("Already booked for <time> by <officer>.").
- **Book** `{ startsAt, timesRevision, byDiscordId }`, only from `TIMES_RECEIVED`: 409
  `times_changed` ("<name> changed their times. Pick again.") when `timesRevision` differs, 409
  `not_a_slot` when `startsAt` is not one of the current slots' bookable starts, 409 `too_soon`. Two officers
  booking at once: one 200, the other 409 `wrong_status`. An applicant edit and a booking race
  the same way: the booking wins only if `timesRevision` still matches, and an edit arriving
  after the booking gets 409 on the page. Booking, and accepting a proposal, take a
  transaction-scoped Postgres advisory lock on the start (its epoch minutes) before the update, then
  enqueue `interview.clash` (§5) in the same transaction when another `BOOKED` interview has that
  start, so two bookings of one start at the same moment give at least one notice. The clash never
  refuses a booking and changes none of its replies or jobs.
- **Reschedule** `{ startsAt, bookedAt, byDiscordId }`, only from `BOOKED`, at any time until
  step 13 marks it `DONE` (so a no-show can still be moved after its start); otherwise 409
  `wrong_status` with the state's `error`. Then, in this order:
  1. 409 `moved` when `bookedAt` is not the current token: "<name>'s interview was moved by
     <officer>. Run /reschedule again." The same applies when another move wins the race for the
     conditional update, A → B → A included. A `bookedAt` that is not an ISO time can't be
     compared and is 400 `invalid` here.
  2. 400 `invalid` when `startsAt` is not an ISO time.
  3. 409 `same_time` when `startsAt` equals `bookedStart`: "That's already the interview time."
  4. 409 `not_a_slot` when `startsAt` is not one of the current slots' bookable starts, with
     Book's `error`.
  5. 409 `too_soon` when `startsAt` is under 15 minutes away, as for Book.

  In one transaction it takes the advisory lock on `startsAt` (as Book), then the conditional
  update on `{ id, status: BOOKED, bookedAt: <token> }`, then enqueues `interview.moved` and,
  by Book's rule, `interview.clash`. The reply is 200 with the read shape. A move that loses to
  a cancel or step 13 gets 409 `wrong_status`.
- **Propose** `{ startsAt, byDiscordId }`, only from `TIMES_RECEIVED`: 400 `out_of_range` when
  not a quarter-hour start (9:00 AM to 10:45 PM) in `[now + 2 h, now + 7 d]`; the `error` is
  "Propose a start time on the quarter hour, from 2 hours to 7 days ahead.". Sets `proposedStart`, `proposedBy`, `proposedAt`.
- **Answer** `{ discordId, answer }`, only from `PROPOSED`; `discordId` must be the
  applicant's, else 403 `forbidden`. `accept` → `BOOKED` (or 409 `too_soon`), `decline` →
  `NO_TIME`/`DECLINED`.
- **Cancel** `{ byDiscordId }` from any active status, else 409 `not_active`.
- **Voice join** `{ discordId, channelId }`, sent by the bot when a member joins Public Lounge
  (the bot filters by `PUBLIC_LOUNGE_CHANNEL_ID`; the site does not check `channelId`). When that
  member has a `BOOKED` interview with `bookedStart` from 15 minutes ahead to 30 minutes ago
  and `joinedNotifiedAt` null, the site sets it and enqueues `interview.joined`; the reply is
  `{ notified: true, interviewId }`, otherwise `{ notified: false }`. Rejoining notifies nothing.
  The update also matches the `bookedStart` and `bookedAt` the site read, so a join read before
  the booking changed marks and announces nothing.

### Outbox jobs
Payload always has `applicationId` and `interviewId` (except `interview.digest`, below; `interview.clash` has them but is exempt too). `entityKey` maps `interview.*` to
`application:<applicationId>`, so they run in order with that application's other jobs (today
an unknown type falls to `officers`). `claimJobs` may hand out a newer job before an older
one in backoff, so **every handler (except `interview.digest` and `interview.clash`) re-reads `GET /interviews/:id` and renders from it, never
from the payload alone, and checks its precondition**. When it fails, ack `{ ok: true, result:
{ skipped: "<reason>" } }` and show nothing. Each job sends at most one DM and one thread
message; a duplicate after a lost ack is accepted as rare (unlike `application.decide`, which
never repeats, §5). A DM
Discord refuses (error 50007) counts as not delivered: the thread message says so and the ack
carries `dmDelivered: false`. Any other error fails the job so it retries.

`interview.booked`, `interview.moved` and `interview.remind` carry `bookedAt`, and `interview.joined` carries
`bookedStart` and `bookedAt` (ISO), the booking token the site read. Every handler whose payload
has them compares them with the re-read interview as part of its precondition and skips on a
mismatch. A job queued before this change has neither and keeps the check without them.

| Job | Precondition | Does |
|---|---|---|
| `interview.request` | `AWAITING_TIMES` | DM the request (copy below) with the link button; then one thread message: the "I'll reach out" line, or if the DM was refused "I couldn't DM <name>, their DMs are closed. Send them this link another way: <page URL>" |
| `interview.times` | `TIMES_RECEIVED` | `timesMessageId` unset: post the times message pinging the Officer role and DM the thanks. Set: edit that message in place, marked "updated", mentions suppressed, no DM |
| `interview.booked` | `BOOKED`, `bookedStart` = `payload.startsAt`, and `bookedAt` = `payload.bookedAt` when the payload has it | DM the booking; thread confirmation with **Cancel interview**; strips controls from the times and proposal messages and the request DM |
| `interview.moved` | `BOOKED`, `bookedStart` = `payload.startsAt` and `bookedAt` = `payload.bookedAt` | strip the controls from the previous booked thread message (`bookedMessageId`) and mark it "*Interview moved.*"; DM the moved copy; post the thread line (§8, `/reschedule`) with **Cancel interview** |
| `interview.proposed` | `PROPOSED` and `proposedStart` = `payload.startsAt` | DM the proposal with **Accept** / **Decline**; thread line naming the time and the proposer; strips the times message controls and the request DM's button. A refused DM: the thread line also gives the page URL |
| `interview.ended` | status ended with the reason for `payload.outcome` (`declined`: `NO_TIME`/`DECLINED`; `expired`: `NO_TIME`/`EXPIRED`; `lapsed`: `NO_TIME`/`PROPOSAL_LAPSED`; `cancelled`: `CANCELLED`; `closed`: `CLOSED`) | DM the outcome copy and post a thread notice; every earlier interview message loses its controls. `closed` sends no DM (the decision's own message, §4, goes as chosen, or none), posts nothing, and only strips controls |
| `interview.headsup` | `AWAITING_TIMES` and `headsUpAt` set | thread message: no times from <name> after 3 days, 4 days left |
| `interview.remind` | `BOOKED`, `bookedStart` = `payload.startsAt`, `bookedAt` = `payload.bookedAt` when the payload has it, now before the start | DM the reminder; thread message pinging `bookedBy` |
| `interview.joined` | `BOOKED`, `joinedNotifiedAt` set, and `bookedStart` = `payload.bookedStart` and `bookedAt` = `payload.bookedAt` when the payload has them | thread notice pinging `bookedBy`, "<name> has joined Public Lounge.", with **Move to Raider Interviews** |
| `interview.digest` | none beyond: `startsAt` still in the future when handled (see the exemption below) | one `#officers` message with the day's interviews (§5) |
| `interview.clash` | none beyond: at least two `BOOKED` interviews, the payload's one among them, still share `payload.startsAt` in `GET /interviews/upcoming` (see the exemption below) | one `#officers` message naming the interviews at that start and their booking officers (§8) |

**`interview.digest` and `interview.clash` are exempt from the rules above and below.** The clash
notice is not ordered with the application's jobs (entity `officers`) and re-reads
`GET /interviews/upcoming` instead of `GET /interviews/:id`. The digest is not an application job: its
payload has no `applicationId` or `interviewId` of its own (each entry in `interviews` carries them),
it does not re-read `GET /interviews/:id` (the bot renders from the payload, which the site built moments
before; dropping entries that have already started is the only precondition), and its entity key is
`officers`, like the other officer-channel jobs, not `application:<applicationId>`.

Controls are removed or updated on the earlier messages so no live button outlasts its state.
The ack results stored on the row are in §5.

### Applicant DM copy
A reply the applicant DMs to the bot is the relay (§13), not part of the interview flow.
Approved by Robert on 2026-10-15; times render in the applicant's zone (`<t:>`). Officer thread
lines are plain, neutral in pronouns and have no exclamation marks.
- Request: "Hi <name>. I'm following up on your application with Bureaucracy. The officers are reviewing it and would like to set up a quick 15–20 minute interview with you. Please share your availability over the next week and I'll schedule your interview." Button: **Share my availability**.
- Thanks: "Thanks, <name>. I've passed your times to the officers. Keep an eye on your messages here; I'll let you know when your interview is booked."
- Booked: "You're all set. Your interview is <time> (<relative>). At that time, please join the Public Lounge voice channel and an officer will bring you in."
- Moved (approved by Robert on 2026-11-03): "Your interview has moved to <time> (<relative>). At that time, please join the Public Lounge voice channel and an officer will bring you in."
- Reminder: "Your Bureaucracy interview starts in 5 minutes. Please join Public Lounge now."
- Proposal: "The officers couldn't make any of your times. Could you do <time> instead?" Buttons: **Accept**, **Decline**.
- Declined: "Thanks for letting us know. Since we couldn't find a time, an officer will reach out to you directly to arrange one." Expired and lapsed: "Since we couldn't find a time, an officer will reach out to you directly to arrange one."
- Cancelled: "Your interview on <time> has been cancelled. An officer will be in touch." (<time> is the booked or proposed start; with neither, "Your interview has been cancelled. An officer will be in touch.")

---

## 13. Officer–applicant relay

Officers and Raid Leads talk to a pending applicant through the bot, and the applicant answers by DMing the
bot. The site owns every rule below; the bot relays and renders. Decided with Robert on
robpaolella/bureaucracy-forever-discord-bot#98; not open for re-litigation. A relay message is an
`ApplicantMessage` (§3), a separate table from `OfficerNote`: notes stay for officers and Raid Leads only, and
nothing in the relay is ever a note. "Thrall" below stands for the applicant's character name
(§12).

### Rules
- **Who and when.** Officers or Raid Leads send; `byDiscordId` must pass §4's shared actor rule, else 403
  `{ reason: "forbidden", error }`. The relay works only while the application is `PENDING`,
  both ways. Sending to a decided application is 409 `{ reason: "not_pending", error }` with
  `error` "This application has been decided, so I can't pass messages on. DM them yourself if
  you need to." Reopening turns the relay back on. Unknown application: 404 `{ error }`.
- **Lengths.** An officer message is 1–1,500 characters after trimming (else 400
  `{ reason: "invalid", error }`). An applicant DM is up to 4,000 characters (Discord Nitro; more
  is 400 `invalid`). An applicant DM with no text but at least one attachment is valid; with
  neither it is 400 `invalid`. Officers send text only.
- **Which application.** A DM belongs to the sender's most recent application (by `createdAt`).
  Someone with no application, or whose message the rule below refuses, is `{ stored: false }`.
- **When an applicant DM is stored.** Only if, at the DM's Discord send time (`createdAt` in
  the request), the sender's application was `PENDING`: the DM is later than the application's
  `createdAt` and latest `reopenedAt`, and the application is `PENDING` now or the DM is earlier
  than `decidedAt`. Otherwise `{ stored: false }` and the bot does nothing: no reply, no
  reaction. A stored message belongs to that application for good, whatever happens to it
  later.
- **Edits and deletes** find the message by its DM message id (never by the sender's current
  application) and apply only while that message's application is `PENDING` and the message is
  not deleted. A delete keeps the text and sets `deletedAt`; an edit after a delete is ignored.
  Changed attachments in an edit are ignored; only `body` changes (`editedAt` is set). An edit
  that changes nothing, an unknown id, or any refusal is `{ changed: false }` (200, nothing
  enqueued).
- **Reminder activity** (§6 step 14): every officer message's `createdAt` joins the activity
  time, whatever its status or the application's status. Applicant messages never do.

### Routes
All under §4's conventions; each write takes `Idempotency-Key`.

- `POST /applications/:id/messages` `{ byDiscordId, body }` (key = the popup's interaction id)
  → 201 `{ message }` (the `GET /messages/:id` message shape) with status `QUEUED`, and
  enqueues `application.message.send`. Refusals: 403 `forbidden`, 409 `not_pending`, 400
  `invalid` (above).
- `POST /applicant-messages` `{ discordId, dmChannelId, dmMessageId, body, createdAt,
  attachments, mentions? }` (§4, Mentions; key = the DM message id; `attachments` is `[{ id, filename, size, spoiler }]`)
  → `{ stored: true, applicationId, messageId }` and enqueues `application.message.copy`, or
  `{ stored: false }`. A repeat of a stored `dmMessageId` (`dmMessageId` is unique) is a no-op
  success returning the same reply and enqueueing nothing.
- `PATCH /applicant-messages/:dmMessageId` `{ body, mentions? }` (key = `<dmMessageId>:edit:<the edit's
  Discord timestamp>`) and `DELETE /applicant-messages/:dmMessageId` (key =
  `<dmMessageId>:delete`) → `{ changed: true, applicationId, messageId }`, updating or marking
  deleted and enqueueing `application.message.copy`, or `{ changed: false }` when the rules say
  no.
- `GET /applicant-messages/open` → `{ open: [{ applicationId, applicantDiscordId, since,
  afterDmMessageId }] }`, one per `PENDING` application. `since` is the latest of `createdAt`
  and `reopenedAt` (ISO); `afterDmMessageId` is the latest stored applicant DM id, or `null`.
  For the bot's catch-up.
- `GET /messages/:id` → `{ id, direction, status, body, createdAt, editedAt, deletedAt,
  attachments, dmChannelId, dmMessageId, copyChannelId, copyMessageId, author, applicant,
  application, pageUrl, ping }`. `author` is `{ discordId, name }` for `TO_APPLICANT` and `null`
  otherwise; `applicant` is `{ discordId, characterName }`; `application` is `{ id, status,
  threadId }`; `pageUrl` is the application's web page. `ping` is what the copy may mention:
  - `null` when the message is `TO_APPLICANT`, when a copy already exists (`copyMessageId` set,
    so edits and deletes never re-ping), or when `relayPingAt` is less than 10 minutes old;
  - otherwise the Discord id of the officer who most recently messaged this applicant through
    the relay, if they still pass §4's officer-or-Raid-Lead rule, else `"role"` (the Officer role). With no officer
    message yet it is `"role"`.
  404 `{ error }` if unknown.

### Jobs
Entity `application:<id>` (`entityKey` maps `application.message.*` there), so they run in
order with that application's other jobs. As in §12, **every handler re-reads
`GET /messages/:id` and renders from it, never from the payload alone**. Each job does one
Discord effect, so a failed copy never resends the DM.

- `application.message.send` `{ applicationId, messageId }`. Only when the message is
  `QUEUED` and the application is `PENDING`; a `QUEUED` message on an application that is no
  longer `PENDING` acks `{ notSent: true }` → `NOT_SENT`; a message that is not `QUEUED` at all
  (a stale delivery) acks `{ skipped: "<status>" }` and changes nothing. The DM is
  "**<officer name> (Bureaucracy officer):**", the text, then "-# Reply here and I'll pass your
  answer to the officers.", mentions suppressed. Ack `{ dmChannelId, dmMessageId }` → `SENT`,
  stored with those ids; `{ dmDelivered: false }` when Discord refuses (error 50007, or the
  person is not a member) → `NOT_DELIVERED`, never retried. Any other error fails the job so it
  retries (§1.7). The site applies each ack only to a message still `QUEUED`, and enqueues
  `application.message.copy` after any of the three.
- `application.message.copy` `{ applicationId, messageId }`. Posts the copy (rendering below),
  or edits it in place when `copyMessageId` is set. Ack `{ channelId, messageId, pinged }`: the
  site stores the copy ids, and `pinged: true` sets `relayPingAt` to now. `{ skipped:
  "<reason>" }` stores nothing. A `TO_APPLICANT` message still `QUEUED` is skipped.
- A rare duplicate DM or copy after a lost ack is accepted, as in §12: the retry finds the
  message still `QUEUED` (or the copy ids unset) and does the effect again.

### Rendering
- **Webhook.** One bot-owned webhook on `#applications` (e.g. "Bureaucrat relay"), found by
  name and owner, created if missing, recreated once if Discord says it is gone. Posts go into
  the application's thread under the person's name and Discord avatar: the officer's site name
  (`author.name`), or the applicant's character name. Missing Manage Webhooks fails the job
  loudly (it retries, then the FAILED alert, §1.7); `/rolecheck` reports it.
- **Applicant copy.** The text, then "-# 📨 Thrall's DM to the officers", with the `ping`
  mention on that line. A text over about 1,800 characters is cut and ends "… the rest is on
  the web", linking `pageUrl`. Deleted: the text stays and the line becomes "-# 📨 Thrall's DM
  to the officers · deleted by Thrall". Edits replace the text in place. Every applicant copy
  carries a grey **Reply** button (persistent; its custom id is `sync:relay:reply:<applicationId>:<characterName>`,
  the name cut so the id stays within Discord's 100 characters). It opens the `/message` popup
  for that application, titled with the name from the id ("Message the applicant" when there
  is none), and its submit is `/message`'s. It stays on old copies and after a decision (the
  site then answers with the "has been decided" refusal). Edits and deletes keep it. Officer
  copies have no **Reply**.
- **Officer copy.** `SENT`: the text, then "-# 📨 Sent to Thrall by DM", no pings.
  `NOT_DELIVERED`: a bot line "I couldn't DM Thrall, their DMs are closed or they've left the
  server. Your message wasn't sent." `NOT_SENT`: "Not sent: Thrall's application was decided
  before this went out.", posted only if the thread is still open (decided threads are never
  unarchived, as §12); otherwise the copy job acks `{ skipped }`.
- **Files.** Copied with the applicant's message: re-fetch the DM for fresh links, re-upload up
  to the server's upload limit and Discord's 10 files per message, spoilers kept. A file over
  the limit: "Thrall sent a file too big to copy here: logs.zip (40 MB). Ask them to send it
  another way." A file gone before copying is named as no longer available. Attachments are
  stored as metadata only (`attachments`), never the files.
- **Where.** The thread; an archived `PENDING` thread is unarchived first. If the thread is
  missing or the bot cannot post there (not found, forbidden), or the application is no longer
  `PENDING` when an applicant copy is made, post in `#officers` as the bot ("**Thrall** · DM to
  the officers" with the text, files and ping) with **Reply** and **Open on web** (link; officer copies get only **Open on web**). Other errors retry
  (§1.7). The same fallback serves a `SENT` officer copy. An edit or delete changes the copy
  where it was first posted; it keeps the file lines already on it ("too big", "only the first 10", "no longer available") and leaves the
  files already posted. A `SENT` officer copy without Manage Webhooks fails the job (no post in
  `#officers`), as an applicant copy does.
- **Mentions.** Allowed mentions are only the `ping` (a user id, or the Officer role for
  `"role"`); text typed by anyone never pings.
- **✅.** The bot reacts ✅ to the applicant's DM once its copy is first posted (thread or
  `#officers`); a failed reaction is ignored.
- **Webhook posts** (`webhook_id` set) never become notes (§8) and never count as a human for
  step 14's 24 h thread check.
- **Catch-up.** At startup and every 10 minutes, for each `GET /applicant-messages/open` entry,
  the bot reads that person's DM history oldest first, at most 50 per applicant per round,
  skipping its own messages, and sends each through `POST /applicant-messages` (a repeat is a
  no-op, so overlap is safe). It starts after its own progress point, the newest DM it has
  passed in order without a failure, kept in memory and tied to the entry's `since`; with no
  progress for that `since` (first round, after a restart, or a reopened application) it starts
  after `since`. It ignores `afterDmMessageId`, which a live DM can move past an older DM that
  never arrived. The first failure stops that applicant until the next round. Edits and deletes made while the bot was offline are not
  recovered (accepted by Robert, Q22). Officer thread notes missed while offline are not caught
  up either.
- **`/message`.** Run in an applicant's `#applications` thread (the bot resolves the application
  as it does for notes), else "Run this in an applicant's thread." The popup is titled "Message
  Thrall" with one paragraph box labelled "Sent to Thrall as a DM from the bot", hint "Notes you
  type in the thread stay private. This goes to Thrall.", up to 1,500 characters. Names longer
  than Discord's 45-character title and label limits (and the hint's limit) are shortened to
  fit. Submit → `POST /applications/:id/messages` → "Sending to Thrall…" (private). Refusals
  show the site's `error`.

### Worked examples
Thrall's application was created Mon 3:30 PM. "Stored" means `POST /applicant-messages` answers
`{ stored: true }`.

| Case | Events | Result |
|---|---|---|
| DM before submitting | Thrall DMs the bot Mon 3:00 PM, before submitting | `{ stored: false }`; no reply, no ✅. Catch-up reads from `since` (3:30 PM), so it is never retried |
| Decided, reopened, then a DM | Decided Tue 9 AM. DM A Tue 10 AM. Reopened Tue 11 AM. DM B Tue 11:30 AM | A: not stored (not `PENDING`; a catch-up that read it would still refuse, since it is before `reopenedAt`). B: stored |
| DM from someone with no application | Discord id has none | `{ stored: false }`; the bot says nothing |
| Edit after the decision | Stored Mon; decided Tue; edited Wed | `{ changed: false }`; the copy keeps the old text |
| Delete, then edit | Stored; deleted; then edited while `PENDING` | Delete: text kept, `deletedAt` set, copy line "· deleted by Thrall". Edit: `{ changed: false }` |
| Three DMs in 10 minutes, then one | DMs at 12:00, 12:04, 12:09 and 12:11 | 12:00 pings; its copy ack sets `relayPingAt`. 12:04 and 12:09 have `ping: null`. 12:11 is over 10 minutes after the last ping, so it pings again |
| Last messaging officer is no longer an officer | An officer messaged Thrall, then lost the role; Thrall replies | `ping: "role"`; the Officer role is mentioned |
| 3,000-character DM | Nitro DM, no attachments | Stored whole (limit 4,000); the copy is cut near 1,800 characters and ends "… the rest is on the web" with the `pageUrl` link |
| 40 MB file | DM with `logs.zip` (40 MB) and a small screenshot | Screenshot copied; "Thrall sent a file too big to copy here: logs.zip (40 MB). Ask them to send it another way."; ✅ still added |
| Deleted thread | The copy job finds no thread (not found) | Posted in `#officers` as "**Thrall** · DM to the officers" with **Reply** and **Open on web**; ✅ added |
| Officer message queued when decided | Officer submits; the application is decided before the send job runs | Send job acks `{ notSent: true }` → `NOT_SENT`; "Not sent: …" posted only if the thread is still open, else skipped |
| Officer message to a decided application | Popup submitted after the decision | 409 `not_pending` with the "This application has been decided…" error; nothing queued |
| Lost ack, send job | DM sent, ack lost | The retry finds the message `QUEUED` and sends the DM again: one rare duplicate DM, accepted |
| Lost ack, copy job | Copy posted, ack lost | The retry posts a second copy and `relayPingAt` was not set: one rare duplicate, accepted |
| Lost reply, `POST /applicant-messages` | Site stored it, reply lost | The bot retries under the same key and gets the same reply; nothing is stored or enqueued twice. Same for PATCH and DELETE |
| Applicant DM with only a file | No text, one attachment | Valid; stored with `body: ""` and the file copied |
| Not an officer or Raid Lead | Someone without either role runs `/message` | 403 `forbidden`; nothing queued |

## 14. Broadcasts

An officer or Raid Lead's `/broadcast` can pick **By raid**. The bot lists raids with `GET /raids` and reads one raid's
answers with `GET /raids/:id/signups` (§4). Both are read-only, need `byDiscordId` to be an officer or Raid Lead under §4's shared actor rule, and
write and enqueue nothing. The bot builds the recipient list from the rows; the site never sees the
statuses the officer ticks.

How the bot reads the statuses, per sign-up row:

| Status ticked | A row matches when |
|---|---|
| Accepted | `response` is `ACCEPT` (roster or stand-by) |
| Tentative | `response` is `TENTATIVE` (roster or stand-by) |
| Absent | `response` is `ABSENT` |
| No response | `standing` is `ROSTER` and `response` is `null` |
| Stand-by | `standing` is `BENCH`, whatever the `response` |

**Changed (609):** the Bench status is called **Stand-by** and reads the same rows; from 609 a
`BENCH` row is a stand-by sign-up (§3). Against a site from before 609 it matches the bench, as
before.

A member matching any ticked status is included once. Past and cancelled raids are not topped up with
roster rows (the tick adds them only to future `SCHEDULED` raids), so "No response" on those means only
the rows that exist. **Changed (731):** the tick creates unanswered `ROSTER` rows only for core members (§6), so
"No response" means core members who haven't answered, plus any older unanswered row §6 says is kept
(one an officer moved off, and rows on past, cancelled and `LOCKED` raids); the rule in the table is
unchanged and the bot needs no change.

## Contract follow-ups

- **Per-raid reserve count shared across linked nights:** `reservesComplete` and `reservesLocked` follow the pair, and the reserve reminder is one per pair with count-neutral wording. `bureaucracy-forever-discord-bot` mirrors this contract: it reads `reservesComplete` as sent, shows the reminder and removed-reserve wording without a slot count or kind, and reads the new `linked.sharedReserves` (§4) to name both nights only when it is true; missing counts as false. The site may merge first: the field is additive and a bot that ignores it keeps working. The add-on is a separate part (see ADDON-SPEC.md); the helper does not consume it.

- **Equal loot reserves:** `bureaucracy-forever-discord-bot` mirrors this contract and removes slot-kind wording from removed-reserve messages. The site may merge first; payloads are unchanged. The add-on and helper do not consume this contract.

- **Automatic loot-table update (883):** site https://github.com/robpaolella/bureaucracy-forever/issues/883.
  §6 gains step 17 and the `POST /tick` reply gains a `lootItemsAdded` count. Additive: the bot
  sends nothing new and must tolerate the count missing or ignore it. Consumer:
  `bureaucracy-forever-discord-bot` copies the step 17 wording word for word and changes no code.
  No add-on or helper change: the loot table they read only gains items, and neither reads Load
  history. The site may merge first.

- **Raid Leads named in §3, §9.5, §9.6 and §9.8 (865):** site
  https://github.com/robpaolella/bureaucracy-forever/issues/865. Wording only, finishing 831 below. Consumer:
  `bureaucracy-forever-discord-bot` (its `/recruitment` access is
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/544, closed): copy this contract
  word for word. No bot behaviour, route or payload change; trial check-ins stay officer-only. No other
  consumer repo reads these sections.

- **Core ping links the post and carries the buttons:** consumer the site repo
  `bureaucracy-forever`, which copies §8's core-ping paragraphs word for word and changes no code. The
  single-night sentence now reads "answer with the buttons below", " Jump to the post: <link>" follows
  every sentence, and the post's buttons ride the message ending with it and follow the post through
  update, cancel, close and restore. The site sends nothing new. The implementer is
  `bureaucracy-forever-discord-bot`, in the same change.

- **Stand-by off (868):** site https://github.com/robpaolella/bureaucracy-forever/issues/868.
  §3 adds `Raid.standbyAllowed`; §4 adds the optional `standbyAllowed` to `GET /raids/:id` and the
  "core list only" 409 on `/respond` and `/bench`; §7 adds Stand-by off; §8 shows the invite line
  only while `standbyAllowed` is not `false`; §9.3, §9.4 and §9.5 describe the site's switch and
  pill. Consumer: `bureaucracy-forever-discord-bot` copies this contract word for word and hides
  the post's stand-by invite line when `standbyAllowed` is `false` (issue to be filed by the
  conductor after this merges). The site may merge first: an older bot reads no field, keeps the
  invite line on a core-list-only raid, and shows the site's refusal text to a refused member, as
  for other refusals. No add-on or helper change: neither reads sign-up rules or the raid post.

- **Officer-managed roster slots stay open (867):** Consumer:
  `bureaucracy-forever-discord-bot`. File an issue titled **"Copy site wording: officer roster
  changes leave stand-by slots open"** after this merges. It copies this contract word for word
  only; the bot does not call the site routes that move, remove, withdraw, change or alter core
  sign-ups, so there is no bot behaviour change. The add-on and helper do not consume this rule.

- **Restored linked-night ping (834):** consumer `bureaucracy-forever-discord-bot` copies
  this changed contract word for word and updates core-ping wording in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/540 (in progress).
  The bot uses pair wording only when the new `postPingPair` field is true, and single-night
  wording otherwise (including absent). The site still decides `ping` and recipient ids;
  the bot reads them as before. The site may merge first; the bot's wording change follows
  in 540. `postPingAlone` remains site storage only, not a new API field. No add-on or
  helper change: neither consumes raid-post ping decisions.

- **Linked raid nights** (site https://github.com/robpaolella/bureaucracy-forever/issues/810,
  plan https://github.com/robpaolella/bureaucracy-forever/issues/804): §3 adds the two-night
  link and same-raid-week shape; §4 adds `linked`, the `bothNights` request, atomic per-night
  results and combined go-ahead, and the pair's deduplicated ping recipients; §5 and §6 keep
  both posts current and decide the pair's ping once; §7 applies each existing action per
  night in one transaction; §8 adds the fifth button, its replies and pair core-ping wording.
  Consumer: `bureaucracy-forever-discord-bot` copies this contract word for word and builds
  the restart-safe control, per-night replies, combined confirmation and pair ping in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/540 (after
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/539). That issue is
  the explicit cross-repo copy follow-up; this contract-only PR changes the site's file only.
  The new bot can go first: no `linked` on an older site means no fifth button. An older bot
  ignores `linked` and never sends `bothNights`; its single-night answers still work, but
  it does not offer both nights or the pair-specific ping wording. The site builds this in
  https://github.com/robpaolella/bureaucracy-forever/issues/811 through
  https://github.com/robpaolella/bureaucracy-forever/issues/814. The add-on and helper
  (`bureaucracy-forever-addon`, `bureaucracy-forever-helper`; `ADDON-SPEC.md`) do not consume
  these link, bot-control or post-ping fields; no change there.

- **831 — Raid Lead bot command access.** Consumer: `bureaucracy-forever-discord-bot`,
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/544 (already filed).
  Mirror this contract and allow officers or Raid Leads for `/broadcast`, `/interviews`,
  `/reschedule`, `/logs`, `/recruitment`, `/interview` and `/message`, including their
  related buttons and note relay. Keep decisions, reopen and trial check-ins officer-only.
  The site returns the last messaging Raid Lead's id for reply pings while their current
  authority holds. No payload shape changes; other actors and missing-setting behaviour
  stay as described in §4. No other consumer repo uses SYNC-SPEC.

- **Raid Lead rank** (site https://github.com/robpaolella/bureaucracy-forever/issues/802): a new rank
  `RAID_LEAD` from the Discord Raid Lead role, between Officer and Trial in §3's derivation, and a
  new role in `member.roles.sync` (§5). New settings (§10): site `DISCORD_ROLE_RAID_LEAD`, bot
  `ROLE_RAID_LEAD_ID`. Additive for the API: `GET /members/:discordId` may now answer
  `rank: "raid_lead"`, and the bot must not treat that as an error. Consumer:
  `bureaucracy-forever-discord-bot` reads `ROLE_RAID_LEAD_ID`, treats it as a grantable rank role
  (so `member.roles.sync` adds and removes it) and watches it for the one-member snapshot it sends on
  a role change, and copies this change's §3, §5, §7, §9.6 and §10 wording word for word into its
  copy of this file (issue filed after this merges). Until the bot grants it, keep the site's
  `DISCORD_ROLE_RAID_LEAD` unset: a Raid Lead set on the web would get no Discord role, and the next
  snapshot would read them back as a Raider. The add-on and helper (`ADDON-SPEC.md`) do not read ranks.

- **Officers' thread replaced after it was deleted** (site https://github.com/robpaolella/bureaucracy-forever/issues/652):
  §5's `raid.officers.post` ack gains an optional `replacesThreadId`, and the site swaps
  `Raid.officerThreadId` to the ack's `threadId` only while it equals `replacesThreadId`. Additive: an old bot
  never sends it, an old site ignores it. Consumer: `bureaucracy-forever-discord-bot` sends
  `replacesThreadId` when the stored thread it read is gone and it opened a new one, and copies this
  change's §5 wording word for word into its copy of this file, in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/535. The add-on and helper
  (`ADDON-SPEC.md`) do not read it.

- **Overlap warning for a core member's answer** (site https://github.com/robpaolella/bureaucracy-forever/issues/736):
  `POST /raids/:id/respond`'s go-ahead 409 gains `overlap: true` when the warning is about an overlapping
  core raid (§4, §7 Go-ahead), with a new §8 warning text. Additive: a bot that ignores `overlap` shows the
  text with **Confirm** / **Keep my slot**, which works. Consumer: `bureaucracy-forever-discord-bot`
  reads `overlap` and labels the buttons **Answer anyway** / **Go back** (§8), and copies this
  change's §4, §7, §8 and §9.5 wording word for word into its copy of this file, in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/524. The add-on and helper
  (`ADDON-SPEC.md`) do not read it.

- **Officers' moves and "Over by N" on the raid page** (site https://github.com/robpaolella/bureaucracy-forever/issues/635):
  §9.5's raid-detail line now describes the site's **Move to stand-by** window (who gets the slot), **Move
  to roster** and the officers' "Over by N" pill, warning line and summary meter. Site screen only: the
  route, its optional `replacementUserId` (§7) and every status are as built in
  https://github.com/robpaolella/bureaucracy-forever/issues/616. Consumer: `bureaucracy-forever-discord-bot`
  copies the §9.5 wording word for word into its `package/609-raid-standby` branch, with no code change
  (the copy in https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/490's PR). The add-on
  and helper (`ADDON-SPEC.md`) do not read §9.5.

- **Give-up warnings on the site** (site https://github.com/robpaolella/bureaucracy-forever/issues/634):
  §9.5 now describes the site's "Give up your slot?" window. Site screen only: no endpoint, field,
  status or §8 text changes, and the site words the Decline warning "Answering Absent gives up…" on its
  own pages, so the bot keeps "Declining gives up…". Consumer: `bureaucracy-forever-discord-bot` copies
  the §9.5 wording word for word, with no code change.

- **Main's group role** (bot https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/481):
  `member.classes.sync` with `main: true` now also gives the main's Tank, Healer or DPS role and takes
  away the one it gave from a previous main (§5; §3 Class roles; §9.7). The payload is unchanged.
  New for the site: enqueue `member.classes.sync` with `classes: []` and `main: true`, in the same
  transaction, whenever the main's `raidRole` changes without a class change, in every route that
  edits characters (the members' Manage characters routes, the officers' roster routes and
  `PUT /members/:discordId/main`). Consumer: `bureaucracy-forever` copies this SYNC-SPEC change word
  for word and adds that enqueue (issue filed after this merges).

- **Default sign-up character** (site https://github.com/robpaolella/bureaucracy-forever/issues/560): the
  `GET /raids/:id` `character` and `POST /raids/:id/respond` wording now describe the member's default
  character. No field or status changes; the bot sends what it sends today. Consumer:
  `bureaucracy-forever-discord-bot` copies this wording word for word in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/442.
- **Raid page roster lists** (site https://github.com/robpaolella/bureaucracy-forever/issues/561): §9.5's
  raid-detail line now describes the site's roster lists. It is a site screen only; no endpoint, field
  or status changes, and the bot sends and reads what it does today. Consumer:
  `bureaucracy-forever-discord-bot` copies the §9.5 wording word for word in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/442.
- **Manage sign-ups switch** (site https://github.com/robpaolella/bureaucracy-forever/issues/562): §9.5's
  raid-detail line now says officers' "Answer for them" and "Move to roster" appear behind a Manage
  sign-ups switch, off whenever the page opens. It is a site screen only; no endpoint, field or status
  changes, and the bot sends and reads what it does today. Consumer: `bureaucracy-forever-discord-bot`
  copies the §9.5 wording word for word in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/442.
- **Character levels** (site https://github.com/robpaolella/bureaucracy-forever/issues/569): the brought
  `character` in the `GET /raids/:id` viewer block (and so in `POST /raids/:id/respond`'s echo) and in
  the `PUT /raids/:id/character` reply gains `level` (number or `null`) and `underRaidLevel` (boolean).
  Additive: no request, status or other field changes, and the bot must tolerate both missing. Consumer:
  `bureaucracy-forever-discord-bot` copies this wording word for word and reads both fields in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/442.
- **Level refresh in tick** (site https://github.com/robpaolella/bureaucracy-forever/issues/566): §6 gains
  step 16, and the `POST /tick` reply gains a `levelsRefreshed` count. Additive: the bot sends nothing
  new and must tolerate the count missing or ignore it. Consumer: `bureaucracy-forever-discord-bot`
  copies the step 16 wording word for word in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/442.
  The same change: a replay of a stored reply (same `Idempotency-Key`) no longer carries `level` or
  `underRaidLevel`, so the bot must treat them as missing there, as it already must.
- **Stand-by, core characters and roster lock-in** (site
  https://github.com/robpaolella/bureaucracy-forever/issues/614, plan
  https://github.com/robpaolella/bureaucracy-forever/issues/609): Stand-by replaces the bench,
  raids gain core characters and a roster lock-in, and the bot gains new raid messages and the
  officers' raid threads. Everything new or changed is marked "(609)": §3 schema and the
  compatibility rule, §4 `GET /raids/:id` fields and the go-ahead (`confirm`) on `/respond` and
  `PUT /raids/:id/character`, `/bench` answering Accept, §5 jobs `raid.slot.given`,
  `raid.standby.moved`, `raid.core.released`, `raid.core.remind` and `raid.officers.post`, §6
  steps 3 to 3b and 6, §7, §8 `#raid-signups`, Raid DMs and Officers' raid threads, §9.3 to
  9.5, §11 and §14. A bot from before 609 fails the new job types as "unknown type", so the bot
  goes live first (decision 27), and the new bot keeps today's behaviour against a site that
  doesn't send the new fields. Consumer: `bureaucracy-forever-discord-bot` copies this file
  word for word into its `package/609-raid-standby` branch in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/490, then builds it
  (B2 to B4). The site builds it in S2A to S7, which follow these names; a build that finds one
  unworkable changes it here, with the bot's copy, in its own PR.
- **Raid page and calendar: roster, Stand-by and your place** (site
  https://github.com/robpaolella/bureaucracy-forever/issues/620): §9.4's calendar line and §9.5's
  raid-detail line now describe what the site built (slots filled, Core tags, the Stand-by card,
  the place pill and sentence, Roster lock-in and Sign-ups close, Nudge core members). It is a site
  screen only; no endpoint, field or status changes, and the bot sends and reads what it does today.
  Consumer: `bureaucracy-forever-discord-bot` copies the §9.4 and §9.5 wording word for word into
  its `package/609-raid-standby` branch, in the same change as the rest of this file (the copy in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/490's PR).
- **The role a sign-up brings** (site https://github.com/robpaolella/bureaucracy-forever/issues/715, plan
  https://github.com/robpaolella/bureaucracy-forever/issues/713): members choose the role they bring,
  officers change someone's character or role on the raid page, and the member gets a DM when they do.
  Everything new or changed is marked "(713)": §3 `Signup.chosenRole`, the `SlotRole` enum and Chosen
  role data and compatibility; §4 Chosen role (the viewer's `role`, `roleChosen` and `characters` with
  `roles`, `PUT /raids/:id/character` taking `role`, `/respond` keeping a chosen role); §5
  `raid.signup.changed` and the rules for queuing it; §7 Chosen role with its worked examples, and the
  amended slot, place-in-line, go-ahead, core-hold and counts rules; §8 the Bringing menu, the 713
  warning texts, the `core_slot` reason `role_changed` with `toRole`, and the `raid.signup.changed`
  DM; §9.5. A bot from before 713 fails `raid.signup.changed` as "unknown type", so the bot package
  goes live first, and the new bot shows today's "Which character?" menu against a site without the
  new fields. Consumer: `bureaucracy-forever-discord-bot` copies this file word for word into its
  `package/713-signup-role` branch in https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/516,
  then builds the menu and the DM in https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/517.
  The site builds it in https://github.com/robpaolella/bureaucracy-forever/issues/716 to
  https://github.com/robpaolella/bureaucracy-forever/issues/722; a build that finds a name unworkable
  changes it here, with the bot's copy, in its own PR. The add-on and helper (`ADDON-SPEC.md`) don't
  read these sections.
  **Reworked in https://github.com/robpaolella/bureaucracy-forever/issues/728** (approved design
  `design/714-signup-role/` revision 1): §8's Bringing menu becomes a character menu plus Tank /
  Healer / DPS buttons, a character pick sending no `role`; §4 and §7 add the switching rule (a
  member's own switch keeps the held role when the new character's own role is full and it can
  play the held one, applied by the site when `role` is omitted); `viewer.characters` items add
  `level` and `underRaidLevel`; §7's officer bullet, the worked examples and §9.5 follow the
  design (a Change button and window for officers). The 713 warning texts are unchanged (design
  `decisions.md`, Revision 2026-12-08). Consumer: `bureaucracy-forever-discord-bot` copies this
  file word for word into its `package/713-signup-role` branch (the paired PR), then reworks the
  menu in https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/520.
- **Accepts-only sign-up numbers** (site https://github.com/robpaolella/bureaucracy-forever/issues/733):
  §9.4's calendar line and §9.5's raid-detail line now say the calendar's role counts, the summary
  card's "N of 40 accepted", its meters and the roster heading count roster Accepts only, with the
  Tentatives and unanswered core members said apart. Site screens only: no endpoint, field, route or
  status changes. Consumer: `bureaucracy-forever-discord-bot` copies the §9.4 and §9.5 wording word
  for word into its final package copy, with no code change, in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/523.
- **Only core members are listed without an answer** (site https://github.com/robpaolella/bureaucracy-forever/issues/731):
  §6 step 1 creates, tops up and removes unanswered `ROSTER` rows for core members only; §7's
  withdraw rule deletes a non-core member's row; §9.5's raid detail loses the No response list, shows
  core members who haven't answered as "Not answered" and gains **Add someone**; §7's per-answer table and
  §3's compatibility note follow; §14's "No response" now means core members who haven't answered. No
  endpoint, field, route or status changes: `GET /raids/:id/signups` simply stops returning the
  removed rows, and the §14 rule (`standing` is `ROSTER` and `response` is `null`) is unchanged.
  Consumer: `bureaucracy-forever-discord-bot` copies the §3, §6, §7, §9.5 and §14 wording word for word
  into its `package/713-signup-role` copy, with no code change, in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/523. The add-on and helper
  (`ADDON-SPEC.md`) do not read it.
- **Officers or Raid Leads remove someone from a raid** (site https://github.com/robpaolella/bureaucracy-forever/issues/734):
  §7 gains the officers' or Raid Leads' removal rule and its route, `DELETE /api/raids/:id/signups/:userId` (site
  officers or Raid Leads only, not the bot's API), and §9.5 gains the **Remove** control beside **Add someone** and the
  moves. No bot endpoint, field, job type or status changes: a removal queues only existing jobs
  (`raid.update`, `raid.slot.given` for whoever moves up, and the officers' `core_slot` post with reason
  `removed`), and `GET /raids/:id/signups` and the bot's raid post simply stop showing the member.
  Consumer: `bureaucracy-forever-discord-bot` copies the §7 and §9.5 wording word for word into its
  `package/713-signup-role` copy, with no code change, in
  https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/527. The add-on and helper
  (`ADDON-SPEC.md`) do not read it.
- **Who the first raid post pings** (site https://github.com/robpaolella/bureaucracy-forever/issues/808):
  §3 gains `Raid.postPing` and the `PostPing` enum; §6 step 2 sets it once when tick queues the
  first post; §4's `GET /raids/:id` adds `postPing` and `postPingDiscordIds`; §5's `raid.post` and
  `raid.update` follow it; §8 gains the core ping's wording. Additive: a bot from before this change
  ignores the new fields and pings the Raider role as today, and the new bot reads a site from before
  this change (no `postPing`) as `"raider"`, so either may go live first. Consumer:
  `bureaucracy-forever-discord-bot` drops the Raider line and pings the core members in the thread
  for `"core"`, sends neither for `"none"`, keeps the decision on every re-render, never pings twice on
  a retry, and copies this change's §3, §4, §5, §6 and §8 wording word for word into its copy of this
  file, in https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/539. The add-on and
  helper (`ADDON-SPEC.md`) do not read it.
