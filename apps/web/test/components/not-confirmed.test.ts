// Every page that saves, against an API that saves and whose answer is then lost: the page says it is not known, links
// to where the person can look, keeps what was typed, and never says "Nothing was saved". When the API says the change
// was not made, each page keeps its old words. Rendered by Astro's container; every name is made up.
import { readFileSync, readdirSync } from 'node:fs';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ reads: {} as Record<string, unknown>, fail: undefined as unknown, sent: [] as { call: string; args: unknown[] }[] }));
const api = vi.hoisted(() => () =>
  new Proxy({}, {
    get: (_t, name: string) =>
      name === 'then' ? undefined : (...args: unknown[]) => {
        if (name in fake.reads) return Promise.resolve(fake.reads[name]);
        fake.sent.push({ call: name, args });
        return Promise.reject(typeof fake.fail === 'function' ? (fake.fail as (rpc: string) => unknown)(name) : fake.fail);
      },
  }));
const reader = { reader: { bearer: 'x' }, lapsed: false };
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({ tokens: { get: () => undefined }, now: () => 1_798_000_000 }) }));
vi.mock('../../src/lib/api/editor', async (actual) => ({ ...(await actual<object>()), editorApi: api, editorReader: () => reader }));
vi.mock('../../src/lib/api/officer-events', async (actual) => ({ ...(await actual<object>()), officerEventsApi: api }));
vi.mock('../../src/lib/api/officer-pictures', async (actual) => ({ ...(await actual<object>()), officerPicturesApi: () => new Proxy(api(), { get: (calls, name) => (name === 'takesDown' ? true : Reflect.get(calls, name)) }) }));
vi.mock('../../src/lib/api/membership', async (actual) => ({ ...(await actual<object>()), membershipApi: api, sessionReader: () => reader }));
vi.mock('../../src/lib/api/officer', async (actual) => ({ ...(await actual<object>()), officerApi: api, officerReader: () => reader }));

import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Area, EventCategory, EventOccurrenceSchema, EventSeriesSchema, EventVisibility, OccurrenceStatus } from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import { PictureSetVersionSchema } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { ApiUnavailable } from '../../src/lib/api/client';
import { AlreadyMade, FormUsed } from '../../src/lib/api/editor';
import { NotConfirmed } from '../../src/lib/api/saving';

const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const OFFICE = { id: '11111111-1111-4111-8111-111111111111', slug: 'president', title: 'President' };
const HASH = 'a'.repeat(64);
const AT = '/officer-area';
const version = (more = {}) => ({ id: 'v1', number: 1, status: 'draft', title: 'Lunch moves', summary: '', visibility: 'public', markup: 'Hello', markupWithheld: false, contentHash: new Uint8Array(32), targets: { website: true, newsletter: false, email: false }, editionId: '', printAsIs: false, onBehalfOf: '', callerMayApprove: true, callerMayPublish: true, approvedAsLabel: '', approvalKindSelf: false, sendBackNote: '', callerEdited: false, ...more });
const item = (more = {}, state = 'draft') => ({ id: ID, slug: 'lunch-moves', kind: 'announcement', officeId: OFFICE.id, state, working: version(more) });
const links = { linksSha256: new Uint8Array(32), links: [] };
const START = new Date('2027-01-09T18:00:00Z');
const event = create(EventOccurrenceSchema, { id: ID, title: 'Picnic', startsAt: timestampFromDate(START), localDate: { year: 2027, month: 1, day: 9 }, status: OccurrenceStatus.SCHEDULED, visibility: EventVisibility.PUBLIC, ownerOfficeId: OFFICE.id });
const series = create(EventSeriesSchema, { id: ID, slug: 'lunch', title: 'Lunch', category: EventCategory.LUNCH, recurrence: 'FREQ=WEEKLY;BYDAY=WE', cadenceLabel: 'Every Wednesday', defaultStart: { hours: 11, minutes: 30 }, area: Area.OKALOOSA, hostOfficeId: OFFICE.id, visibility: EventVisibility.PUBLIC, active: true, startsOn: { year: 2027, month: 1, day: 6 } });
const offices = [OFFICE];
const EDITION = { id: ID, title: 'Pensa Mensa', kind: 'regular', status: 'collecting', volume: 31, issueNumber: 1, periodStart: '2027-02-01', periodEnd: '2027-03-31' };
const signup = { requestId: ID, displayName: 'Wren Waiting', email: 'wren@example.org', firstName: 'Wren', lastName: 'Waiting', membershipNumber: '000033001', route: 'signup', verification: 'unchecked', handApproval: 'open' };
const queue = { signupQueue: { requests: [signup], lateChecks: [] }, listRejectedSignups: [] };
const EVENT_FORM = { title: 'Picnic', date: '2027-01-09', time: '12:00', status: 'scheduled', statusNote: '', venue: '', detail: 'Bring a chair.', url: '', visibility: 'public', office: OFFICE.id };

