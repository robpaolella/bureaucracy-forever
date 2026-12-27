-- Additive: reserves per member for each raid (1 to 5, default 2) and shared reserves on linked pairs.
-- HR and SR stay slots 1 and 2 with both unique indexes unchanged; no existing row changes.
ALTER TYPE "ReserveKind" ADD VALUE 'SLOT_3';
ALTER TYPE "ReserveKind" ADD VALUE 'SLOT_4';
ALTER TYPE "ReserveKind" ADD VALUE 'SLOT_5';

-- AlterTable
ALTER TABLE "Raid" ADD COLUMN     "reserveCount" INTEGER NOT NULL DEFAULT 2,
ADD COLUMN     "sharedReserves" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Raid" ADD CONSTRAINT "Raid_reserveCount_check" CHECK ("reserveCount" BETWEEN 1 AND 5);

-- AlterTable
ALTER TABLE "RaidSeries" ADD COLUMN     "reserveCount" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "RaidSeries" ADD CONSTRAINT "RaidSeries_reserveCount_check" CHECK ("reserveCount" BETWEEN 1 AND 5);
