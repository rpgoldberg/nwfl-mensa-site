// PASSKEY-NOTE: the note beside every way in to sign in, and the account page's two links to the sign-in
// server, rendered by Astro's container.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, describe, expect, it } from 'vitest';
import PasswordNote from '../../src/components/PasswordNote.astro';
import SignInLinks from '../../src/components/SignInLinks.astro';

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

/** The words as read: the address's own <wbr> (Address.astro) joins its halves; every other tag is a space. */
const text = (html: string) => html.replaceAll('<wbr>', '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const ADD = 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F';
const CHANGE = 'https://login.nwflmensa.us/flows/-/configure/0b9f3c2e-6a1d-4e8b-9c3f-2d7a5e1b4c60/';
const LINE = 'Opens the Mensa sign-in page; you may be asked for your passkey or code.';

describe('PasswordNote', () => {
  it('says which sign-in to use, then where to write when it is lost: the address is the link’s text', async () => {
    const html = await container.renderToString(PasswordNote);
    expect(text(html)).toBe(
      'This is not your American Mensa password. Use what you set up for this site: your passkey, or your password. Lost your passkey or password? Email admin@nwflmensa.us',
    );
    expect(html).toMatch(/^<div class="notice password-note" role="note"><p><b>This is not your American Mensa password\.<\/b> Use what you set up for this site: your passkey, or your password\.<\/p><p>Lost your passkey or password\? Email <a href="mailto:admin@nwflmensa\.us" aria-label="admin@nwflmensa\.us">admin@<wbr>nwflmensa\.us<\/a><\/p><\/div>$/);
  });
});

describe('SignInLinks (the account page)', () => {
  it('links to Change password and Add a passkey, each with one short line under it that its link names as its description', async () => {
    const html = await container.renderToString(SignInLinks, { props: { links: { addPasskey: ADD, changePassword: CHANGE } } });
    const links = [...html.matchAll(/<a href="([^"]*)" aria-describedby="([^"]*)">([^<]*)<\/a>/g)].map((m) => [m[1], m[2], m[3]]);
    expect(links).toEqual([
      [CHANGE, 'sign-in-link-password-hint', 'Change password'],
      [ADD, 'sign-in-link-passkey-hint', 'Add a passkey'],
    ]);
    for (const id of ['sign-in-link-password-hint', 'sign-in-link-passkey-hint']) {
      expect(html).toContain(`<p class="hint" id="${id}">${LINE}</p>`);
    }
    expect(html).toContain('<h2 id="sign-in-links-title">Your sign-in</h2>');
    expect(html).toContain('data-sign-in-links');
  });

  it('shows no Change password link while its address is not set', async () => {
    const html = await container.renderToString(SignInLinks, { props: { links: { addPasskey: ADD } } });
    expect(html).not.toContain('Change password');
    expect(html).not.toContain('sign-in-link-password-hint');
    expect(html).toContain(`<a href="${ADD}" aria-describedby="sign-in-link-passkey-hint">Add a passkey</a>`);
  });

  it('shows nothing at all with neither address', async () => {
    expect((await container.renderToString(SignInLinks, { props: { links: {} } })).trim()).toBe('');
  });
});
