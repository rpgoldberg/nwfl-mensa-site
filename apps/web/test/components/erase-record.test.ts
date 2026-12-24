// The step before a record is erased, as the page says it, the API scripted: whom to ask first, what goes, what stays,
// and what is left to do in the sign-in service. Every person is made up.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { expect, it, vi } from 'vitest';

const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const NOW = { on: false, held: false };
const OLD = '7b1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const given: string[] = [];
const RECORD = { requestId: ID, displayName: 'Kai Example', email: 'kai@example.org', firstName: 'Kai', lastName: 'Example', membershipNumber: '000033001', decision: 'approved', status: 'member' };
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({}) }));
vi.mock('../../src/lib/api/membership', async (actual) => ({
  ...(await actual<object>()),
  sessionReader: () => ({ reader: { bearer: 'x' }, lapsed: false }),
  membershipApi: () => ({ listSignupRecords: () => Promise.resolve(NOW.on ? [{ ...RECORD, decidedAt: new Date('2026-12-20T18:00:00Z'), otherRecords: [OLD] }, { requestId: OLD, displayName: 'Kai Old', email: 'old@example.org', decision: 'approved', decidedAt: new Date('2026-11-02T18:00:00Z'), cameBack: true, statusNow: 'member', otherRecords: [ID] }] : [{ ...RECORD, ...(NOW.held ? { officerToolsHeld: true } : {}) }]), giveOfficerToolsBack: (_as: unknown, id: string) => (given.push(id), Promise.resolve()) }),
}));
import { ERASURE_KEEPS } from '../../src/lib/member-records';
import Records from '../../src/pages/officer-area/member-records.astro';
import Privacy from '../../src/pages/privacy.astro';

const session = { sid: 's', name: 'Sunny Madeup', groups: ['nwfl-admin'], enrolee: true, officer: true, exp: 4102444800 };
const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');

it('before the button: ask the member at the address on the record; then what goes, what stays, and the sign-in service', async () => {
  const container = await AstroContainer.create();
  const request = new Request('https://example.org/officer-area/member-records', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ action: 'erase', request: ID }) });
  const html = await (await container.renderToResponse(Records, { request, locals: { session } as never })).text();
  const [before = '', after] = html.split('Yes, erase it');
  expect(after).toBeDefined();
  const text = plain(before);
  expect(text).toContain('Did somebody ask for this from a new sign-in or a new email address? Ask the member first, at the email address on the old record and not at a new one: somebody else could be asking.');
  expect(text).toContain(`This cannot be undone. ${ERASURE_KEEPS} Their member access ends as well.`);
  expect(text).toContain('delete their sign-in account');
  expect(text).toContain('take its officer groups away there');
});

it('an old record of somebody who is a member again: said before the button, that the present one goes too', async () => {
  NOW.on = true;
  const container = await AstroContainer.create();
  const request = new Request('https://example.org/officer-area/member-records', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ action: 'erase', request: OLD }) });
  const [before = ''] = (await (await container.renderToResponse(Records, { request, locals: { session } as never })).text()).split('Yes, erase it');
  NOW.on = false;
  expect(plain(before)).toContain('More than this record: This person is a member again since December 20, 2026. Erasing removes the present account too and cannot be undone.');
  // Every record that goes, by name and value.
  expect(plain(before)).toContain('The name and email address from their sign-in: Kai Old, old@example.org.');
  expect(plain(before)).toContain('Their other record, approved on December 20, 2026, is erased too:');
  expect(plain(before)).toContain('The name and email address from their sign-in: Kai Example, kai@example.org. Their first name and last name: Kai Example. Their membership number: 000033001.');
  expect(plain(before)).toContain('Their member access ends as well.');
});

it('what stays after an erasure is one sentence, the same on the privacy page', async () => {
  const container = await AstroContainer.create();
  expect(plain(await container.renderToString(Privacy, { locals: { session: undefined } as never }))).toContain(ERASURE_KEEPS);
});

it('the officer tools of somebody who came back: off on the card, a step that says what it does, and only then given back', async () => {
  NOW.held = true;
  const container = await AstroContainer.create();
  const url = 'https://example.org/officer-area/member-records';
  const post = (body: Record<string, string>) => container.renderToResponse(Records, { request: new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }), locals: { session } as never });
  const list = await (await container.renderToResponse(Records, { request: new Request(url), locals: { session } as never })).text();
  expect(plain(list)).toContain('Officer tools Off since this person came back');
  expect(list).toContain('Give the officer tools back');
  const step = plain(await (await post({ action: 'tools', request: ID })).text());
  expect(step).toContain('Give the officer tools back?');
  expect(step).toContain('Every officer group their sign-in has in the sign-in service then counts again, at once. Look there first, and take away the groups they should not have.');
  expect(given).toEqual([]);
  const done = await post({ action: 'tools', request: ID, confirmed: 'yes' });
  expect([done.status, done.headers.get('location'), given]).toEqual([303, '/officer-area/member-records?done=tools', [ID]]);
  NOW.held = false;
  expect(await (await container.renderToResponse(Records, { request: new Request(url), locals: { session } as never })).text()).not.toContain('Give the officer tools back');
});
