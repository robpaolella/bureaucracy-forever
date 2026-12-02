# Raid stand-by (609): launch and rollback

How the raid stand-by, core members and roster lock-in change goes live, and how to undo it.
Tracking issue: https://github.com/robpaolella/bureaucracy-forever/issues/609 (decisions 25, 27
and 28). Written by https://github.com/robpaolella/bureaucracy-forever/issues/622.

## Order

1. **The bot package goes live first.** The bot's `package/609-raid-standby`
   (https://github.com/robpaolella/bureaucracy-forever-discord-bot/pull/495) merges to the bot's
   `main` and deploys. Its new code works with the old site (it shows the new wording only when
   the site sends the new fields and still sends the old 72- and 24-hour `raid.remind` jobs), so
   this step is safe on its own. Check the live bot's log shows "sync running" with no errors.
2. **Thread permissions in #officer-chat: done.** Robert gave the bot all thread permissions on
   the channel named by `OFFICERS_CHANNEL_ID` in the real server ("I gave the bot all thread
   permissions in that channel. Done.", 2026-12-01, in
   https://github.com/robpaolella/bureaucracy-forever/issues/622's comments). For reference, the
   bot needs on that channel, for its role:
   - View Channel, Send Messages, Read Message History, Embed Links;
   - Create Public Threads (opens each raid's thread);
   - Send Messages in Threads (posts in it);
   - Manage Threads (archives it when the raid ends, and reopens it for a later post).

   Without them the bot posts in #officer-chat itself, under the raid's name in bold, and logs a
   warning, so nothing is lost.
3. **The site package goes to `main`.** Its Vercel production build runs
   `prisma migrate deploy`, which applies the three migrations in order:
   - `20261201120000_standby_signups`: the stand-by columns and the one-time conversion of
     every raid (below);
   - `20261201130000_core_characters`: core characters, lock-in hours, and every raid already
     past its lock-in marked as locked in;
   - `20261201140000_officer_thread`: the officers' thread id.

   They only add columns and tables, and queue no messages.
4. **Watch the first production ticks** (the bot calls tick every minute):
   - no member messages at launch: no `raid.slot.given`, `raid.standby.moved`,
     `raid.core.released`, `raid.core.remind` or `raid.remind` jobs queued by the new site;
   - no FAILED jobs in #officers (a FAILED job with "unknown type" means the bot isn't on its
     new code: stop and check step 1);
   - officers' posts start only as each raid reaches its roster lock-in (24 hours before the
     start by default): one lock-in summary per raid, in that raid's thread in #officer-chat.

**Launch at a quiet time.** The old site keeps serving requests for the few minutes the
production build runs, after the migrations. A raider who answers Tentative in those minutes
keeps a roster slot (the old rules), and a new answer gets no place in line (it sorts last). If
anyone answered during the build, an officer can move them to stand-by on the raid page.

## What the conversion does (decision 25)

Once, inside the migration, for every raid (scheduled, locked, finished or cancelled):

| Before (old site) | After |
|---|---|
| Roster, Accept | Keeps the slot, even past a role's number ("over by N") |
| Roster, Tentative (raiders) | Stand-by, Tentative; never moved in automatically |
| Bench (socials), Accept or Tentative | Stand-by, at the bottom with the socials |
| Bench (raiders an officer benched), Accept or Tentative | Stand-by, marked as moved off by an officer, so never moved in automatically |
| Bench, no answer or Decline | Back to the roster lists (no answer / Absent); holds nothing |
| Roster, no answer or Decline | Unchanged; holds nothing |

Each answered row's place in line is when it was last saved. Nobody is messaged, no job is
queued, and nobody loses a slot. Raids already locked (sign-ups closed) or starting during the
deploy convert the same way; they are past their lock-in, so they are marked locked in and
lock-in never runs for them. From launch, raids without core members send no sign-up reminders.

## Rollback

Revert the site package's merge on `main` (a revert PR). Do **not** undo the migrations.

- **The database stays as it is.** The added columns and tables stay. `main`'s code before the
  package runs against them: the compatibility rule in `SYNC-SPEC.md` §3, checked by
  https://github.com/robpaolella/bureaucracy-forever/issues/622 (old code read and wrote a
  migrated copy of the sample data, and its `prisma migrate deploy` reported "No pending
  migrations to apply" with the three extra migrations recorded).
- **Jobs the new site queued stay valid** for the new bot, which delivers them after the
  rollback.
- **Never roll the bot back while the new site is live.** An older bot acks the new job types
  "unknown type", so they end FAILED and nothing is delivered.
- **What members see after a site rollback:**
  - raid sign-up reminders go back to the old 72 and 24 hours for everyone (a raid already
    inside 72 hours gets the next one due);
  - Bench returns: stand-by members show on the old page's Bench card, and the old Join bench
    flow comes back;
  - core characters and lock-in stop doing anything; their rows stay unused.
- **Going live again after a rollback** doesn't run the conversion again. Answers saved by the
  old code meanwhile keep the old meaning (a raider's Tentative holds a slot) and have no place
  in line, so an officer checks the rosters of upcoming raids then.

## Checked before launch

The test matrix (critique finding 13) and where each item is covered are in
https://github.com/robpaolella/bureaucracy-forever/issues/622's pull request.
