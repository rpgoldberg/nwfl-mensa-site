// A4b: events are live on save, outside the approval queue (R3, P19). The
// owning office creates, edits and cancels them; every write is audited, and
// the calendar shows it on the next read.
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { type Client, Code } from '@connectrpc/connect';
import { DateSchema } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Area,
  EventCategory,
  EventOccurrenceSchema,
  EventSeriesSchema,
  EventService,
  EventVisibility,
  OccurrenceStatus,
  VenueKind,
  VenueSchema,
} from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';

const PUB = as('pub-token');
const ADMIN = as('admin-token');
const TREASURER = as('treasurer-token');
const OFFICER = as('officer-token');
const MEMBER = as('member-token');
/** The value of an optional message field that the test knows is set. */
function must<T>(value: T | undefined): T {
  expect(value).toBeDefined();
  return value as T;
}

const NOVEMBER = { from: { year: 2026, month: 11, day: 1 }, to: { year: 2026, month: 11, day: 30 } };

describe.skipIf(!live)('event writes', () => {
  let api: Api;
  let events: Client<typeof EventService>;
  const offices: Record<string, string> = {};

  beforeAll(async () => {
    api = await startApi('nwfl_eventwrites');
    events = api.client(EventService);
    for (const slug of ['publications', 'treasurer']) {
      offices[slug] = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ($1, $1, 'appointed') RETURNING id`, [slug]);
    }
  });

  afterAll(async () => {
    await api?.close();
  });

  const audits = async (subjectKind: string): Promise<string[]> =>
    (await api.pool.query<{ action: string }>(`SELECT action FROM audit_event WHERE subject_kind = $1 ORDER BY id`, [subjectKind])).rows.map((r) => r.action);

  describe('venues', () => {
    it('lets any officer add or edit a venue, audited', async () => {
      const venue = (await events.saveVenue({ venue: create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'Example Grill', businessAddress: '1 Example Way', area: Area.BAY }) }, OFFICER)).venue;
      expect(venue).toMatchObject({ name: 'Example Grill', area: Area.BAY, active: true });
      const edited = (await events.saveVenue({ venue: { ...must(venue), name: 'Example Grill and Bar' } }, PUB)).venue;
      expect(edited).toMatchObject({ id: venue?.id, name: 'Example Grill and Bar' });
      expect(await audits('venue')).toEqual(['create', 'save']);
    });

    it("refuses a member, an anonymous caller, a member's home without a host office, and an unknown venue", async () => {
      const venue = create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'X', area: Area.BAY });
      await expect(events.saveVenue({ venue }, MEMBER)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(events.saveVenue({ venue })).rejects.toMatchObject({ code: Code.Unauthenticated });
      await expect(events.saveVenue({ venue: { ...must(venue), kind: VenueKind.MEMBER_HOME } }, OFFICER)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(events.saveVenue({ venue: { ...must(venue), id: '6a1f0c8e-0000-4000-8000-000000000000' } }, OFFICER)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(events.saveVenue({}, OFFICER)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(events.saveVenue({ venue: { ...must(venue), kind: VenueKind.UNSPECIFIED } }, OFFICER)).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
  });

  describe('series', () => {
    const lunch = () =>
      create(EventSeriesSchema, {
        slug: 'wednesday-lunch',
        title: 'Wednesday Lunch',
        category: EventCategory.LUNCH,
        recurrence: 'FREQ=WEEKLY;BYDAY=WE',
        cadenceLabel: 'Every Wednesday',
        defaultStart: { hours: 11, minutes: 30 },
        defaultDurationMinutes: 90,
        area: Area.OKALOOSA,
        hostOfficeId: offices['publications'] as string,
        visibility: EventVisibility.PUBLIC,
        startsOn: { year: 2026, month: 1, day: 7 },
      });

    it('creates a series as its host office, live at once on the calendar', async () => {
      const series = (await events.saveSeries({ series: lunch() }, PUB)).series;
      expect(series).toMatchObject({ slug: 'wednesday-lunch', active: true, hostOfficeId: offices['publications'] });
      const november = await events.listOccurrences(NOVEMBER);
      expect(november.occurrences.filter((o) => o.seriesId === series?.id)).toHaveLength(4);
      const edited = (await events.saveSeries({ series: { ...must(series), title: 'Wednesday Lunch Bunch' } }, PUB)).series;
      expect(edited?.title).toBe('Wednesday Lunch Bunch');
      expect(await audits('event_series')).toEqual(['create', 'save']);
    });

    it('refuses another office, a rule the calendar cannot expand, a missing start, and a member', async () => {
      await expect(events.saveSeries({ series: { ...lunch(), slug: 'other' } }, TREASURER)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(events.saveSeries({ series: { ...lunch(), slug: 'daily', recurrence: 'FREQ=DAILY' } }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
      const noStart = { ...lunch(), slug: 'no-start' };
      delete (noStart as { startsOn?: unknown }).startsOn;
      await expect(events.saveSeries({ series: noStart }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(events.saveSeries({ series: { ...lunch(), slug: 'twice', recurrence: 'FREQ=WEEKLY;BYDAY=WE,WE' } }, PUB)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage: 'recurrence: BYDAY has the same day twice',
      });
      await expect(events.saveSeries({ series: { ...lunch(), slug: 'member' } }, MEMBER)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(events.saveSeries({ series: { ...lunch(), slug: 'Bad Slug' } }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
      const mine = (await events.listSeries({})).series.find((s) => s.slug === 'wednesday-lunch');
      await expect(events.saveSeries({ series: { ...must(mine), hostOfficeId: offices['treasurer'] as string } }, PUB)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(events.saveSeries({ series: { ...must(mine), title: 'Taken over' } }, TREASURER)).rejects.toMatchObject({ code: Code.PermissionDenied });
      // Nor by moving it to an office the caller does hold.
      await expect(events.saveSeries({ series: { ...must(mine), hostOfficeId: offices['treasurer'] as string } }, TREASURER)).rejects.toMatchObject({
        code: Code.PermissionDenied,
      });
    });

    it('refuses a first date the calendar does not have', async () => {
      await expect(events.saveSeries({ series: { ...lunch(), slug: 'feb-30', startsOn: create(DateSchema, { year: 2026, month: 2, day: 30 }) } }, PUB)).rejects.toMatchObject({
        code: Code.InvalidArgument,
      });
    });

    it('lets the Admin edit any series', async () => {
      const mine = (await events.listSeries({})).series.find((s) => s.slug === 'wednesday-lunch');
      expect((await events.saveSeries({ series: { ...must(mine), cadenceLabel: 'Wednesdays' } }, ADMIN)).series?.cadenceLabel).toBe('Wednesdays');
    });
  });

  describe('occurrences', () => {
    it('cancels one date of a series by its host office, and the calendar shows it at once', async () => {
      const series = (await events.listSeries({})).series.find((s) => s.slug === 'wednesday-lunch');
      const id = `${series?.id as string}:2026-11-25`;
      const generated = (await events.getOccurrence({ id })).occurrence;
      await expect(events.saveOccurrence({ occurrence: { ...must(generated), status: OccurrenceStatus.CANCELLED, statusNote: 'Thanksgiving week' } }, TREASURER)).rejects.toMatchObject({
        code: Code.PermissionDenied,
      });
      const cancelled = (await events.saveOccurrence({ occurrence: { ...must(generated), status: OccurrenceStatus.CANCELLED, statusNote: 'Thanksgiving week' } }, PUB)).occurrence;
      expect(cancelled).toMatchObject({ status: OccurrenceStatus.CANCELLED, statusNote: 'Thanksgiving week', seriesId: series?.id });
      const shown = (await events.listOccurrences({ ...NOVEMBER, includeCancelled: true })).occurrences.find((o) => o.id === cancelled?.id);
      expect(shown?.status).toBe(OccurrenceStatus.CANCELLED);
      expect((await events.listOccurrences(NOVEMBER)).occurrences.some((o) => o.id === cancelled?.id)).toBe(false);
      expect((await events.getOccurrence({ id })).occurrence?.id).toBe(cancelled?.id);
      // Reinstated by editing the stored row.
      const back = (await events.saveOccurrence({ occurrence: { ...must(cancelled), status: OccurrenceStatus.SCHEDULED, statusNote: '' } }, PUB)).occurrence;
      expect(back?.status).toBe(OccurrenceStatus.SCHEDULED);
    });

    it('edits the stored row when a cancelled date is saved again by its generated id, and resolves its venue', async () => {
      const series = (await events.listSeries({})).series.find((s) => s.slug === 'wednesday-lunch');
      const venue = (await events.listVenues({}, PUB)).venues[0];
      const id = `${series?.id as string}:2026-11-18`;
      const generated = must((await events.getOccurrence({ id })).occurrence);
      const first = (await events.saveOccurrence({ occurrence: { ...generated, status: OccurrenceStatus.TENTATIVE } }, PUB)).occurrence;
      const second = (await events.saveOccurrence({ occurrence: { ...generated, id, venueId: venue?.id as string, status: OccurrenceStatus.SCHEDULED } }, PUB)).occurrence;
      expect(second?.id).toBe(first?.id);
      expect(second?.venue?.name).toBe(venue?.name);
    });

    it('creates a one-off event owned by an office, editable only by it or the Admin', async () => {
      const picnic = create(EventOccurrenceSchema, {
        title: 'Fall Picnic',
        startsAt: timestampFromDate(new Date('2026-11-14T17:00:00Z')),
        endsAt: timestampFromDate(new Date('2026-11-14T21:00:00Z')),
        visibility: EventVisibility.PUBLIC,
        detail: 'Bring a chair',
        ownerOfficeId: offices['treasurer'] as string,
      });
      await expect(events.saveOccurrence({ occurrence: picnic }, PUB)).rejects.toMatchObject({ code: Code.PermissionDenied });
      const saved = (await events.saveOccurrence({ occurrence: picnic }, TREASURER)).occurrence;
      expect(saved).toMatchObject({ title: 'Fall Picnic', ownerOfficeId: offices['treasurer'], status: OccurrenceStatus.SCHEDULED });
      await expect(events.saveOccurrence({ occurrence: { ...must(saved), detail: 'Hijacked' } }, PUB)).rejects.toMatchObject({ code: Code.PermissionDenied });
      const moved = (await events.saveOccurrence({ occurrence: { ...must(saved), status: OccurrenceStatus.MOVED, statusNote: 'Moved to the 21st' } }, ADMIN)).occurrence;
      expect(moved?.status).toBe(OccurrenceStatus.MOVED);
      expect((await events.listOccurrences(NOVEMBER)).occurrences.find((o) => o.id === saved?.id)?.statusNote).toBe('Moved to the 21st');
    });

    it('refuses a one-off without a title, start, visibility or owner, a bad id, and a date its series does not have', async () => {
      const base = create(EventOccurrenceSchema, {
        title: 'X',
        startsAt: timestampFromDate(new Date('2026-11-14T17:00:00Z')),
        visibility: EventVisibility.PUBLIC,
        ownerOfficeId: offices['treasurer'] as string,
      });
      await expect(events.saveOccurrence({ occurrence: { ...base, title: '' } }, TREASURER)).rejects.toMatchObject({ code: Code.InvalidArgument });
      const noStart = { ...base };
      delete (noStart as { startsAt?: unknown }).startsAt;
      await expect(events.saveOccurrence({ occurrence: noStart }, TREASURER)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(events.saveOccurrence({ occurrence: { ...base, visibility: EventVisibility.UNSPECIFIED } }, TREASURER)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(events.saveOccurrence({ occurrence: { ...base, ownerOfficeId: '' } }, TREASURER)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(events.saveOccurrence({ occurrence: { ...base, id: 'nonsense' } }, TREASURER)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(events.saveOccurrence({ occurrence: { ...base, id: '6a1f0c8e-0000-4000-8000-000000000000' } }, TREASURER)).rejects.toMatchObject({ code: Code.NotFound });
      const series = (await events.listSeries({})).series.find((s) => s.slug === 'wednesday-lunch');
      await expect(events.saveOccurrence({ occurrence: { ...base, id: `${series?.id as string}:2026-11-26` } }, PUB)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(events.saveOccurrence({}, TREASURER)).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('audits every occurrence write', async () => {
      expect(await audits('event_occurrence')).toEqual(['create', 'save', 'create', 'save', 'create', 'save']);
    });
  });

  describe('a date saved without saying who can see it', () => {
    const { PUBLIC, MEMBERS } = EventVisibility;
    const DATES = ['2026-12-07', '2026-12-14', '2026-12-21'] as const;
    const made: Record<string, string> = {};
    const mondays = (slug: string, visibility: EventVisibility, id = '') =>
      create(EventSeriesSchema, {
        id,
        slug,
        title: 'Made-up Mondays',
        category: EventCategory.OTHER,
        recurrence: 'FREQ=WEEKLY;BYDAY=MO',
        defaultStart: { hours: 18, minutes: 0 },
        area: Area.BAY,
        hostOfficeId: offices['publications'] as string,
        visibility,
        startsOn: { year: 2026, month: 1, day: 5 },
      });
    const save = async (id: string, visibility = EventVisibility.UNSPECIFIED) =>
      must((await events.saveOccurrence({ occurrence: { id, status: OccurrenceStatus.TENTATIVE, statusNote: 'Made-up note', visibility } }, PUB)).occurrence);
    const publicView = async (series: string, date: string) => must((await events.getOccurrence({ id: `${series}:${date}` })).occurrence);

    beforeAll(async () => {
      made['public'] = must((await events.saveSeries({ series: mondays('public-mondays', PUBLIC) }, PUB)).series).id;
      made['members'] = must((await events.saveSeries({ series: mondays('members-mondays', MEMBERS) }, PUB)).series).id;
    });

    it("keeps a members' date of a public series the members', by its own id and by its series' date", async () => {
      const series = made['public'] as string;
      const first = await save(`${series}:${DATES[0]}`, MEMBERS);
      expect(first.visibility).toBe(MEMBERS);
      for (const id of [first.id, `${series}:${DATES[0]}`]) {
        expect(await save(id)).toMatchObject({ id: first.id, visibility: MEMBERS });
        const seen = await publicView(series, DATES[0]);
        expect(seen).toMatchObject({ detailsWithheld: true, title: '', statusNote: '' });
      }
      // Said out loud, it changes.
      expect((await save(first.id, PUBLIC)).visibility).toBe(PUBLIC);
    });

    it("takes the series' own on a date's first save", async () => {
      expect((await save(`${made['public'] as string}:${DATES[1]}`)).visibility).toBe(PUBLIC);
      expect((await save(`${made['members'] as string}:${DATES[1]}`)).visibility).toBe(MEMBERS);
      expect(await publicView(made['members'] as string, DATES[1])).toMatchObject({ detailsWithheld: true });
    });

    it("keeps a date's own when its series is opened to the public later", async () => {
      const series = made['members'] as string;
      const stored = await save(`${series}:${DATES[2]}`);
      await events.saveSeries({ series: mondays('members-mondays', PUBLIC, series) }, PUB);
      expect((await save(stored.id)).visibility).toBe(MEMBERS);
      expect(await publicView(series, DATES[2])).toMatchObject({ detailsWithheld: true, title: '' });
    });
  });

  // API-FIX3 note: a save that does not say whether a series or venue is active
  // keeps it as it is; only the request's own active field switches it.
  describe('a venue decided later (EDITOR E6)', () => {
    let seriesId = '';
    let venueId = '';
    const stored = async (id: string) => (await api.pool.query<{ venue_id: string | null }>(`SELECT venue_id FROM event_occurrence WHERE id = $1`, [id])).rows[0];
    const writes = async (id: string) => Number((await api.pool.query<{ n: string }>(`SELECT count(*) AS n FROM audit_event WHERE subject_kind = 'event_occurrence' AND subject_id = $1`, [id])).rows[0]?.n);

    beforeAll(async () => {
      venueId = must((await events.saveVenue({ venue: create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'Default Diner', area: Area.WALTON }) }, PUB)).venue).id;
      seriesId = must(
        (
          await events.saveSeries(
            {
              series: create(EventSeriesSchema, {
                slug: 'friday-coffee',
                title: 'Friday Coffee',
                category: EventCategory.OTHER,
                recurrence: 'FREQ=WEEKLY;BYDAY=FR',
                defaultStart: { hours: 9, minutes: 0 },
                defaultDurationMinutes: 60,
                defaultVenueId: venueId,
                area: Area.WALTON,
                hostOfficeId: offices['publications'] as string,
                visibility: EventVisibility.PUBLIC,
                startsOn: { year: 2026, month: 1, day: 2 },
              }),
            },
            PUB,
          )
        ).series,
      ).id;
    });

    it("stores no venue on a series date's first change, in one save, when the venue is decided later", async () => {
      const id = `${seriesId}:2026-12-04`;
      const saved = must((await events.saveOccurrence({ occurrence: { id, status: OccurrenceStatus.TENTATIVE }, venueDecidedLater: true }, PUB)).occurrence);
      expect(saved).toMatchObject({ venueId: '', status: OccurrenceStatus.TENTATIVE, area: Area.WALTON, title: 'Friday Coffee' });
      expect(saved.venue).toBeUndefined();
      expect((await stored(saved.id))?.venue_id).toBeNull();
      expect(await writes(saved.id)).toBe(1);
      expect((await events.getOccurrence({ id })).occurrence).toMatchObject({ id: saved.id, venueId: '' });
    });

    it("keeps the series' venue on a first change that sends no venue and does not say it is decided later", async () => {
      const saved = must((await events.saveOccurrence({ occurrence: { id: `${seriesId}:2026-12-11`, status: OccurrenceStatus.TENTATIVE } }, PUB)).occurrence);
      expect(saved.venueId).toBe(venueId);
      expect((await stored(saved.id))?.venue_id).toBe(venueId);
    });

    it("clears a stored date's venue, and a new one-off has none; a venue sent with it is refused, and nothing is written", async () => {
      const first = must((await events.saveOccurrence({ occurrence: { id: `${seriesId}:2026-12-18`, venueId } }, PUB)).occurrence);
      expect(first.venueId).toBe(venueId);
      const cleared = must((await events.saveOccurrence({ occurrence: { id: first.id }, venueDecidedLater: true }, PUB)).occurrence);
      expect(cleared).toMatchObject({ id: first.id, venueId: '' });
      const oneOff = must(
        (
          await events.saveOccurrence(
            { occurrence: { title: 'Picnic, place to come', startsAt: timestampFromDate(new Date('2026-12-19T17:00:00Z')), visibility: EventVisibility.PUBLIC, ownerOfficeId: offices['publications'] as string }, venueDecidedLater: true },
            PUB,
          )
        ).occurrence,
      );
      expect(oneOff.venueId).toBe('');
      const id = `${seriesId}:2026-12-25`;
      await expect(events.saveOccurrence({ occurrence: { id, venueId }, venueDecidedLater: true }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect((await events.getOccurrence({ id })).occurrence?.id).toBe(id);
    });

    it("refuses another office whatever it says about the venue", async () => {
      await expect(events.saveOccurrence({ occurrence: { id: `${seriesId}:2027-01-01` }, venueDecidedLater: true }, TREASURER)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(events.saveOccurrence({ occurrence: { id: `${seriesId}:2027-01-01` }, venueDecidedLater: true }, MEMBER)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(events.saveOccurrence({ occurrence: { id: `${seriesId}:2027-01-01` }, venueDecidedLater: true })).rejects.toMatchObject({ code: Code.Unauthenticated });
    });
  });

  describe('switching a series or a venue on and off', () => {
    it('keeps a series active through an edit that does not say, and switches it only when asked', async () => {
      const base = create(EventSeriesSchema, {
        slug: 'active-check',
        title: 'Book club',
        category: EventCategory.OTHER,
        recurrence: 'FREQ=MONTHLY;BYDAY=2TU',
        area: Area.BAY,
        hostOfficeId: offices['publications'] as string,
        visibility: EventVisibility.PUBLIC,
        startsOn: { year: 2026, month: 1, day: 13 },
      });
      const created = must((await events.saveSeries({ series: base }, PUB)).series);
      expect(created.active).toBe(true);
      const save = async (extra: { active?: boolean } = {}) => must((await events.saveSeries({ series: { ...base, id: created.id, title: 'Book club (new room)' }, ...extra }, PUB)).series).active;
      expect(await save()).toBe(true);
      expect(await save({ active: false })).toBe(false);
      expect(await save()).toBe(false);
      expect(await save({ active: true })).toBe(true);
      expect(must((await events.saveSeries({ series: { ...base, slug: 'born-off' }, active: false }, PUB)).series).active).toBe(false);
    });

    it('does the same for a venue', async () => {
      const base = create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'Example Library', businessAddress: '2 Example Way', area: Area.BAY });
      const created = must((await events.saveVenue({ venue: base }, OFFICER)).venue);
      const save = async (extra: { active?: boolean } = {}) => must((await events.saveVenue({ venue: { ...base, id: created.id, name: 'Example Library, room 2' }, ...extra }, OFFICER)).venue).active;
      expect(await save()).toBe(true);
      expect(await save({ active: false })).toBe(false);
      expect(await save()).toBe(false);
      expect(must((await events.saveVenue({ venue: { ...base, name: 'Example Annex' }, active: false }, OFFICER)).venue).active).toBe(false);
    });
  });

  // API-FIX3 (blocker): only the current owner office, or the Admin, changes an
  // occurrence; a series or owner id in the request never moves it.
  describe('ownership of an occurrence', () => {
    const row = async (id: string) =>
      (
        await api.pool.query<{ title: string; status: string; series_id: string | null; owner_office_id: string | null }>(
          `SELECT title, status, series_id, owner_office_id FROM event_occurrence WHERE id = $1`,
          [id],
        )
      ).rows[0];
    let treasurerSeries: string;
    let picnic: string;

    beforeAll(async () => {
      treasurerSeries = await insertId(
        api.pool,
        `INSERT INTO event_series (slug, title, category, recurrence, starts_on, area, visibility, host_office_id)
         VALUES ('treasurer-dinner', 'Treasurer dinner', 'dinner', 'FREQ=MONTHLY;BYDAY=1FR', '2026-01-02', 'bay', 'public', $1) RETURNING id`,
        [offices['treasurer']],
      );
      picnic = must(
        (
          await events.saveOccurrence(
            {
              occurrence: create(EventOccurrenceSchema, {
                title: 'Publications picnic',
                startsAt: timestampFromDate(new Date('2026-12-12T17:00:00Z')),
                visibility: EventVisibility.PUBLIC,
                ownerOfficeId: offices['publications'] as string,
              }),
            },
            PUB,
          )
        ).occurrence,
      ).id;
    });

    it('refuses another office, whether it names its own series or its own office in the request', async () => {
      const hijack = (extra: Record<string, unknown>) =>
        events.saveOccurrence({ occurrence: create(EventOccurrenceSchema, { id: picnic, title: 'Hijacked', status: OccurrenceStatus.CANCELLED, visibility: EventVisibility.PUBLIC, ...extra }) }, TREASURER);
      await expect(hijack({})).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(hijack({ seriesId: treasurerSeries })).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(hijack({ ownerOfficeId: offices['treasurer'] })).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(await row(picnic)).toEqual({ title: 'Publications picnic', status: 'scheduled', series_id: null, owner_office_id: offices['publications'] });
    });

    it('keeps an occurrence in its series and with its owner, even for the owner', async () => {
      const save = (extra: Record<string, unknown>) =>
        events.saveOccurrence({ occurrence: create(EventOccurrenceSchema, { id: picnic, title: 'Moved', visibility: EventVisibility.PUBLIC, ...extra }) }, PUB);
      await expect(save({ seriesId: treasurerSeries })).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'an occurrence keeps its series and its owning office' });
      await expect(save({ ownerOfficeId: offices['treasurer'] })).rejects.toMatchObject({ code: Code.InvalidArgument });
      // Sending back what it read keeps working.
      expect(must((await save({ ownerOfficeId: offices['publications'] })).occurrence).title).toBe('Moved');
      expect(await row(picnic)).toMatchObject({ series_id: null, owner_office_id: offices['publications'] });
    });

    it('leaves a seeded event with no owning office to the Admin alone, and the Admin keeps it unowned', async () => {
      const seeded = await insertId(api.pool, `INSERT INTO event_occurrence (title, starts_at, visibility) VALUES ('Seeded social', '2026-12-19T23:00:00Z', 'public') RETURNING id`);
      const claim = (options: { headers: Record<string, string> }, extra: Record<string, unknown> = {}) =>
        events.saveOccurrence({ occurrence: create(EventOccurrenceSchema, { id: seeded, title: 'Claimed', visibility: EventVisibility.PUBLIC, ...extra }) }, options);
      await expect(claim(TREASURER, { ownerOfficeId: offices['treasurer'] })).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(claim(PUB, { seriesId: treasurerSeries })).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(claim(ADMIN, { ownerOfficeId: offices['treasurer'] })).rejects.toMatchObject({ code: Code.InvalidArgument });
      await claim(ADMIN);
      expect(await row(seeded)).toEqual({ title: 'Claimed', status: 'scheduled', series_id: null, owner_office_id: null });
    });

    it('refuses another office on a stored date of a series, by its id or by its date', async () => {
      const lunch = (await events.listSeries({})).series.find((s) => s.slug === 'wednesday-lunch');
      const stored = (await api.pool.query<{ id: string }>(`SELECT id FROM event_occurrence WHERE series_id = $1 LIMIT 1`, [lunch?.id])).rows[0]?.id as string;
      const save = (id: string, extra: Record<string, unknown> = {}) =>
        events.saveOccurrence({ occurrence: create(EventOccurrenceSchema, { id, status: OccurrenceStatus.CANCELLED, visibility: EventVisibility.PUBLIC, ...extra }) }, TREASURER);
      await expect(save(stored, { ownerOfficeId: offices['treasurer'] })).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(save(stored, { seriesId: treasurerSeries })).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(save(`${lunch?.id as string}:2026-12-02`, { seriesId: treasurerSeries })).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(
        events.saveOccurrence({ occurrence: create(EventOccurrenceSchema, { id: `${lunch?.id as string}:2026-12-02`, seriesId: treasurerSeries, visibility: EventVisibility.PUBLIC }) }, PUB),
      ).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
  });

  // EDITOR A3a: the strict URL rule at save (src/links/rule.ts). A bad URL refuses the whole save with
  // a reason in plain words for each; nothing is written or audited. Rows already stored are not
  // checked until they are saved again: then the same URL is refused, and the row stays as it was.
  describe('strict URLs at save', () => {
    const venueCount = async (): Promise<number> => Number((await api.pool.query<{ n: string }>(`SELECT count(*) AS n FROM venue`)).rows[0]?.n);
    const auditCount = async (): Promise<number> => Number((await api.pool.query<{ n: string }>(`SELECT count(*) AS n FROM audit_event`)).rows[0]?.n);

    it("refuses a venue's url that is not a plain public https address, with the reason, and writes nothing", async () => {
      const venue = create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'Example Diner', businessAddress: '2 Example Way', area: Area.BAY });
      const [venues, audited] = [await venueCount(), await auditCount()];
      await expect(events.saveVenue({ venue: { ...venue, url: 'http://example.org/diner' } }, OFFICER)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage: 'url: the address "http://example.org/diner" must start with https://, not http://',
      });
      await expect(events.saveVenue({ venue: { ...venue, url: 'https://user:pw@example.org/' } }, OFFICER)).rejects.toMatchObject({ rawMessage: /^url: .*user name or password/ });
      await expect(events.saveVenue({ venue: { ...venue, url: 'https://192.0.2.7/' } }, OFFICER)).rejects.toMatchObject({ rawMessage: /^url: .*IP address/ });
      await expect(events.saveVenue({ venue: { ...venue, url: 'https://example.org:8443/' } }, OFFICER)).rejects.toMatchObject({ rawMessage: /^url: .*port/ });
      await expect(events.saveVenue({ venue: { ...venue, url: 'mailto:host@example.org' } }, OFFICER)).rejects.toMatchObject({ rawMessage: /^url: .*email address/ });
      expect([await venueCount(), await auditCount()]).toEqual([venues, audited]);
      const saved = (await events.saveVenue({ venue: { ...venue, url: '  https://example.org/diner  ' } }, OFFICER)).venue;
      expect(saved?.url).toBe('https://example.org/diner');
      expect((await events.saveVenue({ venue: { ...must(saved), url: '' } }, OFFICER)).venue?.url).toBe('');
    });

    it("refuses an occurrence's url and every bad URL in its detail, each with its line, after checking the office", async () => {
      const picnic = create(EventOccurrenceSchema, {
        title: 'Spring Picnic',
        startsAt: timestampFromDate(new Date('2026-11-21T17:00:00Z')),
        visibility: EventVisibility.PUBLIC,
        ownerOfficeId: offices['treasurer'] as string,
        url: 'https://example.org:8080/picnic',
        detail: 'Bring a chair.\nMap: http://example.org/map\nTickets at https://example.org/t, or www.example.net/t.',
      });
      const audited = await auditCount();
      await expect(events.saveOccurrence({ occurrence: picnic }, PUB)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(events.saveOccurrence({ occurrence: picnic }, TREASURER)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage:
          'url: the address "https://example.org:8080/picnic" names a port (a colon and a number after the site name), which is not allowed; ' +
          'detail line 2: the address "http://example.org/map" must start with https://, not http://; ' +
          'detail line 3: the address "www.example.net/t" must be written in full, starting with https://',
      });
      expect(await auditCount()).toBe(audited);
      const saved = (await events.saveOccurrence({ occurrence: { ...picnic, url: 'https://example.org/picnic', detail: 'Bring a chair.\nMap: https://example.org/map' } }, TREASURER)).occurrence;
      expect(saved).toMatchObject({ url: 'https://example.org/picnic', detail: 'Bring a chair.\nMap: https://example.org/map' });
      await expect(events.saveOccurrence({ occurrence: { ...must(saved), url: 'mailto:treasurer@example.org' } }, TREASURER)).rejects.toMatchObject({ rawMessage: /^url: .*email address/ });
    });

    // PR2a (B2's root cause): a page address with < > " ' or white space in it is refused, for a venue and
    // an event alike, even where the address parser would quietly encode it: the printed issue and the
    // calendar link print it as it was saved.
    it.each([
      ['<', 'https://example.org/<img/src=x>'],
      ['>', 'https://example.org/a>b'],
      ['"', 'https://example.org/a"b'],
      ["'", "https://example.org/a'b"],
      ['a space', 'https://example.org/a b'],
      ['a tab', 'https://example.org/a\tb'],
      ['a no-break space', 'https://example.org/a\u00a0b'],
      ['a newline', 'https://example.org/a\nb'],
      ['a line separator', 'https://example.org/a\u2028b'],
      ['an ideographic space', 'https://example.org/a\u3000b'],
    ])("refuses %s in a venue's or an event's url, and writes nothing", async (_label, url) => {
      const venue = create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'Example Cafe', businessAddress: '3 Example Way', area: Area.BAY, url });
      const event = create(EventOccurrenceSchema, {
        title: 'Coffee',
        startsAt: timestampFromDate(new Date('2026-11-22T15:00:00Z')),
        visibility: EventVisibility.PUBLIC,
        ownerOfficeId: offices['treasurer'] as string,
        url,
      });
      const [venues, audited] = [await venueCount(), await auditCount()];
      const message = /^url: the address ".*" (has a character a web address cannot have here|must be written plainly)/;
      await expect(events.saveVenue({ venue }, OFFICER)).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: message });
      await expect(events.saveOccurrence({ occurrence: event }, TREASURER)).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: message });
      expect([await venueCount(), await auditCount()]).toEqual([venues, audited]);
    });

    it('trims white space around a url before it is checked and stored, so none is kept', async () => {
      const venue = create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'Example Cafe', businessAddress: '3 Example Way', area: Area.BAY, url: ' https://example.org/a \n' });
      expect((await events.saveVenue({ venue }, OFFICER)).venue?.url).toBe('https://example.org/a');
    });

    it('says which characters, in plain words', async () => {
      const venue = create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'Example Cafe', businessAddress: '3 Example Way', area: Area.BAY, url: 'https://example.org/a"b' });
      await expect(events.saveVenue({ venue }, OFFICER)).rejects.toMatchObject({
        rawMessage: 'url: the address "https://example.org/a"b" has a character a web address cannot have here (<, >, a double or single quote, or a space): type it again by hand',
      });
    });

    it('leaves a stored event with a bad URL on the calendar, and refuses that URL on its next save until it is fixed', async () => {
      const id = await insertId(
        api.pool,
        `INSERT INTO event_occurrence (title, starts_at, visibility, owner_office_id, url, detail) VALUES ('Old Social', '2026-11-28T23:00:00Z', 'public', $1, 'https://192.0.2.9/social', 'See http://example.org/old') RETURNING id`,
        [offices['treasurer']],
      );
      const shown = (await events.listOccurrences(NOVEMBER)).occurrences.find((o) => o.id === id);
      expect(shown).toMatchObject({ url: 'https://192.0.2.9/social', detail: 'See http://example.org/old' });
      await expect(events.saveOccurrence({ occurrence: { ...must(shown), status: OccurrenceStatus.CANCELLED } }, TREASURER)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage:
          'url: the address "https://192.0.2.9/social" uses a number (an IP address) instead of a site name; detail line 1: the address "http://example.org/old" must start with https://, not http://',
      });
      expect((await api.pool.query(`SELECT status, url FROM event_occurrence WHERE id = $1`, [id])).rows[0]).toEqual({ status: 'scheduled', url: 'https://192.0.2.9/social' });
      const fixed = (await events.saveOccurrence({ occurrence: { ...must(shown), status: OccurrenceStatus.CANCELLED, url: '', detail: 'See https://example.org/old' } }, TREASURER)).occurrence;
      expect(fixed).toMatchObject({ status: OccurrenceStatus.CANCELLED, url: '', detail: 'See https://example.org/old' });
    });
  });

  it('takes no notice of url_as_text in a save: whether an address is a link is the server\'s own rule', async () => {
    const good = 'https://example.org/picnic';
    const old = 'https://www.nwflorida.us/picnic.html';
    for (const [url, sent, is] of [[good, true, false], [old, false, true]] as const) {
      const venue = must((await events.saveVenue({ venue: create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'Example Hall', area: Area.BAY, url, urlAsText: sent }) }, OFFICER)).venue);
      expect(venue).toMatchObject({ url, urlAsText: is });
      const occurrence = create(EventOccurrenceSchema, { title: 'Example picnic', startsAt: timestampFromDate(new Date('2027-05-08T17:00:00Z')), visibility: EventVisibility.PUBLIC, ownerOfficeId: offices['publications'], url, urlAsText: sent });
      const saved = must((await events.saveOccurrence({ occurrence }, PUB)).occurrence);
      expect(saved).toMatchObject({ url, urlAsText: is });
      expect((await events.getOccurrence({ id: saved.id })).occurrence).toMatchObject({ url, urlAsText: is });
      expect((await events.listVenues({}, MEMBER)).venues.find((v) => v.id === venue.id)).toMatchObject({ url, urlAsText: is });
    }
  });
});
