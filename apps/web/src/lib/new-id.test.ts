import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import { Area, EventCategory, EventOccurrenceSchema, EventSeriesSchema, EventVisibility, OccurrenceStatus } from '../gen/nwfl/mensa/v1/event_pb.js';
import { sameOneOff } from './editor/events';
import { sameSeries } from './editor/series';
import { newIdOf, sameTexts } from './new-id';

const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';

describe("a new thing's id", () => {
  it('is kept when the form holds one, and made when it holds none or something else', () => {
    expect(newIdOf(() => ID)).toBe(ID);
    const made = [newIdOf(), newIdOf(() => undefined), newIdOf(() => ID.toUpperCase()), newIdOf(() => `${ID.slice(0, 14)}1${ID.slice(15)}`), newIdOf(() => `${ID}\n`)];
    for (const id of made) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set([...made, ID]).size).toBe(6);
  });
});

it('texts are the same whatever the line breaks, and the spaces around them', () => {
  expect(sameTexts([[' a\r\nb ', 'a\nb'], [undefined, '']])).toBe(true);
  expect(sameTexts([['a', 'a'], ['a', 'A']])).toBe(false);
});

const at = (iso: string) => timestampFromDate(new Date(iso));

describe('a form sent again', () => {
  const event = { title: 'Picnic', startsAt: at('2027-01-09T18:00:00Z'), venueId: '', status: OccurrenceStatus.SCHEDULED, statusNote: '', detail: 'Bring a chair.', url: '', visibility: EventVisibility.PUBLIC, ownerOfficeId: 'o1' };
  it('is the event stored only when nothing in it was changed', () => {
    expect(sameOneOff(event, create(EventOccurrenceSchema, { ...event, id: ID }))).toBe(true);
    const others = { title: 'Dinner', startsAt: at('2027-01-10T18:00:00Z'), venueId: 'v', status: OccurrenceStatus.TENTATIVE, statusNote: 'x', detail: 'x', url: 'https://club.example/', visibility: EventVisibility.MEMBERS, ownerOfficeId: 'o2' };
    for (const [field, value] of Object.entries(others)) expect(sameOneOff({ ...event, [field]: value }, create(EventOccurrenceSchema, event)), field).toBe(false);
  });

  const series = { slug: 'a', title: 'Lunch', category: EventCategory.LUNCH, recurrence: 'FREQ=WEEKLY;BYDAY=WE', cadenceLabel: 'Every Wednesday', startsOn: { year: 2027, month: 1, day: 6 }, defaultStart: { hours: 11, minutes: 30 }, defaultDurationMinutes: 60, defaultVenueId: '', area: Area.BAY, hostOfficeId: 'o1', description: '', visibility: EventVisibility.PUBLIC };
  it('is the recurring event stored only when nothing in it was changed; the address made from the title does not count', () => {
    expect(sameSeries({ ...series, slug: 'a-2' }, create(EventSeriesSchema, series))).toBe(true);
    const others = { title: 'Dinner', category: EventCategory.DINNER, recurrence: 'FREQ=WEEKLY;BYDAY=TH', cadenceLabel: 'x', startsOn: { year: 2027, month: 1, day: 7 }, defaultStart: { hours: 11, minutes: 31 }, defaultDurationMinutes: 61, defaultVenueId: 'v', area: Area.WALTON, hostOfficeId: 'o2', description: 'x', visibility: EventVisibility.MEMBERS };
    for (const [field, value] of Object.entries(others)) expect(sameSeries({ ...series, [field]: value }, create(EventSeriesSchema, series)), field).toBe(false);
  });
});
