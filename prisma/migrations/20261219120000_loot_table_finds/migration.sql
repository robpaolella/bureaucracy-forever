-- Additive: one row per item the automatic loot-table update found missing from a tier's table (#883).
CREATE TABLE "LootTableFind" (
    "id" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "itemId" INTEGER NOT NULL,
    "bossName" TEXT,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'waiting',
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastTriedAt" TIMESTAMP(3),
    "addedAt" TIMESTAMP(3),
    "statusAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LootTableFind_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LootTableFind_source_check" CHECK ("source" IN ('foreverchanges', 'additions', 'award')),
    CONSTRAINT "LootTableFind_status_check" CHECK ("status" IN ('added', 'on_trash', 'removed', 'waiting'))
);

CREATE UNIQUE INDEX "LootTableFind_templateId_itemId_key" ON "LootTableFind"("templateId", "itemId");
ALTER TABLE "LootTableFind" ADD CONSTRAINT "LootTableFind_templateId_fkey"
    FOREIGN KEY ("templateId") REFERENCES "RaidTemplate"("id") ON DELETE CASCADE ON UPDATE CASCADE;
