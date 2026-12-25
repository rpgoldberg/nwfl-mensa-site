// NEWS-RENDER R1: the issue-render/1 input from the audience's view (newsletter/export.ts issueView), without a
// database: sections and places (R3a LAYOUT-RENDER), the figures (R3a), the minutes outline, a members piece in the public copy, the image policy, the events as each
// audience reads them, and who may build one (item 20). The live build is test/render/issue-build.test.ts.
// Every name, place and number here is made up.
import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import type { Caller } from '../auth/caller.js';
import type { EditionRow } from '../content/editions.js';
import type { Block, Tree } from '../content/tree.js';
import type { Entry, VenueRow } from '../events/service.js';
import type { Office } from '../gen/nwfl/mensa/v1/roster_pb.js';
import { MEMBERS_EVENT_TITLE } from '../newsletter/content-json.js';
import type { IssueView } from '../newsletter/export.js';
import type { Lens } from '../redaction/render.js';
import type { PinnedRow } from '../newsletter/export.js';
import { MASTHEAD, SECTION_OF_KIND, TABLE_PLACE, UNPLACED_FROM, buildIssueRender, imageIds, issueRenderInput, overlappingCalendar, renderEvent } from './issue-input.js';

const IMG_A = '0b9c6f1e-2a44-4c1d-9e0f-5a1b2c3d4e5f';
const IMG_B = '7d3e2f10-8b6a-4f5c-a1e2-0c9d8b7a6f54';
const HOST = '11111111-2222-4333-8444-555555555555';

const text = (s: string) => ({ type: 'text' as const, text: s, bold: false, italic: false });
const para = (s: string): Block => ({ type: 'paragraph', children: [text(s)] });
const image = (fileId: string): Block => ({ type: 'image', fileId, alt: 'A made-up photo' });

const EDITION: EditionRow = {
  id: '22222222-3333-4444-8555-666666666666',
  slug: '2099-02',
  volume: 99,
  issue_number: 1,
  title: 'February-March 2099',
  kind: 'regular',
  period_start: '2099-02-01',
  period_end: '2099-03-31',
  submission_deadline: null,
  status: 'collecting',
  frozen_at: null,
  public_pdf_file_id: null,
};

const venue = (extra: Partial<VenueRow>): VenueRow => ({
  id: '33333333-4444-4555-8666-777777777777',
  kind: 'business',
  name: 'The Copper Kettle',
  business_address: '100 Example Street',
  city: 'Fort Walton Beach',
  area: 'okaloosa',
  host_office_id: null,
  url: null,
  accessibility_note: null,
  active: true,
  phone: null,
  ...extra,
});

const entry = (extra: Partial<Entry>): Entry => ({
  id: '44444444-5555-4666-8777-888888888888',
  ownerOfficeId: HOST,
  localDate: '2099-02-03',
  series: undefined,
  title: 'Games Night',
  startsAt: new Date('2099-02-04T00:30:00Z'),
  endsAt: null,
  venue: venue({}),
  status: 'scheduled',
  statusNote: '',
  detail: 'Detail is never printed',
  url: '',
  visibility: 'public',
  ...extra,
});

const office = (title: string, holders: string[]): Office => ({ title, terms: holders.map((holderDisplayName) => ({ holderDisplayName })) }) as unknown as Office;

function view(audience: 'members' | 'public', extra: Partial<IssueView> = {}): IssueView {
  return {
    audience,
    edition: EDITION,
    grid: { from: '2099-02-01', to: '2099-03-31' },
    rows: [],
    lens: {} as Lens,
    items: [],
    offices: [],
    entries: [],
    eventLens: {} as Lens,
    aliasOf: new Map([[HOST, 'hospitality@nwflorida.us']]),
    ...extra,
  };
}

const item = (kind: string, tree: Tree, extra: Partial<IssueView['items'][number]> = {}): IssueView['items'][number] => ({
  kind,
  title: `A ${kind}`,
  summary: null,
  visibility: 'public',
  tree,
  ...extra,
});