const SERIES_FORM = { step: 'save', title: 'Lunch', kind: 'lunch', repeat: 'weekly', 'day-WE': 'on', ends: 'never', startsOn: '2027-02-03', time: '11:30', length: '60', venue: '', area: 'okaloosa', description: '', visibility: 'public', office: OFFICE.id };

const OTHER = '7b1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const setOf = { working: create(PictureSetVersionSchema, { versionId: 'v', stamp: { updatedAt: { seconds: 5n } }, pictures: [{ pictureId: ID }, { pictureId: OTHER }] }) };
const PICTURES = { offices, getWorkingItem: { ...item({ title: 'Lunch, October' }), kind: 'picture_set' }, set: setOf, rule: { setsOpen: true }, series: [] };
const BASE = '5.000000000';

interface Save {
  page: string;
  what?: string;
  form: Record<string, string>;
  reads?: Record<string, unknown>;
  /** The saving call that must have been sent. */
  call: string;
  done?: string;
  href: string | RegExp;
  /** Something typed that must still be on the page. */
  kept?: string;
}
const SAVES: Save[] = [
  { page: 'officer-area/events/new', form: { ...EVENT_FORM }, reads: { offices, venues: [] }, call: 'saveOccurrence', href: `${AT}/events/${ID}`, kept: 'Bring a chair.' },
  { page: 'officer-area/events/[id]', form: EVENT_FORM, reads: { offices, venues: [], series: [], occurrence: event }, call: 'saveOccurrence', href: `${AT}/events/${ID}`, kept: 'Bring a chair.' },
  { page: 'officer-area/events/series/[id]', what: 'a stop', form: { step: 'stop-confirmed' }, reads: { offices, venues: [], series: [series], occurrences: [] }, call: 'saveSeries', href: `${AT}/events/series/${ID}` },
  { page: 'officer-area/news/new', form: { kind: 'announcement', office: OFFICE.id, title: 'Lunch moves' }, reads: { offices }, call: 'createItem', href: `${AT}/news`, kept: 'Lunch moves' },
  { page: 'officer-area/news/[id]', form: { title: 'Lunch moves again', summary: '', visibility: 'public', markup: 'Typed just now.', base: '1' }, reads: { offices, getWorkingItem: item() }, call: 'saveDraft', href: `${AT}/news/${ID}`, kept: 'Typed just now.' },
  { page: 'officer-area/news/[id]/preview', form: { website: 'yes' }, reads: { offices, getWorkingItem: item(), previewWorkingItem: { title: 'Lunch moves', summary: '', problems: [] }, listOpenEditions: [] }, call: 'markReady', done: 'sent', href: `${AT}/news` },
  { page: 'officer-area/approvals/[id]', what: 'approve', form: { step: 'approve', hash: HASH, links_hash: '0'.repeat(64) }, reads: { offices, getWorkingItem: item({ status: 'ready' }), getItemLinks: links, listItemHistory: [], previewWorkingItem: { title: 'L', summary: '', problems: [] }, listOpenEditions: [] }, call: 'approve', done: 'approved', href: `${AT}/approvals/${ID}` },
  { page: 'officer-area/approvals/[id]', what: 'send back', form: { step: 'send-back', note: 'Please add the time.' }, reads: { offices, getWorkingItem: item({ status: 'ready' }), getItemLinks: links, listItemHistory: [], previewWorkingItem: { title: 'L', summary: '', problems: [] }, listOpenEditions: [] }, call: 'sendBack', done: 'sent back', href: `${AT}/approvals/${ID}`, kept: 'Please add the time.' },
  { page: 'officer-area/approvals/[id]/publish', form: { hash: HASH }, reads: { offices, getWorkingItem: item({ status: 'cleared' }), listItemHistory: [] }, call: 'publish', done: 'published', href: `${AT}/approvals/${ID}` },
  { page: 'officer-area/approvals/[id]/take-down', form: {}, reads: { offices, getWorkingItem: { ...item({}, 'published'), live: version() } }, call: 'withdraw', done: 'taken down', href: `${AT}/approvals/${ID}` },
  { page: 'officer-area/issues/new', form: { title: 'Pensa Mensa', kind: 'regular', volume: '31', number: '1', start: '2027-02-01', end: '2027-03-31', deadline: '' }, call: 'createEdition', href: `${AT}/issues`, kept: 'Pensa Mensa' },
  { page: 'officer-area/issues/[id]/proof', form: { copy: 'members' }, call: 'buildProof', done: 'asked for', href: `${AT}/issues/${ID}` },
  { page: 'officer-area/issues/[id]/finals', form: {}, call: 'remakeFinals', done: 'asked for', href: `${AT}/issues/${ID}` },
  { page: 'officer-area/issues/[id]/freeze', form: { confirm: 'yes', members_hash: HASH, public_hash: HASH }, call: 'freezeEdition', done: 'frozen', href: `${AT}/issues/${ID}` },
  { page: 'officer-area/issues/[id]/publish', form: { confirm: 'yes' }, call: 'publishEdition', done: 'published', href: `${AT}/issues/${ID}/publish` },
  { page: 'officer-area/issues/[id]/sign', what: 'told', form: { step: 'told', request: ID, how: 'phone' }, call: 'recordSignoffTold', done: 'recorded', href: `${AT}/issues/${ID}/sign` },
  { page: 'officer-area/issues/[id]/sign', what: 'ask', form: { step: 'ask', members_hash: HASH, public_hash: HASH }, call: 'openSignoff', done: 'asked for', href: `${AT}/issues/${ID}/sign` },
  { page: 'officer-area/issues/choices', form: { do: 'remove', id: ID, token: HASH }, call: 'removeLayoutPreference', done: 'removed', href: `${AT}/issues/choices` },
  { page: 'officer-area/figures/[id]/treasurer', form: { period: 'January 2027', beginning: '100.00', deposits: '10.00', checks: '5.00', ending: '105.00' }, reads: { getTreasurerReport: { edition: EDITION } }, call: 'saveTreasurerReport', href: `${AT}/figures/${ID}/treasurer`, kept: 'January 2027' },
  { page: 'officer-area/figures/[id]/membership', form: { period: 'January 2027', entered: '1', exited: '2', total: '300' }, reads: { getMembershipStats: { edition: EDITION } }, call: 'saveMembershipStats', href: `${AT}/figures/${ID}/membership`, kept: 'January 2027' },
  { page: 'officer-area/sign-ups', what: 'approve', form: { decision: 'approve', request: ID, confirmed: 'yes' }, reads: queue, call: 'approveSignup', done: 'approved', href: `${AT}/sign-ups` },
  { page: 'officer-area/sign-ups', what: 'reject', form: { decision: 'reject', request: ID, confirmed: 'yes' }, reads: queue, call: 'rejectSignup', done: 'rejected', href: `${AT}/sign-ups` },
  { page: 'officer-area/member-records', what: 'erase', form: { action: 'erase', request: ID, confirmed: 'yes' }, reads: { listSignupRecords: [] }, call: 'eraseSignup', done: 'erased', href: `${AT}/member-records` },
  { page: 'officer-area/member-records', what: 'the officer tools', form: { action: 'tools', request: ID, confirmed: 'yes' }, reads: { listSignupRecords: [] }, call: 'giveOfficerToolsBack', done: 'given back', href: `${AT}/member-records` },
  { page: 'officer-area/member-records', what: 'a number', form: { action: 'correct', step: 'apply', request: ID, membershipNumber: '000033009', reason: 'typed_wrong' }, reads: { listSignupRecords: [] }, call: 'correctMembershipNumber', done: 'corrected', href: `${AT}/member-records` },
  { page: 'officer-area/approval-rules', form: { step: 'apply', scope: 'content', rule: 'one_approver', reason: 'Vacation', revision: '' }, reads: { getApprovalRules: [] }, call: 'setApprovalRule', href: `${AT}/approval-rules` },
  { page: 'officer-area/pictures/new', form: { title: 'Lunch in October' }, reads: { offices, rule: { setsOpen: true } }, call: 'createItem', href: `${AT}/pictures`, kept: 'Lunch in October' },
  { page: 'officer-area/pictures/[id]', form: { do: 'later', picture: ID, base: BASE }, reads: PICTURES, call: 'save', href: `${AT}/pictures/${ID}` },
  { page: 'officer-area/pictures/[id]/[picture]', form: { base: BASE, caption: 'Typed just now' }, reads: PICTURES, call: 'save', href: `${AT}/pictures/${ID}`, kept: 'Typed just now' },
  { page: 'officer-area/pictures/[id]/preview', form: { base: BASE }, reads: PICTURES, call: 'markReady', done: 'sent', href: `${AT}/pictures/${ID}` },
  { page: 'officer-area/pictures/rule', form: { people: 'agreed_only', names: 'none' }, reads: { rule: { setsOpen: true } }, call: 'setRule', href: `${AT}/pictures/rule` },
  { page: 'officer-area/pictures/take-down/[picture]', form: { reason: 'asked' }, call: 'takeDown', done: 'taken down', href: '/' },
  { page: 'account', what: 'the names', form: { form: 'profile', firstName: 'Wren', lastName: 'Newname' }, reads: { getMyStanding: { officerTools: 'none' } }, call: 'updateMyProfile', href: '/account' },
  { page: 'account', what: 'a sign-up', form: { firstName: 'Wren', lastName: 'Waiting', membershipNumber: '000033001' }, reads: { getMyStanding: { officerTools: 'none' } }, call: 'submitSignup', href: '/account' },
];

