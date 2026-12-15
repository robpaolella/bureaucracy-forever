-- Remember whether a linked night's post covered only itself, even after a restore.
ALTER TABLE "Raid" ADD COLUMN "postPingAlone" BOOLEAN NOT NULL DEFAULT false;
