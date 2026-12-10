import { describe, expect, it } from 'vitest';
import { ADD_PASSKEY_DEFAULT, accountLinks } from '../account-links.mjs';

const CONFIGURE = 'https://login.nwflmensa.us/flows/-/configure/0b9f3c2e-6a1d-4e8b-9c3f-2d7a5e1b4c60/';
const DIRECT = 'https://login.nwflmensa.us/if/flow/nwfl-passkey-add/';
const PASSKEY_REASON =
  'SITE_PASSKEY_ADD_URL must be https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F, https://login.nwflmensa.us/if/flow/<slug>/ or https://login.nwflmensa.us/flows/-/configure/<stage uuid>/';
const PASSWORD_REASON = 'SITE_PASSWORD_CHANGE_URL must be https://login.nwflmensa.us/flows/-/configure/<stage uuid>/';

describe('accountLinks (PASSKEY-NOTE): the account page’s two links to the sign-in server, from config', () => {
  it('adds a passkey by way of the sign-in server’s sign-in, which comes back to its passkey flow; no password change until one is set', () => {
    expect(ADD_PASSKEY_DEFAULT).toBe('https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F');
    expect(new URL(ADD_PASSKEY_DEFAULT).searchParams.get('next')).toBe('/if/flow/nwfl-passkey-add/');
    expect(accountLinks({})).toEqual({ links: { addPasskey: ADD_PASSKEY_DEFAULT }, refused: [] });
    // An empty value counts as unset.
    expect(accountLinks({ SITE_PASSKEY_ADD_URL: '', SITE_PASSWORD_CHANGE_URL: '' })).toEqual({ links: { addPasskey: ADD_PASSKEY_DEFAULT }, refused: [] });
  });

  it('takes the sign-in-then-passkey address, a flow of its own (the direct passkey flow), or a stage’s configure page for Add a passkey', () => {
    for (const value of [ADD_PASSKEY_DEFAULT, DIRECT, 'https://login.nwflmensa.us/if/flow/nwfl-passkey-setup-2/', CONFIGURE]) {
      expect(accountLinks({ SITE_PASSKEY_ADD_URL: value })).toEqual({ links: { addPasskey: value }, refused: [] });
    }
  });

  it('takes a stage’s configure page, by its uuid, for Change password', () => {
    expect(accountLinks({ SITE_PASSWORD_CHANGE_URL: CONFIGURE })).toEqual({ links: { addPasskey: ADD_PASSKEY_DEFAULT, changePassword: CONFIGURE }, refused: [] });
  });

  const both = [
    ['plain http', 'http://login.nwflmensa.us/if/flow/nwfl-passkey-add/'],
    ['another host', 'https://evil.example.com/if/flow/nwfl-passkey-add/'],
    ['a longer host', 'https://login.nwflmensa.us.example.com/if/flow/nwfl-passkey-add/'],
    ['a sub-host', 'https://x.login.nwflmensa.us/if/flow/nwfl-passkey-add/'],
    ['the site’s own host', 'https://nwflmensa.us/if/flow/nwfl-passkey-add/'],
    ['a capital host', 'https://LOGIN.nwflmensa.us/if/flow/nwfl-passkey-add/'],
    ['a port', 'https://login.nwflmensa.us:8443/if/flow/nwfl-passkey-add/'],
    ['the default port written', 'https://login.nwflmensa.us:443/if/flow/nwfl-passkey-add/'],
    // Assembled at run time, so this file holds no address-shaped text (scripts/made-up-people.mjs).
    ['a user part', ['https://a', 'login.nwflmensa.us/if/flow/nwfl-passkey-add/'].join('@')],
    ['a query on the passkey flow', 'https://login.nwflmensa.us/if/flow/nwfl-passkey-add/?next=https://evil.example.com/'],
    ['an empty query', 'https://login.nwflmensa.us/if/flow/nwfl-passkey-add/?'],
    ['a fragment', 'https://login.nwflmensa.us/if/flow/nwfl-passkey-add/#x'],
    ['a dot segment', 'https://login.nwflmensa.us/if/flow/../admin/'],
    ['an encoded slash', 'https://login.nwflmensa.us/if/flow/a%2Fb/'],
    ['no closing slash', 'https://login.nwflmensa.us/if/flow/nwfl-passkey-add'],
    ['another path', 'https://login.nwflmensa.us/if/admin/'],
    ['the issuer path', 'https://login.nwflmensa.us/application/o/nwfl-site/'],
    ['a configure page with no stage', 'https://login.nwflmensa.us/flows/-/configure//'],
    ['a configure page by a name, not a uuid', 'https://login.nwflmensa.us/flows/-/configure/passkey-setup/'],
    ['a configure page with a capital uuid', 'https://login.nwflmensa.us/flows/-/configure/0B9F3C2E-6A1D-4E8B-9C3F-2D7A5E1B4C60/'],
    ['a configure page with a short uuid', 'https://login.nwflmensa.us/flows/-/configure/0b9f3c2e-6a1d-4e8b-9c3f-2d7a5e1b4c6/'],
    ['a deeper path', 'https://login.nwflmensa.us/if/flow/a/b/'],
    ['capitals in the slug', 'https://login.nwflmensa.us/if/flow/Nwfl-Passkey/'],
    ['a script', 'javascript:alert(1)'],
    ['not a URL', 'login.nwflmensa.us/if/flow/nwfl-passkey-add/'],
    ['white space', ' https://login.nwflmensa.us/if/flow/nwfl-passkey-add/'],
    // A1: the sign-in-then-passkey address, with anything but its own relative next.
    ['an absolute next', 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=https%3A%2F%2Flogin.nwflmensa.us%2Fif%2Fflow%2Fnwfl-passkey-add%2F'],
    ['a next on another host', 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=https%3A%2F%2Fevil.example.com%2F'],
    ['a scheme-relative next', 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2F%2Fevil.example.com%2Fif%2Fflow%2Fnwfl-passkey-add%2F'],
    ['another relative next', 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2Fif%2Fadmin%2F'],
    ['a next with a dot segment', 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2F..%2Fnwfl-passkey-add%2F'],
    ['a next and another parameter', 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F&x=1'],
    ['two nexts', 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F&next=%2F%2Fevil.example.com'],
    ['the next written unencoded', 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=/if/flow/nwfl-passkey-add/'],
    ['the sign-in with a fragment', 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F#x'],
    ['the sign-in on another host', 'https://evil.example.com/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F'],
    ['the next on another flow', 'https://login.nwflmensa.us/if/flow/nwfl-recovery/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F'],
  ] as const;

  for (const [what, value] of both) {
    it(`refuses ${what}, and shows no such link, naming the setting and never the value`, () => {
      const passkey = accountLinks({ SITE_PASSKEY_ADD_URL: value, SITE_PASSWORD_CHANGE_URL: CONFIGURE });
      expect(passkey).toEqual({ links: { changePassword: CONFIGURE }, refused: [PASSKEY_REASON] });
      const password = accountLinks({ SITE_PASSWORD_CHANGE_URL: value });
      expect(password).toEqual({ links: { addPasskey: ADD_PASSKEY_DEFAULT }, refused: [PASSWORD_REASON] });
      expect([...passkey.refused, ...password.refused].join()).not.toContain(value);
    });
  }

  for (const [what, value] of [
    ['a flow (only a configure page changes a password)', DIRECT],
    ['the sign-in-then-passkey address', ADD_PASSKEY_DEFAULT],
  ] as const) {
    it(`refuses ${what} for Change password`, () => {
      expect(accountLinks({ SITE_PASSWORD_CHANGE_URL: value })).toEqual({ links: { addPasskey: ADD_PASSKEY_DEFAULT }, refused: [PASSWORD_REASON] });
    });
  }
});