const PAGES = import.meta.glob('../../src/pages/**/*.astro');
const session = { sid: 's', sub: 'sunny', name: 'Sunny Madeup', groups: ['nwfl-users', 'nwfl-admin', 'nwfl-officers', 'nwfl-webmaster', 'nwfl-office-president', 'nwfl-office-editor', 'nwfl-office-member-at-large'], enrolee: true, officer: true, exp: 4102444800 };
let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
  // Every page is loaded here, so no test's own time pays for it.
  for (const page of new Set(SAVES.map((save) => save.page))) await PAGES[`../../src/pages/${page}.astro`]!();
}, 120_000);
beforeEach(() => {
  fake.sent = [];
  vi.useFakeTimers({ now: new Date('2026-12-23T18:00:00Z'), toFake: ['Date'] });
  return () => void vi.useRealTimers();
});

async function post(page: string, form: Record<string, string>, reads: Record<string, unknown> = {}, id = ID, query = /new$/.test(page) || id === 'new' ? `?form=${ID}` : '') {
  return open(page, reads, id, query, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
}
async function open(page: string, reads: Record<string, unknown>, id: string, query: string, init: RequestInit = {}) {
  fake.reads = reads;
  const { default: component } = (await PAGES[`../../src/pages/${page}.astro`]!()) as { default: Parameters<AstroContainer['renderToResponse']>[0] };
  const request = new Request(`https://example.org/${page.replace('[id]', id).replace('[picture]', id)}${query}`, init);
  const res = await container.renderToResponse(component, { request, params: { id: page.includes('[id]') ? id : undefined, picture: page.includes('[picture]') ? id : undefined }, locals: { session } as never });
  const html = await res.text();
  const main = /<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? html;
  const words = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
  const alert = [...main.matchAll(/<p[^>]*role="alert"[^>]*>([\s\S]*?)<\/p>/g)].map((m) => m[1] as string);
  return { status: res.status, location: res.headers.get('location'), main, text: words(main), alerts: alert.map(words), alertHtml: alert.join('\n') };
}
const sentence = (done = 'saved') => `We could not confirm that this was ${done}. Please look first, then try again only if it ${done === 'saved' ? 'is missing' : 'was not'}.`;
const SAYS_NOT = /Nothing (was|is) (saved|changed|made|frozen|published|asked|removed|sent)|It was not|No proof was built|temporarily unavailable/;

describe.each(SAVES.map((s) => [`${s.page}${s.what ? `, ${s.what}` : ''}`, s] as const))('%s', (_name, s) => {
  it('its answer lost: says so, links to where to look, keeps what was typed', async () => {
    fake.fail = (rpc: string) => new NotConfirmed(rpc);
    const page = await post(s.page, s.form, s.reads);
    expect(fake.sent.map((c) => c.call)).toContain(s.call);
    expect(page.alerts.filter((a) => a.startsWith(sentence(s.done)))).toHaveLength(1);
    expect(page.alertHtml).toContain(`<a href="${s.href}" target="_blank" rel="noopener">`);
    expect(page.alerts.join(' ')).toContain('(opens a new tab)');
    expect(page.alerts.join(' ')).not.toMatch(SAYS_NOT);
    expect(page.status).toBe(503);
    if (s.kept !== undefined) expect(page.main).toContain(s.kept);
  });

  it('the API says it was not made: the old words, and no such link', async () => {
    fake.fail = (rpc: string) => new ApiUnavailable(rpc);
    const page = await post(s.page, s.form, s.reads);
    expect(page.status).toBe(503);
    expect(page.text).not.toContain('We could not confirm');
    expect(page.text).toMatch(/Nothing was|It was not|No proof was|temporarily unavailable/);
  });
});

describe('a form for something new', () => {
  const V4 = /<form method="post" action="[^"?]*\?form=([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})"/;
  const NEW = [['events/new', 'new'], ['events/series/[id]', 'new'], ['news/new', 'new']] as const;
  const READS = { offices, venues: [], series: [], occurrences: [] };
  const idOf = (main: string) => V4.exec(main)?.[1];
  const [EVENT, , , PIECE] = SAVES as [Save, Save, Save, Save];

  it.each([['an event', EVENT], ['a piece', PIECE]])('%s: the id goes with the save, stays on the form shown again, and one that is none is made new', async (_n, s) => {
    fake.fail = (rpc: string) => new NotConfirmed(rpc);
    expect(idOf((await post(s.page, s.form, s.reads)).main)).toBe(ID);
    expect(fake.sent.at(-1)?.args.some((a) => (a as { newId?: string }).newId === ID)).toBe(true);
    const other = idOf((await post(s.page, s.form, s.reads, ID, '?form=x')).main);
    expect(other).toMatch(/^[0-9a-f-]{36}$/);
    expect(other).not.toBe(ID);
    expect(idOf((await post(s.page, { ...s.form, title: '' }, s.reads)).main)).toBe(ID);
  });

  it.each(NEW)('%s: opened, it goes on to an address with an id of its own, which Back and a reload then hold', async (page, id) => {
    const first = await open(`officer-area/${page}`, READS, id, '');
    const at = `${AT}/${page.replace('[id]', id)}`;
    expect(first.status).toBe(303);
    expect(first.location).toMatch(new RegExp(`^${at}\\?form=[0-9a-f-]{36}$`));
    const query = first.location!.slice(at.length);
    for (let n = 0; n < 2; n += 1) expect(`?form=${idOf((await open(`officer-area/${page}`, READS, id, query)).main)}`).toBe(query);
    expect((await open(`officer-area/${page}`, READS, id, '')).location).not.toBe(first.location);
    for (const bad of ['?form=', '?form=x', `?form=${ID.toUpperCase()}`]) expect((await open(`officer-area/${page}`, READS, id, bad)).status, bad).toBe(303);
  });

  it.each([['an event', EVENT.page, ID, EVENT.form], ['a recurring event', 'officer-area/events/series/[id]', 'new', SERIES_FORM], ['a piece', PIECE.page, ID, PIECE.form]] as const)('%s whose id is in use for something else: the text stays, and the form holds a fresh id', async (_n, page, id, form) => {
    fake.fail = (rpc: string) => new FormUsed(rpc);
    const again = await post(page, form, READS, id);
    expect(again.status).toBe(409);
    expect(again.alerts).toEqual(['Nothing is saved yet: this form was used before. What you typed is still here. To add it as a new entry, press the button at the end of the form.']);
    expect(again.main).toContain(form.title);
    expect(idOf(again.main)).toBeDefined();
    expect(idOf(again.main)).not.toBe(ID);
  });

  it('an event sent again as it was: on to the event, which is there once', async () => {
    fake.fail = new AlreadyMade('SaveOccurrence', create(EventOccurrenceSchema, { ...event, detail: 'Bring a chair.' }));
    expect(await post(EVENT.page, EVENT.form, EVENT.reads)).toMatchObject({ status: 303, location: `${AT}/events/${ID}?saved=already` });
  });

  it('an event sent again changed: nothing new, the first one named and linked, what was typed kept, and a fresh id', async () => {
    fake.fail = new AlreadyMade('SaveOccurrence', create(EventOccurrenceSchema, { ...event, title: 'Picnic', detail: 'Other words' }));
    const page = await post(EVENT.page, EVENT.form, EVENT.reads);
    expect(page.status).toBe(409);
    expect(page.alerts).toEqual([`Nothing new was saved. You already used this form to add “Picnic”. What you typed is still here. To change that one, open it. To add this as a new event, press the button at the end of the form. Open that event (opens a new tab)`]);
    expect(page.main).toContain('Bring a chair.');
    expect(idOf(page.main)).not.toBe(ID);
    expect(idOf(page.main)).toBeDefined();
  });

  describe('a recurring event', () => {
    const reads = { offices, venues: [], series: [], occurrences: [] };
    const add = (form = {}) => post('officer-area/events/series/[id]', { ...SERIES_FORM, ...form }, reads, 'new');

    it('its answer lost, then sent again: the id is the same, and it goes on to the list', async () => {
      fake.fail = (rpc: string) => new NotConfirmed(rpc);
      const page = await add();
      expect(page.alerts).toEqual([`${sentence()} Look for this recurring event (opens a new tab) If that page is not found, press the button again: it will not be added twice.`]);
      expect(page.alertHtml).toContain(`href="${AT}/events/series/${ID}"`);
      expect(idOf(page.main)).toBe(ID);
      const { args } = fake.sent.at(-1)!;
      expect(args.at(-1)).toBe(ID);
      fake.fail = new AlreadyMade('SaveSeries', create(EventSeriesSchema, { ...(args[1] as object), id: ID }));
      expect(await add()).toMatchObject({ status: 303, location: `${AT}/events?series=already` });
      const other = await add({ title: 'Dinner' });
      expect(other.status).toBe(409);
      expect(other.alerts[0]).toContain('You already used this form to add “Lunch”.');
      expect(idOf(other.main)).not.toBe(ID);
    });
  });

  it.each([['an event', EVENT.page, ID, EVENT.form], ['a recurring event', 'officer-area/events/series/[id]', 'new', SERIES_FORM], ['a piece', PIECE.page, ID, PIECE.form]] as const)('%s: the choice shown again, as Back shows it, holds the same next id, so a press on each adds one', async (_n, page, id, form) => {
    const made = page === EVENT.page ? create(EventOccurrenceSchema, { ...event, title: 'Autumn' }) : page === PIECE.page ? item({ title: 'Autumn' }) : create(EventSeriesSchema, { ...series, title: 'Autumn' });
    for (const used of [new AlreadyMade('x', made as never), new FormUsed('x')]) {
      fake.fail = used;
      const next = [await post(page, form, READS, id), await post(page, form, READS, id)].map((p) => idOf(p.main));
      expect(next[0]).toBeDefined();
      expect(next[0]).not.toBe(ID);
      expect(next[1]).toBe(next[0]);
    }
  });

  it.each([['an event', EVENT.page, ID, EVENT.form, 'detail'], ['a recurring event', 'officer-area/events/series/[id]', 'new', SERIES_FORM, 'description'], ['a piece', PIECE.page, ID, PIECE.form, 'title']] as const)('%s: an old address used again and again takes one more press each time, not one for every earlier use', async (_n, page, id, form, field) => {
    fake.fail = new FormUsed('x');
    const next = async (text: string) => idOf((await post(page, { ...form, [field]: text }, READS, id)).main);
    const [first, other] = [await next('One'), await next('Two')];
    expect(other).not.toBe(first);
    vi.setSystemTime(new Date('2027-01-05T18:00:00Z'));
    expect(await next('One')).not.toBe(first);
    // Late in the evening, Central: the same day still, though not in Greenwich.
    vi.setSystemTime(new Date('2027-01-06T05:30:00Z'));
    const evening = await next('One');
    vi.setSystemTime(new Date('2027-01-05T23:30:00Z'));
    expect(await next('One')).toBe(evening);
  });

  it('six events from one old address, against an API that keeps them: one press for the first, two for each other; pressed again, there once', async () => {
    const kept = new Map<string, string>();
    const press = async (title: string, query: string) => {
      fake.sent = [];
      fake.fail = () => {
        const newId = (fake.sent[0]!.args[2] as { newId: string }).newId;
        const before = kept.get(newId);
        if (before !== undefined) return new AlreadyMade('SaveOccurrence', create(EventOccurrenceSchema, { ...event, detail: 'Bring a chair.', id: newId, title: before }));
        kept.set(newId, title);
        return new NotConfirmed('SaveOccurrence');
      };
      return post(EVENT.page, { ...EVENT.form, title }, READS, ID, query);
    };
    const presses = async (title: string) => {
      let query = `?form=${ID}`;
      for (let n = 1; ; n += 1) {
        const page = await press(title, query);
        if (page.status !== 409) return n;
        query = `?form=${idOf(page.main)}`;
      }
    };
    const titles = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'];
    const needed: number[] = [];
    for (const title of titles) needed.push(await presses(title));
    expect(needed).toEqual([1, 2, 2, 2, 2, 2]);
    // The choice page shown again by Back, and its button pressed again.
    await presses('Two');
    expect([...kept.values()]).toEqual(titles);
  });

  it('an old address opened again weeks later, and used for another event: names the first, then adds the new one under an id of its own', async () => {
    const opened = await open(EVENT.page, READS, ID, `?form=${ID}`);
    expect([opened.status, idOf(opened.main)]).toEqual([200, ID]);
    expect(opened.main).not.toContain('Picnic');
    fake.fail = new AlreadyMade('SaveOccurrence', create(EventOccurrenceSchema, { ...event, title: 'Autumn picnic' }));
    const named = await post(EVENT.page, EVENT.form, EVENT.reads);
    expect(named.alerts[0]).toContain('You already used this form to add “Autumn picnic”.');
    expect(named.main).toContain('Bring a chair.');
    expect(fake.sent).toHaveLength(1);
    const fresh = idOf(named.main)!;
    fake.fail = (rpc: string) => new NotConfirmed(rpc);
    await post(EVENT.page, EVENT.form, EVENT.reads, ID, `?form=${fresh}`);
    expect(fake.sent.at(-1)?.args.some((a) => (a as { newId?: string }).newId === fresh)).toBe(true);
    expect(fresh).not.toBe(ID);
  });

  it.each([
    ['has text by now', item({ markup: 'Last month.' })],
    ['has a summary by now', item({ summary: 'Last month.' })],
    ['waits for approval', item({ status: 'ready' }, 'ready')],
    ['is published', { ...item({}, 'published'), working: undefined, live: version({ status: 'published' }) }],
    ['is published and worked on again', { ...item({ number: 2 }, 'published'), live: version() }],
    ['was a second version', item({ number: 2 })],
  ])('a piece with the title of one that %s: the choice, never that one opened as if new', async (_what, stored) => {
    fake.fail = new AlreadyMade('CreateItem', stored as never);
    const page = await post(PIECE.page, PIECE.form, PIECE.reads);
    expect([page.status, page.location]).toEqual([409, null]);
    expect(page.alerts[0]).toContain('You already used this form to add “Lunch moves”. What you typed is still here.');
    expect(page.alertHtml).toContain(`href="${AT}/news/${ID}"`);
    expect(page.main).toContain('value="Lunch moves"');
    const fresh = idOf(page.main)!;
    expect(fresh).not.toBe(ID);
    await post(PIECE.page, PIECE.form, PIECE.reads, ID, `?form=${fresh}`);
    expect(fake.sent.at(-1)?.args.some((a) => (a as { newId?: string }).newId === fresh)).toBe(true);
  });

  it('a piece sent again: on to its draft, or, changed, the first one named', async () => {
    fake.fail = new AlreadyMade('CreateItem', item({ markup: '' }) as never);
    expect(await post(PIECE.page, PIECE.form, PIECE.reads)).toMatchObject({ status: 303, location: `${AT}/news/${ID}?made=already` });
    const page = await post(PIECE.page, { ...PIECE.form, title: 'Dinner moves' }, PIECE.reads);
    expect(page.status).toBe(409);
    expect(page.alerts[0]).toContain('You already used this form to add “Lunch moves”.');
    expect(page.main).toContain('Dinner moves');
    expect(idOf(page.main)).not.toBe(ID);
  });
});

