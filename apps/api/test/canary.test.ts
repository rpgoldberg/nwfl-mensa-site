// THE CANARY (R26, P17, addendum-publishing section 4 rule 7): the evidence
// that members-only content stays in the API's chokepoint.
//
// A random token is seeded into every members-only place there is: a passage
// inside a public item, a members block, a members file attached to it, the
// target of a link whose text is a members passage, a members PDF's text, a whole members item, an
// officers item, a members event series and a members one-off event. Then
// EVERY read RPC the port serves is called with no token, and the token must
// appear in no response and no error. Called as a member, it must appear.
//
// Positive controls (STACK-FIX): each seeded place is read, by itself, by the
// audience allowed to see it, and must show its own marker. A seed that is
// lost or never reaches its place fails the canary instead of leaving the
// public half passing vacuously.
//
// The list of reads is not hand-kept: it is every NO_SIDE_EFFECTS method of
// every served service, and a read without a request here fails the test, so
// a new read RPC cannot ship without passing the canary.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { DescMessage, DescMethod, MessageInitShape } from '@bufbuild/protobuf';
import { MethodOptions_IdempotencyLevel as Idempotency } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Audience } from '../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService, ItemVisibility } from '../src/gen/nwfl/mensa/v1/content_pb.js';
import { EventService } from '../src/gen/nwfl/mensa/v1/event_pb.js';
import { MarkSubjectKind } from '../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { SearchService } from '../src/gen/nwfl/mensa/v1/search_pb.js';
import { PicturePlace, PictureSize } from '../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { SERVED_SERVICES } from '../src/grpc/routes.js';
import { recordAll } from '../src/ledger/ledger.js';
import { type Api, MEMBER, OFFICER, as, dump, fakeVerifier, insertId, startApi } from './helpers/api.js';
import { membersSpan, paragraph, publishItem, text } from './helpers/content.js';
import { live, url, withClient } from './helpers/pg.js';
import { drain } from '../src/pdf/regenerate.js';
import { inputsFor, storeOriginal } from '../src/pdf/store.js';
import { extractAll } from './pdf/extract.js';
import { linesPdf } from './pdf/fixtures.js';

/** The shared people, plus a membership approver without the Membership Officer's office. */
const verifier: typeof fakeVerifier = {
  verify: (token) => (token === 'plain-approver-token' ? Promise.resolve({ client: 'site', subject: 'sub-canary-approver', groups: ['nwfl-members', 'nwfl-membership-approvers'], scopes: [] }) : fakeVerifier.verify(token)),
};
const PLAIN_APPROVER = { headers: { authorization: 'Bearer plain-approver-token' } };

const TOKEN = `canary${randomBytes(8).toString('hex')}`;
// EDITOR A3b: a members event's own address, a URL-borne secret: GetItemLinks lists the office's events, and the link
// gate's refusals name links; the approvers who read at the public's audience (the lone Admin and Webmaster) get neither.
const EVENT_TOKEN = `canaryevent${randomBytes(8).toString('hex')}`;
// What a member typed at sign-up: shown to the verifier and the approvers (PROFILE-ID), to no one else.
const NUMBER = String(randomInt(100_000_000_000, 999_999_999_999));
const LAST_NAME = `Canary${randomBytes(4).toString('hex')}`;
// MEMBERS-PAGE: an approved member's own profile, which GetMember gives the Admin and the Membership Officer alone.
const MEMBER_SUB = 'sub-canary-approved';
const MEMBER_NUMBER = String(randomInt(100_000_000_000, 999_999_999_999));
const MEMBER_LAST = `Approved${randomBytes(4).toString('hex')}`;
// LINKS L4: a link on the members PDF, in its members copy, whose target holds the token.
const LINK_ID = 'canarylinkqqqqqqqqqqqqqqqq';
const RANGE = { from: { year: 2026, month: 10, day: 22 }, to: { year: 2027, month: 1, day: 31 } };

