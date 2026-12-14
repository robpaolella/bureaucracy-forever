import type { ReactNode } from 'react';
import { AnnouncementBar } from '@/components/shell/AnnouncementBar';
import { SiteShell } from '@/components/shell/SiteShell';
import { ANNOUNCEMENT } from '@/content/home';

/** The home page is the shell, plus the announcement bar above the header when there is one (docs/04 § Home). */
export default function HomeLayout({ children }: { children: ReactNode }) {
  return (
    <SiteShell initialSession={undefined} above={ANNOUNCEMENT ? <AnnouncementBar announcement={ANNOUNCEMENT} /> : undefined}>
      {children}
    </SiteShell>
  );
}
