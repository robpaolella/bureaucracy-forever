-- Additive (808, SYNC-SPEC §3): who a raid's first Discord post pings. A new enum and one nullable
-- column; nothing is dropped, changed or converted, so every existing raid reads as the Raider ping.
-- CreateEnum
CREATE TYPE "PostPing" AS ENUM ('RAIDER', 'CORE', 'NONE');

-- AlterTable
ALTER TABLE "Raid" ADD COLUMN     "postPing" "PostPing";
