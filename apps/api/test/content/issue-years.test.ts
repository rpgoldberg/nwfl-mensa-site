// ListPublishedItems for the newsletter's issues of some years, by the month each is of, over real
// gRPC against a real Postgres. Each reader is given their own, and a year with nothing for a reader answers
// as a year with nothing at all. Made-up issues only.
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentKind, ContentService, PublishedItemOrder } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { type Api, MEMBER, OFFICER, insertId, startApi } from '../helpers/api.js';
import { publishItem } from '../helpers/content.js';
import { live } from '../helpers/pg.js';

describe.skipIf(!live)('the issues of some years', () => {
  let api: Api;
  let office: string;
  const publish = (slug: string, visibility: 'public' | 'members' = 'public', kind = 'document') =>
    publishItem(api.pool, { slug, kind, officeId: office, title: slug, visibility, body: { blocks: [] }, approvedAt: '2026-12-20T12:00:00Z' });
  const slugs = async (range: { issueYearFrom?: number; issueYearTo?: number }, who = {}, pageSize = 49): Promise<string[]> => {
    const out: string[] = [];
    let pageToken = '';
    do {
      const page = await api.client(ContentService).listPublishedItems({ kind: ContentKind.DOCUMENT, order: PublishedItemOrder.ISSUE_DATE, pageSize, pageToken, ...range }, who);
      out.push(...page.items.map((item) => item.slug));
      pageToken = page.nextPageToken;
    } while (pageToken !== '');
    return out;
  };

  beforeAll(async () => {
    api = await startApi('nwfl_issue_years');
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('editor', 'Newsletter Editor', 'appointed') RETURNING id`);
    for (const slug of ['pensa-mensa-2014-12', 'pensa-mensa-2015-01', 'pensa-mensa-2015-12', 'pensa-mensa-2015-12-flyer', 'pensa-mensa-2016-01', 'pensa-mensa-1999-04']) await publish(slug);
    await publish('pensa-mensa-2017-05', 'members');
    await publish('pensa-mensa-2015-06', 'members');
    await publish('bylaws-2015-06');
    await publish('pensa-mensa-2015-07', 'public', 'article');
  }, 60_000);
  afterAll(() => api?.close());

  it('gives the issues and extras whose first month is in the year, newest first, and no other document', async () => {
    expect((await slugs({ issueYearFrom: 2015, issueYearTo: 2015 })).sort()).toEqual(['pensa-mensa-2015-01', 'pensa-mensa-2015-12', 'pensa-mensa-2015-12-flyer']);
    expect((await slugs({ issueYearFrom: 2015, issueYearTo: 2015 })).at(-1)).toBe('pensa-mensa-2015-01');
    expect((await slugs({ issueYearFrom: 2015, issueYearTo: 2015 }, {}, 1)).sort()).toHaveLength(3);
  });

  it('is open at either end', async () => {
    expect(await slugs({ issueYearTo: 2014 })).toEqual(['pensa-mensa-2014-12', 'pensa-mensa-1999-04']);
    expect(await slugs({ issueYearFrom: 2016 })).toEqual(['pensa-mensa-2016-01']);
    expect(await slugs({})).toContain('bylaws-2015-06');
  });

  it("gives a member the members' issues too, and tells the public nothing of them: that year answers as an empty one", async () => {
    for (const who of [MEMBER, OFFICER]) {
      expect(await slugs({ issueYearFrom: 2017, issueYearTo: 2017 }, who)).toEqual(['pensa-mensa-2017-05']);
      expect(await slugs({ issueYearFrom: 2015, issueYearTo: 2015 }, who)).toContain('pensa-mensa-2015-06');
    }
    const answer = (year: number) => api.client(ContentService).listPublishedItems({ kind: ContentKind.DOCUMENT, issueYearFrom: year, issueYearTo: year });
    expect(await answer(2017)).toEqual(await answer(2007));
    expect((await answer(2017)).items).toEqual([]);
  });

  it('says of each issue which month it is of, and whether it is an extra, whatever its title says; of nothing else, and in no other order', async () => {
    const list = async (order: PublishedItemOrder) => (await api.client(ContentService).listPublishedItems({ kind: ContentKind.DOCUMENT, order, pageSize: 50 })).items;
    const said = Object.fromEntries((await list(PublishedItemOrder.ISSUE_DATE)).map((item) => [item.slug, [item.issueMonth, item.issueExtra]]));
    expect(said).toMatchObject({ 'pensa-mensa-2015-12': ['2015-12', false], 'pensa-mensa-2015-12-flyer': ['2015-12', true], 'pensa-mensa-1999-04': ['1999-04', false], 'bylaws-2015-06': ['', false] });
    for (const item of await list(PublishedItemOrder.UNSPECIFIED)) expect([item.issueMonth, item.issueExtra], item.slug).toEqual(['', false]);
  });

  it.each([
    [{ issueYearFrom: -1 }],
    [{ issueYearTo: 10_000 }],
    [{ issueYearFrom: 2016, issueYearTo: 2015 }],
  ])('refuses %j', async (range) => {
    await expect(slugs(range)).rejects.toMatchObject({ code: Code.InvalidArgument } satisfies Partial<ConnectError>);
  });
});