describe('issueRenderInput: the edition and its pieces', () => {
  it('carries the edition, the masthead, the grid months and empty parts R2-R5 add', () => {
    const input = issueRenderInput(view('members'));
    expect(input).toMatchObject({
      schema: 'issue-render/1',
      audience: 'members',
      edition: { masthead: MASTHEAD, title: 'February-March 2099', volume: 99, issueNumber: 1, calendarMonths: [{ year: 2099, month: 2 }, { year: 2099, month: 3 }], mastheadImage: null },
      standing: [],
      treasurer: null,
      membership: null,
      puzzle: null,
      ballot: null,
    });
  });

  it('places an unplaced piece by its kind, after every placed one in its section; only minutes are an outline', () => {
    const kinds = [...Object.keys(SECTION_OF_KIND), 'something_new'];
    const input = issueRenderInput(view('members', { items: kinds.map((kind) => item(kind, { blocks: [para('x')] })) }));
    expect(input.pieces.map((p) => [p.title, p.section, p.position, p.size, p.outline])).toEqual([
      ['A president_report', 'front', UNPLACED_FROM, 'normal', false],
      ['A announcement', 'front', UNPLACED_FROM + 1, 'normal', false],
      ['A treasurer_summary', 'front', UNPLACED_FROM + 2, 'normal', false],
      ['A minutes', 'front', UNPLACED_FROM + 3, 'normal', true],
      ['A article', 'article', UNPLACED_FROM + 4, 'normal', false],
      ['A document', 'end', UNPLACED_FROM + 5, 'normal', false],
      ['A page', 'end', UNPLACED_FROM + 6, 'normal', false],
      ['A something_new', 'article', UNPLACED_FROM + 7, 'normal', false],
    ]);
    expect(UNPLACED_FROM).toBeGreaterThan(999);
  });

  it('places each piece by its layout place (LAYOUT-RENDER), and a page on the cover or the back as a standing box', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'].map((x) => `${x.repeat(8)}-0000-4000-8000-000000000000`);
    const kinds = ['article', 'president_report', 'page', 'page', 'article'];
    const rows = ids.map((id) => ({ item_id: id }) as PinnedRow);
    const items = kinds.map((kind, i) => ({ ...item(kind, { blocks: [para(`x${i}`)] }), title: `Piece ${i}` }));
    const places = new Map([
      [ids[0] as string, { section: 'column' as const, position: 7, size: 'small' as const }],
      [ids[1] as string, { section: 'notes' as const, position: 2, size: 'large' as const }],
      [ids[2] as string, { section: 'cover' as const, position: 3, size: 'normal' as const }],
      [ids[3] as string, { section: 'back' as const, position: 1, size: 'small' as const }],
    ]);
    const input = issueRenderInput(view('members', { rows, items }), 'show', { places });
    expect(input.pieces.map((p) => [p.title, p.section, p.position, p.size])).toEqual([
      ['Piece 0', 'column', 7, 'small'],
      ['Piece 1', 'notes', 2, 'large'],
      ['Piece 4', 'article', UNPLACED_FROM + 4, 'normal'],
    ]);
    expect(input.standing).toEqual([
      { section: 'cover', position: 3, size: 'normal', tree: { blocks: [para('x2')] }, pictures: [] },
      { section: 'back', position: 1, size: 'small', tree: { blocks: [para('x3')] }, pictures: [] },
    ]);
  });

  it('prints the figures in the members copy only, each in its place (R3a, D5)', () => {
    const treasurer = { periodLabel: 'Made-up period', beginningCents: 10000, depositsCents: 2500, checksCents: 500, endingCents: 12000 };
    const membership = { periodLabel: 'Made-up period', entered: 3, exited: 1, total: 120 };
    const members = issueRenderInput(view('members'), 'show', { figures: { treasurer, membership } });
    expect(members.treasurer).toEqual({ ...TABLE_PLACE.treasurer, period: 'Made-up period', beginningCents: 10000, depositsCents: 2500, checksCents: 500, endingCents: 12000 });
    expect(members.membership).toEqual({ ...TABLE_PLACE.membership, period: 'Made-up period', entered: 3, exited: 1, total: 120 });
    const pub = issueRenderInput(view('public'), 'show', { figures: { treasurer, membership } });
    expect([pub.treasurer, pub.membership]).toEqual([null, null]);
    expect(JSON.stringify(pub)).not.toContain('Made-up period');
    expect(issueRenderInput(view('members'), 'show', { figures: { treasurer: null, membership: null } })).toMatchObject({ treasurer: null, membership: null });
  });

  it("gives the public a members piece's summary and the placeholder, never its body", () => {
    const body: Tree = { blocks: [para('Members body text')] };
    const items = [item('article', body, { visibility: 'members', summary: 'A summary anyone reads' }), item('article', body, { visibility: 'members', summary: null }), item('article', body, { visibility: 'members', summary: '' })];
    const input = issueRenderInput(view('public', { items }));
    expect(input.pieces.map((p) => p.tree)).toEqual([
      { blocks: [para('A summary anyone reads'), { type: 'members', children: [] }] },
      { blocks: [{ type: 'members', children: [] }] },
      { blocks: [{ type: 'members', children: [] }] },
    ]);
    expect(JSON.stringify(input)).not.toContain('Members body text');
    // The members copy: the tree as the view gives it.
    expect(issueRenderInput(view('members', { items })).pieces[0]?.tree).toEqual(body);
  });

  it('under an image policy of hide drops every picture, at any depth; otherwise keeps them', () => {
    const tree: Tree = {
      blocks: [
        image(IMG_A),
        { type: 'list', ordered: false, items: [[image(IMG_B), para('kept')]] },
        { type: 'quote', children: [image(IMG_A)] },
        { type: 'members', children: [image(IMG_B), para('also kept')] },
      ],
    };
    const hidden = issueRenderInput(view('public', { items: [item('article', tree)] }), 'hide').pieces[0]?.tree as Tree;
    expect(imageIds(hidden)).toEqual([]);
    expect(hidden.blocks).toEqual([
      { type: 'list', ordered: false, items: [[para('kept')]] },
      { type: 'quote', children: [] },
      { type: 'members', children: [para('also kept')] },
    ]);
    for (const action of ['show', 'blur'] as const) expect(issueRenderInput(view('public', { items: [item('article', tree)] }), action).pieces[0]?.tree).toEqual(tree);
    expect(imageIds(tree)).toEqual([IMG_A, IMG_B]);
  });

  it('lists the offices with their holders; a vacant term has none', () => {
    const input = issueRenderInput(view('members', { offices: [office('President', ['Quill Ambersmith']), office('Treasurer', ['']), office('Editor', ['Rook Tamberline', 'Vesper Okonkwo-Hale'])] }));
    expect(input.offices).toEqual([
      { title: 'President', holders: ['Quill Ambersmith'] },
      { title: 'Treasurer', holders: [] },
      { title: 'Editor', holders: ['Rook Tamberline', 'Vesper Okonkwo-Hale'] },
    ]);
  });

  it('is refused before the volume and issue are set, or for a grid over 3 months', () => {
    const failed = (fn: () => unknown): ConnectError => {
      try {
        fn();
      } catch (error) {
        return error as ConnectError;
      }
      throw new Error('not refused');
    };
    expect(failed(() => issueRenderInput(view('members', { edition: { ...EDITION, volume: null } })))).toMatchObject({ code: Code.FailedPrecondition });
    expect(failed(() => issueRenderInput(view('members', { edition: { ...EDITION, issue_number: null } })))).toMatchObject({ code: Code.FailedPrecondition });
    expect(failed(() => issueRenderInput(view('members', { grid: { from: '2099-01-01', to: '2099-04-30' } })))).toMatchObject({ code: Code.FailedPrecondition });
    expect(issueRenderInput(view('members', { grid: { from: '2099-01-01', to: '2099-03-31' } })).edition.calendarMonths).toHaveLength(3);
  });
});

