// An address of the group's earlier site, typed for an event or a venue: never a link for a reader (links/old-site.ts).
// A reader is given it as text only when nothing else says where or what; an officer always reads what was typed.
import { describe, expect, it } from 'vitest';
import { type Entry, type SeriesRow, type VenueRow, occurrenceMessage, venueMessage } from './service.js';

const OLD = 'https://www.nwflorida.us/picnic.html';
const GOOD = 'https://example.org/picnic';
const venue = (over: Partial<VenueRow> = {}): VenueRow => ({ id: 'v1', kind: 'business', name: 'Example Cafe', business_address: '1 Example Way', city: 'Destin', area: 'okaloosa', host_office_id: null, url: OLD, accessibility_note: null, active: true, phone: null, ...over });
const entry = (over: Partial<Entry> = {}): Entry => ({ id: 'e1', ownerOfficeId: '', localDate: '2026-11-04', series: undefined, title: 'Picnic', startsAt: null, endsAt: null, venue: undefined, status: 'scheduled', statusNote: '', detail: '', url: OLD, visibility: 'public', ...over });

describe("an event's address there", () => {
  it('is left out for a reader when the event says more, and given as text when it is all there is', () => {
    for (const audience of ['public', 'members'] as const) {
      expect(occurrenceMessage(entry({ detail: 'Bring a chair' }), audience)).toMatchObject({ url: '', urlAsText: false });
      expect(occurrenceMessage(entry({ venue: venue({ url: null }) }), audience)).toMatchObject({ url: '', urlAsText: false });
      expect(occurrenceMessage(entry(), audience)).toMatchObject({ url: OLD, urlAsText: true });
    }
  });

  it("is left out too when only the regular event's own description says more", () => {
    const series = (description: string | null) => ({ id: 's1', area: 'okaloosa', description }) as SeriesRow;
    expect(occurrenceMessage(entry({ series: series('Lunch and talk') }), 'public')).toMatchObject({ url: '', urlAsText: false });
    expect(occurrenceMessage(entry({ series: series(null) }), 'public')).toMatchObject({ url: OLD, urlAsText: true });
  });

  it('is given to an officer as typed, marked as text', () => {
    expect(occurrenceMessage(entry({ detail: 'Bring a chair' }), 'officers')).toMatchObject({ url: OLD, urlAsText: true });
  });

  it('changes nothing for another address', () => {
    expect(occurrenceMessage(entry({ url: GOOD, detail: 'Bring a chair' }), 'public')).toMatchObject({ url: GOOD, urlAsText: false });
  });
});

describe("a venue's address there", () => {
  it('is left out for a reader when the venue has a street address, and given as text when it has none', () => {
    expect(venueMessage(venue(), false)).toMatchObject({ url: '', urlAsText: false });
    for (const over of [{ business_address: null }, { kind: 'virtual', business_address: null }] as const) expect(venueMessage(venue(over), false)).toMatchObject({ url: OLD, urlAsText: true });
    expect(venueMessage(venue({ url: GOOD }), false)).toMatchObject({ url: GOOD, urlAsText: false });
  });

  it('is given to an officer as typed, also with an event', () => {
    expect(venueMessage(venue(), true)).toMatchObject({ url: OLD, urlAsText: true });
    expect(occurrenceMessage(entry({ venue: venue() }), 'officers').venue).toMatchObject({ url: OLD, urlAsText: true });
    expect(occurrenceMessage(entry({ venue: venue() }), 'public').venue).toMatchObject({ url: '', urlAsText: false });
  });
});
