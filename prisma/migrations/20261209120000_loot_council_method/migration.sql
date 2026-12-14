-- Loot council: a new way to hand out loot (#753). Additive only: the new value is not
-- used in this migration, since Postgres can't use an enum value before the transaction commits.
ALTER TYPE "LootMethod" ADD VALUE 'LOOT_COUNCIL';
