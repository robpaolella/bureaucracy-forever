import { NextResponse } from 'next/server';
import { fetchForeverPage, isForeverSlug } from '@/lib/foreverchanges';
import { listForeverDungeons, listForeverRaids, mergeForeverPlaces, parseForeverDungeon, type ForeverPlace } from '@/lib/loot-import';
import { withWowheadAdditions } from '@/lib/loot-wowhead-additions';
import { toIdsFile } from '@/lib/loot-load-client';
import { requireLootOfficer } from '../../_loot';
import { jsonBody, NO_STORE } from '../../_officer';

export const maxDuration = 60;

const FALLBACK = 'Try again later, or load a file manually.';
const UNREACHABLE = `Couldn’t reach foreverchanges.pro, or it was too slow. ${FALLBACK}`;
const TOO_LARGE = `foreverchanges.pro sent more than this site will read. ${FALLBACK}`;
const UNKNOWN_SHAPE = `foreverchanges.pro’s page isn’t in a shape this site knows. ${FALLBACK}`;

const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers: NO_STORE });
const pageFailure = (reason: 'unreachable' | 'too-large' | 'blocked') => fail(reason === 'too-large' ? TOO_LARGE : UNREACHABLE, 502);

/**
 * Both indexes, dungeons then raids. Either failing fails the whole list (never half of it), and
 * an index that loads but lists nothing is an unknown shape.
 */
async function readPlaces(): Promise<{ places: ForeverPlace[] } | { failure: NextResponse }> {
  const [dungeonPage, raidPage] = await Promise.all([fetchForeverPage('/dungeons'), fetchForeverPage('/raids')]);
  if (!dungeonPage.ok) return { failure: pageFailure(dungeonPage.reason) };
  if (!raidPage.ok) return { failure: pageFailure(raidPage.reason) };
  const dungeons = listForeverDungeons(dungeonPage.html);
  const raids = listForeverRaids(raidPage.html);
  if (dungeons.length === 0 || raids.length === 0) return { failure: fail(UNKNOWN_SHAPE, 502) };
  return { places: mergeForeverPlaces(dungeons, raids) };
}

/** GET: { entries: [{ slug, name, section }] }, the dungeons then the raids from foreverchanges.pro's indexes. */
export async function GET() {
  const auth = await requireLootOfficer();
  if ('deny' in auth) return auth.deny;
  const read = await readPlaces();
  if ('failure' in read) return read.failure;
  return NextResponse.json({ entries: read.places }, { headers: NO_STORE });
}

/**
 * POST { slug }: the dungeon's or raid's table in the file format, to preview with the WoW Forever item
 * database. The slug must be on one of the indexes and the site builds the path from the one it
 * came from; officers never send a URL. Nothing is saved.
 */
export async function POST(request: Request) {
  const auth = await requireLootOfficer();
  if ('deny' in auth) return auth.deny;
  const body = (await jsonBody(request) ?? {}) as { slug?: unknown };
  if (!isForeverSlug(body.slug)) return fail('Choose a dungeon or raid.', 400);
  const read = await readPlaces();
  if ('failure' in read) return read.failure;
  const place = read.places.find((p) => p.slug === body.slug);
  if (!place) return fail(`foreverchanges.pro has no dungeon or raid like that. Choose another dungeon or raid, or load a file manually.`, 404);
  const page = await fetchForeverPage(`/${place.section}/${place.slug}`);
  if (!page.ok) return pageFailure(page.reason);
  try {
    const { table, notes } = withWowheadAdditions(parseForeverDungeon(page.html), place.slug);
    return NextResponse.json({ source: 'FOREVER', name: `foreverchanges.pro: ${place.name}`, file: toIdsFile(table), ...(notes && { notes }) }, { headers: NO_STORE });
  } catch (error) {
    return fail(`${place.name} on foreverchanges.pro couldn’t be read: ${(error as Error).message} ${FALLBACK}`, 422);
  }
}
