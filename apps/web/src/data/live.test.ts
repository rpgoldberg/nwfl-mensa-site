import { type MessageInitShape, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { describe, expect, it, vi } from 'vitest';
import { BlockSchema, ContentItemSchema, ContentKind, type ContentItem, FileAudience, FileRole, ItemState, ItemVisibility } from '../gen/nwfl/mensa/v1/content_pb.js';
import {
  Area,
  EventOccurrenceSchema,
  type EventOccurrence,
  EventCategory,
  EventSeriesSchema,
  EventVisibility,
  OccurrenceStatus,
  VenueKind,
} from '../gen/nwfl/mensa/v1/event_pb.js';
import { OfficeSchema, TermStatus } from '../gen/nwfl/mensa/v1/roster_pb.js';
import { ApiNotFound, type ApiReads, ApiTokenRefused, ApiUnavailable, type Reader } from '../lib/api/client';
import { MEMBERS_ITEM_NO_SIGN_IN, MEMBERS_PASSAGE, NOT_SHOWN, NO_MEMBER_ACCESS, NO_MEMBER_ACCESS_ITEM } from '../lib/document';
import { newSession } from '../../server/session.mjs';
import { TokenStore } from '../../server/token-store.mjs';
import { readerFor } from '../lib/auth/bearer';
import type { Tokens } from '../lib/auth/oidc';
import { isPublicEvent, liveData } from './live';
import { EXPECTED, currentIssue, monthName } from './issues';

const SERIES = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const ONE_OFF = '7d3e2a10-5b6c-4f7d-8e9f-0a1b2c3d4e5f';
const PRESIDENT = '11111111-1111-4111-8111-111111111111';
const SOCIAL = '22222222-2222-4222-8222-222222222222';

type OccurrenceInit = Exclude<MessageInitShape<typeof EventOccurrenceSchema>, EventOccurrence>;

const occurrence = (over: OccurrenceInit = {}): EventOccurrence =>
  create(EventOccurrenceSchema, {
    id: `${SERIES}:2026-11-04`,
    seriesId: SERIES,
    title: 'Wednesday Lunchers',
    startsAt: timestampFromDate(new Date('2026-11-04T17:30:00Z')),
    endsAt: timestampFromDate(new Date('2026-11-04T19:00:00Z')),
    venueId: 'v1',
    venue: { id: 'v1', kind: VenueKind.BUSINESS, name: 'Sample Bistro', businessAddress: '100 Example Way', city: 'Destin', area: Area.OKALOOSA, url: 'https://example.org/bistro', active: true },
    status: OccurrenceStatus.SCHEDULED,
    visibility: EventVisibility.PUBLIC,
    localDate: { year: 2026, month: 11, day: 4 },
    area: Area.OKALOOSA,
    ...over,
  });

/** What the API sends the public for a members event: the date, the area, and nothing else. */
const withheld = (date: string) =>
  create(EventOccurrenceSchema, {
    id: `${SERIES}:${date}`,
    localDate: { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)), day: Number(date.slice(8, 10)) },
    area: Area.BAY,
    visibility: EventVisibility.MEMBERS,
    detailsWithheld: true,
  });

const item = (slug: string, over: { visibility?: ItemVisibility; kind?: ContentKind; approvedAt?: Date; publishedAt?: Date } = {}): ContentItem =>
  create(ContentItemSchema, {
    id: slug,
    slug,
    kind: over.kind ?? ContentKind.TREASURER_SUMMARY,
    live: {
      title: `Title of ${slug}`,
      summary: `Summary of ${slug}`,
      visibility: over.visibility ?? ItemVisibility.PUBLIC,
      approvedAt: timestampFromDate(over.approvedAt ?? new Date('2026-09-20T03:00:00Z')),
      ...(over.publishedAt === undefined ? {} : { publishedAt: timestampFromDate(over.publishedAt) }),
      body: { blocks: [{ kind: { case: 'paragraph', value: { inlines: [{ kind: { case: 'text', value: { text: `Body of ${slug} & more` } } }] } } }, { kind: { case: 'redacted', value: {} } }] },
    },
  });

function reads(over: Partial<ApiReads> = {}): ApiReads {
  return {
    listOccurrences: () => Promise.resolve([]),
    getOccurrence: () => Promise.reject(new ApiNotFound('GetOccurrence')),
    listSeries: () => Promise.resolve([]),
    getRoster: () => Promise.resolve([]),
    listPublishedItems: () => Promise.resolve([]),
    readFile: () => Promise.resolve({ kind: 'not_found' }),
    fileHead: () => Promise.resolve({ kind: 'not_found' }),
    getLinkTarget: () => Promise.resolve({ kind: 'not_found' }),
    search: () => Promise.resolve({ kind: 'ok', hits: [], hasMore: false }),
    readPicture: () => Promise.resolve({ kind: 'not_found' }),
    getPlacedPicture: () => Promise.resolve(undefined),
    ...over,
  };
}

describe('isPublicEvent', () => {
  it('is true only for a public event the API sent in full, with a status', () => {
    expect(isPublicEvent(occurrence())).toBe(true);
    expect(isPublicEvent(withheld('2026-11-07'))).toBe(false);
    expect(isPublicEvent(occurrence({ visibility: EventVisibility.MEMBERS }))).toBe(false);
    expect(isPublicEvent(occurrence({ visibility: EventVisibility.UNSPECIFIED }))).toBe(false);
    expect(isPublicEvent(occurrence({ detailsWithheld: true }))).toBe(false);
    expect(isPublicEvent(occurrence({ status: OccurrenceStatus.UNSPECIFIED }))).toBe(false);
    expect(isPublicEvent(occurrence({ localDate: undefined }))).toBe(false);
  });
});

describe('liveData.events', () => {
  it('asks for the range, and keeps public events only: never a members event, whether or not the API withheld its details', async () => {
    const asked: string[][] = [];
    const live = liveData(
      reads({
        listOccurrences: (from, to) => {
          asked.push([from, to]);
          return Promise.resolve([
            occurrence(),
            withheld('2026-11-07'),
            occurrence({ id: ONE_OFF, title: 'Members picnic', visibility: EventVisibility.MEMBERS }),
            occurrence({ id: 'x', title: 'No status', status: OccurrenceStatus.UNSPECIFIED }),
          ]);
        },
      }),
    );
    const events = await live.events('2026-11-01', '2026-11-30');
    expect(asked).toEqual([['2026-11-01', '2026-11-30']]);
    expect(events.map((e) => e.title)).toEqual(['Wednesday Lunchers']);
  });

  it('shows the event in Central time, at its venue, in its area, as content an officer submitted', async () => {
    const [event] = await liveData(reads({ listOccurrences: () => Promise.resolve([occurrence({ detail: 'At the back', url: 'https://example.org/menu' })]) })).events('2026-11-01', '2026-11-30');
    expect(event).toEqual({
      id: `${SERIES}:2026-11-04`,
      path: `/events/${SERIES}_2026-11-04`,
      title: 'Wednesday Lunchers',
      date: '2026-11-04',
      start: '11:30',
      end: { date: '2026-11-04', time: '13:00' },
      status: 'scheduled',
      statusNote: '',
      detail: 'At the back',
      url: 'https://example.org/menu',
      venue: { kind: 'business', name: 'Sample Bistro', address: '100 Example Way', city: 'Destin', url: 'https://example.org/bistro', accessibilityNote: '', hostOfficeId: '' },
      area: 'Okaloosa County',
      seriesId: SERIES,
      ownerOfficeId: '',
      source: 'submitted',
    });
  });

  it('keeps cancelled, tentative and moved events, each with its status', async () => {
    const statuses = [OccurrenceStatus.CANCELLED, OccurrenceStatus.TENTATIVE, OccurrenceStatus.MOVED];
    const events = await liveData(reads({ listOccurrences: () => Promise.resolve(statuses.map((status) => occurrence({ status }))) })).events('2026-11-01', '2026-11-30');
    expect(events.map((e) => e.status)).toEqual(['cancelled', 'tentative', 'moved']);
  });

  it('keeps an address the API gives as text apart from the links, for the event and its place', async () => {
    const old = 'https://www.nwflorida.us/a.html';
    const [event] = await liveData(
      reads({ listOccurrences: () => Promise.resolve([occurrence({ url: old, urlAsText: true, venue: { kind: VenueKind.BUSINESS, name: 'Sample Bistro', url: old, urlAsText: true } })]) }),
    ).events('2026-11-01', '2026-11-30');
    expect(event).toMatchObject({ url: undefined, urlText: old, venue: { url: undefined, urlText: old } });
  });

  it("never shows a member's home's address, whatever the API sent, and only https links", async () => {
    const [home, online, unsure] = await liveData(
      reads({
        listOccurrences: () =>
          Promise.resolve([
            occurrence({ url: 'javascript:alert(1)', venue: { kind: VenueKind.MEMBER_HOME, name: "A member's home", businessAddress: '1 Private Lane', city: 'Niceville', hostOfficeId: PRESIDENT, url: 'http://example.org/x', area: Area.OKALOOSA } }),
            occurrence({ area: Area.VIRTUAL, venue: { kind: VenueKind.VIRTUAL, name: 'Video call', url: 'https://example.org/meet' } }),
            occurrence({ venueId: '', venue: undefined, startsAt: undefined, endsAt: undefined, area: Area.ESCAMBIA_SANTA_ROSA }),
          ]),
      }),
    ).events('2026-11-01', '2026-11-30');
    expect(home!.venue).toEqual({ kind: 'home', name: "A member's home", address: '', city: '', url: undefined, accessibilityNote: '', hostOfficeId: PRESIDENT });
    expect(home!.url).toBeUndefined();
    expect(online!.venue).toMatchObject({ kind: 'virtual', name: 'Video call', url: 'https://example.org/meet' });
    expect(online!.area).toBe('Online');
    expect(unsure).toMatchObject({ venue: undefined, start: undefined, end: undefined, area: 'Escambia and Santa Rosa Counties' });
  });

  it('passes an unavailable API on to the page', async () => {
    await expect(liveData(reads({ listOccurrences: () => Promise.reject(new ApiUnavailable('ListOccurrences')) })).events('2026-11-01', '2026-11-30')).rejects.toBeInstanceOf(ApiUnavailable);
  });

  // EVENTS2: the type icon comes from the series' category, read alongside, and only when asked.
  describe('with categories', () => {
    const HAPPY = '1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5';
    const BLANK = '2d3e4f5a-6b7c-4d8e-9fa0-b1c2d3e4f5a6';
    const listed = () =>
      Promise.resolve([
        occurrence(),
        occurrence({ id: `${HAPPY}:2026-11-13`, seriesId: HAPPY, title: 'Happy Hour' }),
        occurrence({ id: `${BLANK}:2026-11-14`, seriesId: BLANK, title: 'Lunch at the pier' }),
        occurrence({ id: ONE_OFF, seriesId: '', title: 'Panama City lunch' }),
        occurrence({ id: `${ONE_OFF}:x`, seriesId: 'a-series-not-listed', title: 'Dinner somewhere' }),
      ]);
    const series = () =>
      Promise.resolve([
        create(EventSeriesSchema, { id: SERIES, category: EventCategory.LUNCH }),
        create(EventSeriesSchema, { id: HAPPY, category: EventCategory.HAPPY_HOUR }),
        create(EventSeriesSchema, { id: BLANK, category: EventCategory.UNSPECIFIED }),
      ]);

    it("gives each event its series' category; a one-off, an unspecified category or an unlisted series none, whatever the title says", async () => {
      const events = await liveData(reads({ listOccurrences: listed, listSeries: series })).events('2026-11-01', '2026-11-30', { categories: true });
      expect(events.map((e) => e.category)).toEqual(['lunch', 'happy_hour', undefined, undefined, undefined]);
    });

    it('maps every category the API has', async () => {
      const all = Object.values(EventCategory).filter((v): v is EventCategory => typeof v === 'number' && v !== EventCategory.UNSPECIFIED);
      const events = await liveData(
        reads({
          listOccurrences: () => Promise.resolve(all.map((c) => occurrence({ id: `s${c}`, seriesId: `s${c}` }))),
          listSeries: () => Promise.resolve(all.map((c) => create(EventSeriesSchema, { id: `s${c}`, category: c }))),
        }),
      ).events('2026-11-01', '2026-11-30', { categories: true });
      expect(events.map((e) => e.category)).toEqual(['lunch', 'dinner', 'happy_hour', 'excomm', 'picnic', 'party', 'regional', 'national', 'virtual', 'other']);
    });

    it('never asks for the series unless asked, and lists the events with no icons when only the series cannot be read', async () => {
      let askedSeries = 0;
      const count = () => {
        askedSeries += 1;
        return series();
      };
      const plain = await liveData(reads({ listOccurrences: listed, listSeries: count })).events('2026-11-01', '2026-11-30');
      expect(askedSeries).toBe(0);
      expect(plain.every((e) => e.category === undefined)).toBe(true);
      const down = await liveData(reads({ listOccurrences: listed, listSeries: () => Promise.reject(new ApiUnavailable('ListSeries')) })).events('2026-11-01', '2026-11-30', { categories: true });
      expect(down.map((e) => e.title)).toHaveLength(5);
      expect(down.every((e) => e.category === undefined)).toBe(true);
    });

    it('passes any other failure of the series read on', async () => {
      await expect(liveData(reads({ listOccurrences: listed, listSeries: () => Promise.reject(new Error('boom')) })).events('2026-11-01', '2026-11-30', { categories: true })).rejects.toThrow('boom');
    });
  });
});

