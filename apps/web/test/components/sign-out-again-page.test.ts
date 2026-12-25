// The page for a press of Sign out that was not done (server/siteServer.mjs sends it there): it never looks like
// a sign-out that worked, and has the button again. Rendered by Astro's container.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { describe, expect, it } from 'vitest';
import Again from '../../src/pages/sign-out/again.astro';
import { newSession } from '../../server/session.mjs';

const main = (html: string) => /<main[^>]*>(.*)<\/main>/s.exec(html)![1]!;
const text = (html: string) => html.replaceAll('&#39;', "'").replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const page = async (session?: ReturnType<typeof newSession>) => {
  const container = await AstroContainer.create();
  return container.renderToResponse(Again, { request: new Request('https://example.org/sign-out/again'), locals: { session } as never });
};

describe('/sign-out/again', () => {
  it.each([
    ['still signed in', newSession({ sub: 'u', name: 'Alex Sample', groups: ['nwfl-members'] }, 1_800_000_000), 'You are still signed in.'],
    ['whose session is not known here', undefined, 'You may still be signed in.'],
  ])('to a reader %s: 403, says it did not work, and has the button', async (_, session, words) => {
    const res = await page(session);
    expect(res.status).toBe(403);
    const html = main(await res.text());
    expect(text(html)).toContain(`Sign out did not work ${words} Press the button to sign out. Sign out`);
    expect(html).toMatch(/<form method="post" action="\/sign-out"><button class="button" type="submit">Sign out<\/button><\/form>/);
    expect(html).not.toMatch(/signed out/i);
    expect(res.headers.getSetCookie()).toEqual([]);
  });
});
