// An address on the group's earlier site, as the API marks it (url_as_text): plain text for a reader, never a link or a
// button, and a hint for the officer who typed it. Rendered by Astro's container; every event and text is made up.
import { create } from '@bufbuild/protobuf';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const OLD = 'https://www.nwflorida.us/picnic.html';
const GOOD = 'https://example.org/picnic';
const ID = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const OFFICE = '11111111-1111-4111-8111-111111111111';
const site = vi.hoisted(() => ({ event: {} as unknown, hints: [] as unknown[] }));
vi.mock('../../src/data', async (actual) => {
  const data = await actual<typeof import('../../src/data')>();
  const { liveData } = await import('../../src/data/live');
  const reads = { getOccurrence: () => Promise.resolve(site.event), listSeries: () => Promise.resolve([]), getRoster: () => Promise.resolve([]) };
  return { ...data, liveData: () => ({ ...liveData(reads as never), pagePictures: () => Promise.resolve([]) }) };
});
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({ tokens: { get: () => undefined }, now: () => 1_798_000_000 }) }));
vi.mock('../../src/lib/api/officer-events', async (actual) => ({
  ...(await actual<object>()),
  officerEventsApi: () => ({ occurrence: () => Promise.resolve(site.event), series: () => Promise.resolve([]), offices: () => Promise.resolve([{ id: OFFICE, slug: 'secretary', title: 'Secretary' }]), venues: () => Promise.resolve([]) }),
}));
vi.mock('../../src/lib/api/editor', async (actual) => ({
  ...(await actual<object>()),
  editorApi: () => ({
    offices: () => Promise.resolve([{ id: OFFICE, slug: 'secretary', title: 'Secretary' }]),
    getWorkingItem: () => Promise.resolve({ id: ID, kind: 'article', officeId: OFFICE, state: 'draft', working: { title: 'Picnic', summary: '', markup: `See [it](${OLD})`, visibility: 'public', status: 'draft', sendBackNote: '', base: '1' } }),
    previewWorkingItem: () => Promise.resolve({ title: 'Picnic', summary: '', problems: [], hints: site.hints }),
  }),
  editorReader: () => ({ reader: { bearer: 'x' }, lapsed: false }),
}));

import { EventOccurrenceSchema, EventVisibility, OccurrenceStatus, VenueKind } from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import EventPage from '../../src/pages/events/[id].astro';
import EditEvent from '../../src/pages/officer-area/events/[id].astro';
import EditPiece from '../../src/pages/officer-area/news/[id].astro';

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});
const occurrence = (over: object) =>
  create(EventOccurrenceSchema, { id: ID, title: 'Picnic', visibility: EventVisibility.PUBLIC, status: OccurrenceStatus.SCHEDULED, localDate: { year: 2027, month: 5, day: 7 }, ownerOfficeId: OFFICE, ...over });
const page = async (of: Parameters<AstroContainer['renderToString']>[0], path: string): Promise<string> => {
  const session = { sid: 's', sub: 'u', name: 'Wren Example', groups: ['nwfl-officers', 'nwfl-office-secretary'], officer: true, member: false, enrolee: true, iat: 0, exp: 9e9, sliding: false };
  const res = await container.renderToResponse(of, { request: new Request(`http://localhost${path}/${ID}`), params: { id: ID }, locals: { session } as never, routeType: 'page' });
  return res.text();
};
const HINT = 'Saved, but not linked on the site';

describe("an event's page", () => {
  it('shows such an address as text, for the event and for its place, and links none of them', async () => {
    site.event = occurrence({ url: OLD, urlAsText: true, venue: { id: 'v', kind: VenueKind.VIRTUAL, name: 'Video call', url: `${OLD}?call`, urlAsText: true } });
    const html = await page(EventPage, '/events');
    expect(html).toContain(`<dt>Web address</dt><dd>${OLD}</dd>`);
    expect(html).toContain(`<dt>Web address of the place</dt><dd>${OLD}?call</dd>`);
    expect(html).not.toContain(`href="${OLD}`);
    expect(html).not.toMatch(/Join online|More about this event/);
  });

  it('links any other address as before, and has no line for one that is not there', async () => {
    site.event = occurrence({ url: GOOD, venue: { id: 'v', kind: VenueKind.BUSINESS, name: 'Example Cafe', url: `${GOOD}?cafe` } });
    const html = await page(EventPage, '/events');
    expect(html).toContain(`href="${GOOD}"`);
    expect(html).toContain(`href="${GOOD}?cafe"`);
    expect(html).not.toContain('<dt>Web address');
    site.event = occurrence({});
    expect(await page(EventPage, '/events')).not.toMatch(/<dt>Web address|More about this event/);
  });
});

describe('the officer who typed it', () => {
  it("is told beside the event's web address, which stays as typed", async () => {
    site.event = occurrence({ url: OLD, urlAsText: true });
    const html = await page(EditEvent, '/officer-area/events');
    expect(html).toContain(`value="${OLD}"`);
    expect(html).toMatch(new RegExp(`<p class="hint" id="url-text">${HINT}`));
    expect(html).toMatch(/id="url"[^>]*aria-describedby="url-hint url-text"/);
    // In the field of the web address itself, between its label and its box.
    const field = html.slice(html.indexOf('<label for="url">'), html.search(/<input[^>]* id="url"/));
    expect(field).toContain('id="url-text"');
    expect(field.match(/<label/g)).toHaveLength(1);
    site.event = occurrence({ url: GOOD });
    expect(await page(EditEvent, '/officer-area/events')).not.toContain(HINT);
  });

  it('is told of each line of a piece with such a link, as a note and not as something to fix', async () => {
    site.hints = [{ line: 1, message: `the address "${OLD}" is not linked on the site, readers see it as plain text` }];
    const html = await page(EditPiece, '/officer-area/news');
    expect(html).toContain('Good to know');
    expect(html).toContain('Line 1: the address');
    expect(html).not.toContain('Fix these before you send it for approval');
    site.hints = [];
    expect(await page(EditPiece, '/officer-area/news')).not.toContain('Good to know');
  });
});
