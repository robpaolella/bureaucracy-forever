import { StatusPill } from '@/components/ui';
import type { ViewerPlace } from '@/lib/raid-detail';

/** The member's own place (design 613, "Your place"): a status pill and, on the raid page, the placement sentence. */
export function PlacePill({ place, sentence = true }: { place: ViewerPlace; sentence?: boolean }) {
  return (
    <div id={sentence ? 'my-place' : undefined} className="flex max-w-[440px] flex-col gap-1.5 md:items-end">
      <span>
        <StatusPill tone={place.tone}>{place.pill}</StatusPill>
      </span>
      {sentence && <p className="text-sm text-fg-2 md:text-right">{place.text}</p>}
    </div>
  );
}
