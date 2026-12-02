/**
 * Sample raids for the staging walkthrough (#622). Insert-only: it never updates or deletes a
 * row, and a second run inserts nothing new (fixed ids, ON CONFLICT DO NOTHING). Every id starts
 * with `wt622-`, so the conductor can delete them later. Sample names only, no real member data.
 *
 * Run from a checkout that has the staging settings, through the staging wrapper:
 *   npx tsx prisma/with-staging-env.ts npx tsx <this file> pre    # before the 609 package deploys
 *   npx tsx prisma/with-staging-env.ts npx tsx <this file> post   # after it deploys
 * `pre` adds sample members and two raids in the old site's shapes; the answers then go through
 * the old site's signed API, except the one an officer would have benched on the web. `post`
 * adds two raids for the new site: one plain, one with a core character and lock-in 15 minutes
 * away. It prints only the ids it inserted.
 */
import { Client } from 'pg';

const mode = process.argv[2];
if (mode !== 'pre' && mode !== 'post') throw new Error('Use pre or post.');
if (process.env.DB_TARGET !== 'staging') throw new Error('Run through prisma/with-staging-env.ts.');

const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

// [key, rank, raid role, class, spec, character]: two-word names, 2–12 letters each (Forever's rule).
const MEMBERS = [
  ['tank-a', 'RAIDER', 'TANK', 'WARRIOR', 'Protection', 'Quill Ashgrove'],
  ['tank-b', 'RAIDER', 'TANK', 'PALADIN', 'Protection', 'Rubric Stonevale'],
  ['healer-a', 'RAIDER', 'HEALER', 'PRIEST', 'Holy', 'Tally Brightwater'],
  ['healer-b', 'RAIDER', 'HEALER', 'DRUID', 'Restoration', 'Ledger Mossfoot'],
  ['dps-a', 'RAIDER', 'RANGED', 'MAGE', 'Frost', 'Cipher Oakhart'],
  ['dps-b', 'RAIDER', 'MELEE', 'ROGUE', 'Combat', 'Margin Holloway'],
  ['dps-c', 'RAIDER', 'RANGED', 'HUNTER', 'Marksmanship', 'Inkwell Thornby'],
  ['social-a', 'SOCIAL', 'MELEE', 'WARRIOR', 'Arms', 'Stamp Fernhill'],
  ['social-b', 'SOCIAL', 'HEALER', 'PRIEST', 'Discipline', 'Folio Duskmere'],
] as const;
const discordId = (i: number) => `1000000000622000${String(i + 1).padStart(2, '0')}`;
const ONE_EACH = JSON.stringify({ tank: 1, healer: 1, dps: 1 });

async function main() {
  const db = new Client({ connectionString: process.env.DIRECT_URL });
  await db.connect();
  const inserted: string[] = [];
  const insert = async (sql: string, values: unknown[]) => {
    const { rows } = await db.query(`${sql} ON CONFLICT DO NOTHING RETURNING id`, values);
    inserted.push(...rows.map((r: { id: string }) => r.id));
  };
  const raid = (id: string, name: string, startsAt: number) => insert(
    `INSERT INTO "Raid" (id, name, "startsAt", "locksAt", requirements, "updatedAt") VALUES ($1, $2, $3, $4, $5, now())`,
    [id, name, iso(startsAt), iso(startsAt - 2 * HOUR), ONE_EACH],
  );
  try {
    await db.query('BEGIN');
    const now = Date.now();
    if (mode === 'pre') {
      for (const [i, [key, rank, raidRole, wowClass, spec, name]] of MEMBERS.entries()) {
        await insert(`INSERT INTO "User" (id, "discordId", "discordName", role, rank, "inGuild") VALUES ($1, $2, $3, 'MEMBER', $4, true)`,
          [`wt622-user-${key}`, discordId(i), `walkthrough_622_${key}`, rank]);
        await insert(`INSERT INTO "Character" (id, "userId", name, class, spec, "raidRole", "isMain", rank) VALUES ($1, $2, $3, $4, $5, $6, true, $7)`,
          [`wt622-char-${key}`, `wt622-user-${key}`, name, wowClass, spec, raidRole, rank]);
      }
      await raid('wt622-raid-old', 'Walkthrough 622 — old shapes', now + 4 * 24 * HOUR);
      // The old site answers a raider with no roster row yet as Bench, so the answers for this one
      // wait until a tick has given every roster member their row.
      await raid('wt622-raid-old-2', 'Walkthrough 622 — old shapes 2', now + 5 * 24 * HOUR);
      // A raider an officer benched on the old raid page: the only answer the bot's API can't make.
      await insert(`INSERT INTO "Signup" (id, "raidId", "userId", "characterId", response, standing, source, "updatedAt") VALUES ($1, $2, $3, $4, 'ACCEPT', 'BENCH', 'WEB', now())`,
        ['wt622-signup-old-dps-c', 'wt622-raid-old', 'wt622-user-dps-c', 'wt622-char-dps-c']);
    } else {
      await raid('wt622-raid-new', 'Walkthrough 622 — new site', now + 3 * 24 * HOUR);
      // Lock-in (24 hours before the start) comes 15 minutes from now; Quill Ashgrove is core.
      await raid('wt622-raid-lockin', 'Walkthrough 622 — lock-in', now + 24 * HOUR + 15 * 60_000);
      await insert(`INSERT INTO "RaidCore" (id, "raidId", "characterId", "userId") VALUES ($1, $2, $3, $4)`,
        ['wt622-core-lockin-tank-a', 'wt622-raid-lockin', 'wt622-char-tank-a', 'wt622-user-tank-a']);
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    await db.end();
  }
  console.log(`Inserted ${inserted.length}: ${inserted.join(', ') || 'nothing new'}`);
}

main().catch((error: Error) => { console.error(error.message); process.exit(1); });
