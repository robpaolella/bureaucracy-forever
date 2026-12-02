-- Additive (609, SYNC-SPEC §3): the officers' raid thread id. Nothing is dropped or changed.
-- AlterTable
ALTER TABLE "Raid" ADD COLUMN     "officerThreadId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Raid_officerThreadId_key" ON "Raid"("officerThreadId");
