-- Additive (713, SYNC-SPEC §3): the role a sign-up chose. A new enum and one nullable column;
-- nothing is dropped, changed or converted, so every existing sign-up starts on the default.
-- CreateEnum
CREATE TYPE "SlotRole" AS ENUM ('TANK', 'HEALER', 'DPS');

-- AlterTable
ALTER TABLE "Signup" ADD COLUMN     "chosenRole" "SlotRole";
