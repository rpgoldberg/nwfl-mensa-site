import { readFileSync } from 'node:fs';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import { Area, EventCategory, EventOccurrenceSchema, EventSeriesSchema, EventVisibility, OccurrenceStatus } from '../gen/nwfl/mensa/v1/event_pb.js';
import { ID_IN_USE } from './api/editor';
import { sameOneOff } from './editor/events';
import { sameSeries } from './editor/series';
import { formAt, idIn, nextId, openForm, sameTexts } from './new-id';

const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';

describe("a new thing's id", () => {
  it('is read from its form\'s address, and made fresh for a page opened without one', () => {
    const at = (query: string) => idIn(new URL(`https://club.example/new${query}`));
    expect(at(`?form=${ID}`)).toBe(ID);
    expect(new URL(formAt('/new', ID), 'https://club.example').search).toBe(`?form=${ID}`);
    for (const none of ['', '?form=', '?form=x', `?form=${ID.toUpperCase()}`, `?form=${ID.slice(0, 14)}1${ID.slice(15)}`, `?form=${ID}%0A`]) expect(at(none), none).toBeUndefined();
    const [one, two] = [openForm('/new'), openForm('/new')];
    expect(one.status).toBe(303);
    expect(one.headers.get('cache-control')).toBe('private, no-store');
    expect(idIn(new URL(one.headers.get('location')!, 'https://club.example'))).toBeDefined();
    expect(one.headers.get('location')).not.toBe(two.headers.get('location'));
  });
  it('the one after a used one is always the same, and is nobody else\'s', () => {
    const typed = { title: 'Picnic' };
    const next = nextId(ID, 'sunny', '2027-01-09', typed);
    expect(idIn(new URL(formAt('https://club.example/new', next)))).toBe(next);
    expect(nextId(ID, 'sunny', '2027-01-09', { title: 'Picnic' })).toBe(next);
    const others = [nextId(next, 'sunny', '2027-01-09', typed), nextId(ID, 'wren', '2027-01-09', typed), nextId(ID, 'sunny', '2027-01-10', typed), nextId(ID, 'sunny', '2027-01-09', { title: 'Dinner' })];
    expect(new Set([ID, next, ...others]).size).toBe(6);
  });
  it("a refused id is told by the API's own words", () => {
    expect(readFileSync(new URL('../../../api/src/db/new-id.ts', import.meta.url), 'utf8')).toContain(`'${ID_IN_USE}'`);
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