describe('liveData.event', () => {
  const roster = () =>
    Promise.resolve([
      create(OfficeSchema, { id: PRESIDENT, slug: 'president', title: 'President', roleAlias: 'president@nwflorida.us' }),
      create(OfficeSchema, { id: SOCIAL, slug: 'social', title: 'Social Chair', roleAlias: '' }),
    ]);

  it('gives the event with its series (how often, what it is) and who to ask, by role address', async () => {
    const live = liveData(
      reads({
        getOccurrence: (id) => {
          expect(id).toBe(`${SERIES}:2026-11-04`);
          return Promise.resolve(occurrence());
        },
        listSeries: () => Promise.resolve([create(EventSeriesSchema, { id: SERIES, title: 'Wednesday Lunchers', cadenceLabel: 'Every Wednesday', description: 'Lunch, every week.', hostOfficeId: PRESIDENT })]),
        getRoster: roster,
      }),
    );
    expect(await live.event(`${SERIES}:2026-11-04`)).toMatchObject({ event: { title: 'Wednesday Lunchers' }, cadence: 'Every Wednesday', about: 'Lunch, every week.', contact: 'president@nwflorida.us' });
  });

  it("asks a one-off event's own office, and a member's home's host; an alias not yet known to work is not shown", async () => {
    const oneOff = liveData(reads({ getOccurrence: () => Promise.resolve(occurrence({ id: ONE_OFF, seriesId: '', ownerOfficeId: SOCIAL })), getRoster: roster }));
    expect(await oneOff.event(ONE_OFF)).toMatchObject({ cadence: '', about: '', contact: undefined });
    const home = liveData(reads({ getOccurrence: () => Promise.resolve(occurrence({ id: ONE_OFF, seriesId: '', ownerOfficeId: SOCIAL, venue: { kind: VenueKind.MEMBER_HOME, name: "A member's home", hostOfficeId: PRESIDENT } })), getRoster: roster }));
    expect(await home.event(ONE_OFF)).toMatchObject({ contact: 'president@nwflorida.us' });
  });

  it('is not found for a members event, for one the API does not have, and for an id that is not one', async () => {
    expect(await liveData(reads({ getOccurrence: () => Promise.resolve(withheld('2026-11-07')), getRoster: roster })).event(`${SERIES}:2026-11-07`)).toBeUndefined();
    expect(await liveData(reads({ getOccurrence: () => Promise.resolve(occurrence({ visibility: EventVisibility.MEMBERS })), getRoster: roster })).event(ONE_OFF)).toBeUndefined();
    expect(await liveData(reads({ getOccurrence: () => Promise.resolve(undefined) })).event(ONE_OFF)).toBeUndefined();
    expect(await liveData(reads()).event(ONE_OFF)).toBeUndefined();
  });

  it('passes an unavailable API on to the page', async () => {
    await expect(liveData(reads({ getOccurrence: () => Promise.reject(new ApiUnavailable('GetOccurrence')) })).event(ONE_OFF)).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('liveData.offices (R2)', () => {
  it('lists every holder of a seat that has several, such as two Members at Large, and marks an acting holder', async () => {
    const offices = await liveData(
      reads({
        getRoster: () =>
          Promise.resolve([
            create(OfficeSchema, { slug: 'president', title: 'President', roleAlias: 'president@nwflorida.us', terms: [{ holderDisplayName: 'Alex Sample', status: TermStatus.ACTIVE }] }),
            create(OfficeSchema, {
              slug: 'member-at-large',
              title: 'Member at Large',
              roleAlias: 'mal@nwflorida.us',
              terms: [
                { holderDisplayName: 'Casey Placeholder', status: TermStatus.ACTIVE },
                { holderDisplayName: 'Jordan Example', status: TermStatus.ACTIVE },
              ],
            }),
            create(OfficeSchema, { slug: 'treasurer', title: 'Treasurer', roleAlias: '', terms: [{ holderDisplayName: 'Riley Testcase', status: TermStatus.ACTING }] }),
            create(OfficeSchema, { slug: 'membership', title: 'Membership Officer', roleAlias: 'membership@nwflorida.us', terms: [{ holderDisplayName: '', status: TermStatus.VACANT }] }),
            create(OfficeSchema, { slug: 'editor', title: 'Newsletter Editor', roleAlias: 'editor@nwflorida.us' }),
          ]),
      }),
    ).offices();
    expect(offices).toEqual([
      { slug: 'president', title: 'President', holders: ['Alex Sample'], alias: 'president@nwflorida.us', aliasVerified: true, source: 'submitted' },
      { slug: 'member-at-large', title: 'Member at Large', holders: ['Casey Placeholder', 'Jordan Example'], alias: 'mal@nwflorida.us', aliasVerified: true, source: 'submitted' },
      { slug: 'treasurer', title: 'Treasurer', holders: ['Riley Testcase (acting)'], alias: '', aliasVerified: false, source: 'submitted' },
      { slug: 'membership', title: 'Membership Officer', holders: [], alias: 'membership@nwflorida.us', aliasVerified: true, source: 'submitted' },
      { slug: 'editor', title: 'Newsletter Editor', holders: [], alias: 'editor@nwflorida.us', aliasVerified: true, source: 'submitted' },
    ]);
  });
});

describe('liveData items', () => {
  it("gives the treasurer's published summaries, public ones only, with their bodies rendered and the day each was published", async () => {
    const asked: [ContentKind, number][] = [];
    const summaries = await liveData(
      reads({
        listPublishedItems: (kind, size) => {
          asked.push([kind, size]);
          return Promise.resolve([item('q3'), item('members-only', { visibility: ItemVisibility.MEMBERS }), item('q2', { approvedAt: new Date('2026-06-21T04:30:00Z') })]);
        },
      }),
    ).treasurerSummaries();
    expect(asked).toEqual([[ContentKind.TREASURER_SUMMARY, 12]]);
    expect(summaries).toEqual({
      tokenRefused: false,
      items: [
        { slug: 'q3', title: 'Title of q3', summary: 'Summary of q3', bodyHtml: `<p>Body of q3 &amp; more</p><p class="members-note">${MEMBERS_PASSAGE}</p>`, publishedOn: '2026-09-19', source: 'submitted', files: [], membersOnly: false },
        { slug: 'q2', title: 'Title of q2', summary: 'Summary of q2', bodyHtml: `<p>Body of q2 &amp; more</p><p class="members-note">${MEMBERS_PASSAGE}</p>`, publishedOn: '2026-06-20', source: 'submitted', files: [], membersOnly: false },
      ],
    });
  });

  it('gives the published minutes: public ones only, in the order the API gave them, and nothing that is not published minutes', async () => {
    const asked: [ContentKind, number, unknown][] = [];
    const published = (slug: string, over: Parameters<typeof item>[1] = {}, state = ItemState.PUBLISHED) => Object.assign(item(slug, { kind: ContentKind.MINUTES, ...over }), { state });
    const minutes = await liveData(
      reads({
        listPublishedItems: (kind, size, as) => {
          asked.push([kind, size, as]);
          return Promise.resolve([
            published('members-only', { visibility: ItemVisibility.MEMBERS }),
            published('september'),
            published('officers-only', { visibility: ItemVisibility.OFFICERS }),
            published('draft', {}, ItemState.DRAFT),
            published('withdrawn', {}, ItemState.WITHDRAWN),
            published('q3', { kind: ContentKind.TREASURER_SUMMARY }),
            create(ContentItemSchema, { slug: 'no-version', kind: ContentKind.MINUTES, state: ItemState.PUBLISHED }),
            published('june', { approvedAt: new Date('2026-06-21T04:30:00Z') }),
          ]);
        },
      }),
    ).minutes();
    expect(asked).toEqual([[ContentKind.MINUTES, 50, undefined]]);
    expect(minutes.items.map((m) => [m.slug, m.title, m.publishedOn])).toEqual([
      ['september', 'Title of september', '2026-09-19'],
      ['june', 'Title of june', '2026-06-20'],
    ]);
  });

  it("gives the President's latest public report and the latest public announcements", async () => {
    const live = liveData(
      reads({
        listPublishedItems: (kind) =>
          Promise.resolve(
            kind === ContentKind.PRESIDENT_REPORT
              ? [item('members-report', { visibility: ItemVisibility.MEMBERS }), item('october', { kind }), item('september', { kind })]
              : [item('dues', { kind }), item('picnic', { kind })],
          ),
      }),
    );
    expect((await live.presidentReport())?.slug).toBe('october');
    expect((await live.announcements()).map((a) => a.slug)).toEqual(['dues', 'picnic']);
    expect(await liveData(reads()).presidentReport()).toBeUndefined();
  });

  it('dates a piece by its publication when the API gives one, else by its approval, which was its publication (EDITOR A1)', async () => {
    const summaries = await liveData(
      reads({
        listPublishedItems: () =>
          Promise.resolve([
            // Approved on a Monday evening Central, published on the Wednesday.
            item('later', { approvedAt: new Date('2026-11-17T03:00:00Z'), publishedAt: new Date('2026-11-18T16:00:00Z') }),
            item('loaded', { approvedAt: new Date('2026-11-17T03:00:00Z') }),
          ]),
      }),
    ).treasurerSummaries();
    expect(summaries.items.map((summary) => [summary.slug, summary.publishedOn])).toEqual([
      ['later', '2026-11-18'],
      ['loaded', '2026-11-16'],
    ]);
  });

  it('leaves the date out when an item has none, and gives an empty body as nothing', async () => {
    const bare = create(ContentItemSchema, { slug: 'bare', live: { title: 'Bare', visibility: ItemVisibility.PUBLIC } });
    const [summary] = (await liveData(reads({ listPublishedItems: () => Promise.resolve([bare, create(ContentItemSchema, { slug: 'no-version' })]) })).treasurerSummaries()).items;
    expect(summary).toEqual({ slug: 'bare', title: 'Bare', summary: '', bodyHtml: '', publishedOn: undefined, source: 'submitted', files: [], membersOnly: false });
  });

  // REDACT R2b: an item with anything withheld from the public comes with its id in the slug field (R2a).
  it('keys an item by whatever the API put in the slug field, its id when the slug is withheld, and never by nothing', async () => {
    const ID = '9c51279e-6426-43e6-a52c-3fa78711e10b';
    const withheld = create(ContentItemSchema, { id: ID, slug: ID, live: { title: 'Report by [withheld]', visibility: ItemVisibility.PUBLIC } });
    const unmarked = create(ContentItemSchema, { id: 'b0e5a1d2-0000-4000-8000-000000000001', slug: 'april-to-june', live: { title: 'April to June', visibility: ItemVisibility.PUBLIC } });
    const noSlug = create(ContentItemSchema, { id: 'b0e5a1d2-0000-4000-8000-000000000002', slug: '', live: { title: 'No slug', visibility: ItemVisibility.PUBLIC } });
    const summaries = (await liveData(reads({ listPublishedItems: () => Promise.resolve([withheld, unmarked, noSlug]) })).treasurerSummaries()).items;
    expect(summaries.map((s) => s.slug)).toEqual([ID, 'april-to-june', 'b0e5a1d2-0000-4000-8000-000000000002']);
  });
});

// REDACT R3c: an item's PDFs, linked where the item renders, and served through the site.
describe('liveData files', () => {
  const FILE = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';

  it("links an item's public PDFs, by id, and nothing else it carries", async () => {
    const withFiles = create(ContentItemSchema, {
      slug: 'q3',
      live: {
        title: 'Q3',
        visibility: ItemVisibility.PUBLIC,
        files: [
          { id: FILE, filename: 'Q3 summary.pdf', mimeType: 'application/pdf', audience: FileAudience.PUBLIC, role: FileRole.PRIMARY },
          { id: 'b0e5a1d2-0000-4000-8000-000000000001', filename: 'members.pdf', mimeType: 'application/pdf', audience: FileAudience.MEMBERS, role: FileRole.PRIMARY },
          { id: 'b0e5a1d2-0000-4000-8000-000000000002', filename: 'photo.jpg', mimeType: 'image/jpeg', audience: FileAudience.PUBLIC, role: FileRole.PRIMARY },
          { id: 'b0e5a1d2-0000-4000-8000-000000000003', filename: 'source.pdf', mimeType: 'application/pdf', audience: FileAudience.PUBLIC, role: FileRole.SOURCE },
          { id: 'not-an-id', filename: 'odd.pdf', mimeType: 'application/pdf', audience: FileAudience.PUBLIC, role: FileRole.PRIMARY },
        ],
      },
    });
    const [summary] = (await liveData(reads({ listPublishedItems: () => Promise.resolve([withFiles]) })).treasurerSummaries()).items;
    expect(summary?.files).toEqual([{ href: `/documents/${FILE}.pdf`, label: 'Q3 summary.pdf' }]);
  });

  it('reads a file by id, and never asks the API for something that is not an id', async () => {
    const asked: string[] = [];
    const live = liveData(
      reads({
        readFile: (id) => {
          asked.push(id);
          return Promise.resolve({ kind: 'not_ready' });
        },
      }),
    );
    expect(await live.file(FILE)).toEqual({ kind: 'not_ready' });
    expect(await live.file('../etc/passwd')).toEqual({ kind: 'not_found' });
    expect(await live.file(FILE.toUpperCase())).toEqual({ kind: 'not_found' });
    expect(asked).toEqual([FILE]);
  });
});

// The newsletter on /news: the issue loader's items (apps/api README, "Loading a newsletter issue"):
// one public DOCUMENT per issue, titled "Pensa Mensa, <Month>-<Month> <Year>" (December: "December <Year>-January <Year+1>"), volume and number in
// the summary, holding a public PDF and a members PDF. Made-up ids and hashes only.
describe('liveData.issues (the newsletter)', () => {
  const ID = { oct: 'd0c00000-0000-4000-8000-000000000010', aug: 'd0c00000-0000-4000-8000-000000000008', jun: 'd0c00000-0000-4000-8000-000000000006' };
  const PUBLIC_PDF = { oct: 'f0000000-0000-4000-8000-000000000010', aug: 'f0000000-0000-4000-8000-000000000008', jun: 'f0000000-0000-4000-8000-000000000006' };
  const MEMBERS_PDF = { oct: 'f1000000-0000-4000-8000-000000000010', aug: 'f1000000-0000-4000-8000-000000000008', jun: 'f1000000-0000-4000-8000-000000000006' };
  const SHA = new Uint8Array(32).fill(0xab);
  const SIZE = 987_654n;

  const issue = (
    title: string,
    over: { id?: string; slug?: string; summary?: string; kind?: ContentKind; visibility?: ItemVisibility; files?: { id: string; audience: FileAudience; mimeType?: string; role?: FileRole }[]; approvedAt?: Date } = {},
  ): ContentItem =>
    create(ContentItemSchema, {
      id: over.id ?? ID.oct,
      slug: over.slug ?? 'pensa-mensa-2026-10',
      kind: over.kind ?? ContentKind.DOCUMENT,
      live: {
        title,
        summary: over.summary ?? 'Volume 30, Number 5',
        visibility: over.visibility ?? ItemVisibility.PUBLIC,
        approvedAt: timestampFromDate(over.approvedAt ?? new Date('2026-10-02T15:00:00Z')),
        files: (over.files ?? [{ id: PUBLIC_PDF.oct, audience: FileAudience.PUBLIC }, { id: MEMBERS_PDF.oct, audience: FileAudience.MEMBERS }]).map((f) => ({
          id: f.id,
          filename: `${f.id}.pdf`,
          mimeType: f.mimeType ?? 'application/pdf',
          sizeBytes: SIZE,
          sha256: SHA,
          audience: f.audience,
          role: f.role ?? FileRole.PRIMARY,
        })),
      },
    });

  const files = (key: keyof typeof ID) => [
    { id: MEMBERS_PDF[key], audience: FileAudience.MEMBERS },
    { id: PUBLIC_PDF[key], audience: FileAudience.PUBLIC },
  ];

  it('asks for every published document, and lists the issues newest first by the months their titles name, each with its public PDF', async () => {
    const asked: [ContentKind, number][] = [];
    const issues = await liveData(
      reads({
        listPublishedItems: (kind, size) => {
          asked.push([kind, size]);
          // In the order the API gives: the last approved first, which is not the newest issue.
          return Promise.resolve([
            issue('Pensa Mensa, June-July 2026', { id: ID.jun, slug: 'pensa-mensa-2026-06', summary: 'Volume 30, Number 3', files: files('jun'), approvedAt: new Date('2026-10-20T15:00:00Z') }),
            issue('Pensa Mensa, October-November 2026', { files: files('oct') }),
            issue('Pensa Mensa, August-September 2026', { id: ID.aug, slug: 'pensa-mensa-2026-08', summary: 'Volume 30, Number 4', files: files('aug'), approvedAt: new Date('2026-08-02T15:00:00Z') }),
          ]);
        },
      }),
    ).issues();
    expect(asked).toEqual([[ContentKind.DOCUMENT, 24]]);
    expect(issues).toEqual([
      { period: '2026-10', label: 'Pensa Mensa, October-November 2026', summary: 'Volume 30, Number 5', pdf: `/documents/${PUBLIC_PDF.oct}.pdf`, source: 'pipeline' },
      { period: '2026-08', label: 'Pensa Mensa, August-September 2026', summary: 'Volume 30, Number 4', pdf: `/documents/${PUBLIC_PDF.aug}.pdf`, source: 'pipeline' },
      { period: '2026-06', label: 'Pensa Mensa, June-July 2026', summary: 'Volume 30, Number 3', pdf: `/documents/${PUBLIC_PDF.jun}.pdf`, source: 'pipeline' },
    ]);
  });

  it('never lists or links a members or officers file, nor the hash or size of any file', async () => {
    const issues = await liveData(
      reads({
        listPublishedItems: () =>
          Promise.resolve([
            issue('Pensa Mensa, October-November 2026', {
              files: [
                { id: MEMBERS_PDF.oct, audience: FileAudience.MEMBERS },
                { id: MEMBERS_PDF.aug, audience: FileAudience.OFFICERS },
                { id: PUBLIC_PDF.oct, audience: FileAudience.PUBLIC },
              ],
            }),
            // An issue the API sent with its members file and no public one, as a buggy API might: not listed at all.
            issue('Pensa Mensa, August-September 2026', { id: ID.aug, files: [{ id: MEMBERS_PDF.jun, audience: FileAudience.MEMBERS }] }),
          ]),
      }),
    ).issues();
    expect(issues.map((i) => i.pdf)).toEqual([`/documents/${PUBLIC_PDF.oct}.pdf`]);
    const text = JSON.stringify(issues);
    for (const id of Object.values(MEMBERS_PDF)) expect(text).not.toContain(id);
    expect(text).not.toMatch(/abab|987654|987,654/i);
    expect(Object.keys(issues[0]!).sort()).toEqual(['label', 'pdf', 'period', 'source', 'summary']);
  });

  it("links only a public PDF that is the issue's own: never a source file, another type, or a file whose id is not one", async () => {
    const only = (f: { id: string; audience: FileAudience; mimeType?: string; role?: FileRole }) => issue('Pensa Mensa, October-November 2026', { files: [f] });
    const issues = await liveData(
      reads({
        listPublishedItems: () =>
          Promise.resolve([
            only({ id: PUBLIC_PDF.oct, audience: FileAudience.PUBLIC, role: FileRole.SOURCE }),
            only({ id: PUBLIC_PDF.aug, audience: FileAudience.PUBLIC, mimeType: 'image/jpeg' }),
            only({ id: 'not-an-id', audience: FileAudience.PUBLIC }),
            only({ id: PUBLIC_PDF.jun, audience: FileAudience.UNSPECIFIED }),
          ]),
      }),
    ).issues();
    expect(issues).toEqual([]);
  });

  it('lists the newsletter only: not another document, a members or officers item, another kind, or a title outside the contract', async () => {
    const issues = await liveData(
      reads({
        listPublishedItems: () =>
          Promise.resolve([
            issue('Our bylaws'),
            issue('Pensa Mensa, October-November 2026', { visibility: ItemVisibility.MEMBERS }),
            issue('Pensa Mensa, October-November 2026', { visibility: ItemVisibility.OFFICERS }),
            issue('Pensa Mensa, October-November 2026', { kind: ContentKind.ANNOUNCEMENT }),
            issue('Pensa Mensa, October-December 2026'),
            issue('Pensa Mensa, November-October 2026'),
            issue('Pensa Mensa, December-January 2026'),
            issue('Pensa Mensa, October-November 26'),
            issue('Pensa Mensa, October-November 2026, extra'),
            issue('pensa mensa, october-november 2026'),
            issue('Pensa Mensa, [withheld]-November 2026'),
            create(ContentItemSchema, { id: ID.jun, slug: 'pensa-mensa-2026-06', kind: ContentKind.DOCUMENT }),
          ]),
      }),
    ).issues();
    expect(issues).toEqual([]);
  });

  // The loader's title for a December period (apps/api load.ts issueContract): each month with its own year.
  it('lists a December-January issue as period YYYY-12, newest first, the current issue for the home page', async () => {
    const issues = await liveData(
      reads({
        listPublishedItems: () =>
          Promise.resolve([
            issue('Pensa Mensa, October-November 2026', { files: files('oct') }),
            issue('Pensa Mensa, December 2026-January 2027', { id: ID.aug, summary: 'Volume 30, Number 6', files: files('aug') }),
            issue('Pensa Mensa, December 2025-January 2026', { id: ID.jun, summary: 'Volume 29, Number 6', files: files('jun') }),
          ]),
      }),
    ).issues();
    expect(issues).toEqual([
      { period: '2026-12', label: 'Pensa Mensa, December 2026-January 2027', summary: 'Volume 30, Number 6', pdf: `/documents/${PUBLIC_PDF.aug}.pdf`, source: 'pipeline' },
      { period: '2026-10', label: 'Pensa Mensa, October-November 2026', summary: 'Volume 30, Number 5', pdf: `/documents/${PUBLIC_PDF.oct}.pdf`, source: 'pipeline' },
      { period: '2025-12', label: 'Pensa Mensa, December 2025-January 2026', summary: 'Volume 29, Number 6', pdf: `/documents/${PUBLIC_PDF.jun}.pdf`, source: 'pipeline' },
    ]);
    expect(currentIssue(issues, '2026-12-23')?.period).toBe('2026-12');
  });

  it('rejects a December title whose second year is not the next one, and every other two-year or one-year December form', async () => {
    const titles = [
      'Pensa Mensa, December-January 2026',
      'Pensa Mensa, December-January 2027',
      'Pensa Mensa, December 2026-January 2026',
      'Pensa Mensa, December 2026-January 2028',
      'Pensa Mensa, December 2027-January 2026',
      'Pensa Mensa, December 2026-February 2027',
      'Pensa Mensa, November 2026-December 2026',
      'Pensa Mensa, October 2026-November 2026',
      'Pensa Mensa, December 2026-January 27',
      'Pensa Mensa, December 26-January 2027',
      'Pensa Mensa, December 2026 - January 2027',
      'Pensa Mensa, December 2026-January 2027, extra',
      'Pensa Mensa, December 9999-January 10000',
      'pensa mensa, december 2026-january 2027',
    ];
    const issues = await liveData(reads({ listPublishedItems: () => Promise.resolve(titles.map((t) => issue(t))) })).issues();
    expect(issues).toEqual([]);
  });

  it('keeps the title and summary as the API gave them, withheld text included', async () => {
    const [one] = await liveData(reads({ listPublishedItems: () => Promise.resolve([issue('Pensa Mensa, January-February 2027', { summary: 'Volume 31, Number [withheld]' })]) })).issues();
    expect(one).toMatchObject({ period: '2027-01', label: 'Pensa Mensa, January-February 2027', summary: 'Volume 31, Number [withheld]' });
  });

  // The API puts the item's id in the slug field when anything in the item is withheld (REDACT R2a);
  // a file-marked quote in a title does not (it is not counted), so the slug carries no meaning here.
  it("shows an issue the same whether the API gave its slug or its id in the slug field", async () => {
    const read = (slug: string) => liveData(reads({ listPublishedItems: () => Promise.resolve([issue('Pensa Mensa, October-November 2026', { slug })]) })).issues();
    const bySlug = await read('pensa-mensa-2026-10');
    const byId = await read(ID.oct);
    expect(byId).toEqual(bySlug);
    expect(byId).toHaveLength(1);
    expect(JSON.stringify(byId)).not.toContain(ID.oct);
    // A slug that says something else is not believed either: the title decides.
    expect(await read('pensa-mensa-1999-01')).toEqual(bySlug);
  });

  // The older issues' titles (apps/api src/load/issue.ts).
  it("lists a one-month issue, and an extra as an extra of its month, never as an issue", async () => {
    const issues = await liveData(
      reads({
        listPublishedItems: () =>
          Promise.resolve([
            issue('Pensa Mensa, March 2015: Flyer 2', { id: ID.aug, summary: '', files: files('aug') }),
            issue('Pensa Mensa, March 2015', { id: ID.jun, summary: 'Volume 19, Number 3', files: files('jun') }),
          ]),
      }),
    ).issues();
    expect(issues).toEqual([
      { period: '2015-03', label: 'Pensa Mensa, March 2015: Flyer 2', summary: '', pdf: `/documents/${PUBLIC_PDF.aug}.pdf`, source: 'pipeline', extra: 'Flyer 2' },
      { period: '2015-03', label: 'Pensa Mensa, March 2015', summary: 'Volume 19, Number 3', pdf: `/documents/${PUBLIC_PDF.jun}.pdf`, source: 'pipeline' },
    ]);
    expect(currentIssue(issues, '2026-12-23')?.label).toBe('Pensa Mensa, March 2015');
  });

  it('finds the current issue behind a page of extras and issues dated later, reading on only then', async () => {
    const asked: [number, number][] = [];
    const later = Array.from({ length: 24 }, (_unused, n) => issue(`Pensa Mensa, October 2026: Flyer${n === 0 ? '' : ` ${2 + (n % 8)}`}`));
    const all = [...later, issue('Pensa Mensa, October-November 2026')];
    const read = (list: ContentItem[]) =>
      liveData(reads({ listPublishedItems: (_kind, size, _as, pages = 1) => (asked.push([size, pages]), Promise.resolve(list.slice(0, size * pages))) })).issues();
    expect(currentIssue(await read(all), '2026-12-23')?.label).toBe('Pensa Mensa, October-November 2026');
    expect(asked).toEqual([[24, 1], [49, 4]]);
    asked.length = 0;
    await read([issue('Pensa Mensa, October-November 2026'), ...later]);
    await read([issue('Our bylaws')]);
    expect(asked).toEqual([[24, 1], [24, 1]]);
  });

  describe('the issues of some years (issuesOf)', () => {
    const member: Reader = { bearer: 'member.token', enrolee: true };
    const membersIssue = (over = {}) => issue('Pensa Mensa, March 2015', { visibility: ItemVisibility.MEMBERS, files: [{ id: MEMBERS_PDF.jun, audience: FileAudience.MEMBERS }], ...over });

    it('asks for fewer than 50 at a time, for those years, as the reader, and keeps no issue of another year an older API sent', async () => {
      const asked: unknown[][] = [];
      const live = liveData(
        reads({
          listPublishedItems: (...call) => {
            asked.push(call);
            return Promise.resolve([issue('Pensa Mensa, March 2015', { files: files('oct') }), issue('Pensa Mensa, October-November 2026', { files: files('aug') }), issue('Pensa Mensa, March 2014', { files: files('jun') })]);
          },
        }),
      );
      const list = await live.issuesOf({ from: 2015, to: 2015 }, member);
      expect(asked).toEqual([[ContentKind.DOCUMENT, 49, { bearer: 'member.token', enrolee: true }, 4, { from: 2015, to: 2015 }]]);
      expect(list.issues.map((i) => i.period)).toEqual(['2015-03']);
      expect((await live.issuesOf({ to: 2015 })).issues.map((i) => i.period)).toEqual(['2015-03', '2014-03']);
      expect((await live.issuesOf({ from: 2015 })).issues.map((i) => i.period)).toEqual(['2026-10', '2015-03']);
    });

    it("gives a member an issue for members only, marked so, with the members copy alone", async () => {
      const list = await liveData(reads({ listPublishedItems: () => Promise.resolve([membersIssue()]) })).issuesOf({}, member);
      expect(list).toEqual({ issues: [{ period: '2015-03', label: 'Pensa Mensa, March 2015', summary: 'Volume 30, Number 5', membersPdf: `/documents/${MEMBERS_PDF.jun}.pdf`, source: 'pipeline', membersOnly: true }], member: true, tokenRefused: false });
    });

    it('gives the public nothing of it, whatever the API sends: the answer is the one for no issue at all', async () => {
      const nothing = { issues: [], member: false, tokenRefused: false };
      const sent = [membersIssue(), membersIssue({ files: files('oct') }), membersIssue({ files: [{ id: PUBLIC_PDF.oct, audience: FileAudience.PUBLIC }] })];
      const live = liveData(reads({ listPublishedItems: () => Promise.resolve(sent) }));
      expect(await live.issuesOf({})).toEqual(nothing);
      expect(await live.issuesOf({}, { bearer: 'outsider.token', enrolee: false })).toEqual(nothing);
      expect(await liveData(reads({ listPublishedItems: () => Promise.resolve([]) })).issuesOf({})).toEqual(nothing);
      expect((await live.news()).issues).toEqual([]);
    });

    it('leaves out an issue for members that has no members copy to read, and one for officers', async () => {
      const live = liveData(reads({ listPublishedItems: () => Promise.resolve([membersIssue({ files: [{ id: PUBLIC_PDF.oct, audience: FileAudience.PUBLIC }] }), membersIssue({ visibility: ItemVisibility.OFFICERS })]) }));
      expect((await live.issuesOf({}, member)).issues).toEqual([]);
    });

    it('asks again as the public when the API refuses the token, and says so', async () => {
      const live = liveData(reads({ listPublishedItems: (_kind, _size, as) => (as ? Promise.reject(new ApiTokenRefused('ListPublishedItems')) : Promise.resolve([issue('Pensa Mensa, October-November 2026')])) }));
      const list = await live.issuesOf({}, member);
      expect(list).toMatchObject({ member: false, tokenRefused: true, issues: [{ period: '2026-10' }] });
      expect(list.issues[0]).not.toHaveProperty('membersPdf');
      const down = liveData(reads({ listPublishedItems: () => Promise.reject(new ApiUnavailable('ListPublishedItems')) }));
      await expect(down.issuesOf({}, member)).rejects.toBeInstanceOf(ApiUnavailable);
    });
  });

  describe('whether older issues are still being added (stillAdding)', () => {
    const MINUTES = 60_000;
    const every = Object.entries(EXPECTED).flatMap(([year, months]) => months.split(' ').map((month) => issue(`Pensa Mensa, ${monthName(`${year}-${month}`)}`, { files: files('oct') })));
    /** An API with these documents, and a clock to move. */
    const site = (there: ContentItem[]) => {
      const api = { there, down: false, asked: [] as unknown[][] };
      let now = Date.parse('2026-12-23T18:00:00Z');
      const live = liveData(
        reads({
          listPublishedItems: (...call) => {
            api.asked.push(call);
            return api.down ? Promise.reject(new ApiUnavailable('ListPublishedItems')) : Promise.resolve(api.there);
          },
        }),
        { now: () => now },
      );
      return { api, live, later: (minutes: number) => (now += minutes * MINUTES) };
    };
    /** The answer once a read begun by the call before has come back. */
    const settled = async (live: { stillAdding: () => Promise<boolean> }) => {
      await live.stillAdding();
      await new Promise((resolve) => setImmediate(resolve));
      return live.stillAdding();
    };

    it('reads the public list, in two parts that each have room, once for everybody who asks within ten minutes', async () => {
      const { api, live, later } = site(every.slice(1));
      expect(await Promise.all([live.stillAdding(), live.stillAdding()])).toEqual([true, true]);
      later(9);
      expect(await live.stillAdding()).toBe(true);
      expect(api.asked).toEqual([[ContentKind.DOCUMENT, 49, undefined, 4, { to: 2015 }], [ContentKind.DOCUMENT, 49, undefined, 4, { from: 2016 }]]);
    });

    it('is over by itself once all are there, and is then not asked about again', async () => {
      const { api, live, later } = site(every.slice(1));
      expect(await live.stillAdding()).toBe(true);
      api.there = every;
      later(11);
      expect(await settled(live)).toBe(false);
      api.asked.length = 0;
      later(1000);
      expect(await live.stillAdding()).toBe(false);
      expect(api.asked).toEqual([]);
    });

    it('nobody waits for a later read: the answer before stands until the next is there', async () => {
      const { api, live, later } = site(every.slice(1));
      await live.stillAdding();
      api.there = every;
      later(11);
      expect(await live.stillAdding()).toBe(true);
    });

    it('is not said when it cannot be known, and is not forgotten when the API fails later', async () => {
      const { api, live, later } = site(every.slice(1));
      api.down = true;
      expect(await live.stillAdding()).toBe(false);
      api.down = false;
      later(11);
      expect(await settled(live)).toBe(true);
      api.down = true;
      later(11);
      expect(await settled(live)).toBe(true);
    });

    it('is the public\'s answer: an issue for members only is not there', async () => {
      const [first, ...rest] = every as [ContentItem, ...ContentItem[]];
      const secret = issue(first.live!.title, { visibility: ItemVisibility.MEMBERS, files: [{ id: MEMBERS_PDF.jun, audience: FileAudience.MEMBERS }] });
      expect(await site([secret, ...rest]).live.stillAdding()).toBe(true);
    });
  });

  it('passes an unavailable API on to the page', async () => {
    await expect(liveData(reads({ listPublishedItems: () => Promise.reject(new ApiUnavailable('ListPublishedItems')) })).issues()).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

// A14 (S5a, S5b): /news as a signed-in reader. The API decides the audience from the token; the site
// shows what the API sent for it, never more: members items and files only when the API answered as
// for a member, never an officers item or file, never a source file, and no state between readers.
describe('liveData.news', () => {
  /** A session whose groups claim holds an nwfl enrolee group (D4): the only reader whose token goes. */
  const member: Reader = { bearer: 'member.token', enrolee: true };
  /** An enrolee claim the API answers as the public's (pending, or its member record has lapsed, say). */
  const notInRecords: Reader = { bearer: 'pending.token', enrolee: true };
  const UUIDS = {
    issue: 'd0c00000-0000-4000-8000-000000000010',
    issuePublic: 'f0000000-0000-4000-8000-000000000010',
    issueMembers: 'f1000000-0000-4000-8000-000000000010',
    issueOfficers: 'f2000000-0000-4000-8000-000000000010',
    issueSource: 'f3000000-0000-4000-8000-000000000010',
    issueMembersCopy: 'f4000000-0000-4000-8000-000000000010',
    issueMembersJpeg: 'f5000000-0000-4000-8000-000000000010',
    articlePublic: 'e0000000-0000-4000-8000-000000000001',
    articleMembers: 'e1000000-0000-4000-8000-000000000001',
    articleOfficers: 'e2000000-0000-4000-8000-000000000001',
    articleSource: 'e4000000-0000-4000-8000-000000000001',
    articleMembersCopy: 'e5000000-0000-4000-8000-000000000001',
    articleMembersJpeg: 'e6000000-0000-4000-8000-000000000001',
  };
  type FileInit = { id: string; audience: FileAudience; role?: FileRole; mimeType?: string };
  const stored = (f: FileInit) => ({ id: f.id, filename: `${f.id.slice(0, 2)}.pdf`, mimeType: f.mimeType ?? 'application/pdf', audience: f.audience, role: f.role ?? FileRole.PRIMARY, sizeBytes: 5n });
  const issueItem = (files: FileInit[]) =>
    create(ContentItemSchema, { id: UUIDS.issue, slug: 'pensa-mensa-2026-10', kind: ContentKind.DOCUMENT, live: { title: 'Pensa Mensa, October-November 2026', summary: 'Volume 30, Number 5', visibility: ItemVisibility.PUBLIC, files: files.map(stored) } });
  const passage = (text: string) => ({ kind: { case: 'members' as const, value: { blocks: [{ kind: { case: 'paragraph' as const, value: { inlines: [{ kind: { case: 'text' as const, value: { text } } }] } } }] } } });
  const redacted = { kind: { case: 'redacted' as const, value: {} } };
  const article = (slug: string, visibility: ItemVisibility, blocks: unknown[], files: FileInit[] = []) =>
    create(ContentItemSchema, {
      id: slug,
      slug,
      kind: ContentKind.ARTICLE,
      live: { title: `Title of ${slug}`, summary: `Summary of ${slug}`, visibility, approvedAt: timestampFromDate(new Date('2026-10-20T15:00:00Z')), body: { blocks: blocks as never }, files: files.map(stored) },
    });

  /**
   * What the API sends a member: their tree, members files, members items. Each members file that is not
   * the members copy (a source file, a public copy, another type, an id that is not one) comes before the
   * copy, so the first members file is never the copy by luck; the article lists them all.
   */
  const memberAnswer = () => ({
    [ContentKind.DOCUMENT]: [
      issueItem([
        { id: UUIDS.issueSource, audience: FileAudience.MEMBERS, role: FileRole.SOURCE },
        { id: UUIDS.issueMembersCopy, audience: FileAudience.MEMBERS, role: FileRole.PUBLIC_COPY },
        { id: UUIDS.issueMembersJpeg, audience: FileAudience.MEMBERS, mimeType: 'image/jpeg' },
        { id: 'not-an-id', audience: FileAudience.MEMBERS },
        { id: UUIDS.issueOfficers, audience: FileAudience.OFFICERS },
        { id: UUIDS.issueMembers, audience: FileAudience.MEMBERS },
        { id: UUIDS.issuePublic, audience: FileAudience.PUBLIC },
      ]),
    ],
    [ContentKind.ARTICLE]: [
      article('open-letter', ItemVisibility.PUBLIC, [para('Hello & welcome'), passage('The gate code is <1234>')], [
        { id: UUIDS.articleSource, audience: FileAudience.MEMBERS, role: FileRole.SOURCE },
        { id: UUIDS.articleMembersCopy, audience: FileAudience.MEMBERS, role: FileRole.PUBLIC_COPY },
        { id: UUIDS.articleMembersJpeg, audience: FileAudience.MEMBERS, mimeType: 'image/jpeg' },
        { id: 'not-an-id-either', audience: FileAudience.MEMBERS },
        { id: UUIDS.articlePublic, audience: FileAudience.PUBLIC },
        { id: UUIDS.articleMembers, audience: FileAudience.MEMBERS },
        { id: UUIDS.articleOfficers, audience: FileAudience.OFFICERS },
      ]),
      article('members-picnic', ItemVisibility.MEMBERS, [para('Bring a chair')]),
      article('board-notes', ItemVisibility.OFFICERS, [para('OFFICERS ONLY TEXT')], [{ id: UUIDS.articleOfficers, audience: FileAudience.OFFICERS }]),
    ],
  });

  /** What the API sends the public, or a token it answers as the public's: public trees, public files, members items with a placeholder. */
  const publicAnswer = () => ({
    [ContentKind.DOCUMENT]: [issueItem([{ id: UUIDS.issuePublic, audience: FileAudience.PUBLIC }])],
    [ContentKind.ARTICLE]: [
      article('open-letter', ItemVisibility.PUBLIC, [para('Hello & welcome'), redacted], [{ id: UUIDS.articlePublic, audience: FileAudience.PUBLIC }]),
      article('members-picnic', ItemVisibility.MEMBERS, [redacted]),
    ],
  });
  const para = (text: string) => ({ kind: { case: 'paragraph' as const, value: { inlines: [{ kind: { case: 'text' as const, value: { text } } }] } } });

  /** A fake API that answers by whether a token came, and remembers who asked for what. */
  function api(answer: (as: Reader | undefined) => Partial<Record<ContentKind, ContentItem[]>> | Error) {
    const asked: [ContentKind, number, string | undefined][] = [];
    const r = reads({
      listPublishedItems: (kind, size, as) => {
        asked.push([kind, size, as?.bearer]);
        const out = answer(as);
        return out instanceof Error ? Promise.reject(out) : Promise.resolve(out[kind] ?? []);
      },
    });
    return { reads: r, asked };
  }

  const ANONYMOUS = {
    issues: [{ period: '2026-10', label: 'Pensa Mensa, October-November 2026', summary: 'Volume 30, Number 5', pdf: `/documents/${UUIDS.issuePublic}.pdf`, source: 'pipeline' }],
    items: [
      {
        slug: 'open-letter',
        title: 'Title of open-letter',
        summary: 'Summary of open-letter',
        bodyHtml: `<p>Hello &amp; welcome</p><p class="members-note">${MEMBERS_PASSAGE}</p>`,
        publishedOn: '2026-10-20',
        source: 'submitted',
        files: [{ href: `/documents/${UUIDS.articlePublic}.pdf`, label: 'e0.pdf' }],
        membersOnly: false,
      },
    ],
    signedIn: false,
    member: false,
    tokenRefused: false,
    itemsUnavailable: false,
  };

  it('as the public: the issues exactly as issues() gives them, public articles only (page size 10), and no reader sent', async () => {
    const { reads: r, asked } = api(() => publicAnswer());
    const live = liveData(r);
    expect(await live.news()).toEqual(ANONYMOUS);
    expect((await live.news()).issues).toEqual(await live.issues());
    expect(asked.filter(([kind]) => kind === ContentKind.ARTICLE)).toEqual([[ContentKind.ARTICLE, 10, undefined], [ContentKind.ARTICLE, 10, undefined]]);
    expect(asked.every(([, , bearer]) => bearer === undefined)).toBe(true);
  });

  it('as the public, ignores members files, members items and officers items even when the API sends them', async () => {
    const { reads: r } = api(() => memberAnswer());
    const news = await liveData(r).news();
    const text = JSON.stringify(news);
    expect(news.signedIn).toBe(false);
    expect(news.items.map((i) => i.slug)).toEqual(['open-letter']);
    expect(news.issues[0]).not.toHaveProperty('membersPdf');
    for (const id of [UUIDS.issueMembers, UUIDS.issueOfficers, UUIDS.issueSource, UUIDS.articleMembers, UUIDS.articleOfficers, UUIDS.articleSource, UUIDS.articleMembersCopy, UUIDS.articleMembersJpeg]) expect(text).not.toContain(id);
    expect(text).not.toMatch(/1234|gate code|OFFICERS ONLY|members-picnic|board-notes/);
  });

  it("as a member: the members copy of an issue (members, primary, a PDF, an id) and nothing else, members items, members passages and members files", async () => {
    const { reads: r, asked } = api((as) => (as ? memberAnswer() : publicAnswer()));
    const news = await liveData(r).news(member);
    expect(asked).toEqual([
      [ContentKind.DOCUMENT, 24, 'member.token'],
      [ContentKind.ARTICLE, 10, 'member.token'],
    ]);
    expect(news.signedIn).toBe(true);
    expect(news.tokenRefused).toBe(false);
    expect(news.issues).toEqual([{ ...ANONYMOUS.issues[0], membersPdf: `/documents/${UUIDS.issueMembers}.pdf` }]);
    const december = (answer: Partial<Record<ContentKind, ContentItem[]>>) => ({
      ...answer,
      [ContentKind.DOCUMENT]: (answer[ContentKind.DOCUMENT] ?? []).map((i) => create(ContentItemSchema, { ...i, live: { ...i.live!, title: 'Pensa Mensa, December 2026-January 2027' } })),
    });
    const dec = await liveData(api((as) => december(as ? memberAnswer() : publicAnswer())).reads).news(member);
    expect(dec.issues).toEqual([{ ...ANONYMOUS.issues[0], period: '2026-12', label: 'Pensa Mensa, December 2026-January 2027', membersPdf: `/documents/${UUIDS.issueMembers}.pdf` }]);
    const decPublic = await liveData(api(() => december(memberAnswer())).reads).news();
    expect(decPublic.issues).toEqual([{ ...ANONYMOUS.issues[0], period: '2026-12', label: 'Pensa Mensa, December 2026-January 2027' }]);
    const [open, picnic, ...rest] = news.items;
    expect(rest).toEqual([]);
    expect(open).toMatchObject({ slug: 'open-letter', membersOnly: false });
    expect(open!.bodyHtml).toContain('<aside class="members-passage" aria-label="Members only">');
    expect(open!.bodyHtml).toContain('The gate code is &lt;1234&gt;');
    expect(open!.files).toEqual([
      { href: `/documents/${UUIDS.articlePublic}.pdf`, label: 'e0.pdf' },
      { href: `/documents/${UUIDS.articleMembers}.pdf`, label: 'e1.pdf', members: true },
    ]);
    expect(picnic).toMatchObject({ slug: 'members-picnic', membersOnly: true, bodyHtml: '<p>Bring a chair</p>', files: [] });
    const text = JSON.stringify(news);
    for (const id of [UUIDS.issueOfficers, UUIDS.issueSource, UUIDS.issueMembersCopy, UUIDS.issueMembersJpeg, UUIDS.articleOfficers, UUIDS.articleSource, UUIDS.articleMembersCopy, UUIDS.articleMembersJpeg]) expect(text).not.toContain(id);
    expect(text).not.toMatch(/OFFICERS ONLY|board-notes|not-an-id/);
  });

  it("as an officer: the same as a member's view, never an officers item, an officers file or a source file (D5)", async () => {
    const officerAnswer = memberAnswer();
    const { reads: r } = api(() => officerAnswer);
    const news = await liveData(r).news({ bearer: 'officer.token', enrolee: true });
    expect(news.items.map((i) => i.slug)).toEqual(['open-letter', 'members-picnic']);
    expect(news.issues[0]!.membersPdf).toBe(`/documents/${UUIDS.issueMembers}.pdf`);
    expect(news.items[0]!.files.map((f) => f.href)).toEqual([`/documents/${UUIDS.articlePublic}.pdf`, `/documents/${UUIDS.articleMembers}.pdf`]);
    expect(JSON.stringify(news)).not.toMatch(new RegExp(`${UUIDS.issueOfficers}|${UUIDS.issueSource}|${UUIDS.articleOfficers}|${UUIDS.articleSource}|OFFICERS ONLY`));
  });

  it("keys on the API's answer too: an enrolee claim the API answers as the public's reads as signed in without member access", async () => {
    const { reads: r } = api(() => publicAnswer());
    const news = await liveData(r).news(notInRecords);
    expect(news.signedIn).toBe(true);
    expect(news.issues).toEqual(ANONYMOUS.issues);
    expect(news.items.map((i) => i.slug)).toEqual(['open-letter']);
    expect(news.items[0]!.bodyHtml).toBe(`<p>Hello &amp; welcome</p><p class="members-note">${NO_MEMBER_ACCESS} <a href="/help">Ask for help</a></p>`);
    expect(news.items[0]!.files).toEqual(ANONYMOUS.items[0]!.files);
  });

  it('reads a bearer that is not one b64token as no reader at all: the public view, even when the API sends more than it should (S5a-1)', async () => {
    const { reads: r, asked } = api(() => memberAnswer());
    const news = await liveData(r).news({ bearer: 'not a b64token', enrolee: true });
    expect(news).toEqual(await liveData(api(() => memberAnswer()).reads).news());
    expect(news.signedIn).toBe(false);
    expect(asked.map(([, , bearer]) => bearer)).toEqual([undefined, undefined]);
    const text = JSON.stringify(news);
    for (const id of [UUIDS.issueMembers, UUIDS.articleMembers]) expect(text).not.toContain(id);
    expect(text).not.toMatch(/1234|members-picnic/);
  });

  it('asks again as the public, once, when the API refuses the token, and says so: never a 503, and no box that says the account has no member access', async () => {
    const { reads: r, asked } = api((as) => (as ? new ApiTokenRefused('ListPublishedItems') : publicAnswer()));
    const news = await liveData(r).news(member, { signIn: '/sign-in?return=%2Fnews&again=1' });
    const box = '<p class="members-note">Members-only passage, <a href="/sign-in?return=%2Fnews&amp;again=1">sign in</a> to read.</p>';
    expect(news).toEqual({ ...ANONYMOUS, items: [{ ...ANONYMOUS.items[0]!, bodyHtml: `<p>Hello &amp; welcome</p>${box}` }], tokenRefused: true });
    expect(asked.filter(([, , bearer]) => bearer === undefined).map(([kind]) => kind).sort()).toEqual([ContentKind.DOCUMENT, ContentKind.ARTICLE].sort());
    expect(asked.filter(([, , bearer]) => bearer !== undefined).length).toBeLessThanOrEqual(2);
  });

  it('still gives the issues when only the articles cannot be read, and says so to a reader: the issues never wait on the articles (N4)', async () => {
    /** The fake API with its articles read down, whoever asks. */
    const articlesDown = (inner: ApiReads): ApiReads => ({
      ...inner,
      listPublishedItems: (kind, size, as) => (kind === ContentKind.ARTICLE ? Promise.reject(new ApiUnavailable('ListPublishedItems')) : inner.listPublishedItems(kind, size, as)),
    });
    // With no reader, /news is exactly what it was before A14 read any article: the issues, no line, no 503 (NOTE-1).
    expect(await liveData(articlesDown(api(() => publicAnswer()).reads)).news()).toEqual({ ...ANONYMOUS, items: [], itemsUnavailable: false });
    expect(await liveData(articlesDown(api(() => publicAnswer()).reads)).news({ bearer: 'not a b64token', enrolee: true })).toEqual({ ...ANONYMOUS, items: [], itemsUnavailable: false });
    const asMember = await liveData(articlesDown(api((as) => (as ? memberAnswer() : publicAnswer())).reads)).news(member);
    expect(asMember).toMatchObject({ items: [], itemsUnavailable: true, signedIn: true, tokenRefused: false });
    expect(asMember.issues[0]!.membersPdf).toBe(`/documents/${UUIDS.issueMembers}.pdf`);
    // A refused token is still asked again as the public, with the articles still down.
    const refused = await liveData(articlesDown(api((as) => (as ? new ApiTokenRefused('ListPublishedItems') : publicAnswer())).reads)).news(member);
    expect(refused).toEqual({ ...ANONYMOUS, items: [], itemsUnavailable: true, tokenRefused: true });
    // The issues down is the page's own failure, as before A14.
    const docsDown = reads({ listPublishedItems: (kind) => (kind === ContentKind.DOCUMENT ? Promise.reject(new ApiUnavailable('ListPublishedItems')) : Promise.resolve(publicAnswer()[ContentKind.ARTICLE])) });
    await expect(liveData(docsDown).news()).rejects.toBeInstanceOf(ApiUnavailable);
    // Anything but an unavailable API is not swallowed.
    const bug = reads({ listPublishedItems: (kind) => (kind === ContentKind.ARTICLE ? Promise.reject(new TypeError('bug')) : Promise.resolve(publicAnswer()[ContentKind.DOCUMENT])) });
    await expect(liveData(bug).news()).rejects.toBeInstanceOf(TypeError);
  });

  // A14 round 2 (SHOULD-1): the API may send a member a redacted node too (a privacy mark the members lens
  // withholds whole, apps/api/src/redaction/render.ts). Whether it read the caller as a member is decided
  // from the whole answer: a members node, or a members file in either list, which the public is never sent.
  describe('answered as a member, from the whole answer', () => {
    const withheldWhole = () => article('trip-notes', ItemVisibility.MEMBERS, [redacted]);
    const openWithRedacted = (files: FileInit[] = []) => article('open-letter', ItemVisibility.PUBLIC, [para('Hello & welcome'), redacted], files);
    const NOTE = `<p class="members-note">${NOT_SHOWN}</p>`;

    it("shows a member everything the API sent beside a redacted node: the passage, the members item, and a note that says nothing of their access", async () => {
      const answer = memberAnswer();
      const [open, picnic, board] = answer[ContentKind.ARTICLE];
      open!.live!.body!.blocks.push(create(BlockSchema, redacted as never));
      picnic!.live!.body!.blocks.push(create(BlockSchema, redacted as never));
      const { reads: r } = api(() => ({ ...answer, [ContentKind.ARTICLE]: [open!, picnic!, board!, withheldWhole()] }));
      const news = await liveData(r).news(member, { signIn: '/sign-in?return=%2Fnews&again=1' });
      expect(news.signedIn).toBe(true);
      expect(news.items.map((i) => [i.slug, i.membersOnly])).toEqual([['open-letter', false], ['members-picnic', true], ['trip-notes', true]]);
      expect(news.items[0]!.bodyHtml).toContain('The gate code is &lt;1234&gt;');
      expect(news.items[0]!.bodyHtml.endsWith(NOTE)).toBe(true);
      expect(news.items[1]!.bodyHtml).toBe(`<p>Bring a chair</p>${NOTE}`);
      expect(news.items[2]).toMatchObject({ bodyHtml: NOTE, files: [] });
      const text = JSON.stringify(news);
      expect(text).not.toContain('member access');
      expect(text).not.toContain('sign-in');
      expect(text).not.toContain(MEMBERS_PASSAGE);
    });

    const proofs: [string, () => Partial<Record<ContentKind, ContentItem[]>>][] = [
      ['a members passage in another article', () => ({ [ContentKind.ARTICLE]: [openWithRedacted(), withheldWhole(), article('other', ItemVisibility.PUBLIC, [passage('PASSAGE')])] })],
      ['a members inline in another article', () => ({ [ContentKind.ARTICLE]: [openWithRedacted(), withheldWhole(), article('other', ItemVisibility.PUBLIC, [{ kind: { case: 'paragraph', value: { inlines: [{ kind: { case: 'members', value: { inlines: [{ kind: { case: 'text', value: { text: 'INLINE' } } }] } } }] } } }])] })],
      ['a members file on an issue alone', () => ({ [ContentKind.DOCUMENT]: [issueItem([{ id: UUIDS.issuePublic, audience: FileAudience.PUBLIC }, { id: UUIDS.issueMembers, audience: FileAudience.MEMBERS }])], [ContentKind.ARTICLE]: [openWithRedacted(), withheldWhole()] })],
      ['a members file on an article alone', () => ({ [ContentKind.ARTICLE]: [openWithRedacted([{ id: UUIDS.articlePublic, audience: FileAudience.PUBLIC }, { id: UUIDS.articleMembers, audience: FileAudience.MEMBERS }]), withheldWhole()] })],
      ['a members passage in an issue', () => ({ [ContentKind.DOCUMENT]: [create(ContentItemSchema, { id: 'doc', kind: ContentKind.DOCUMENT, live: { title: 'Not an issue', visibility: ItemVisibility.PUBLIC, body: { blocks: [passage('IN A DOCUMENT')] as never } } })], [ContentKind.ARTICLE]: [openWithRedacted(), withheldWhole()] })],
    ];
    for (const [name, answer] of proofs) {
      it(`reads ${name} as the API's word that this is a member: every redacted node gets the neutral note, and the members item is shown`, async () => {
        const news = await liveData(api(answer).reads).news(member);
        const [open, trip] = news.items;
        expect(open).toMatchObject({ slug: 'open-letter', bodyHtml: `<p>Hello &amp; welcome</p>${NOTE}` });
        expect(trip).toMatchObject({ slug: 'trip-notes', membersOnly: true, bodyHtml: NOTE });
        expect(JSON.stringify(news)).not.toContain('member access');
      });
    }

    it("falls back to the redacted rule when nothing in the answer proves member standing: a public or an officers file proves nothing", async () => {
      const files: FileInit[] = [{ id: UUIDS.articlePublic, audience: FileAudience.PUBLIC }, { id: UUIDS.articleOfficers, audience: FileAudience.OFFICERS }];
      const { reads: r } = api(() => ({ [ContentKind.DOCUMENT]: [issueItem([{ id: UUIDS.issuePublic, audience: FileAudience.PUBLIC }, { id: UUIDS.issueOfficers, audience: FileAudience.OFFICERS }])], [ContentKind.ARTICLE]: [openWithRedacted(files), withheldWhole(), article('plain', ItemVisibility.PUBLIC, [para('No passage')])] }));
      const news = await liveData(r).news(member);
      expect(news.items.map((i) => i.slug)).toEqual(['open-letter', 'plain']);
      expect(news.items[0]!.bodyHtml).toBe(`<p>Hello &amp; welcome</p><p class="members-note">${NO_MEMBER_ACCESS} <a href="/help">Ask for help</a></p>`);
      expect(news.items[1]!.bodyHtml).toBe('<p>No passage</p>');
    });

    it("never takes proof from the public's answer: no reader, or a refused token asked again as the public, stays the public's view", async () => {
      const buggy = () => ({ ...memberAnswer(), [ContentKind.ARTICLE]: [...memberAnswer()[ContentKind.ARTICLE], withheldWhole()] });
      const anonymous = await liveData(api(buggy).reads).news();
      const refused = await liveData(api((as) => (as ? new ApiTokenRefused('ListPublishedItems') : buggy())).reads).news(member);
      for (const news of [anonymous, refused]) {
        const text = JSON.stringify(news);
        expect(news.items.map((i) => i.slug)).toEqual(['open-letter']);
        expect(news.issues[0]).not.toHaveProperty('membersPdf');
        expect(text).not.toMatch(/1234|gate code|trip-notes|members-picnic/);
        expect(text).not.toContain(NOT_SHOWN);
      }
    });
  });

  it('passes an unavailable API on, with or without a reader, and a refusal of the public read too', async () => {
    await expect(liveData(api(() => new ApiUnavailable('ListPublishedItems')).reads).news(member)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(liveData(api(() => new ApiUnavailable('ListPublishedItems')).reads).news()).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(liveData(api(() => new ApiTokenRefused('ListPublishedItems')).reads).news()).rejects.toBeInstanceOf(ApiTokenRefused);
  });

  it("carries nothing from one reader to the next: a member's read, then the public's, alone or at once, gives the public view", async () => {
    const { reads: r } = api((as) => (as ? memberAnswer() : publicAnswer()));
    const live = liveData(r);
    const fresh = await liveData(api(() => publicAnswer()).reads).news();
    await live.news(member);
    expect(await live.news()).toEqual(fresh);
    const together = await Promise.all([live.news(member), live.news(), live.news(member), live.news()]);
    expect(together[1]).toEqual(fresh);
    expect(together[3]).toEqual(fresh);
    expect(together[0]!.issues[0]!.membersPdf).toBeDefined();
  });

  it("leaves every other section the public's, before and after a member's /news and PDF: no token ever reaches them", async () => {
    const asked: [ContentKind, string | undefined][] = [];
    const files: (string | undefined)[] = [];
    const live = liveData(
      reads({
        listPublishedItems: (kind, _size, as) => (asked.push([kind, as?.bearer]), Promise.resolve([])),
        readFile: (_id, as) => (files.push(as?.bearer), Promise.resolve({ kind: 'not_found' as const })),
      }),
    );
    const others = async () => {
      await live.announcements();
      await live.treasurerSummaries();
      await live.minutes();
      await live.presidentReport();
      await live.issues();
    };
    const PUBLIC_READS = [ContentKind.ANNOUNCEMENT, ContentKind.TREASURER_SUMMARY, ContentKind.MINUTES, ContentKind.PRESIDENT_REPORT, ContentKind.DOCUMENT].map((kind) => [kind, undefined]);
    await others();
    await live.news(member);
    await live.file(UUIDS.issueMembers, member);
    await others();
    await live.news();
    await live.file(UUIDS.issueMembers);
    expect(asked).toEqual([...PUBLIC_READS, [ContentKind.DOCUMENT, 'member.token'], [ContentKind.ARTICLE, 'member.token'], ...PUBLIC_READS, [ContentKind.DOCUMENT, undefined], [ContentKind.ARTICLE, undefined]]);
    expect(files).toEqual(['member.token', undefined]);
  });

  it('skips an article the API sent with no live version, whoever reads', async () => {
    const bare = create(ContentItemSchema, { id: 'bare', slug: 'bare', kind: ContentKind.ARTICLE });
    const { reads: r } = api(() => ({ [ContentKind.ARTICLE]: [bare, ...publicAnswer()[ContentKind.ARTICLE]] }));
    expect((await liveData(r).news()).items.map((i) => i.slug)).toEqual(['open-letter']);
    expect((await liveData(r).news(member)).items.map((i) => i.slug)).toEqual(['open-letter']);
  });

  it('puts the sign-in link in the public box only when asked, and never for a signed-in reader', async () => {
    const live = liveData(api((as) => (as ? publicAnswer() : publicAnswer())).reads);
    const signIn = '/sign-in?return=%2Fnews';
    expect((await live.news(undefined, { signIn })).items[0]!.bodyHtml).toContain(`<a href="${signIn}">sign in</a>`);
    expect((await live.news(notInRecords, { signIn })).items[0]!.bodyHtml).not.toContain('sign-in');
  });

  it('shows members items to the public by title and summary only when the teaser switch is on (D1), never a body or a file the API sent; hidden by default', async () => {
    const teaserPublicPdf = 'e3000000-0000-4000-8000-000000000001';
    // A buggy API sends the public the members item in full, a members passage, a members file and a public one.
    const full = article('members-picnic', ItemVisibility.MEMBERS, [para('MEMBERS BODY CANARY'), passage('The gate code is <1234>')], [
      { id: UUIDS.articleMembers, audience: FileAudience.MEMBERS },
      { id: teaserPublicPdf, audience: FileAudience.PUBLIC },
    ]);
    const [open] = publicAnswer()[ContentKind.ARTICLE];
    const { reads: r } = api((as) => (as ? publicAnswer() : { [ContentKind.ARTICLE]: [open!, full] }));
    expect((await liveData(r).news()).items.map((i) => i.slug)).toEqual(['open-letter']);
    const teased = await liveData(r, { membersTeasers: true }).news();
    expect(teased.items.map((i) => [i.slug, i.membersOnly])).toEqual([['open-letter', false], ['members-picnic', true]]);
    expect(teased.items[1]).toEqual({
      slug: 'members-picnic',
      title: 'Title of members-picnic',
      summary: 'Summary of members-picnic',
      bodyHtml: `<p class="members-note">${MEMBERS_ITEM_NO_SIGN_IN}</p>`,
      publishedOn: '2026-10-20',
      source: 'submitted',
      files: [],
      membersOnly: true,
      teaser: true,
    });
    expect(JSON.stringify(teased)).not.toMatch(new RegExp(`MEMBERS BODY|1234|gate code|${UUIDS.articleMembers}|${teaserPublicPdf}`));
    const signIn = '/sign-in?return=%2Fnews';
    expect((await liveData(r, { membersTeasers: true }).news(undefined, { signIn })).items[1]!.bodyHtml).toBe(`<p class="members-note">Members only, <a href="${signIn}">sign in</a> to read.</p>`);
    // A signed-in reader the API answered as the public's gets the same switch, with the box that says so.
    expect((await liveData(r).news(notInRecords)).items.map((i) => i.slug)).toEqual(['open-letter']);
    const pending = await liveData(r, { membersTeasers: true }).news(notInRecords, { signIn });
    expect(pending.items[1]).toMatchObject({ slug: 'members-picnic', membersOnly: true, teaser: true, files: [], bodyHtml: `<p class="members-note">${NO_MEMBER_ACCESS_ITEM} <a href="/help">Ask for help</a></p>` });
    // A members item a member may read is no teaser.
    const asMember = await liveData(api(() => memberAnswer()).reads, { membersTeasers: true }).news(member);
    expect(asMember.items.find((i) => i.slug === 'members-picnic')).not.toHaveProperty('teaser');
  });

  // D4 (11-03): a second guard. The members view needs both the API's answer as a member's AND the
  // session's groups claim holding an nwfl enrolee group (AC6 b). A session without one is the public's:
  // its token is never sent, so nothing members-only can even arrive, and the box says the account has
  // no member access (never "sign in", which would only sign the same account in again).
  describe("a session without an nwfl enrolee group (D4): the public's view, whatever the API would say", () => {
    const claimless: [string, Reader][] = [
      ['no enrolee claim at all', { bearer: 'stale.token' }],
      ['an officers-only claim', { bearer: 'officer.token', enrolee: false }],
    ];
    const BOX = `<p class="members-note">${NO_MEMBER_ACCESS} <a href="/help">Ask for help</a></p>`;
    const SECRETS = new RegExp(`1234|gate code|Bring a chair|OFFICERS ONLY|board-notes|sign-in|${Object.values(UUIDS).filter((id) => id !== UUIDS.issuePublic && id !== UUIDS.articlePublic).join('|')}`);

    for (const [name, reader] of claimless) {
      it(`${name}: no token is sent; the public's issues and articles, and the box that says the account has no member access`, async () => {
        // The API would read this token as a member's (its records say so): it is never asked.
        const { reads: r, asked } = api((as) => (as ? memberAnswer() : publicAnswer()));
        const news = await liveData(r).news(reader, { signIn: '/sign-in?return=%2Fnews&again=1' });
        expect(asked).toEqual([[ContentKind.DOCUMENT, 24, undefined], [ContentKind.ARTICLE, 10, undefined]]);
        expect(news).toEqual({ ...ANONYMOUS, items: [{ ...ANONYMOUS.items[0]!, bodyHtml: `<p>Hello &amp; welcome</p>${BOX}` }] });
        expect(JSON.stringify(news)).not.toMatch(SECRETS);
      });

      it(`${name}: with teasers on, the members item by title and summary with the same box, and from an API that sends the public too much, none of it`, async () => {
        const { reads: r, asked } = api(() => memberAnswer());
        const news = await liveData(r, { membersTeasers: true }).news(reader, { signIn: '/sign-in?return=%2Fnews&again=1' });
        expect(asked.map(([, , bearer]) => bearer)).toEqual([undefined, undefined]);
        expect(news.signedIn).toBe(false);
        expect(news.issues).toEqual(ANONYMOUS.issues);
        expect(news.items.map((i) => [i.slug, i.membersOnly, i.teaser])).toEqual([['open-letter', false, undefined], ['members-picnic', true, true]]);
        expect(news.items[1]).toEqual({ slug: 'members-picnic', title: 'Title of members-picnic', summary: 'Summary of members-picnic', bodyHtml: `<p class="members-note">${NO_MEMBER_ACCESS_ITEM} <a href="/help">Ask for help</a></p>`, publishedOn: '2026-10-20', source: 'submitted', files: [], membersOnly: true, teaser: true });
        expect(news.items[0]!.files).toEqual(ANONYMOUS.items[0]!.files);
        expect(JSON.stringify(news)).not.toMatch(SECRETS);
      });

      it(`${name}: articles that cannot be read are left out as for the public, with no line and no 503`, async () => {
        const down: ApiReads = reads({ listPublishedItems: (kind) => (kind === ContentKind.ARTICLE ? Promise.reject(new ApiUnavailable('ListPublishedItems')) : Promise.resolve(publicAnswer()[ContentKind.DOCUMENT])) });
        expect(await liveData(down).news(reader)).toEqual({ ...ANONYMOUS, items: [], itemsUnavailable: false });
      });

      it(`${name}: a file is read as the public's`, async () => {
        const asked: (string | undefined)[] = [];
        const live = liveData(reads({ readFile: (_id, as) => (asked.push(as?.bearer), Promise.resolve({ kind: 'not_found' as const })) }));
        expect(await live.file(UUIDS.issueMembers, reader)).toEqual({ kind: 'not_found' });
        expect(asked).toEqual([undefined]);
      });
    }

    it('takes the members view only when both say member: the claim and the API', async () => {
      const cases: [Reader | undefined, 'member' | 'public', boolean][] = [
        [member, 'member', true],
        [member, 'public', false],
        [{ bearer: 'stale.token', enrolee: false }, 'member', false],
        [{ bearer: 'stale.token', enrolee: false }, 'public', false],
        [undefined, 'member', false],
      ];
      for (const [reader, apiSays, membersView] of cases) {
        const { reads: r } = api((as) => (as === undefined ? publicAnswer() : apiSays === 'member' ? memberAnswer() : publicAnswer()));
        const news = await liveData(r, { membersTeasers: true }).news(reader);
        const label = `${JSON.stringify(reader)} ${apiSays}`;
        expect(news.issues[0]!.membersPdf !== undefined, label).toBe(membersView);
        expect(news.items.some((i) => i.bodyHtml.includes('1234')), label).toBe(membersView);
        expect(news.items.find((i) => i.slug === 'members-picnic')?.teaser, label).toBe(membersView ? undefined : true);
      }
    });
  });

  // AC6 (b) with D4, from the sign-in to the page: every nwfl enrolee is in nwfl-users (nwfl-members for an
  // account set by hand); member standing lives only in the API's records. The members view needs both.
  describe('from the sign-in to the page: an nwfl enrolee group in the claim AND member standing in the API', () => {
    const NOW = 1_800_000_000;
    const BOX = `<p class="members-note">${NO_MEMBER_ACCESS} <a href="/help">Ask for help</a></p>`;
    /** The reader the page would send for a sign-in with these groups and a token with `left` seconds to live. */
    function signedIn(groups: string[], bearer: string, left = 3600, prefix?: string) {
      const store = new TokenStore<Tokens>();
      const session = newSession({ sub: '0f8e2c4a-1b3d-4e5f-8a9b-0c1d2e3f4a5b', groups }, NOW - 60, prefix);
      store.put(session.sid, { access_token: bearer, expires_at: NOW + left }, session.exp);
      return readerFor(session, { tokens: store, now: () => NOW });
    }
    /** The API as AC6 b has it: standing by the token's subject in its records, officers by their group. */
    const STANDING: Record<string, 'member' | 'pending' | 'officers'> = { 'member.tok': 'member', 'pending.tok': 'pending', 'officers.tok': 'officers' };
    const byStanding = (as: Reader | undefined) => (as !== undefined && STANDING[as.bearer] !== 'pending' ? memberAnswer() : publicAnswer());

    const cases: [string, string[], string, boolean, string?][] = [
      ['nwfl-users alone, member standing', ['nwfl-users'], 'member.tok', true],
      ['nwfl-users and an officers group, member standing', ['nwfl-users', 'nwfl-officers'], 'member.tok', true],
      ['nwfl-members (set by hand), member standing', ['nwfl-members'], 'member.tok', true],
      ['mensa-nwfl-users under the mensa-nwfl- prefix, member standing', ['mensa-nwfl-users'], 'member.tok', true, 'mensa-nwfl-'],
      ['nwfl-users alone, pending standing', ['nwfl-users'], 'pending.tok', false],
      ['nwfl-members, pending standing', ['nwfl-members'], 'pending.tok', false],
      ['neither group, member standing', [], 'member.tok', false],
      ['the pending group alone, member standing', ['nwfl-pending'], 'member.tok', false],
      ['officers only (the API would answer as officers)', ['nwfl-officers'], 'officers.tok', false],
      ['officers and a seat, no enrolee group', ['nwfl-officers', 'nwfl-office-president'], 'officers.tok', false],
      ['a foreign account on the shared provider', ['fc-users', 'mensa-other-users'], 'member.tok', false],
      ['upper case', ['NWFL-USERS'], 'member.tok', false],
      ['padded', [' nwfl-users '], 'member.tok', false],
      ['zero-width', ['nwfl-users\u200b'], 'member.tok', false],
      ['homoglyph', ['nwfl-us\u0435rs'], 'member.tok', false],
      ['singular', ['nwfl-user'], 'member.tok', false],
      ['another prefix', ['mensa-nwfl-users'], 'member.tok', false],
      ['the bare group under a configured prefix', ['nwfl-users'], 'member.tok', false, 'mensa-nwfl-'],
      ['past the 20th group', [...Array.from({ length: 20 }, (_, i) => `nwfl-g${i}`), 'nwfl-users'], 'member.tok', false],
    ];
    for (const [name, groups, bearer, membersView, prefix] of cases) {
      it(`${name}: ${membersView ? 'the members view' : "the public's view, with the box that says the account has no member access"}`, async () => {
        const { reader, lapsed } = signedIn(groups, bearer, 3600, prefix);
        expect(lapsed).toBe(false);
        const { reads: r, asked } = api(byStanding);
        const news = await liveData(r, { membersTeasers: true }).news(reader, { signIn: '/sign-in?return=%2Fnews&again=1' });
        const sent = asked.map(([, , b]) => b);
        expect(news.issues[0]!.membersPdf !== undefined).toBe(membersView);
        expect(news.items.some((i) => i.bodyHtml.includes('1234'))).toBe(membersView);
        expect(news.items.find((i) => i.slug === 'members-picnic')?.teaser).toBe(membersView ? undefined : true);
        if (membersView) {
          expect(sent).toEqual([bearer, bearer]);
        } else {
          // Signed in with no member access: never the box that sends the reader to sign in again.
          expect(news.items[0]!.bodyHtml).toBe(`<p>Hello &amp; welcome</p>${BOX}`);
          expect(JSON.stringify(news)).not.toContain('sign-in');
          // An enrolee's token goes and the API says pending; any other session never has its token sent.
          expect(sent).toEqual(bearer === 'pending.tok' ? [bearer, bearer] : [undefined, undefined]);
        }
      });
    }

    it('a lapsed token without an enrolee group: no token goes, and the page shows the box that says the account has no member access, not "sign in again"', async () => {
      for (const groups of [['nwfl-officers'], []]) {
        const { reader, lapsed } = signedIn(groups, 'officers.tok', 0);
        expect(lapsed, String(groups)).toBe(false);
        const { reads: r, asked } = api(byStanding);
        const news = await liveData(r, { membersTeasers: true }).news(reader, { signIn: '/sign-in?return=%2Fnews&again=1' });
        expect(asked.map(([, , b]) => b)).toEqual([undefined, undefined]);
        expect(news.items[0]!.bodyHtml).toBe(`<p>Hello &amp; welcome</p>${BOX}`);
        expect(news.items[1]!.bodyHtml).toBe(`<p class="members-note">${NO_MEMBER_ACCESS_ITEM} <a href="/help">Ask for help</a></p>`);
      }
    });

    it('a lapsed token with an enrolee group says lapsed and sends nothing: the public view, with the sign-in box', async () => {
      const { reader, lapsed } = signedIn(['nwfl-users'], 'member.tok', 0);
      expect({ reader, lapsed }).toEqual({ reader: undefined, lapsed: true });
    });
  });
});

describe('liveData.file as a signed-in reader', () => {
  const FILE = 'f1000000-0000-4000-8000-000000000010';
  it("reads the file with the reader's token, and as the public once more when the API refuses it", async () => {
    const asked: (string | undefined)[] = [];
    const live = liveData(
      reads({
        readFile: (_id, as) => {
          asked.push(as?.bearer);
          return as?.bearer === 'refused' ? Promise.reject(new ApiTokenRefused('ReadFile')) : Promise.resolve({ kind: 'not_found' });
        },
      }),
    );
    const onTokenRefused = vi.fn();
    expect(await live.file(FILE, { bearer: 'member.token', enrolee: true }, { onTokenRefused })).toEqual({ kind: 'not_found' });
    expect(onTokenRefused).not.toHaveBeenCalled();
    expect(await live.file(FILE, { bearer: 'refused', enrolee: true }, { onTokenRefused })).toEqual({ kind: 'not_found' });
    expect(onTokenRefused).toHaveBeenCalledTimes(1);
    expect(await live.file('../x', { bearer: 'member.token', enrolee: true })).toEqual({ kind: 'not_found' });
    expect(asked).toEqual(['member.token', 'refused', undefined]);
    await expect(liveData(reads({ readFile: () => Promise.reject(new ApiTokenRefused('ReadFile')) })).file(FILE)).rejects.toBeInstanceOf(ApiTokenRefused);
  });

  it('says who a call with no token is for: someone signed in, their token not sent or refused, or nobody', async () => {
    const asked: unknown[] = [];
    const live = liveData(reads({ readFile: (_id, as, who) => (asked.push([as?.bearer, who]), as ? Promise.reject(new ApiTokenRefused('ReadFile')) : Promise.resolve({ kind: 'not_found' as const })) }));
    await live.file(FILE, { bearer: 'refused', enrolee: true }, { signedIn: true });
    await live.file(FILE, { bearer: 'no.claim', enrolee: false }, { signedIn: true });
    await live.file(FILE, undefined, { signedIn: true });
    await live.file(FILE);
    expect(asked).toEqual([['refused', undefined], [undefined, 'signed-in-public'], [undefined, 'signed-in-public'], [undefined, 'signed-in-public'], [undefined, undefined]]);
  });

  it('reads the file as the public for a bearer that is not one b64token (S5a-1)', async () => {
    const asked: (string | undefined)[] = [];
    const live = liveData(reads({ readFile: (_id, as) => (asked.push(as?.bearer), Promise.resolve({ kind: 'not_found' as const })) }));
    expect(await live.file(FILE, { bearer: 'two words', enrolee: true })).toEqual({ kind: 'not_found' });
    expect(asked).toEqual([undefined]);
  });

  it('passes an unavailable API on with a reader too, without asking again', async () => {
    let asked = 0;
    const live = liveData(reads({ readFile: () => (asked++, Promise.reject(new ApiUnavailable('ReadFile'))) }));
    await expect(live.file(FILE, { bearer: 'member.token', enrolee: true })).rejects.toBeInstanceOf(ApiUnavailable);
    expect(asked).toBe(1);
  });
});

describe('liveData.fileHead', () => {
  const FILE = 'f1000000-0000-4000-8000-000000000010';
  const named = (token: boolean) => ({ kind: 'pdf' as const, filename: 'x.pdf', size: 1, sha256: 'ab'.repeat(32), audience: 'public' as const, token });

  it("asks with the reader's token as file() does, and once more without it when the API refuses it", async () => {
    const asked: (string | undefined)[] = [];
    const live = liveData(reads({ fileHead: (_id, as) => (asked.push(as?.bearer), as?.bearer === 'refused' ? Promise.reject(new ApiTokenRefused('GetFileHead')) : Promise.resolve(named(as !== undefined))) }));
    expect(await live.fileHead(FILE, { bearer: 'member.token', enrolee: true })).toEqual(named(true));
    for (const reader of [{ bearer: 'refused', enrolee: true }, { bearer: 'no.claim', enrolee: false }, { bearer: 'two words', enrolee: true }, undefined]) expect(await live.fileHead(FILE, reader)).toEqual(named(false));
    expect(asked).toEqual(['member.token', 'refused', undefined, undefined, undefined, undefined]);
    const whom: unknown[] = [];
    const each = liveData(reads({ fileHead: (_id, as, who) => (whom.push(who), as ? Promise.reject(new ApiTokenRefused('GetFileHead')) : Promise.resolve(named(false))) }));
    const onTokenRefused = vi.fn();
    await each.fileHead(FILE, { bearer: 'refused', enrolee: true }, { signedIn: true, onTokenRefused });
    expect(onTokenRefused).toHaveBeenCalledTimes(1);
    await each.fileHead(FILE, undefined, { signedIn: true, onTokenRefused });
    await each.fileHead(FILE);
    expect(onTokenRefused).toHaveBeenCalledTimes(1);
    expect(whom).toEqual([undefined, 'signed-in-public', 'signed-in-public', undefined]);
    expect(await live.fileHead('../x', { bearer: 'member.token', enrolee: true })).toEqual({ kind: 'not_found' });
    expect(asked).toHaveLength(6);
  });

  it('passes an API that cannot answer on, without asking again', async () => {
    let asked = 0;
    const live = liveData(reads({ fileHead: () => (asked++, Promise.reject(new ApiUnavailable('GetFileHead'))) }));
    await expect(live.fileHead(FILE, { bearer: 'member.token', enrolee: true })).rejects.toBeInstanceOf(ApiUnavailable);
    expect(asked).toBe(1);
  });
});

describe('liveData.link (LINKS L4)', () => {
  const LINK = 'abcdefghijklmnopqrstuvwxyz';
  const ACTIVE = { kind: 'active' as const, url: 'https://club.example/a', host: 'club.example', mail: false, confirm: false, fileId: 'f1000000-0000-4000-8000-000000000010', page: 1 };

  it('asks the API only for an id of 26 lower-case base32 characters', async () => {
    const asked: string[] = [];
    const live = liveData(reads({ getLinkTarget: (id) => (asked.push(id), Promise.resolve(ACTIVE)) }));
    expect(await live.link(LINK)).toEqual(ACTIVE);
    for (const id of ['', LINK.toUpperCase(), `${LINK}a`, LINK.slice(1), `${LINK.slice(0, 25)}1`, `../${LINK.slice(3)}`, `${LINK}?x=1`, `${LINK.slice(0, 25)}é`]) {
      expect(await live.link(id), id).toEqual({ kind: 'not_found' });
    }
    expect(asked).toEqual([LINK]);
  });

  it("reads with an enrolee's token, as the public once more when the API refuses it, and as the public for anyone else", async () => {
    const asked: (string | undefined)[] = [];
    const live = liveData(
      reads({
        getLinkTarget: (_id, as) => {
          asked.push(as?.bearer);
          return as?.bearer === 'refused' ? Promise.reject(new ApiTokenRefused('GetLinkTarget')) : Promise.resolve(ACTIVE);
        },
      }),
    );
    const onTokenRefused = vi.fn();
    expect(await live.link(LINK, { bearer: 'member.token', enrolee: true }, { onTokenRefused })).toEqual(ACTIVE);
    expect(onTokenRefused).not.toHaveBeenCalled();
    expect(await live.link(LINK, { bearer: 'refused', enrolee: true }, { onTokenRefused })).toEqual(ACTIVE);
    expect(onTokenRefused).toHaveBeenCalledTimes(1);
    // D4: no enrolee group in the claim, or a bearer that is not one b64token: the public's read.
    expect(await live.link(LINK, { bearer: 'officer.token' })).toEqual(ACTIVE);
    expect(await live.link(LINK, { bearer: 'two words', enrolee: true })).toEqual(ACTIVE);
    expect(asked).toEqual(['member.token', 'refused', undefined, undefined, undefined]);
  });

  it("asks once more as the public when the reader's own read is not found (an officer, served the original; a member holding a public copy's link)", async () => {
    const asked: (string | undefined)[] = [];
    const live = liveData(
      reads({
        getLinkTarget: (_id, as) => {
          asked.push(as?.bearer);
          return Promise.resolve(as === undefined ? ACTIVE : { kind: 'not_found' as const });
        },
      }),
    );
    expect(await live.link(LINK, { bearer: 'officer.token', enrolee: true })).toEqual(ACTIVE);
    expect(asked).toEqual(['officer.token', undefined]);
  });

  it("keeps the reader's own answer when it is found or turned off, and not found when the public's is too", async () => {
    const OFF = { kind: 'disabled' as const, fileId: ACTIVE.fileId, page: 3 };
    const asked: (string | undefined)[] = [];
    const answers: Record<string, Awaited<ReturnType<ApiReads['getLinkTarget']>>> = { 'member.token': ACTIVE, 'off.token': OFF, 'none.token': { kind: 'not_found' } };
    const live = liveData(
      reads({
        getLinkTarget: (_id, as) => {
          asked.push(as?.bearer);
          return Promise.resolve(as === undefined ? { kind: 'not_found' as const } : (answers[as.bearer] ?? { kind: 'not_found' as const }));
        },
      }),
    );
    expect(await live.link(LINK, { bearer: 'member.token', enrolee: true })).toEqual(ACTIVE);
    expect(await live.link(LINK, { bearer: 'off.token', enrolee: true })).toEqual(OFF);
    expect(await live.link(LINK, { bearer: 'none.token', enrolee: true })).toEqual({ kind: 'not_found' });
    expect(asked).toEqual(['member.token', 'off.token', 'none.token', undefined]);
  });

  it('passes an unavailable API on, without asking again', async () => {
    let asked = 0;
    const live = liveData(reads({ getLinkTarget: () => (asked++, Promise.reject(new ApiUnavailable('GetLinkTarget'))) }));
    await expect(live.link(LINK, { bearer: 'member.token', enrolee: true })).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(live.link(LINK)).rejects.toBeInstanceOf(ApiUnavailable);
    expect(asked).toBe(2);
  });
});

describe('liveData.search (ARCHIVE-SEARCH S4)', () => {
  const MEMBER: Reader = { bearer: 'member.token', enrolee: true };
  const OK = { kind: 'ok' as const, hits: [], hasMore: true };

  it('asks as the public with no reader, and hands the answer on as it is', async () => {
    const asked: unknown[][] = [];
    const live = liveData(reads({ search: (...args) => (asked.push(args), Promise.resolve(OK)) }));
    expect(await live.search('spring picnic', 3)).toBe(OK);
    expect(asked).toEqual([['spring picnic', 3]]);
  });

  it("sends an enrolee's token, and never the token of a session with no nwfl enrolee group or a bearer that is no token (D4)", async () => {
    const asked: (Reader | undefined)[] = [];
    const live = liveData(reads({ search: (_q, _p, as) => (asked.push(as), Promise.resolve(OK)) }));
    await live.search('picnic', 1, MEMBER);
    await live.search('picnic', 1, { bearer: 'other.token', enrolee: false });
    await live.search('picnic', 1, { bearer: 'other.token' });
    await live.search('picnic', 1, { bearer: 'not a token', enrolee: true });
    expect(asked).toEqual([MEMBER, undefined, undefined, undefined]);
  });

  it('asks again as the public when the API refuses the token: the public answer, never a 503, marked tokenRefused as news() is', async () => {
    const asked: (Reader | undefined)[] = [];
    const live = liveData(reads({ search: (_q, _p, as) => (asked.push(as), as ? Promise.reject(new ApiTokenRefused('Search')) : Promise.resolve(OK)) }));
    expect(await live.search('picnic', 2, MEMBER)).toEqual({ ...OK, tokenRefused: true });
    expect(asked).toEqual([MEMBER, undefined]);
    // An answered token, and no token, are never marked.
    const answered = liveData(reads({ search: () => Promise.resolve(OK) }));
    expect(await answered.search('picnic', 1, MEMBER)).toBe(OK);
    expect(await answered.search('picnic', 1)).toBe(OK);
  });

  it('lets any other failure through, with or without a reader, and does not ask twice', async () => {
    let asked = 0;
    const live = liveData(reads({ search: () => (asked++, Promise.reject(new ApiUnavailable('Search'))) }));
    await expect(live.search('picnic', 1, MEMBER)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(live.search('picnic', 1)).rejects.toBeInstanceOf(ApiUnavailable);
    expect(asked).toBe(2);
  });
});

// PUBLISH-TRUTH P3, P5: /minutes and /finances as the signed-in reader, the way /news reads: the token goes only with
// the nwfl enrolee claim, a refused one is asked again as the public, and the view follows the API's whole answer.
describe('liveData.minutes and liveData.treasurerSummaries as a reader', () => {
  const member: Reader = { bearer: 'member.token', enrolee: true };
  const passage = { kind: { case: 'members' as const, value: { blocks: [{ kind: { case: 'paragraph' as const, value: { inlines: [{ kind: { case: 'text' as const, value: { text: 'The hall key is with Pell' } } }] } } }] } } };
  const piece = (slug: string, kind: ContentKind, visibility: ItemVisibility, blocks: unknown[]) =>
    Object.assign(create(ContentItemSchema, { id: slug, slug, kind, live: { title: `Title of ${slug}`, summary: `Summary of ${slug}`, visibility, body: { blocks: blocks as never } } }), {
      state: ItemState.PUBLISHED,
    });
  const para = (text: string) => ({ kind: { case: 'paragraph' as const, value: { inlines: [{ kind: { case: 'text' as const, value: { text } } }] } } });
  const redacted = { kind: { case: 'redacted' as const, value: {} } };
  /** What the API sends each audience of one kind: the public its tree with a placeholder, and (an old API) the members piece too. */
  const answer = (kind: ContentKind) => (as: Reader | undefined) =>
    as?.bearer === 'member.token'
      ? [piece('open', kind, ItemVisibility.PUBLIC, [para('Met at the library'), passage]), piece('members-only', kind, ItemVisibility.MEMBERS, [para('Dues agreed')])]
      : [piece('open', kind, ItemVisibility.PUBLIC, [para('Met at the library'), redacted]), piece('members-only', kind, ItemVisibility.MEMBERS, [redacted])];

  for (const [name, kind, read] of [
    ['minutes', ContentKind.MINUTES, (live: ReturnType<typeof liveData>, as?: Reader, signIn?: string) => live.minutes(as, { signIn })],
    ['treasurerSummaries', ContentKind.TREASURER_SUMMARY, (live: ReturnType<typeof liveData>, as?: Reader, signIn?: string) => live.treasurerSummaries(as, { signIn })],
  ] as const) {
    it(`${name}: a member reads the members passage and the members-only piece, marked not to forward`, async () => {
      const asked: [ContentKind, string | undefined, number | undefined][] = [];
      const live = liveData(reads({ listPublishedItems: (k, _size, as, pages) => (asked.push([k, as?.bearer, pages]), Promise.resolve(answer(kind)(as))) }), { membersTeasers: true });
      const got = await read(live, member);
      expect(asked).toEqual([[kind, 'member.token', 4]]);
      expect(got.tokenRefused).toBe(false);
      expect(got.items.map((one) => [one.slug, one.membersOnly])).toEqual([['open', false], ['members-only', true]]);
      expect(got.items[0]!.bodyHtml).toContain('The hall key is with Pell');
      expect(got.items[1]!.bodyHtml).toContain('Dues agreed');
    });

    it(`${name}: the public reads neither, and is told of no members-only piece, not even by its title`, async () => {
      const live = liveData(reads({ listPublishedItems: (_k, _size, as) => Promise.resolve(answer(kind)(as)) }), { membersTeasers: true });
      const got = await read(live, undefined, '/sign-in?return=%2Fminutes');
      expect(got.items.map((one) => one.slug)).toEqual(['open']);
      expect(got.items[0]!.bodyHtml).not.toContain('Pell');
      expect(got.items[0]!.bodyHtml).toContain('<a href="/sign-in?return=%2Fminutes">sign in</a>');
      expect(JSON.stringify(got)).not.toContain('members-only');
      // A session with no enrolee claim sends no token, and is shown what the public is.
      const asked: (string | undefined)[] = [];
      const strict = liveData(reads({ listPublishedItems: (_k, _size, as) => (asked.push(as?.bearer), Promise.resolve(answer(kind)(as))) }));
      expect((await read(strict, { bearer: 'member.token' })).items.map((one) => one.slug)).toEqual(['open']);
      expect(asked).toEqual([undefined]);
    });

    it(`${name}: a refused token is asked again as the public, and says so`, async () => {
      const asked: (string | undefined)[] = [];
      const live = liveData(
        reads({
          listPublishedItems: (_k, _size, as) => {
            asked.push(as?.bearer);
            return as === undefined ? Promise.resolve(answer(kind)(undefined)) : Promise.reject(new ApiTokenRefused('ListPublishedItems'));
          },
        }),
      );
      const got = await read(live, member);
      expect(asked).toEqual(['member.token', undefined]);
      expect(got).toMatchObject({ tokenRefused: true });
      expect(got.items.map((one) => one.slug)).toEqual(['open']);
      expect(got.items[0]!.bodyHtml).not.toContain('Your account does not have member access yet.');
      await expect(read(liveData(reads({ listPublishedItems: () => Promise.reject(new ApiTokenRefused('ListPublishedItems')) })))).rejects.toBeInstanceOf(ApiTokenRefused);
      await expect(read(liveData(reads({ listPublishedItems: () => Promise.reject(new ApiUnavailable('ListPublishedItems')) })), member)).rejects.toBeInstanceOf(ApiUnavailable);
    });
  }

  for (const [name, kind, read] of [
    ['announcements', ContentKind.ANNOUNCEMENT, async (live: ReturnType<typeof liveData>, as?: Reader) => live.announcements(as, { signIn: '/sign-in?return=%2F' })],
    ['presidentReport', ContentKind.PRESIDENT_REPORT, async (live: ReturnType<typeof liveData>, as?: Reader) => [await live.presidentReport(as, { signIn: '/sign-in?return=%2F' })].flatMap((one) => (one ? [one] : []))],
  ] as const) {
    it(`B1 ${name}: Home reads as the member, who gets the members-only piece; the public is told of none`, async () => {
      const asked: (string | undefined)[] = [];
      const members = [piece('members-only', kind, ItemVisibility.MEMBERS, [para('Dues agreed')]), piece('open', kind, ItemVisibility.PUBLIC, [para('Met at the library'), passage])];
      const publics = [piece('members-only', kind, ItemVisibility.MEMBERS, [redacted]), piece('open', kind, ItemVisibility.PUBLIC, [para('Met at the library'), redacted])];
      const live = liveData(reads({ listPublishedItems: (_k, _size, as) => (asked.push(as?.bearer), Promise.resolve(as ? members : publics)) }), { membersTeasers: true });
      const mine = await read(live, member);
      expect(mine[0]).toMatchObject({ slug: 'members-only', membersOnly: true });
      expect(mine[0]!.bodyHtml).toContain('Dues agreed');
      const theirs = await read(live);
      expect(theirs.map((one) => one.slug)).toEqual(['open']);
      expect(JSON.stringify(theirs)).not.toContain('members-only');
      expect(asked).toEqual(['member.token', undefined]);
      // A refused token: the public's answer.
      const refused = liveData(reads({ listPublishedItems: (_k, _size, as) => (as ? Promise.reject(new ApiTokenRefused('ListPublishedItems')) : Promise.resolve(publics)) }));
      expect((await read(refused, member)).map((one) => one.slug)).toEqual(['open']);
    });
  }

  it('reads past the first page, a bounded number of pages, so a readable piece behind 50 members ones is still listed (P5)', async () => {
    const asked: (number | undefined)[] = [];
    const live = liveData(reads({ listPublishedItems: (_k, size, _as, pages) => (asked.push(size, pages), Promise.resolve([])) }));
    await live.minutes();
    await live.treasurerSummaries();
    expect(asked).toEqual([50, 4, 12, 4]);
  });
});

describe('liveData.picture', () => {
  it("sends an enrolee's token and no other, and hands on the answer, a refused token too: who asks is counted by who is asked for", async () => {
    const asked: unknown[][] = [];
    const options = { room: () => true };
    const live = liveData(reads({ readPicture: (...args) => (asked.push(args), args[2] === undefined ? Promise.resolve({ kind: 'busy' }) : Promise.reject(new ApiTokenRefused('ReadPicture'))) }));
    const member = { bearer: 'member.token', enrolee: true };
    await expect(live.picture('an id', '512', member, options)).rejects.toBeInstanceOf(ApiTokenRefused);
    for (const reader of [undefined, { bearer: 'other.token' }, { bearer: 'no token', enrolee: true }]) expect(await live.picture('an id', '512', reader, options)).toEqual({ kind: 'busy' });
    expect(asked).toEqual([member, undefined, undefined, undefined].map((as) => ['an id', '512', as, options]));
  });
});

describe('liveData.pagePictures', () => {
  it("sends an enrolee's token and no other", async () => {
    const asked: unknown[] = [];
    const live = liveData(reads({ getPlacedPicture: (...args) => (asked.push(args), Promise.resolve(undefined)) }));
    const member = { bearer: 'member.token', enrolee: true };
    expect(await live.pagePictures('home', member)).toEqual([undefined]);
    await live.pagePictures('event', { bearer: 'other.token' }, SERIES);
    expect(asked).toEqual([['home', '', member], ['event', SERIES, undefined]]);
  });
});

describe("an event's kind", () => {
  it("is its series', for the words beside its picture; none for a one-off", async () => {
    const own = { getOccurrence: () => Promise.resolve(occurrence({ id: `${SERIES}:2026-11-04`, seriesId: SERIES })), listSeries: () => Promise.resolve([create(EventSeriesSchema, { id: SERIES, category: EventCategory.LUNCH })]) };
    expect((await liveData(reads(own)).event(`${SERIES}:2026-11-04`))!.event.category).toBe('lunch');
    expect((await liveData(reads({ ...own, listSeries: () => Promise.resolve([]) })).event(`${SERIES}:2026-11-04`))!.event).not.toHaveProperty('category');
  });
});
