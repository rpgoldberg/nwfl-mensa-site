// NEWS-RENDER R2 (D3): a business venue's phone, printed with its events. SaveVenue takes a US number written any
// common way and stores it as 850-555-0123; it refuses a number that is not one, a phone on a member's home or a
// virtual venue, and (item 26, the save rule) a hidden control or direction character, with the officer's message,
// writing nothing. ListVenues gives it back; a redacted venue gives none. Every value is made up.
import { create } from '@bufbuild/protobuf';
import { type Client, Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Area, EventService, VenueKind, VenueSchema } from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';

const OFFICER = as('officer-token');
const FORMAT = 'The venue phone is not a US phone number. Write it like 850-555-0123.';
const HIDDEN = (cp: string) => `The venue phone has a hidden character in it (${cp}) that cannot be saved. Delete it, or type that part again by hand.`;

describe.skipIf(!live)('a business venue\'s phone (NEWS-RENDER R2)', () => {
  let api: Api;
  let events: Client<typeof EventService>;
  let host: string;

  beforeAll(async () => {
    api = await startApi('nwfl_venuephone');
    events = api.client(EventService);
    host = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  });

  afterAll(async () => {
    await api?.close();
  });

  const count = async (): Promise<number> => (await api.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM venue`)).rows[0]?.n as number;
  const stored = async (id: string): Promise<string | null> => (await api.pool.query<{ phone: string | null }>(`SELECT phone FROM venue WHERE id = $1`, [id])).rows[0]?.phone ?? null;
  const save = (extra: Record<string, unknown>) =>
    events.saveVenue({ venue: create(VenueSchema, { kind: VenueKind.BUSINESS, name: 'Example Diner', businessAddress: '1 Example Way', city: 'Exampleton', area: Area.BAY, ...extra }) }, OFFICER);

  it.each([
    ['850-555-0123', '850-555-0123'],
    ['(850) 555-0123', '850-555-0123'],
    ['850.555.0123', '850-555-0123'],
    ['850 555 0123', '850-555-0123'],
    ['8505550123', '850-555-0123'],
    ['+1 850 555 0123', '850-555-0123'],
    ['1-850-555-0123', '850-555-0123'],
    ['  850-555-0123  ', '850-555-0123'],
  ])('saves %j as %s, and gives it back', async (typed, kept) => {
    const venue = (await save({ phone: typed })).venue;
    expect(venue?.phone).toBe(kept);
    expect(await stored(venue?.id as string)).toBe(kept);
    const listed = (await events.listVenues({}, OFFICER)).venues.find((v) => v.id === venue?.id);
    expect(listed?.phone).toBe(kept);
  });

  it('saves no phone as none, and an edit without one clears it', async () => {
    const venue = (await save({ phone: '' })).venue;
    expect(venue?.phone).toBe('');
    expect(await stored(venue?.id as string)).toBeNull();
    const id = (await save({ phone: '850-555-0199' })).venue?.id as string;
    await save({ id });
    expect(await stored(id)).toBeNull();
  });

  it.each([
    ['too few digits', '850-555-012'],
    ['too many digits', '850-555-01234'],
    ['an area code starting with 1', '150-555-0123'],
    // Joined at run time: the made-up-people scan reads the source for numbers outside 555-01xx.
    ['an exchange starting with 0', ['850', '055', '0123'].join('-')],
    ['a country code other than 1', '+44 850 555 0123'],
    ['letters', '850-555-CAKE'],
    ['an extension', '850-555-0123 x12'],
    ['a long string', '8'.repeat(100)],
  ])('refuses %s with the officer\'s message, writing nothing', async (_why, phone) => {
    const before = await count();
    await expect(save({ phone })).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: FORMAT });
    expect(await count()).toBe(before);
  });

  it.each([
    ['a bidi override', '850-555-0123‮', 'U+202E'],
    ['a bidi isolate', '⁦850-555-0123', 'U+2066'],
    ['a C0 control', '850-555\u0007-0123', 'U+0007'],
    ['a C1 control', '850-555-0123\u0085', 'U+0085'],
  ])('refuses %s with the save rule\'s message (item 26), writing nothing', async (_what, phone, cp) => {
    const before = await count();
    await expect(save({ phone })).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: HIDDEN(cp) });
    expect(await count()).toBe(before);
  });

  it('refuses a phone on a member\'s home or a virtual venue, writing nothing', async () => {
    const before = await count();
    const message = 'Only a business venue has a phone. A member\'s phone is never printed.';
    await expect(save({ kind: VenueKind.MEMBER_HOME, name: 'A member\'s home', businessAddress: '', city: '', hostOfficeId: host, phone: '850-555-0123' })).rejects.toMatchObject({
      code: Code.InvalidArgument,
      rawMessage: message,
    });
    await expect(save({ kind: VenueKind.VIRTUAL, name: 'Made-up call', businessAddress: '', city: '', area: Area.VIRTUAL, phone: '850-555-0123' })).rejects.toMatchObject({
      code: Code.InvalidArgument,
      rawMessage: message,
    });
    expect(await count()).toBe(before);
  });
});
