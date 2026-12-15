'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui';
import { RESERVES } from '@/content/reserves';
import { RESERVES_PARAM } from '@/lib/raids';

type ReservesOpenState = {
  open: boolean;
  setOpen: (open: boolean) => void;
};

const ReservesOpenContext = createContext<ReservesOpenState | null>(null);

/** Shares the raid header's reserve trigger with the reserves window further down the page. */
export function ReservesOpen({ children, openOnLoad = false }: { children: ReactNode; openOnLoad?: boolean }) {
  const [open, setOpen] = useState(openOnLoad);

  // The bot link is consumed once, so reloading or returning to this page does not reopen the window.
  useEffect(() => {
    if (!openOnLoad) return;
    const url = new URL(window.location.href);
    url.searchParams.delete(RESERVES_PARAM);
    window.history.replaceState(null, '', url);
  }, [openOnLoad]);

  return <ReservesOpenContext value={{ open, setOpen }}>{children}</ReservesOpenContext>;
}

export function useOptionalReservesOpen(): ReservesOpenState | null {
  return useContext(ReservesOpenContext);
}

export function useReservesOpen(): ReservesOpenState {
  const state = useOptionalReservesOpen();
  if (!state) throw new Error('useReservesOpen must be used inside ReservesOpen.');
  return state;
}

/** The header action is rendered only after the server confirms the viewer has their own target. */
export function ReserveLootButton() {
  const { setOpen } = useReservesOpen();
  return <Button className="w-full md:w-auto" onClick={() => setOpen(true)}>{RESERVES.reserve}</Button>;
}
