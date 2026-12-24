// Guest members, over the real API with OFFICER_VERIFY on: an approved member of another local group reads
// what the chapter's own members read (lists, single items, PDFs, search), and nothing else opens with it.
// Every RPC the site may call is swept, so a new one that lets a member in has to be named here first.
// Every name, number and text is made up.
import { createHash } from 'node:crypto';
import type { DescMethod, DescService } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TokenVerifier, VerifiedToken } from '../../src/auth/caller.js';
import { MACHINE_SERVICES } from '../../src/auth/caller.js';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EventService } from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { Health } from '../../src/gen/grpc/health/v1/health_pb.js';
import { SERVED_SERVICES } from '../../src/grpc/routes.js';
import { inTransaction } from '../../src/db/tx.js';
import { recordItems } from '../../src/ledger/ledger.js';
import { textReply } from '../../src/pdf/gate-text.js';
import { drain } from '../../src/pdf/regenerate.js';
import { storeOriginal } from '../../src/pdf/store.js';
import { indexFile } from '../../src/search/pages.js';
import { type Api, insertId, startApi } from '../helpers/api.js';
import { membersSpan, paragraph, publishItem, text } from '../helpers/content.js';
import { live } from '../helpers/pg.js';
import { seedAccount } from '../helpers/standing.js';
import { linesPdf } from '../pdf/fixtures.js';

const CHAPTER = 'Northwest Florida Mensa';
const POWERS = [
  'nwfl-officers',
  'nwfl-admin',
  'nwfl-webmaster',
  'nwfl-membership-approvers',
  ...['publications', 'editor', 'membership', 'treasurer', 'member-at-large', 'president'].map((seat) => `nwfl-office-${seat}`),
];
const person = (subject: string, groups: string[]): VerifiedToken => ({ client: 'site', subject, groups: ['nwfl-members', ...groups], scopes: [], name: 'Robin Madeup', email: `${subject}@example.org` });
const PEOPLE = {
  /** The chapter's own member, no role: the measure of what a member reads. */
  member: person('sub-gr-member', []),
  officer: person('sub-gr-officer', POWERS),
  guest: person('sub-gr-guest', []),
  /** A guest whose token names every role: the grant that would open them was never made. */
  guestHolder: person('sub-gr-holder', POWERS),
  /** The same, whose first name the check did not confirm. */
  guestPartial: person('sub-gr-guest-partial', POWERS),
  /** A guest the Admin granted, whose check confirmed them in full. */
  granted: person('sub-gr-granted', POWERS),
  moving: person('sub-gr-moving', []),
  partial: person('sub-gr-partial', []),
  affiliatePartial: person('sub-gr-affiliate-partial', []),
  unconfirmed: person('sub-gr-unconfirmed', []),
  waiting: person('sub-gr-waiting', []),
  refused: person('sub-gr-refused', []),
  revoked: person('sub-gr-revoked', []),
  lapsed: person('sub-gr-lapsed', []),
  stranger: person('sub-gr-stranger', []),
} satisfies Record<string, VerifiedToken>;
type Who = keyof typeof PEOPLE;
const verifier: TokenVerifier = { verify: (token) => (token in PEOPLE ? Promise.resolve(PEOPLE[token as Who]) : Promise.reject(new Error('unknown token'))) };
const as = (who: Who) => ({ headers: { authorization: `Bearer ${who}` } });

const MEMBERS_LINE = 'Members passage about the kayak';
const PHONE = '850-555-0143';

const plain = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? createHash('sha256').update(v).digest('hex') : v));

/** What a call gives: its code and message, or its answer. A stream's answer is its messages. */
async function outcome(call: () => Promise<unknown> | AsyncIterable<unknown>): Promise<string> {
  try {
    const answer = call();
    if (Symbol.asyncIterator in answer) {
      const messages: unknown[] = [];
      for await (const message of answer) messages.push(message);
      return `ok ${plain(messages)}`;
    }
    return `ok ${plain(await answer)}`;
  } catch (error) {
    const e = ConnectError.from(error);
    return `${Code[e.code]}: ${e.rawMessage}`;
  }
}

