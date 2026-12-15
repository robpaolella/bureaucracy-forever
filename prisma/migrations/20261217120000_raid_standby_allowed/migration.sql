-- Additive: a per-raid "Allow stand-by" switch (#868). Existing and new raids default to on.
-- AlterTable
ALTER TABLE "Raid" ADD COLUMN     "standbyAllowed" BOOLEAN NOT NULL DEFAULT true;
