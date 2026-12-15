import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { EDITOR } from '@/content/roster-editor';
import { CharacterForm } from './CharacterForm';

const initial = { name: 'Red Tape', wowClass: 'warrior' as const, spec: 'Protection', role: 'tank' as const, rank: 'raider' as const };
const submit = vi.fn(async () => null);

function render(props: Partial<Parameters<typeof CharacterForm>[0]> = {}) {
  return renderToStaticMarkup(<CharacterForm initial={initial} submitLabel={EDITOR.save} onSubmit={submit} onCancel={() => {}} {...props} />);
}

describe('CharacterForm', () => {
  it('hides the rank picker for an alt', () => {
    expect(render({ showRank: false })).not.toContain(`>${EDITOR.rank}<`);
  });

  it('offers promotion and removal when editing an alt', () => {
    const html = render({ showRank: false, onMakeMain: () => {}, onRemove: () => {} });
    expect(html).toContain(EDITOR.makeMain);
    expect(html).toContain(EDITOR.remove);
  });

  it('shows a hint under the class field when given one', () => {
    expect(render({ classHint: 'Try an alt.' })).toContain('Try an alt.');
    expect(render()).not.toContain('Try an alt.');
  });

  it('keeps main-character rank editing available', () => {
    expect(render()).toContain(`>${EDITOR.rank}<`);
  });

  it('limits a Raid Lead to the current rank, plus Raider for a Trial', () => {
    const options = (html: string) => [...html.matchAll(/<option value="(\w+)"/g)].map((m) => m[1]);
    const rankOptions = (rank: 'trial' | 'raider', rankEditor: 'officer' | 'raid_lead') =>
      options(render({ initial: { ...initial, rank }, rankEditor, raidLead: true })).filter((v) => ['raid_lead', 'raider', 'trial', 'social'].includes(v));
    expect(rankOptions('trial', 'raid_lead')).toEqual(['raider', 'trial']);
    expect(rankOptions('raider', 'raid_lead')).toEqual(['raider']);
    expect(rankOptions('raider', 'officer')).toEqual(['raid_lead', 'raider', 'trial', 'social']);
    expect(render({ initial: { ...initial, rank: 'raider' }, rankEditor: 'raid_lead' })).toMatch(/<select[^>]*disabled/);
  });
});
