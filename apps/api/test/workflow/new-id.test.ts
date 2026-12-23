// new_id (SaveOccurrence, SaveSeries, CreateItem): the page makes the new thing's id, so a form sent twice makes it once.
//   ONCE     the second send writes nothing and gives what is stored, `already` said; other content changes nothing.
//   REFUSED  an id in use that is not the caller's own: one answer for every reason, and nothing written.
//   FORM     a version 4 UUID, for a new thing only; without one, two sends make two.
// Every name here is made up.
import { randomUUID } from 'node:crypto';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentKind, ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { Area, EventCategory, EventOccurrenceSchema, EventSeriesSchema, EventService, EventVisibility } from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { live, url, withClient } from '../helpers/pg.js';

const PUB = as('pub-token');
const ADMIN = as('admin-token');
/** Holds no office. */
const LONE_ADMIN = as('lone-admin-token');
type Who = ReturnType<typeof as>;
interface Made { id: string; title: string; already: boolean }
interface Kind {
  name: string;
  table: 'event_occurrence' | 'event_series' | 'content_item';
  send: (who: Who, newId: string, title?: string) => Promise<Made>;
}

describe.skipIf(!live)('new_id', () => {
  let api: Api;
  let office = '';
  let n = 0;
  const slug = (): string => `new-id-${(n += 1)}`;
  const occurrence = (title: string, more = {}) => create(EventOccurrenceSchema, { title, startsAt: timestampFromDate(new Date('2027-01-09T18:00:00Z')), visibility: EventVisibility.PUBLIC, ownerOfficeId: office, ...more });
  const series = (title: string, more = {}) =>
    create(EventSeriesSchema, { slug: slug(), title, category: EventCategory.LUNCH, recurrence: 'FREQ=MONTHLY;BYDAY=2FR', startsOn: { year: 2027, month: 1, day: 8 }, area: Area.BAY, hostOfficeId: office, visibility: EventVisibility.PUBLIC, ...more });
  const KINDS: Kind[] = [
    {
      name: 'a one-off event',
      table: 'event_occurrence',
      send: async (who, newId, title = 'Picnic') => {
        const r = await api.client(EventService).saveOccurrence({ occurrence: occurrence(title), newId }, who);
        return { id: r.occurrence?.id ?? '', title: r.occurrence?.title ?? '', already: r.already };
      },
    },
    {
      name: 'a recurring event',
      table: 'event_series',
      send: async (who, newId, title = 'Lunch') => {
        const r = await api.client(EventService).saveSeries({ series: series(title), newId }, who);
        return { id: r.series?.id ?? '', title: r.series?.title ?? '', already: r.already };
      },
    },
    {
      name: 'a piece',
      table: 'content_item',
      send: async (who, newId, title = 'News') => {
        const r = await api.client(ContentService).createItem({ kind: ContentKind.ARTICLE, officeId: office, slug: slug(), title, newId }, who);
        return { id: r.item?.id ?? '', title: r.item?.working?.title ?? '', already: r.already };
      },
    },
  ];

  beforeAll(async () => {
    api = await startApi('nwfl_newid');
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications', 'appointed') RETURNING id`, []);
  });
  afterAll(async () => {
    await api?.close();
  });

  const count = async (sql: string, values: unknown[] = []): Promise<number> => (await api.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, values)).rows[0]?.n as number;
  const audited = (id: string) => count(`audit_event WHERE subject_id = $1`, [id]);
  const refusal = async (call: Promise<unknown>): Promise<string> =>
    call.then(
      () => 'taken',
      (error: unknown) => `${Code[ConnectError.from(error).code]}: ${ConnectError.from(error).rawMessage}`,
    );
  const IN_USE = 'FailedPrecondition: this form cannot be sent again: open the page again and start from there';

  for (const kind of KINDS) {
    describe(kind.name, () => {
      it('ONCE: made with the id; sent again it is there once, as it was, whatever the second send holds', async () => {
        const id = randomUUID();
        expect(await kind.send(PUB, id, 'First words')).toEqual({ id, title: 'First words', already: false });
        const before = [await count(kind.table), await audited(id)];
        expect(await kind.send(PUB, id, 'First words')).toEqual({ id, title: 'First words', already: true });
        expect(await kind.send(PUB, id, 'Other words')).toEqual({ id, title: 'First words', already: true });
        expect([await count(kind.table), await audited(id)]).toEqual(before);
      });

      it('ONCE: four sends at one moment make one', async () => {
        const id = randomUUID();
        const before = await count(kind.table);
        const made = await Promise.all([1, 2, 3, 4].map(() => kind.send(PUB, id)));
        expect(made.map((m) => m.already).sort()).toEqual([false, true, true, true]);
        expect(await count(kind.table)).toBe(before + 1);
      });

      it("REFUSED: another person's, another kind of thing, one no longer there to see: the same answer, nothing written", async () => {
        const theirs = (await kind.send(ADMIN, randomUUID())).id;
        const others = await Promise.all(KINDS.filter((k) => k !== kind).map(async (k) => (await k.send(PUB, randomUUID())).id));
        const unrecorded = await insertId(
          api.pool,
          kind.table === 'event_occurrence'
            ? `INSERT INTO event_occurrence (title, starts_at, visibility, owner_office_id) VALUES ('Loaded', now(), 'public', $1) RETURNING id`
            : kind.table === 'event_series'
              ? `INSERT INTO event_series (slug, title, category, recurrence, starts_on, area, host_office_id, visibility) VALUES ('loaded', 'Loaded', 'lunch', 'FREQ=MONTHLY;BYDAY=2FR', '2027-01-08', 'bay', $1, 'public') RETURNING id`
              : `INSERT INTO content_item (slug, kind, office_id) VALUES ('loaded', 'article', $1) RETURNING id`,
          [office],
        );
        const rows = async () => [await count('event_occurrence'), await count('event_series'), await count('content_item'), await count('audit_event')];
        const before = await rows();
        for (const id of [theirs, ...others, unrecorded]) expect(await refusal(kind.send(PUB, id))).toBe(IN_USE);
        expect(await rows()).toEqual(before);
      });

      it('FORM: only a version 4 UUID', async () => {
        const v4 = randomUUID();
        for (const bad of ['x', v4.toUpperCase().replace(/^./, 'A'), `${v4.slice(0, 14)}1${v4.slice(15)}`, `${v4.slice(0, 19)}c${v4.slice(20)}`, `${v4} `, '00000000-0000-0000-0000-000000000000']) {
          expect(await refusal(kind.send(PUB, bad)), bad).toBe('InvalidArgument: new_id is not a version 4 id');
        }
      });

      it('FORM: without one, two sends make two (as before)', async () => {
        const before = await count(kind.table);
        const [a, b] = [await kind.send(PUB, ''), await kind.send(PUB, '')];
        expect([a.already, b.already, a.id === b.id]).toEqual([false, false, false]);
        expect(await count(kind.table)).toBe(before + 2);
      });
    });
  }

  it('REFUSED: a stopped recurring event and a piece taken down, though the caller made them', async () => {
    const [, recurring, piece] = KINDS as [Kind, Kind, Kind];
    const stopped = (await recurring.send(PUB, randomUUID())).id;
    await api.pool.query(`UPDATE event_series SET active = false WHERE id = $1`, [stopped]);
    expect(await refusal(recurring.send(PUB, stopped))).toBe(IN_USE);
    const down = (await piece.send(PUB, randomUUID())).id;
    const own = new URL(url as string);
    own.pathname = `/${api.db}`;
    await withClient(own.toString(), async (client) => {
      // As it stands once taken down: its triggers ask for a published piece, which this is not about.
      await client.query(`SET session_replication_role = replica`);
      await client.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [down]);
    });
    expect(await refusal(piece.send(PUB, down))).toBe(IN_USE);
  });

  it('REFUSED: made by the caller for an office they no longer hold', async () => {
    const other = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('treasurer', 'Treasurer', 'appointed') RETURNING id`, []);
    for (const kind of KINDS) {
      const { id } = await kind.send(PUB, randomUUID());
      await api.pool.query(`UPDATE ${kind.table} SET ${kind.table === 'event_occurrence' ? 'owner_office_id' : kind.table === 'event_series' ? 'host_office_id' : 'office_id'} = $2 WHERE id = $1`, [id, other]);
      expect(await refusal(kind.send(PUB, id)), kind.name).toBe(IN_USE);
    }
  });

  it('ONCE: the Admin too, for an office they do not hold; and a new date of a series, by its host office', async () => {
    for (const kind of KINDS) {
      const { id } = await kind.send(LONE_ADMIN, randomUUID());
      expect((await kind.send(LONE_ADMIN, id)).already, kind.name).toBe(true);
    }
    const events = api.client(EventService);
    const seriesId = (await events.saveSeries({ series: series('Hosted') }, PUB)).series?.id ?? '';
    const date = { newId: randomUUID(), occurrence: create(EventOccurrenceSchema, { seriesId, startsAt: timestampFromDate(new Date('2027-01-22T18:00:00Z')), visibility: EventVisibility.PUBLIC }) };
    expect((await events.saveOccurrence(date, PUB)).already).toBe(false);
    expect((await events.saveOccurrence(date, PUB)).already).toBe(true);
  });

  it("REFUSED: made by somebody else, whatever else the audit says of the caller; and an id two kinds have", async () => {
    const [event, recurring] = KINDS as [Kind, Kind, Kind];
    const { id } = await event.send(ADMIN, randomUUID());
    // The caller changed it; made another kind of thing of that id; and is named by a record that is no person's.
    for (const [kind, action, subject] of [['user', 'save', 'event_occurrence'], ['user', 'create', 'venue'], ['system', 'create', 'event_occurrence']]) {
      await api.pool.query(`INSERT INTO audit_event (actor_kind, actor_sub, action, subject_kind, subject_id) SELECT $1, actor_sub, $2, $3, $4 FROM audit_event WHERE subject_id = $5 AND action = 'create' LIMIT 1`, [kind, action, subject, id, (await event.send(PUB, randomUUID())).id]);
      expect(await refusal(event.send(PUB, id)), `${kind} ${action} ${subject}`).toBe(IN_USE);
    }
    const both = (await event.send(PUB, randomUUID())).id;
    await api.pool.query(`INSERT INTO event_series (id, slug, title, category, recurrence, starts_on, area, host_office_id, visibility) VALUES ($1, 'two-kinds', 'Two', 'lunch', 'FREQ=MONTHLY;BYDAY=2FR', '2027-01-08', 'bay', $2, 'public')`, [both, office]);
    await api.pool.query(`INSERT INTO audit_event (actor_kind, actor_sub, action, subject_kind, subject_id) SELECT actor_kind, actor_sub, action, 'event_series', subject_id FROM audit_event WHERE subject_id = $1 AND action = 'create'`, [both]);
    expect([await refusal(event.send(PUB, both)), await refusal(recurring.send(PUB, both))]).toEqual([IN_USE, IN_USE]);
  });

  it('FORM: never beside the id of a stored event', async () => {
    const events = api.client(EventService);
    const one = (await events.saveOccurrence({ occurrence: occurrence('Kept') }, PUB)).occurrence;
    const many = (await events.saveSeries({ series: series('Kept') }, PUB)).series;
    const wrong = 'InvalidArgument: new_id is for a new event only';
    expect(await refusal(events.saveOccurrence({ occurrence: { ...occurrence('Changed'), id: one?.id ?? '' }, newId: randomUUID() }, PUB))).toBe(wrong);
    expect(await refusal(events.saveSeries({ series: { ...series('Changed'), id: many?.id ?? '' }, newId: randomUUID() }, PUB))).toBe(wrong);
  });

  it('a caller with no right to the office is refused before the id is looked at', async () => {
    for (const kind of KINDS) {
      const { id } = await kind.send(PUB, randomUUID());
      for (const newId of [id, randomUUID()]) expect(await refusal(kind.send(as('treasurer-token'), newId)), kind.name).toMatch(/^PermissionDenied/);
    }
  });
});
