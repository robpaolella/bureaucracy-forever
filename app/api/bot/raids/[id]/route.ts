import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { loadPostPing } from '@/lib/post-ping';
import { loadRaidView } from '@/lib/raid-view';
import { authorizeBot, isSnowflake, NO_STORE } from '../../_lib';

/** GET /api/bot/raids/:id[?discordId=] — raid, template, counts, who the first post pings and the viewer's standing (SYNC-SPEC §4). */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = authorizeBot(request);
  if (denied) return denied;
  const { id } = await params;
  const viewer = new URL(request.url).searchParams.get('discordId');
  const view = await loadRaidView(id, isSnowflake(viewer) ? viewer : null);
  const ping = view && (await loadPostPing(db, id));
  if (!view || !ping) return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
  return NextResponse.json({ ...view, ...ping }, { headers: NO_STORE });
}
