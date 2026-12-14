-- Raid Lead rank (#802). Additive only: the new value is not used in this migration, since
-- Postgres can't use an enum value before the transaction commits. Placed after OFFICER so the
-- enum's own order matches the roster's rank order.
ALTER TYPE "Rank" ADD VALUE 'RAID_LEAD' AFTER 'OFFICER';
