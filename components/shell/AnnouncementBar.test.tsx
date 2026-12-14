import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ announcement: null as null | { eyebrow: string; text: string; linkLabel: string; href: string } }));
vi.mock('@/content/home', () => ({
  get ANNOUNCEMENT() {
    return m.announcement;
  },
}));
vi.mock('./SiteShell', () => ({
  SiteShell: ({ above, children }: { above?: ReactNode; children: ReactNode }) => (
    <div data-shell>
      {above}
      <main>{children}</main>
    </div>
  ),
}));
import HomeLayout from '@/app/(home)/layout';

beforeEach(() => {
  m.announcement = null;
});

it('renders no bar and no wrapper when there is no announcement', () => {
  expect(renderToStaticMarkup(<HomeLayout>page</HomeLayout>)).toBe('<div data-shell="true"><main>page</main></div>');
});

it('renders the bar before the page when there is an announcement', () => {
  m.announcement = { eyebrow: 'News', text: 'Sample text', linkLabel: 'Read more', href: '/recruitment' };
  const html = renderToStaticMarkup(<HomeLayout>page</HomeLayout>);
  expect(html).toContain('Sample text');
  expect(html).toContain('href="/recruitment"');
  expect(html.indexOf('Sample text')).toBeLessThan(html.indexOf('<main>'));
});
