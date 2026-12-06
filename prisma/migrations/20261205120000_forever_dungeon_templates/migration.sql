-- Additive (#700, ADDON-SPEC 3.1): one raid template per max-level WoW Forever dungeon, with its
-- instance id (GetInstanceInfo()'s 8th value, the Map id in Forever's client data on wago.tools).
-- A template that already exists by name keeps every field; only a missing instance is filled.
-- Running it again changes nothing. Keep in step with FOREVER_DUNGEON_TEMPLATES in prisma/seed-data.ts.
INSERT INTO "RaidTemplate" ("id", "name", "short", "size", "durationMin", "requirements", "active", "instance") VALUES
  ('tpl-st', 'Sunken Temple', 'ST', 5, 120, '{"tank":1,"healer":1,"dps":3}', true, 109),
  ('tpl-brd', 'Blackrock Depths', 'BRD', 5, 180, '{"tank":1,"healer":1,"dps":3}', true, 230),
  ('tpl-lbrs', 'Lower Blackrock Spire', 'LBRS', 5, 120, '{"tank":1,"healer":1,"dps":3}', true, 229),
  ('tpl-ubrs', 'Upper Blackrock Spire', 'UBRS', 10, 120, '{"tank":2,"healer":2,"dps":6}', true, 229),
  ('tpl-dme', 'Dire Maul East', 'DME', 5, 120, '{"tank":1,"healer":1,"dps":3}', true, 429),
  ('tpl-dmn', 'Dire Maul North', 'DMN', 5, 120, '{"tank":1,"healer":1,"dps":3}', true, 429),
  ('tpl-dmw', 'Dire Maul West', 'DMW', 5, 120, '{"tank":1,"healer":1,"dps":3}', true, 429),
  ('tpl-scholo', 'Scholomance', 'Scholo', 5, 120, '{"tank":1,"healer":1,"dps":3}', true, 289),
  ('tpl-strat-mg', 'Stratholme Main Gate', 'Strat MG', 5, 120, '{"tank":1,"healer":1,"dps":3}', true, 329),
  ('tpl-strat-sg', 'Stratholme Service Gate', 'Strat SG', 5, 120, '{"tank":1,"healer":1,"dps":3}', true, 329),
  ('tpl-bmh', 'Blackmaw Hold', 'BMH', 5, 120, '{"tank":1,"healer":1,"dps":3}', true, 2974),
  ('tpl-terrace', 'The Shaper''s Terrace', 'Terrace', 5, 120, '{"tank":1,"healer":1,"dps":3}', true, 3001)
ON CONFLICT ("name") DO UPDATE SET "instance" = EXCLUDED."instance"
WHERE "RaidTemplate"."instance" IS NULL;
