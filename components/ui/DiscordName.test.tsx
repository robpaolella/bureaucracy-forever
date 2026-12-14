import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DiscordName } from './DiscordName';

describe('DiscordName', () => {
  it('hides the icon from screen readers and reads the name as "Discord name <name>"', () => {
    const html = renderToStaticMarkup(<DiscordName name="redtape" />);
    expect(html).toContain('<svg');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('<span class="sr-only">Discord name </span>redtape');
  });
});