/** The superuser's address on the test's own database. */
const urlForDatabase = (database: string): string => {
  const at = new URL(url as string);
  at.pathname = `/${database}`;
  return at.toString();
};

type Requests = Record<string, () => Array<MessageInitShape<DescMessage>>>;

describe.skipIf(!live)('the members-only canary', () => {
  let api: Api;
  const ids: Record<string, string> = {};

  // Every read of every served service, with the requests that reach the seeded rows.
  const reads: Record<string, Requests> = {
    'nwfl.mensa.v1.EventService': {
      ListOccurrences: () => [RANGE, { ...RANGE, includeCancelled: true }],
      GetOccurrence: () => [{ id: ids['oneOff'] }, { id: `${ids['series'] as string}:2026-11-21` }],
      ListSeries: () => [{}, { includeInactive: true }],
      ListVenues: () => [{ includeInactive: true }],
    },
    'nwfl.mensa.v1.ContentService': {
      ListPublishedItems: () => [{}, { pageSize: 50 }],
      GetPublishedItem: () => [{ slug: 'canary-public' }, { slug: 'canary-link' }, { slug: 'canary-members' }, { slug: 'canary-officers' }],
      GetRoster: () => [{}],
      ListPublishedEditions: () => [{}],
      // PR2a: the edition picker's list, and the Editor's issue in both audiences (refused to the public and a member).
      ListOpenEditions: () => [{}],
      GetEditionIssue: () => [{ editionId: ids['publicItem'], audience: Audience.MEMBERS }, { editionId: ids['publicItem'], audience: Audience.PUBLIC }],
      // NEWS-RENDER R2: the Editor's layout (refused to the public and a member).
      GetEditionLayout: () => [{ editionId: ids['publicItem'] }],
      // NEWS-RENDER R5a: a proof job and its PDF (the Editor's and the Admin's only: refused to the public and a member).
      GetProof: () => [{ editionId: ids['publicItem'], jobId: ids['publicItem'] }],
      ReadProof: () => [{ editionId: ids['publicItem'], jobId: ids['publicItem'] }],
      // NEWS-RENDER R3a: the figure forms and the freeze check (refused to the public and a member).
      GetTreasurerReport: () => [{ editionId: ids['publicItem'] }],
      GetMembershipStats: () => [{ editionId: ids['publicItem'] }],
      GetFreezeCheck: () => [{ editionId: ids['publicItem'] }],
      // COMPOSE C1: what an issue still needs (refused to the public and a member).
      GetIssueChecks: () => [{ editionId: ids['publicItem'] }],
      // COMPOSE C2: the saved layout choices and what one would do (refused to the public and a member).
      ListLayoutPreferences: () => [{}],
      PreviewLayoutPreference: () => [{ editionId: ids['publicItem'] }],
      GetNextEdition: () => [{}],
      // NEWS-RENDER R5b-2: the sign page, the officer home's line and the publish check (refused to the public and a member;
      // the line is empty for a member).
      GetSignoff: () => [{ editionId: ids['publicItem'] }],
      ListSignoffWaiting: () => [{}],
      GetPublishCheck: () => [{ editionId: ids['publicItem'] }],
      ListWorkingItems: () => [{}],
      GetWorkingItem: () => [{ itemId: ids['publicItem'] }],
      ListItemHistory: () => [{ itemId: ids['publicItem'] }],
      PreviewWorkingItem: () => [{ itemId: ids['publicItem'] }],
      // EDITOR A3b: the links of an item with a members passage, and of one whose link target is the secret.
      GetItemLinks: () => [{ itemId: ids['publicItem'] }, { itemId: ids['linkItem'] }],
      ReadFile: () => [{ fileId: ids['pdf'] }],
      GetFileHead: () => [{ fileId: ids['pdf'] }],
      GetLinkTarget: () => [{ linkId: LINK_ID }],
    },
    'nwfl.mensa.v1.MembershipService': {
      GetMyAccount: () => [{}],
      ListSignupRequests: () => [{}],
      // OFFICER-VERIFY: one sign-up's decision state, for the queue's banner.
      GetSignupRequest: () => [{ requestId: ids['signup'] }],
      ListMembers: () => [{}, { recheckDueOnly: true }],
      // MEMBERS-PAGE: one approved member, by the API's id for them (seeded below with a profile of its own).
      GetMember: () => [{ id: createHash('sha256').update(`nwfl-member:${MEMBER_SUB}`, 'utf8').digest('hex') }],
      ListRejectedSignups: () => [{}],
      // PROFILE-ERASE: the Admin's decided sign-ups.
      ListSignupRecords: () => [{}],
    },
    'nwfl.mensa.v1.NewsletterService': {
      ListEditions: () => [{}],
      ListEditionItems: () => [{ editionId: ids['publicItem'] }],
      GetEditionCalendar: () => [{ editionId: ids['publicItem'] }],
      GetEditionRoster: () => [{ editionId: ids['publicItem'] }],
      ExportEdition: () => [{ editionId: ids['publicItem'], audience: Audience.MEMBERS }, { editionId: ids['publicItem'], audience: Audience.PUBLIC }],
    },
    'nwfl.mensa.v1.MembershipVerifierService': {
      ListPendingVerifications: () => [{}],
      // VET: released claims are ids and times only.
      ListReleasedClaims: () => [{}],
    },
    // L-ITEM: the link checker's only; no token and a member are refused.
    'nwfl.mensa.v1.LinkCheckService': {
      ListLinksAwaitingVerdict: () => [{}],
    },
    // SOLO-APPROVE: officers only; they carry no content, so the canary may not appear in them for anyone.
    'nwfl.mensa.v1.ApprovalRuleService': {
      GetApprovalRules: () => [{}],
      ListApprovalRuleChanges: () => [{}, { pageSize: 5 }],
    },
    // Event pictures: the rule is for officers and carries no content.
    'nwfl.mensa.v1.PictureService': {
      GetPictureRule: () => [{}],
      // No picture here: test/pictures/pictures.test.ts holds their own canaries, with a store.
      GetPictureSet: () => [{ itemId: '00000000-0000-4000-8000-00000000abcd' }],
      PreviewPicture: () => [{ pictureId: '00000000-0000-4000-8000-00000000abcd', size: PictureSize.WEBP_512 }],
      GetPlacedPicture: () => [{ place: PicturePlace.HOME }],
      ReadPicture: () => [{ pictureId: '00000000-0000-4000-8000-00000000abcd', size: PictureSize.WEBP_512 }],
    },
    // ARCHIVE-SEARCH S3: the token itself, and the plain words beside it.
    'nwfl.mensa.v1.SearchService': {
      Search: () => [{ query: TOKEN }, { query: 'Picnic or Notice or Officers' }, { query: 'Span or Block or File' }],
    },
    'nwfl.mensa.v1.RedactionPolicyService': {
      GetRedactionPolicy: () => [{}],
      ListRedactionMarks: () => [{ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: ids['publicItem'] }],
    },
  };

  const readMethods = (): DescMethod[] =>
    SERVED_SERVICES.flatMap((service) => service.methods).filter((method) => method.idempotency === Idempotency.NO_SIDE_EFFECTS);

  /** A streamed read (ReadFile): each message, and the text of the PDF it carries as pdf.js reads it. */
  async function streamed(messages: AsyncIterable<unknown>): Promise<string> {
    const parts: string[] = [];
    const chunks: Buffer[] = [];
    for await (const message of messages) {
      parts.push(dump(message));
      const part = (message as { part: { case?: string; value?: unknown } }).part;
      if (part.case === 'chunk') chunks.push(Buffer.from(part.value as Uint8Array));
    }
    if (chunks.length > 0) parts.push(await extractAll(Buffer.concat(chunks)));
    return parts.join('\n');
  }

  /** Every read, every request: the responses and the error messages, as text. */
  async function sweep(options: { headers?: Record<string, string> }): Promise<{ text: string; calls: number; carriers: (marker: string) => string[] }> {
    const parts: string[] = [];
    // PROFILE-ID: which reads answered with a marker, by name.
    const answers: Array<[string, string]> = [];
    for (const method of readMethods()) {
      const before = parts.length;
      const client = api.client(method.parent) as unknown as Record<string, (request: unknown, options: unknown) => Promise<unknown>>;
      const call = client[method.localName] as (request: unknown, options: unknown) => Promise<unknown>;
      for (const request of reads[method.parent.typeName]?.[method.name]?.() ?? []) {
        try {
          if (method.methodKind === 'server_streaming') parts.push(await streamed(call(request, options) as unknown as AsyncIterable<unknown>));
          else parts.push(dump(await call(request, options)));
        } catch (error) {
          const connectError = ConnectError.from(error);
          expect([Code.NotFound, Code.Unimplemented, Code.Unauthenticated, Code.PermissionDenied], `${method.name}: ${connectError.message}`).toContain(connectError.code);
          parts.push(connectError.message, dump(connectError.details), dump(connectError.metadata));
        }
      }
      answers.push([`${method.parent.name}.${method.name}`, parts.slice(before).join('\n')]);
    }
    return {
      text: parts.join('\n'),
      calls: parts.length,
      carriers: (marker) => answers.filter(([, answer]) => answer.includes(marker)).map(([name]) => name),
    };
  }

  beforeAll(async () => {
    // The sweeps search faster than ten a second: a refused search would read as a search that found nothing.
    api = await startApi('nwfl_canary', { search: { perSecond: 100_000, burst: 100_000 }, verifier });
    const { pool } = api;
    const office = await insertId(pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    const publicItem = await publishItem(pool, {
      slug: 'canary-public',
      officeId: office,
      title: 'Picnic',
      summary: 'Saturday',
      body: { blocks: [paragraph(text('Meet at '), membersSpan(`Span ${TOKEN}`), text('.')), { type: 'members', children: [paragraph(text(`Block ${TOKEN}`))] }] },
      files: [{ objectKey: `${TOKEN}.pdf`, audience: 'members' }],
    });
    // What `[:members[Zoom room]](https://example.org/zoom?pwd=...)` parses to: the target is the secret.
    ids['linkItem'] = (await publishItem(pool, {
      slug: 'canary-link',
      officeId: office,
      title: 'Monthly meeting',
      body: { blocks: [paragraph(text('Join us: '), { type: 'link', href: `https://example.org/zoom?pwd=${TOKEN}`, children: [membersSpan('Zoom room')] })] },
    })).itemId;
    ids['publicItem'] = publicItem.itemId;
    // A members PDF on a public item, its original stored and its copies made.
    const pdf = await linesPdf([`File ${TOKEN}`]);
    const pdfItem = await publishItem(pool, { slug: 'canary-pdf', officeId: office, title: 'Flyer', body: { blocks: [] }, files: [{ objectKey: 'canary-flyer.pdf', audience: 'members', bytes: pdf }] });
    ids['pdf'] = (await pool.query<{ id: string }>(`SELECT id FROM stored_file WHERE version_id = $1`, [pdfItem.versionId])).rows[0]!.id;
    await storeOriginal(pool, { fileId: ids['pdf'], bytes: pdf, sub: 'sub-officer', groups: ['nwfl-members', 'nwfl-officers'] });
    // A link on it, seeded as the loader (L2) leaves it: a link row and its status. Then the worker (L3) makes the
    // copies with the real engine, which places the link in the members copy and records it there (pdf_copy_put).
    const database = (await pool.query<{ db: string }>(`SELECT current_database() AS db`)).rows[0]!.db;
    await withClient(urlForDatabase(database), async (root) => {
      await root.query(
        `INSERT INTO pdf_link (id, file_id, page, rect, url, host, kind, confirm, approval_reference, links_sha256, created_by_sub)
         VALUES ($1, $2, 1, '{72, 500, 300, 514}', $3, 'example.org', 'web', false, 'LINKS-CANARY', sha256('canary'::bytea), 'system:issue-loader')`,
        [LINK_ID, ids['pdf'], `https://example.org/join?code=${TOKEN}`],
      );
      await root.query(`INSERT INTO pdf_link_status (link_id, status, reason, by_sub) VALUES ($1, 'active', 'attached', 'system:issue-loader')`, [LINK_ID]);
    });
    await drain(api.worker);
    await withClient(urlForDatabase(database), async (root) => {
      const inputs = await inputsFor(pool, ids['pdf'] as string, 'members');
      if (inputs?.kind !== 'copy') throw new Error('the members copy of the canary PDF is missing');
      const held = await root.query(`SELECT 1 FROM pdf_copy_link WHERE file_id = $1 AND input_hash = $2 AND link_id = $3`, [ids['pdf'], inputs.hash, LINK_ID]);
      if (held.rows.length !== 1) throw new Error('the members copy of the canary PDF does not hold its link');
    });
    await publishItem(pool, { slug: 'canary-members', officeId: office, visibility: 'members', title: 'Members notice', body: { blocks: [paragraph(text(`Notice ${TOKEN}`))] } });
    await publishItem(pool, { slug: 'canary-officers', officeId: office, visibility: 'officers', title: `Officers ${TOKEN}`, body: { blocks: [paragraph(text(TOKEN))] } });
    ids['series'] = await insertId(pool,
      `INSERT INTO event_series (slug, title, category, recurrence, starts_on, default_start, area, visibility, description, cadence_label)
       VALUES ('canary-series', $1, 'party', 'FREQ=MONTHLY;BYDAY=3SA', '2026-01-01', '18:00', 'bay', 'members', $1, $1) RETURNING id`, [`Series ${TOKEN}`]);
    ids['oneOff'] = await insertId(pool,
      `INSERT INTO event_occurrence (title, starts_at, visibility, detail, status_note, url) VALUES ($1, '2026-12-05T18:00:00Z', 'members', $1, $1, $2) RETURNING id`,
      [`Event ${TOKEN}`, `https://example.org/${TOKEN}`]);
  });

  // EDITOR A3b: the publications office's members event, and a ready piece of that office whose event link an officer
  // answered no, so Approve's refusal would name it.
  beforeAll(async () => {
    const office = (await api.pool.query<{ id: string }>(`SELECT id FROM office WHERE slug = 'publications'`)).rows[0]!.id;
    await api.pool.query(`INSERT INTO event_occurrence (title, starts_at, visibility, url, owner_office_id) VALUES ('Members salon', '2026-11-12T23:00:00Z', 'members', $1, $2)`, [
      `https://example.org/salon/${EVENT_TOKEN}`,
      office,
    ]);
    const content = api.client(ContentService);
    const PUB = as('pub-token');
    const item = (await content.createItem({ kind: ContentKind.ARTICLE, officeId: office, slug: 'canary-gate', title: 'Salon' }, PUB)).item!;
    await content.saveDraft({ itemId: item.id, title: 'Salon', summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: 'See the calendar.' }, PUB);
    ids['gateItem'] = item.id;
    ids['gateHash'] = Buffer.from((await content.markReady({ itemId: item.id }, PUB)).item!.working!.contentHash).toString('hex');
    const list = await content.getItemLinks({ itemId: item.id }, OFFICER);
    await content.confirmLinks({ itemId: item.id, linksSha256: list.linksSha256, answers: [{ url: `https://example.org/salon/${EVENT_TOKEN}`, yes: false }] }, OFFICER);
  });

  afterAll(async () => {
    await api?.close();
  });

  beforeAll(async () => {
    const { rows } = await api.pool.query<{ id: string }>(
      `INSERT INTO signup_request (sub, display_name, email, last_name, membership_number) VALUES ('sub-canary-signup', 'Canary Signup', 'canary@example.org', $1, $2) RETURNING id`,
      [LAST_NAME, NUMBER],
    );
    ids['signup'] = rows[0]!.id;
    await api.pool.query(
      `INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on) VALUES ($1, 'member', 'signup', 'sub-approver', now(), '2026-10-01')`,
      [MEMBER_SUB],
    );
    await api.pool.query(
      `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number, verification, verified_on, decision, decided_at, decided_by_sub)
       VALUES ($1, 'Canary Approved', 'approved@example.org', 'Canary', $2, $3, 'verified_local', '2026-10-01', 'approved', now(), 'sub-approver')`,
      [MEMBER_SUB, MEMBER_LAST, MEMBER_NUMBER],
    );
  });

  it('has a request for every read RPC the port serves', () => {
    const uncovered = readMethods().filter((method) => (reads[method.parent.typeName]?.[method.name]?.() ?? []).length === 0);
    expect(uncovered.map((method) => `${method.parent.name}.${method.name}`)).toEqual([]);
  });

  it('never shows the token to the public, in any response or error', async () => {
    const { text: everything, calls } = await sweep({});
    expect(calls).toBeGreaterThanOrEqual(23);
    expect(everything.includes(TOKEN)).toBe(false);
  });

  it('shows the token to a member, so the sweep can see it when it is there', async () => {
    const { text: everything } = await sweep(MEMBER);
    expect(everything.includes(TOKEN)).toBe(true);
    const item = dump(await api.client(ContentService).getPublishedItem({ slug: 'canary-public' }, MEMBER));
    expect(item).toContain(TOKEN);
    const events = dump(await api.client(EventService).listOccurrences(RANGE, MEMBER));
    expect(events).toContain(`Event ${TOKEN}`);
  });

  describe('positive controls: each seeded place shows its own marker to the audience allowed to see it', () => {
    const content = () => api.client(ContentService);
    const places: Array<[string, () => Promise<unknown>, () => string]> = [
      ['the members span in a public item', () => content().getPublishedItem({ slug: 'canary-public' }, MEMBER), () => `Span ${TOKEN}`],
      ['the members block in a public item', () => content().getPublishedItem({ slug: 'canary-public' }, MEMBER), () => `Block ${TOKEN}`],
      ['the members file of a public item', () => content().getPublishedItem({ slug: 'canary-public' }, MEMBER), () => `${TOKEN}.pdf`],
      ['the target of a members link', () => content().getPublishedItem({ slug: 'canary-link' }, MEMBER), () => `pwd=${TOKEN}`],
      ['the members item', () => content().getPublishedItem({ slug: 'canary-members' }, MEMBER), () => `Notice ${TOKEN}`],
      ['the officers item, to an officer', () => content().getPublishedItem({ slug: 'canary-officers' }, OFFICER), () => `Officers ${TOKEN}`],
      ['the members series', () => api.client(EventService).listSeries({}, MEMBER), () => `Series ${TOKEN}`],
      ['the members one-off event', () => api.client(EventService).listOccurrences(RANGE, MEMBER), () => `Event ${TOKEN}`],
      ['the members PDF\'s text', () => streamed(content().readFile({ fileId: ids['pdf'] as string }, MEMBER)), () => `File ${TOKEN}`],
      ['the target of a link in the members PDF', () => content().getLinkTarget({ linkId: LINK_ID }, MEMBER), () => `code=${TOKEN}`],
      ['the members one-off event link', () => api.client(EventService).getOccurrence({ id: ids['oneOff'] as string }, MEMBER), () => `https://example.org/${TOKEN}`],
    ];

    it.each(places)('%s', async (_place, read, marker) => {
      const got = await read();
      expect(typeof got === 'string' ? got : dump(got)).toContain(marker());
    });

    it('keeps the officers item from a member', async () => {
      await expect(content().getPublishedItem({ slug: 'canary-officers' }, MEMBER)).rejects.toMatchObject({ code: Code.NotFound });
    });
  });

  // PROFILE-ID: kept on the sign-up and shown to the approvers and the Admin (the queue) and the owner
  // (their own account, once approved); to no one else, in no read and no error.
  describe('the membership number and last name (R33, PROFILE-ID)', () => {
    const others: Array<[string, { headers?: Record<string, string> }]> = [
      ['the public', {}],
      ['a member', MEMBER],
      ['an officer', OFFICER],
      ['the Webmaster', as('webmaster-token')],
      ['the newsletter agent', as('agent-token')],
    ];

    it.each(others)('never reach %s, in any read or error', async (_who, options) => {
      const { text: everything } = await sweep(options);
      expect(everything.includes(NUMBER)).toBe(false);
      expect(everything.includes(LAST_NAME)).toBe(false);
    });

    it.each([
      ['the Membership Officer', as('approver-token')],
      ['the Admin', as('admin-token')],
    ])('reach %s through the approvers\' queue alone', async (_who, options) => {
      const { carriers } = await sweep(options);
      expect(carriers(NUMBER)).toEqual(['MembershipService.ListSignupRequests']);
      expect(carriers(LAST_NAME)).toEqual(['MembershipService.ListSignupRequests']);
    });

    // MEMBERS-PAGE: an approved member's number and last name reach the Membership Officer through GetMember alone, the
    // Admin through GetMember and ListSignupRecords (the positive control that the sweep reads a real member), and no
    // one else at all, an approver without the office included.
    it.each([...others, ['an approver without the office', PLAIN_APPROVER] as (typeof others)[number]])('an approved member\'s never reach %s', async (_who, options) => {
      const { text: everything } = await sweep(options);
      expect(everything.includes(MEMBER_NUMBER)).toBe(false);
      expect(everything.includes(MEMBER_LAST)).toBe(false);
    });

    it.each([
      ['the Membership Officer', as('approver-token'), ['MembershipService.GetMember']],
      ['the Admin', as('admin-token'), ['MembershipService.GetMember', 'MembershipService.ListSignupRecords']],
    ])('an approved member\'s reach %s through GetMember (and the Admin\'s records)', async (_who, options, places) => {
      const { carriers } = await sweep(options);
      expect(carriers(MEMBER_NUMBER)).toEqual(places);
      expect(carriers(MEMBER_LAST)).toEqual(places);
    });

    it('reach the verifier, through its one read: the positive control', async () => {
      const { text: everything } = await sweep(as('verifier-token'));
      expect(everything).toContain(NUMBER);
      expect(everything).toContain(LAST_NAME);
    });
  });

  // EDITOR E1: the preview is the public's body as the public will get it, so it holds no members passage.
  it('keeps the token out of the preview\'s public body and shows it in its members body, to an officer', async () => {
    const preview = await api.client(ContentService).previewWorkingItem({ itemId: ids['publicItem'] as string }, OFFICER);
    expect(dump(preview.publicBody)).toContain('Meet at ');
    expect(dump(preview.publicBody)).not.toContain(TOKEN);
    expect(dump(preview.membersBody)).toContain(`Span ${TOKEN}`);
    expect(dump(preview.membersBody)).toContain(`Block ${TOKEN}`);
  });

  // EDITOR E1: the Admin and the Webmaster without the officers group read at the public's audience. As approvers
  // they read the working tree with its members passages (GetWorkingItem, the preview's members body, and EDITOR
  // A3b's list of the links they check); no other read gives them the token, and the preview's public body never does.
  it.each([
    ['the Admin without the officers group', as('lone-admin-token')],
    ['the Webmaster without the officers group', as('lone-webmaster-token')],
  ])('gives %s the token through the approvers\' working reads only, never in the preview\'s public body', async (_who, who) => {
    const { carriers } = await sweep(who);
    expect(carriers(TOKEN)).toEqual(['ContentService.GetWorkingItem', 'ContentService.GetItemLinks', 'ContentService.PreviewWorkingItem']);
    const preview = await api.client(ContentService).previewWorkingItem({ itemId: ids['publicItem'] as string }, who);
    expect(dump(preview.publicBody)).toContain('Meet at ');
    expect(dump(preview.publicBody)).not.toContain(TOKEN);
  });

  /** The link gate's answers in words for one caller: Approve's refusal, and ConfirmLinks' answer or refusal. */
  const gateSaid = async (who: { headers?: Record<string, string> }): Promise<string> => {
    const content = api.client(ContentService);
    const said = async (call: () => Promise<unknown>): Promise<string> => {
      try {
        return dump(await call());
      } catch (error) {
        const connectError = ConnectError.from(error);
        return [connectError.message, dump(connectError.details), dump(connectError.metadata)].join('\n');
      }
    };
    const itemId = ids['gateItem'] as string;
    const linksSha256 = await content.getItemLinks({ itemId }, who).then(
      (list) => list.linksSha256,
      () => new Uint8Array(),
    );
    return [
      await said(() => content.approve({ itemId, contentHash: Buffer.from(ids['gateHash'] as string, 'hex') }, who)),
      await said(() => content.confirmLinks({ itemId, linksSha256, answers: [{ url: 'https://example.org/not-here', yes: true }] }, who)),
    ].join('\n');
  };

  // EDITOR A3b: a members event's address reaches an officer through GetItemLinks and the gate's refusal (the positive
  // control), and nobody below the members through any read or any of the gate's answers.
  it("keeps a members event's address from everyone below the members, the approvers who read there included", async () => {
    for (const who of [{}, as('lone-admin-token'), as('lone-webmaster-token')]) {
      expect((await sweep(who)).carriers(EVENT_TOKEN), JSON.stringify(who)).toEqual([]);
      expect(await gateSaid(who), JSON.stringify(who)).not.toContain(EVENT_TOKEN);
    }
    expect((await sweep(OFFICER)).carriers(EVENT_TOKEN)).toContain('ContentService.GetItemLinks');
    expect(await gateSaid(OFFICER)).toContain(EVENT_TOKEN);
  });

  it('keeps the token out of the public search index and in the members index', async () => {
    const { rows } = await api.pool.query<{ in_public: boolean; in_members: boolean }>(
      `SELECT bool_or(search_public @@ plainto_tsquery('english', $1)) AS in_public,
              bool_or(search_members @@ plainto_tsquery('english', $1)) AS in_members
       FROM content_version`,
      [TOKEN],
    );
    expect(rows[0]).toEqual({ in_public: false, in_members: true });
  });

  // ARCHIVE-SEARCH S3. The seeded items have no ledger rows, so no index rows, until a change records them; this is that
  // change, last in the file. Then a search is a read like any other: the token for a member, never for the public, and
  // the officers item for no one (an officer's search reads the members' index).
  it('keeps the token out of the public\'s search results and gives it to a member\'s; the officers item is in no one\'s', async () => {
    const client = await api.pool.connect();
    try {
      await client.query('BEGIN');
      await recordAll(client);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const search = api.client(SearchService);
    const queries = [TOKEN, 'Picnic or Notice or Officers', 'Span or Block or File', 'Saturday', 'Monthly meeting'];
    // One at a time: the API answers four searches at once and refuses a fifth.
    const said = async (who: { headers?: Record<string, string> }): Promise<string> => {
      const parts: string[] = [];
      for (const query of queries) parts.push(dump(await search.search({ query }, who)));
      return parts.join('\n').replaceAll('\uE000', '').replaceAll('\uE001', '');
    };
    const open = await said({});
    expect(open).toContain('canary-public');
    expect(open).not.toContain(TOKEN);
    const member = await said(MEMBER);
    expect(member).toContain(`Notice ${TOKEN}`);
    expect(member).toContain(`Block ${TOKEN}`);
    for (const text of [open, member, await said(OFFICER)]) {
      expect(text).not.toContain(`Officers ${TOKEN}`);
      expect(text).not.toContain('canary-officers');
    }
  });
});
