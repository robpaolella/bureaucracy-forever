-- Additive (609, SYNC-SPEC §3): a sign-up's place in line on stand-by, and when an officer moved it off.
-- AlterTable
ALTER TABLE "Signup" ADD COLUMN     "queuedAt" TIMESTAMP(3),
ADD COLUMN     "movedOffAt" TIMESTAMP(3);

-- Launch conversion (SYNC-SPEC §3), once, for every raid, queuing nothing. It changes only
-- `standing` and the new columns; ROSTER + ACCEPT rows keep their slot, even past a role's number.
-- The order matters: raiders on the bench before this migration were put there by an officer,
-- so they are flagged before Tentatives join the bench.
UPDATE "Signup" AS s SET "movedOffAt" = CURRENT_TIMESTAMP
FROM "User" AS u
WHERE u."id" = s."userId" AND s."standing" = 'BENCH' AND u."rank" IN ('RAIDER', 'TRIAL', 'OFFICER');

-- Stand-by is never unanswered or declined.
UPDATE "Signup" SET "standing" = 'ROSTER'
WHERE "standing" = 'BENCH' AND ("response" IS NULL OR "response" = 'ABSENT');

-- Only an Accept holds a slot by itself.
UPDATE "Signup" SET "standing" = 'BENCH'
WHERE "standing" = 'ROSTER' AND "response" = 'TENTATIVE';

-- Place in line: when the answer was last saved.
UPDATE "Signup" SET "queuedAt" = "updatedAt" WHERE "response" IS NOT NULL;