describe('renderEvent: an event as each copy prints it', () => {
  const alias = new Map([[HOST, 'hospitality@nwflorida.us']]);

  it('prints a business by name, address and city, with its link and local start time', () => {
    expect(renderEvent(entry({ venue: venue({ url: 'https://example.com/kettle' }) }), alias, 'members')).toEqual({
      date: '2099-02-03',
      time: '6:30 PM',
      title: 'Games Night',
      venue: 'The Copper Kettle',
      location: '100 Example Street, Fort Walton Beach',
      phone: '',
      url: 'https://example.com/kettle',
    });
    // The event's own link first; a venue without address or city.
    expect(renderEvent(entry({ url: 'https://example.org/games', venue: venue({ url: 'https://example.com/kettle', business_address: null, city: '' }) }), alias, 'public')).toMatchObject({
      url: 'https://example.org/games',
      location: '',
    });
  });

  it("prints a business venue's phone (VENUE-PHONE-PRINT), never on a member's home, and never in a members event's public line", () => {
    const diner = venue({ phone: '850-555-0142' });
    expect(renderEvent(entry({ venue: diner }), alias, 'members').phone).toBe('850-555-0142');
    expect(renderEvent(entry({ venue: diner }), alias, 'public').phone).toBe('850-555-0142');
    expect(renderEvent(entry({ venue: diner, visibility: 'members' }), alias, 'public').phone).toBe('');
    // A member's home never prints one, even were one stored (0038 refuses it there).
    expect(renderEvent(entry({ venue: venue({ kind: 'member_home', host_office_id: HOST, phone: '850-555-0143' }) }), alias, 'members').phone).toBe('');
  });

  it("prints a member's home as its area and the host office's role alias, never an address", () => {
    // An address on the group's earlier site gives way to the venue's own, which can be a link.
    const old = 'https://nwflorida.us/walk';
    expect(renderEvent(entry({ url: old, venue: venue({ url: 'https://example.com/kettle' }) }), alias, 'members').url).toBe('https://example.com/kettle');
    expect(renderEvent(entry({ url: old, venue: venue({ url: null }) }), alias, 'members').url).toBe(old);
    const home = venue({ kind: 'member_home', name: 'Stored home name', business_address: null, city: null, area: 'walton', host_office_id: HOST, url: 'https://example.com/never' });
    expect(renderEvent(entry({ venue: home }), alias, 'members')).toMatchObject({ venue: "A member's home", location: 'Walton (contact hospitality@nwflorida.us)', url: '' });
    expect(renderEvent(entry({ venue: { ...home, host_office_id: null } }), alias, 'members')).toMatchObject({ location: 'Walton' });
  });

  it('gives the public a members event as its date and area only (item 14)', () => {
    const members = entry({ visibility: 'members', title: 'Members Supper', url: 'https://example.org/supper', statusNote: 'Bring a dish' });
    expect(renderEvent(members, alias, 'public')).toEqual({ date: '2099-02-03', time: '', title: MEMBERS_EVENT_TITLE, venue: '', location: 'Okaloosa', phone: '', url: '' });
    expect(renderEvent(members, alias, 'members')).toMatchObject({ title: 'Members Supper (Bring a dish)', venue: 'The Copper Kettle' });
  });

  it('prints a status, an event with no venue or start, and never the detail', () => {
    const cancelled = renderEvent(entry({ status: 'cancelled', statusNote: 'Storm', venue: undefined, startsAt: null }), alias, 'members');
    expect(cancelled).toEqual({ date: '2099-02-03', time: '', title: 'Games Night (cancelled: Storm)', venue: '', location: '', phone: '', url: '' });
    expect(JSON.stringify(cancelled)).not.toContain('Detail');
  });
});

