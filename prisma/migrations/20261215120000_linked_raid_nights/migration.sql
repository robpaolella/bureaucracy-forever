-- Existing raids remain unlinked. The survivor keeps all its own data on deletion.
ALTER TABLE "Raid" ADD COLUMN "firstNightId" TEXT;
CREATE UNIQUE INDEX "Raid_firstNightId_key" ON "Raid"("firstNightId");
ALTER TABLE "Raid" ADD CONSTRAINT "Raid_firstNightId_fkey"
  FOREIGN KEY ("firstNightId") REFERENCES "Raid"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Raid" ADD CONSTRAINT "Raid_not_own_first_night"
  CHECK ("firstNightId" IS NULL OR "firstNightId" <> "id");
