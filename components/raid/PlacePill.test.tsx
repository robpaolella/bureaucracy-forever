import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { PlacePill } from './PlacePill';

const place = { tone: 'closed' as const, pill: 'Stand-by', text: "Healers are full. You're on stand-by; we'll message you if a slot opens." };

it('shows the pill and the sentence on the raid page', () => {
  const html = renderToStaticMarkup(<PlacePill place={place} />);
  expect(html).toContain('Stand-by');
  expect(html).toContain("Healers are full. You&#x27;re on stand-by; we&#x27;ll message you if a slot opens.");
});

it('shows the pill alone beside a calendar row name', () => {
  const html = renderToStaticMarkup(<PlacePill place={place} sentence={false} />);
  expect(html).toContain('Stand-by');
  expect(html).not.toContain('Healers are full');
});