describe('S-3: events that span days, or began before the grid', () => {
  const alias = new Map<string, string>();

  it('prints a multi-day event on its first day with its end; a stay that ends at midnight ends the day before', () => {
    const gathering = entry({ title: 'Regional Gathering', localDate: '2099-02-20', startsAt: new Date('2099-02-20T15:00:00Z'), endsAt: new Date('2099-02-22T20:00:00Z') });
    expect(renderEvent(gathering, alias, 'members', '2099-02-01')).toMatchObject({ date: '2099-02-20', time: '9:00 AM', title: 'Regional Gathering (through Sun Feb 22)' });
    const toMidnight = entry({ title: 'Weekend', localDate: '2099-02-20', startsAt: new Date('2099-02-20T15:00:00Z'), endsAt: new Date('2099-02-22T06:00:00Z') });
    expect(renderEvent(toMidnight, alias, 'members', '2099-02-01').title).toBe('Weekend (through Sat Feb 21)');
    // One day, or no end: no suffix; an end before the start is read as the start day.
    expect(renderEvent(entry({ endsAt: new Date('2099-02-04T02:00:00Z') }), alias, 'members', '2099-02-01').title).toBe('Games Night');
    expect(renderEvent(entry({ endsAt: new Date('2099-01-01T00:00:00Z') }), alias, 'members', '2099-02-01').title).toBe('Games Night');
    expect(renderEvent(entry({ endsAt: null }), alias, 'members').title).toBe('Games Night');
  });

  it('puts one already running on the grid’s first day, with no time and both dates', () => {
    const retreat = entry({ title: 'Straddling Retreat', localDate: '2099-01-31', startsAt: new Date('2099-01-31T15:00:00Z'), endsAt: new Date('2099-02-02T20:00:00Z'), status: 'cancelled', statusNote: 'Flooding' });
    expect(renderEvent(retreat, alias, 'members', '2099-02-01')).toMatchObject({ date: '2099-02-01', time: '', title: 'Straddling Retreat (cancelled: Flooding) (Sat Jan 31 through Mon Feb 2)' });
    // A members one in the public copy: still its date (the first day) and area only.
    expect(renderEvent({ ...retreat, visibility: 'members' }, alias, 'public', '2099-02-01')).toEqual({ date: '2099-02-01', time: '', title: MEMBERS_EVENT_TITLE, venue: '', location: 'Okaloosa', phone: '', url: '' });
  });

  it('overlappingCalendar asks for the 92 days before too, and keeps only what ends inside the range or starts in it', async () => {
    const asked: Array<[string, string]> = [];
    const inner = {
      calendar: (from: string, to: string) => {
        asked.push([from, to]);
        return Promise.resolve([
          entry({ id: 'over', localDate: '2099-01-20', endsAt: new Date('2099-01-25T20:00:00Z') }),
          entry({ id: 'running', localDate: '2099-01-31', endsAt: new Date('2099-02-02T20:00:00Z') }),
          entry({ id: 'no-end-before', localDate: '2099-01-31', endsAt: null }),
          entry({ id: 'inside', localDate: '2099-02-03', endsAt: null }),
        ]);
      },
    };
    const kept = await overlappingCalendar(inner).calendar('2099-02-01', '2099-03-31');
    expect(asked).toEqual([['2098-11-01', '2099-03-31']]);
    expect(kept.map((e) => e.id)).toEqual(['running', 'inside']);
  });
});