it('every page and step that answers a failed save knows a lost answer', () => {
  const root = new URL('../../src/', import.meta.url);
  const files = ['pages', 'lib/editor'].flatMap((dir) => (readdirSync(new URL(dir, root), { recursive: true }) as string[]).map((f) => `${dir}/${f}`)).filter((f) => /\.(astro|ts)$/.test(f) && !f.endsWith('.test.ts'));
  const saves = /\.(create[A-Z]\w*|save(?!Fail)[A-Z]\w*|mark[A-Z]\w*|sendBack\w*|approve\w*|publish\w*|confirmLinks|withdraw|reject\w*|reopen\w*|erase\w*|correctMembership\w*|submitSignup|updateMyProfile|setApprovalRule|freezeEdition|buildProof|remakeFinals|openSignoff|recordSignoff\w*|declareSignoff\w*|signOff\w*|removeLayout\w*|tickReport\w*|giveOfficer\w*)\((reader|deps)/;
  const saving = files.filter((f) => saves.test(readFileSync(new URL(f, root), 'utf8')));
  expect(saving.length).toBeGreaterThan(15);
  // The automatic save of a draft says "Not confirmed yet" for every failure (public/scripts/editor.js).
  expect(saving.filter((f) => !/unconfirmed\(|NotConfirmed/.test(readFileSync(new URL(f, root), 'utf8')))).toEqual(['pages/officer-area/news/[id]/autosave.ts']);
});
