// /signed-out says which of the two happened, and no more: back from the provider, signed out; otherwise signed
// out of this site, with one button to sign out of the sign-in page too. Rendered by Astro's container.
import { readFileSync } from 'node:fs';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, describe, expect, it } from 'vitest';
import SignedOutBody from '../../src/components/SignedOutBody.astro';

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});
const text = (html: string) => html.replaceAll('&#39;', "'").replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const render = (props: { ended: boolean; signInPage?: boolean }) => container.renderToString(SignedOutBody, { props });

describe('/signed-out', () => {
  it('back from the provider: signed out, with nothing more to do', async () => {
    const html = await render({ ended: true });
    expect(text(html)).toBe("You're signed out You have signed out of this site. You can sign in again at any time. Go to the home page");
    expect(html).not.toMatch(/class="button|<form/);
  });

  it('otherwise says what is true, with one button, a press of our own Sign out', async () => {
    const html = await render({ ended: false, signInPage: true });
    expect(text(html)).toBe('Signed out of this site You are signed out of this site. The sign-in page may still remember you on this device. Sign out of the sign-in page too You will then see the sign-in page. You need not sign in again. Go to the home page');
    expect(html.match(/class="button/g)).toHaveLength(1);
    // "sign-in" never breaks at its hyphen, however large the text.
    expect(html.match(/<span class="together">sign-in<\/span>/g)).toHaveLength(3);
    expect(text(html.replaceAll('<span class="together">sign-in</span>', ''))).not.toContain('sign-in');
    expect(readFileSync('src/styles/site.css', 'utf8')).toMatch(/^\.together \{ white-space: nowrap; \}$/m);
    expect(html).toContain('<form method="post" action="/sign-out?sign-in-page"><button class="button" type="submit" aria-describedby="sign-in-page-next"><span>Sign out of the <span class="together">sign-in</span> page too</span></button></form>');
  });

  it('with sign-in off: signed out of this site, and no button', async () => {
    const html = await render({ ended: false });
    expect(text(html)).toBe('Signed out of this site You are signed out of this site. Go to the home page');
  });
});