describe.skipIf(!live)('Guest members: an approved guest reads what members read, and nothing more opens', () => {
  let api: Api;
  let off: Api;
  const ids: Record<string, string> = {};

  const seed = async (db: Api) => {
    const at = (sub: string, account: Omit<Parameters<typeof seedAccount>[1], 'sub'>) => seedAccount(db.pool, { sub: `sub-gr-${sub}`, ...account });
    const boston = { localGroup: 'Boston Mensa' };
    await at('member', { check: { localGroup: CHAPTER } });
    await at('officer', { route: 'invite', check: { localGroup: CHAPTER } });
    await at('guest', { check: boston });
    await at('holder', { route: 'invite', check: boston });
    await at('guest-partial', { check: { ...boston, firstNameMatched: false } });
    await at('granted', { status: 'affiliate', route: 'admin_grant', check: boston });
    await at('moving', { check: { verification: 'verified_other_group' } });
    await at('partial', { check: { localGroup: CHAPTER, firstNameMatched: false } });
    await at('affiliate-partial', { status: 'affiliate', route: 'admin_grant' });
    await at('unconfirmed', { check: { verification: 'not_found' } });
    await at('waiting', { status: 'pending', verifiedOn: null });
    await at('refused', { status: 'removed', verifiedOn: null });
    await at('revoked', { status: 'removed', check: boston });
    await at('lapsed', { verifiedOn: '2025-08-01', check: boston });
  };

  beforeAll(async () => {
    api = await startApi('nwfl_guest_reads', { verifier, officerVerify: true, search: { perSecond: 100_000, burst: 100_000 } });
    off = await startApi('nwfl_guest_reads_off', { verifier });
    for (const db of [api, off]) {
      await seed(db);
      const office = await insertId(db.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
      if (db === api) ids['office_id'] = office;
      await publishItem(db.pool, { slug: 'members-note', officeId: office, visibility: 'members', title: 'Members note', body: { blocks: [paragraph(text('Whole for members.'))] } });
    }
    const office = ids['office_id'] as string;
    const publish = async (kind: string, slug: string, visibility: 'public' | 'members' | 'officers') => {
      const [open, copy] = [await linesPdf([`Public copy of ${slug}`]), await linesPdf([`Members copy of ${slug}`, `Call ${PHONE}`])];
      const made = await publishItem(api.pool, {
        slug,
        kind,
        officeId: office,
        visibility,
        title: `Title of ${slug}`,
        body: { blocks: [paragraph(text(`Body of ${slug}. `), membersSpan(MEMBERS_LINE))] },
        files: [
          { objectKey: `${slug}-public`, audience: visibility === 'officers' ? 'officers' : visibility, bytes: open },
          { objectKey: `${slug}-members`, audience: visibility === 'officers' ? 'officers' : 'members', bytes: copy },
        ],
      });
      const { rows } = await api.pool.query<{ id: string; object_key: string }>(`SELECT id, object_key FROM stored_file WHERE version_id = $1`, [made.versionId]);
      for (const row of rows) {
        const own = row.object_key.endsWith('-public') ? open : copy;
        await storeOriginal(api.pool, { fileId: row.id, bytes: own, sub: 'sub-officer', groups: ['nwfl-members', 'nwfl-officers'] });
        ids[row.object_key] = row.id;
      }
      await inTransaction(api.pool, (client) => recordItems(client, [made.itemId]));
      ids[slug] = made.itemId;
    };
    await publish('document', 'issue', 'public');
    await publish('article', 'open-article', 'public');
    await publish('article', 'members-article', 'members');
    await publish('minutes', 'minutes', 'members');
    await publish('treasurer_summary', 'treasurer', 'members');
    await publish('minutes', 'board-notes', 'officers');
    await drain(api.worker, { index: (fileId) => indexFile(api.worker, fileId, { text: ({ copy, quotes }) => textReply({ kind: 'text', copy, quotes }) }) });
    ids['edition_id'] = await insertId(
      api.pool,
      `INSERT INTO edition (slug, title, kind, volume, issue_number, period_start, period_end, status) VALUES ('2027-02', 'February 2027', 'regular', 31, 1, '2027-02-01', '2027-03-31', 'drafting') RETURNING id`,
    );
  }, 120_000);

  afterAll(async () => {
    await api?.close();
    await off?.close();
  });

  const content = (db: Api = api) => db.client(ContentService);
  const READS: [string, (who: Who) => Promise<unknown> | AsyncIterable<unknown>][] = [
    ...[ContentKind.UNSPECIFIED, ContentKind.ARTICLE, ContentKind.MINUTES, ContentKind.TREASURER_SUMMARY, ContentKind.DOCUMENT].map(
      (kind): [string, (who: Who) => Promise<unknown>] => [`the list of kind ${ContentKind[kind]}`, (who) => content().listPublishedItems({ kind }, as(who))],
    ),
    ...['open-article', 'members-article', 'minutes', 'treasurer'].map((slug): [string, (who: Who) => Promise<unknown>] => [`the item ${slug}`, (who) => content().getPublishedItem({ slug }, as(who))]),
    ...['issue-members', 'members-article-members', 'minutes-members', 'treasurer-members'].map(
      (key): [string, (who: Who) => AsyncIterable<unknown>] => [`the PDF ${key}`, (who) => content().readFile({ fileId: ids[key] as string }, as(who))],
    ),
    ['a search of the articles', (who) => api.client(SearchService).search({ query: 'kayak' }, as(who))],
    ['a search of the newsletters\' PDFs', (who) => api.client(SearchService).search({ query: 'members copy issue' }, as(who))],
  ];

  it.each(READS)('gives a guest %s exactly as a member gets it, which is more than the public does', async (_name, call) => {
    const member = await outcome(() => call('member'));
    expect(member).toMatch(/^ok /);
    expect(await outcome(() => call('stranger'))).not.toBe(member);
    for (const who of ['guest', 'guestHolder', 'guestPartial'] as const) expect(await outcome(() => call(who)), who).toBe(member);
  });

  it("never gives a guest what only officers read: the item, its PDF, or the original of a members' copy", async () => {
    for (const who of ['member', 'guest', 'guestHolder', 'guestPartial'] as const) {
      expect(await outcome(() => content().getPublishedItem({ slug: 'board-notes' }, as(who))), who).toMatch(/^NotFound/);
      expect(await outcome(() => content().readFile({ fileId: ids['board-notes-public'] as string }, as(who))), who).toMatch(/^NotFound/);
      expect(await outcome(() => content().listPublishedItems({}, as(who))), who).not.toContain('board-notes');
    }
    const file = { fileId: ids['issue-members'] as string };
    expect(await outcome(() => content().readFile(file, as('guest')))).not.toBe(await outcome(() => content().readFile(file, as('officer'))));
  });

  /** The calls a signed-in person makes about their own account; they differ by person, not by standing's reading. */
  const OWN = new Set(['MembershipService/SubmitSignup', 'MembershipService/GetMyAccount', 'MembershipService/UpdateMyProfile']);
  /** Every other call that answers a member with no role. Reading only; one more here is a decision about guests too. */
  const OPEN_TO_MEMBERS = [
    'ContentService/GetFileHead',
    'ContentService/GetLinkTarget',
    'ContentService/GetPublishedItem',
    'ContentService/GetRoster',
    'ContentService/ListPublishedEditions',
    'ContentService/ListPublishedItems',
    'ContentService/ListSignoffWaiting',
    'ContentService/ReadFile',
    'EventService/GetOccurrence',
    'EventService/ListOccurrences',
    'EventService/ListSeries',
    'EventService/ListVenues',
    'SearchService/Search',
  ];
  const machine = new Set(Object.values(MACHINE_SERVICES));
  const swept: [string, DescService, DescMethod][] = SERVED_SERVICES.filter((service) => service !== Health && !machine.has(service.typeName)).flatMap((service) =>
    service.methods.map((method): [string, DescService, DescMethod] => [`${service.name}/${method.name}`, service, method]).filter(([name]) => !OWN.has(name)),
  );

  /** A request with every id field naming something that exists, and nothing else set. */
  const filled = (method: DescMethod): Record<string, unknown> => {
    const real: Record<string, unknown> = { edition_id: ids['edition_id'], item_id: ids['minutes'], file_id: ids['minutes-members'], office_id: ids['office_id'], slug: 'minutes', query: 'kayak', subject: 'sub-gr-moving' };
    const request: Record<string, unknown> = {};
    for (const field of method.input.fields) if (field.name in real && field.fieldKind === 'scalar') request[field.localName] = real[field.name];
    if (method.name === 'GetEditionIssue' || method.name === 'BuildProof') request['audience'] = Audience.MEMBERS;
    return request;
  };
  /** The one message of a call that takes a stream. */
  async function* sent(request: Record<string, unknown>) {
    yield await Promise.resolve(request);
  }
  const callOf = (service: DescService, method: DescMethod, who: Who, request: Record<string, unknown>) =>
    outcome(() =>
      (api.client(service) as unknown as Record<string, (request: unknown, options: unknown) => Promise<unknown>>)[method.localName]!(method.methodKind === 'client_streaming' ? sent(request) : request, as(who)),
    );

  it.each(swept)('%s: a guest, whatever roles their token names, gets what a member with no role gets', async (name, service, method) => {
    for (const request of [{}, filled(method)]) {
      const member = await callOf(service, method, 'member', request);
      for (const who of ['guest', 'guestHolder', 'guestPartial'] as const) expect(await callOf(service, method, who, request), who).toBe(member);
      if (!OPEN_TO_MEMBERS.includes(name)) expect(member).not.toMatch(/^ok /);
      // A stream's refusal has to be the server's own, not a call that never left.
      if (method.methodKind === 'client_streaming') expect(member).toBe('NotFound: item not found');
    }
  });

  it('sweeps every call the site may make, and the open ones are all there', () => {
    expect(swept.length).toBeGreaterThan(70);
    const names = swept.map(([name]) => name);
    expect(OPEN_TO_MEMBERS.filter((name) => !names.includes(name))).toEqual([]);
  });

  it('gives a guest an Admin granted, confirmed in full, the roles their token names, as the chapter\'s own officer', async () => {
    const edition = ids['edition_id'] as string;
    const calls: [string, (who: Who) => Promise<unknown>][] = [
      ['GetIssueChecks', (who) => content().getIssueChecks({ editionId: edition }, as(who))],
      ['GetTreasurerReport', (who) => content().getTreasurerReport({ editionId: edition }, as(who))],
      ['GetEditionLayout', (who) => content().getEditionLayout({ editionId: edition }, as(who))],
      ['GetSignoff', (who) => content().getSignoff({ editionId: edition }, as(who))],
      ['GetWorkingItem', (who) => content().getWorkingItem({ itemId: ids['minutes'] as string }, as(who))],
    ];
    for (const [name, call] of calls) {
      const officer = await outcome(() => call('officer'));
      expect(officer, name).toMatch(/^ok /);
      expect(await outcome(() => call('granted')), name).toBe(officer);
      for (const who of ['guest', 'guestHolder', 'guestPartial'] as const) expect(await outcome(() => call(who)), `${name} ${who}`).toMatch(/^(PermissionDenied|NotFound)/);
    }
  });

  it.each<[string, () => Api, readonly Who[], readonly Who[]]>([
    ['on', () => api, ['member', 'guest', 'partial', 'affiliatePartial', 'unconfirmed'], ['waiting', 'refused', 'revoked', 'lapsed', 'stranger']],
    ['off', () => off, ['member', 'guest', 'partial', 'affiliatePartial', 'unconfirmed'], ['waiting', 'refused', 'revoked', 'lapsed', 'stranger']],
  ])('with the officer check %s, only an account in standing reads the members\' note, whatever its kind', async (_name, db, readers, others) => {
    const reads = async (who: Who) => (await outcome(() => content(db()).listPublishedItems({}, as(who)))).includes('Whole for members.');
    for (const who of readers) expect(await reads(who), who).toBe(true);
    for (const who of others) expect(await reads(who), who).toBe(false);
  });

  it('ends a guest\'s reading with the next request once their access is taken away, on the same token', async () => {
    const file = { fileId: ids['minutes-members'] as string };
    const reads = async () => [
      (await outcome(() => content().listPublishedItems({}, as('moving')))).includes('Whole for members.'),
      (await outcome(() => content().readFile(file, as('moving')))).startsWith('ok '),
      (await outcome(() => api.client(EventService).listVenues({}, as('moving')))).startsWith('ok '),
    ];
    const set = (sql: string) => api.pool.query(`UPDATE member_account SET ${sql} WHERE sub = 'sub-gr-moving'`);
    expect(await reads()).toEqual([true, true, true]);
    await set(`status = 'removed', removed_at = now()`);
    expect(await reads()).toEqual([false, false, true]);
    await set(`status = 'member', removed_at = NULL`);
    expect(await reads()).toEqual([true, true, true]);
    // Past the thirteen months a membership check stands for.
    await set(`verified_on = '2025-08-01'`);
    expect(await reads()).toEqual([false, false, true]);
    await set(`verified_on = '2026-10-01'`);
  });
});