describe('buildIssueRender: the Editor or the Admin only (item 20)', () => {
  const caller = (groups: string[], audience: 'members' | 'public' = 'members', kind: Caller['kind'] = 'user'): Caller => ({ kind, subject: 'sub-x', groups, scopes: [], audience });
  // A database any read of which fails the test: the refusal comes before anything is read.
  const untouched = {
    db: { query: () => Promise.reject(new Error('read before the role check')) },
    calendar: { calendar: () => Promise.reject(new Error('read before the role check')) },
    readImage: () => Promise.reject(new Error('read before the role check')),
  } as unknown as Parameters<typeof buildIssueRender>[0];

  it.each([
    ['an officer', caller(['nwfl-members', 'nwfl-officers'])],
    ['the Webmaster', caller(['nwfl-members', 'nwfl-officers', 'nwfl-office-webmaster', 'nwfl-webmaster'])],
    ['the Treasurer', caller(['nwfl-members', 'nwfl-officers', 'nwfl-office-treasurer'])],
    ['a member', caller(['nwfl-members'])],
    ['the newsletter agent', caller([], 'members', 'agent')],
  ])('refuses %s, both copies, before reading anything', async (_who, who) => {
    for (const audience of ['members', 'public'] as const) await expect(buildIssueRender(untouched, who, EDITION, audience)).rejects.toMatchObject({ code: Code.PermissionDenied });
  });

  it('refuses anyone not signed in as unauthenticated', async () => {
    await expect(buildIssueRender(untouched, caller([], 'public', 'anonymous'), EDITION, 'public')).rejects.toMatchObject({ code: Code.Unauthenticated });
  });

  it('refuses the members copy to the Admin without the members group', async () => {
    await expect(buildIssueRender(untouched, caller(['nwfl-admin'], 'public'), EDITION, 'members')).rejects.toMatchObject({ code: Code.PermissionDenied });
  });
});
