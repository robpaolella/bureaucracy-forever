# Sign-up roles (713): launch and rollback

How the change that lets a sign-up bring a role other than its character's own goes live, and
how to undo it. Tracking issue: https://github.com/robpaolella/bureaucracy-forever/issues/713
(critique findings 5 and 9). Written by https://github.com/robpaolella/bureaucracy-forever/issues/721.

## Order

1. **The bot package goes live first.** The bot's `package/713-signup-role` merges to the bot's
   `main` and deploys. Its new code works with the site from before 713: without `role` in the
   viewer block it shows today's "Which character?" menu and never sends `role` (SYNC-SPEC §4,
   Chosen role, Compatibility), so this step is safe on its own. Check the live bot's log shows
   "sync running" with no errors.
2. **The site package goes to `main`.** Its Vercel production build runs `prisma migrate deploy`,
   which applies one migration, `20261206120000_signup_chosen_role`: a new enum `SlotRole` and one
   nullable column, `Signup.chosenRole`. It converts nothing and queues no job: every existing
   sign-up starts on the default, its character's own role.
3. **Watch the first production ticks** (the bot calls tick every minute): no FAILED jobs in
   #officers. A FAILED `raid.signup.changed` with "unknown type" means the bot isn't on its new
   code: stop and check step 1.

The package already holds `main` up to the `release` batch that carried 513's `raid.post` line
(SYNC-SPEC §5), and the bot's SYNC-SPEC copy matches the package's text
(https://github.com/robpaolella/bureaucracy-forever-discord-bot/issues/527).

During the few minutes the production build runs, the old site keeps answering. It ignores the
new column, so nothing is lost; a sign-up saved then simply has no chosen role.

## Rollback

Revert the site package's merge on `main` (a revert PR). Do **not** undo the migration.

- **The database stays as it is.** The enum and column stay, and `main`'s code from before the
  package runs against them (SYNC-SPEC §3, Chosen role data and compatibility). Checked on a
  local copy of `main`'s sample data, below.
- **What members see after a site rollback:** every sign-up counts in its character's own role
  again, so a role can show over its number (a Druid who chose Tank counts as a Healer again)
  until officers sort the roster. Nobody is moved or messaged by the rollback.
- **Jobs the new site queued stay valid** for the new bot, which delivers them after the
  rollback (an officer's change DM, `raid.signup.changed`, re-reads the sign-up first and skips
  one that is no longer true).
- **Never roll the bot back while the new site is live.** An older bot acks
  `raid.signup.changed` as "unknown type", so it ends FAILED and the member gets no DM.
- **Going live again after a rollback** starts with a one-off step, before or right after the
  site package deploys again: clear every chosen role, so everyone is back on the default and
  members who want another role choose again (SYNC-SPEC §3, Coming back after a rollback). The
  old code can move a sign-up to another character without clearing its choice, and no narrower
  rule is safe:
  ```sql
  UPDATE "Signup" SET "chosenRole" = NULL WHERE "chosenRole" IS NOT NULL;
  ```
  It only resets a per-raid preference; no answer, slot or reserve changes. Tell members in
  Discord that they need to choose their role again.

## Checked before launch

Robert decided to skip the staging walkthrough and send the package straight to production
("Forget staging, send it all to prod.", recorded on
https://github.com/robpaolella/bureaucracy-forever/issues/721, 2026-12-09). So nothing here was
run against staging or in the test Discord server, and the Discord click-throughs listed in the
issue were not done.

- **The test matrix** (items 1–14 in the issue) and where each is covered are in
  https://github.com/robpaolella/bureaucracy-forever/issues/721's pull request. The site's
  integration tests cover what they can; Discord-side behaviour relies on the bot package's own
  tests.
- **`main`'s code against a migrated database** (local, sample data only, 2026-12-09): `main`
  (70d0c4b) made its database and sample data; this package's `prisma migrate deploy` applied
  `20261206120000_signup_chosen_role` and queued no job; I then stored chosen roles on 85 of 291
  sign-ups, including 37 a Mage can't play, as the new site or a rollback could leave them.
  `main`'s site then served every raid page (9 raids, as a member and as an officer) and
  `GET /api/bot/raids/:id` for all 9 with status 200 and no errors in its log; its `/respond`
  saved a Tentative and an Accept for a sign-up with a chosen role (counted in the character's
  own role, as expected); its tick ran; and its own `prisma migrate deploy` said "No pending
  migrations to apply", so a rollback deploy doesn't fail on the extra migration.
