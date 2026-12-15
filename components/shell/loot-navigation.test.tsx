import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ session: null as null | { role: string; loot: boolean; name: string; pendingApplications: number; availabilitySubmitted: boolean; officerAccess?: boolean } }));
vi.mock('./SiteSessionProvider', () => ({ useSiteSession: () => ({ session: m.session }) }));
vi.mock('next/navigation', () => ({ usePathname: () => '/members/loot' }));
vi.mock('@/app/actions/auth', () => ({ signOutAction: vi.fn() }));
import { SiteHeader } from './SiteHeader';
import { MobileNav } from './MobileNav';
it.each([null, 'social', 'member', 'officer'])('gates both menu links for %s with either flag state', (role) => {
  for (const loot of [false, true]) {
    m.session = role ? { role, loot, name: 'Sample', pendingApplications: 0, availabilitySubmitted: true } : null;
    for (const Component of [SiteHeader, MobileNav]) {
      const html = renderToStaticMarkup(<Component />);
      expect(html.includes('href="/members/loot"')).toBe(loot && (role === 'member' || role === 'officer'));
      if (html.includes('href="/members/loot"')) expect(html.indexOf('Raid calendar')).toBeLessThan(html.indexOf('Loot history'));
    }
  }
});
it.each([[null, false], ['social', false], ['member', false], ['member', true], ['officer', true]] as const)('shows the In-game addon link to officers and Raid Leads, for %s with access %s', (role, officerAccess) => {
  for (const loot of [false, true]) {
    m.session = role ? { role, loot, officerAccess, name: 'Sample', pendingApplications: 0, availabilitySubmitted: true } : null;
    for (const Component of [SiteHeader, MobileNav]) {
      const html = renderToStaticMarkup(<Component />);
      const shown = html.includes('href="/officers/addon"');
      expect(shown).toBe(loot && (role === 'officer' || officerAccess));
      if (shown) expect(html.indexOf('Loot tables')).toBeLessThan(html.indexOf('In-game addon'));
    }
  }
});
