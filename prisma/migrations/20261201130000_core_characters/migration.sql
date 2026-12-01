-- Additive (609, SYNC-SPEC §3): core characters for raids and series, roster lock-in hours,
-- the locked-in time and the two core reminder markers. Nothing is dropped or changed.
-- CreateEnum
CREATE TYPE "CoreRelease" AS ENUM ('DECLINED', 'SWITCHED', 'NO_ANSWER', 'NOT_BROUGHT', 'OFFICER', 'LEFT_GUILD');

-- AlterTable
ALTER TABLE "RaidSeries" ADD COLUMN     "lockInHours" INTEGER NOT NULL DEFAULT 24;

-- AlterTable
ALTER TABLE "Raid" ADD COLUMN     "coreRemind24At" TIMESTAMP(3),
ADD COLUMN     "coreRemind48At" TIMESTAMP(3),
ADD COLUMN     "lockInHours" INTEGER NOT NULL DEFAULT 24,
ADD COLUMN     "lockedInAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "RaidCore" (
    "id" TEXT NOT NULL,
    "raidId" TEXT NOT NULL,
    "characterId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMP(3),
    "releaseReason" "CoreRelease",

    CONSTRAINT "RaidCore_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RaidSeriesCore" (
    "id" TEXT NOT NULL,
    "seriesId" TEXT NOT NULL,
    "characterId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,

    CONSTRAINT "RaidSeriesCore_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RaidCore_characterId_idx" ON "RaidCore"("characterId");

-- CreateIndex
CREATE INDEX "RaidCore_userId_idx" ON "RaidCore"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "RaidCore_raidId_characterId_key" ON "RaidCore"("raidId", "characterId");

-- CreateIndex
CREATE UNIQUE INDEX "RaidCore_raidId_userId_key" ON "RaidCore"("raidId", "userId");

-- CreateIndex
CREATE INDEX "RaidSeriesCore_characterId_idx" ON "RaidSeriesCore"("characterId");

-- CreateIndex
CREATE INDEX "RaidSeriesCore_userId_idx" ON "RaidSeriesCore"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "RaidSeriesCore_seriesId_characterId_key" ON "RaidSeriesCore"("seriesId", "characterId");

-- CreateIndex
CREATE UNIQUE INDEX "RaidSeriesCore_seriesId_userId_key" ON "RaidSeriesCore"("seriesId", "userId");

-- AddForeignKey
ALTER TABLE "RaidCore" ADD CONSTRAINT "RaidCore_raidId_fkey" FOREIGN KEY ("raidId") REFERENCES "Raid"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RaidCore" ADD CONSTRAINT "RaidCore_characterId_fkey" FOREIGN KEY ("characterId") REFERENCES "Character"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RaidCore" ADD CONSTRAINT "RaidCore_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RaidSeriesCore" ADD CONSTRAINT "RaidSeriesCore_seriesId_fkey" FOREIGN KEY ("seriesId") REFERENCES "RaidSeries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RaidSeriesCore" ADD CONSTRAINT "RaidSeriesCore_characterId_fkey" FOREIGN KEY ("characterId") REFERENCES "Character"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RaidSeriesCore" ADD CONSTRAINT "RaidSeriesCore_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Raids already past their lock-in time are marked locked in, so lock-in never runs for them
-- and nobody is messaged at launch (SYNC-SPEC §3). Prisma stores UTC without a zone.
UPDATE "Raid" SET "lockedInAt" = now() AT TIME ZONE 'UTC'
WHERE "lockedInAt" IS NULL AND "startsAt" - make_interval(hours => "lockInHours") <= now() AT TIME ZONE 'UTC';
