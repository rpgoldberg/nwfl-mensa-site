// FIX-PR2A-1 (challenge SHOULD 1): the save rule of the pieces' text (content/save-text.ts refuseHidden and
// asLf, over content/controls.ts) holds for the other text the issue prints too: an edition's title (the
// masthead); an event's title, details and calendar note; a series' title and description; a venue's name,
// address and city. Per field: a bidi override and a C0 control are refused with the officer's message and
// nothing is written; CRLF is saved as LF; a joiner and a flag's tag characters save. Every value is made up.
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { type Client, Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import {
  Area,
  EventCategory,
  EventOccurrenceSchema,
  EventSeriesSchema,
  EventService,
  EventVisibility,
  VenueKind,
  VenueSchema,
} from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';

const ADMIN = as('admin-token');
const PUB = as('pub-token');
const OFFICER = as('officer-token');

const MESSAGE = (words: string, where: string, cp: string) => `${words} has a hidden character ${where} (${cp}) that cannot be saved. Delete it, or type that part again by hand.`;
const KEPT = '\u{1F469}\u200D\u{1F469} \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';

interface Field {
  /** What the test calls it. */
  label: string;
  /** The officer's name for it, as the message says it. */
  words: string;
  /** Several lines: the message names the line. */
  lined: boolean;
  /** Saves `text` in this field and gives back what was stored there. */
  save: (text: string) => Promise<string | null>;
  /** How many rows of its table there are, to show a refusal writes nothing. */
  rows: () => Promise<number>;
}

describe.skipIf(!live)('the save rule on the other printed text (FIX-PR2A-1)', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let events: Client<typeof EventService>;
  let publications: string;
  let n = 0;

  beforeAll(async () => {
    api = await startApi('nwfl_saveprint');
    content = api.client(ContentService);
    events = api.client(EventService);
    publications = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  });

  afterAll(async () => {
    await api?.close();
  });

  const count = async (table: string): Promise<number> => (await api.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n as number;
  const column = async (table: string, name: string, id: string): Promise<string | null> =>
    (await api.pool.query<Record<string, string | null>>(`SELECT ${name} AS v FROM ${table} WHERE id = $1`, [id])).rows[0]?.['v'] ?? null;

  const edition = async (title: string): Promise<string> => {
    n += 1;
    const id = (
      await content.saveEdition(
        {
          edition: {
            slug: `2040-${String((n % 12) + 1).padStart(2, '0')}-xtra-${n}`,
            title,
            kind: EditionKind.XTRA,
            periodStart: { year: 2040, month: 1, day: 1 },
            periodEnd: { year: 2040, month: 1, day: 28 },
          },
        },
        ADMIN,
      )
    ).edition?.id as string;
    return id;
  };
  const occurrence = async (extra: Record<string, string>): Promise<string> =>
    (
      await events.saveOccurrence(
        {
          occurrence: create(EventOccurrenceSchema, {
            title: 'Coffee',
            startsAt: timestampFromDate(new Date('2040-02-22T15:00:00Z')),
            visibility: EventVisibility.PUBLIC,
            ownerOfficeId: publications,
            ...extra,
          }),
        },
        PUB,
      )
    ).occurrence?.id as string;
  const series = async (extra: Record<string, string>): Promise<string> => {
    n += 1;
    return (
      await events.saveSeries(
        {
          series: create(EventSeriesSchema, {
            slug: `print-series-${n}`,
            title: 'Wednesday Lunch',
            category: EventCategory.LUNCH,
            recurrence: 'FREQ=WEEKLY;BYDAY=WE',
            defaultStart: { hours: 11, minutes: 30 },
            defaultDurationMinutes: 90,
            area: Area.OKALOOSA,
            hostOfficeId: publications,
            visibility: EventVisibility.PUBLIC,
            startsOn: { year: 2040, month: 1, day: 4 },
            ...extra,
          }),
        },
        PUB,
      )
    ).series?.id as string;
  };
  const venue = async (extra: Record<string, string>): Promise<string> =>
    (await events.saveVenue({ venue: create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'Example Diner', businessAddress: '1 Example Way', city: 'Exampleton', area: Area.BAY, ...extra }) }, OFFICER))
      .venue?.id as string;

  const FIELDS: Field[] = [
    { label: 'edition title', words: 'The issue title', lined: false, save: async (t) => column('edition', 'title', await edition(t)), rows: () => count('edition') },
    { label: 'event title', words: 'The title', lined: false, save: async (t) => column('event_occurrence', 'title', await occurrence({ title: t })), rows: () => count('event_occurrence') },
    { label: 'event details', words: 'The details', lined: true, save: async (t) => column('event_occurrence', 'detail', await occurrence({ detail: t })), rows: () => count('event_occurrence') },
    {
      label: 'event calendar note',
      words: 'The note shown on the calendar',
      lined: false,
      save: async (t) => column('event_occurrence', 'status_note', await occurrence({ statusNote: t })),
      rows: () => count('event_occurrence'),
    },
    { label: 'series title', words: 'The title', lined: false, save: async (t) => column('event_series', 'title', await series({ title: t })), rows: () => count('event_series') },
    { label: 'series description', words: 'The description', lined: true, save: async (t) => column('event_series', 'description', await series({ description: t })), rows: () => count('event_series') },
    { label: 'venue name', words: 'The venue name', lined: false, save: async (t) => column('venue', 'name', await venue({ name: t })), rows: () => count('venue') },
    { label: 'venue address', words: 'The venue address', lined: false, save: async (t) => column('venue', 'business_address', await venue({ businessAddress: t })), rows: () => count('venue') },
    { label: 'venue city', words: 'The venue city', lined: false, save: async (t) => column('venue', 'city', await venue({ city: t })), rows: () => count('venue') },
  ];

  describe.each(FIELDS)('$label', (field) => {
    it.each([
      ['a bidi override', '\u202E', 'U+202E'],
      ['a C0 control', '\u0007', 'U+0007'],
    ])('refuses %s with the officer\'s message, writing nothing', async (_what, ch, cp) => {
      const before = await field.rows();
      await expect(field.save(`First line\nSecond ${ch}line`)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage: MESSAGE(field.words, field.lined ? 'on line 2' : 'in it', cp),
      });
      expect(await field.rows()).toBe(before);
    });

    it('saves CRLF and a lone CR as LF, never refusing them', async () => {
      expect(await field.save('One\r\nTwo\rThree')).toBe('One\nTwo\nThree');
    });

    it('saves a joiner and a flag\'s tag characters as typed', async () => {
      expect(await field.save(`Fun ${KEPT}`)).toBe(`Fun ${KEPT}`);
    });
  });
});
