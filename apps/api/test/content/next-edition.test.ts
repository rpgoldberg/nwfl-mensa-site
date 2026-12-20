// COMPOSE C2-9: GetNextEdition over the API: the next issue from the last regular one, whatever its status, for the
// Editor and the Admin only; it writes nothing, and what it gives is what SaveEdition takes. Every value is made up.
import { type Client, Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { type Api, as, startApi } from '../helpers/api.js';
import { freezeChecked } from '../helpers/content.js';
import { live } from '../helpers/pg.js';

const EDITOR = as('editor-token');
const day = (year: number, month: number, d: number) => ({ year, month, day: d });

describe.skipIf(!live)('GetNextEdition (COMPOSE C2-9)', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  beforeAll(async () => {
    api = await startApi('nwfl_c2_next');
    content = api.client(ContentService);
  });
  afterAll(async () => {
    await api?.close();
  });
  const count = async () => (await api.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM edition`)).rows[0]!.n;

  it('is for the Editor and the Admin only', async () => {
    for (const token of ['treasurer-token', 'webmaster-token', 'officer-token', 'member-token']) await expect(content.getNextEdition({}, as(token)), token).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(content.getNextEdition({})).rejects.toMatchObject({ code: Code.Unauthenticated });
    const none = await content.getNextEdition({}, as('admin-token'));
    expect([none.last, none.suggested]).toEqual([undefined, undefined]);
  });

  it('follows the last regular issue, open or frozen, and saves as it is given', async () => {
    const december = {
      slug: '2041-12', title: 'December 2041-January 2042', kind: EditionKind.REGULAR, volume: 45, issueNumber: 6,
      periodStart: day(2041, 12, 1), periodEnd: day(2042, 1, 31), submissionDeadline: day(2041, 11, 10),
      calendarRanges: [{ start: day(2041, 12, 1), end: day(2041, 12, 31) }, { start: day(2042, 1, 1), end: day(2042, 1, 31) }],
    };
    const id = (await content.saveEdition({ edition: december }, EDITOR)).edition!.id;
    await content.saveEdition({ edition: { slug: '2042-03-xtra', title: 'An extra', kind: EditionKind.XTRA, periodStart: day(2042, 3, 1), periodEnd: day(2042, 3, 31) } }, EDITOR);
    await freezeChecked(content, id, EDITOR);
    const before = await count();
    const { last, suggested } = await content.getNextEdition({}, EDITOR);
    expect(last?.id).toBe(id);
    expect(suggested).toMatchObject({
      id: '', status: EditionStatus.UNSPECIFIED, slug: '2042-02', title: 'February-March 2042', kind: EditionKind.REGULAR, volume: 46, issueNumber: 1,
      periodStart: day(2042, 2, 1), periodEnd: day(2042, 3, 31), submissionDeadline: day(2042, 1, 10),
      calendarRanges: [{ start: day(2042, 2, 1), end: day(2042, 2, 28) }, { start: day(2042, 3, 1), end: day(2042, 3, 31) }],
    });
    expect(await count()).toBe(before);
    const saved = (await content.saveEdition({ edition: suggested! }, EDITOR)).edition!;
    expect(saved).toMatchObject({ slug: '2042-02', status: EditionStatus.PLANNING, volume: 46, issueNumber: 1, calendarRanges: suggested!.calendarRanges });
    // With no calendar, deadline or number, it says none.
    await content.saveEdition({ edition: { id: saved.id, slug: '2042-02', title: 'Bare', kind: EditionKind.REGULAR, periodStart: day(2042, 2, 1), periodEnd: day(2042, 3, 31) } }, EDITOR);
    const bare = (await content.getNextEdition({}, EDITOR)).suggested!;
    expect([bare.slug, bare.volume, bare.issueNumber, bare.calendarRanges, bare.submissionDeadline]).toEqual(['2042-04', 0, 0, [], undefined]);
  });
});
