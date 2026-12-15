import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { RosterEditor, type EditorMember } from '@/components/roster/RosterEditor';
import type { Rank } from '@/components/ui/Badges';
import { freshLevel } from '@/lib/character-level';
import { db } from '@/lib/db';
import type { Role, WowClass } from '@/lib/design/class-colors';
import { raidLeadConfigured } from '@/lib/rank-rules';
import { getSession } from '@/lib/session';
import { canAccessOfficerArea } from '@/lib/raid-lead';
import { ROSTER_EDITOR_HEAD } from '@/content/roster-editor';

export const metadata: Metadata = {
  title: 'Edit the roster',
  robots: { index: false, follow: false },
};

/**
 * The officer roster editor: everyone in the guild on Discord with their main and rank. The
 * page checks the stored Raid Lead rank; the proxy only knows the Discord access role.
 */
export default async function RosterEditorPage() {
  const session = await getSession();
  if (!session || !(await canAccessOfficerArea(session))) notFound();

  const users = await db.user.findMany({
    where: { inGuild: true, role: { in: ['MEMBER', 'OFFICER'] } },
    select: { id: true, discordName: true, rank: true, characters: { orderBy: [{ isMain: 'desc' }, { name: 'asc' }], select: { id: true, name: true, class: true, spec: true, raidRole: true, level: true, levelCheckedAt: true } } },
    orderBy: { discordName: 'asc' },
  });
  const members: EditorMember[] = users
    .map((u) => {
      const c = u.characters[0];
      return {
        userId: u.id,
        discordName: u.discordName,
        rank: u.rank.toLowerCase() as Rank,
        main: c ? { id: c.id, name: c.name, wowClass: c.class.toLowerCase() as WowClass, spec: c.spec, role: c.raidRole.toLowerCase() as Role, rank: u.rank.toLowerCase() as Rank, level: freshLevel(c) } : null,
        alts: u.characters.slice(1).map((alt) => ({ id: alt.id, name: alt.name, wowClass: alt.class.toLowerCase() as WowClass, spec: alt.spec, role: alt.raidRole.toLowerCase() as Role, rank: u.rank.toLowerCase() as Rank, level: freshLevel(alt) })),
      };
    })
    .sort((a, b) => a.discordName.localeCompare(b.discordName));

  return (
    <div className="flex flex-col gap-6 px-4 pb-12 pt-8 md:px-12 md:pt-11">
      <section className="flex flex-col gap-3">
        <span className="font-eyebrow text-label font-semibold uppercase tracking-[0.28em] text-sand">{ROSTER_EDITOR_HEAD.eyebrow}</span>
        <h1 className="font-display text-[34px] font-medium leading-[1.05] tracking-[-0.02em] md:text-[44px]">{ROSTER_EDITOR_HEAD.title}</h1>
        <p className="max-w-[640px] text-[15px] leading-[1.65] text-fg-2">{session.role === 'officer' ? ROSTER_EDITOR_HEAD.lede : ROSTER_EDITOR_HEAD.raidLeadLede}</p>
      </section>
      <RosterEditor members={members} raidLead={raidLeadConfigured()} rankEditor={session.role === 'officer' ? 'officer' : 'raid_lead'} />
    </div>
  );
}
