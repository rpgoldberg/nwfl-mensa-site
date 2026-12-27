// /news, /news/<year> and Home's newsletter card, rendered by Astro's container from an API on
// loopback that keeps to its contract: a member's token gets every issue, anyone else the public ones alone.
// Two hundred older issues are loaded after the current one. All issues are made up.
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { type ConnectRouter, ConnectError, Code } from '@connectrpc/connect';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Issue as Loaded, issueContract } from '../../../api/src/load/issue';
import { EXPECTED, NOT_ALL, NO_COPY, STILL_ADDING, issuePlace } from '../../src/data/issues';
import { ContentKind, ContentService, FileAudience, FileRole, ItemState, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EventService } from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import type { Reader } from '../../src/lib/api/client';
import Home from '../../src/pages/index.astro';
import News from '../../src/pages/news.astro';
import Year from '../../src/pages/news/[year].astro';

const site = vi.hoisted(() => ({ reader: undefined as { bearer: string; enrolee: boolean } | undefined, noApi: false, signIn: undefined as string | undefined }));
vi.mock('../../src/data', async (actual) => {
  const real = await actual<typeof import('../../src/data')>();
  return { ...real, liveData: () => (site.noApi ? undefined : real.liveData()) };
});
vi.mock('../../src/lib/auth/bearer', async (actual) => ({ ...(await actual<object>()), readerFor: () => ({ reader: site.reader, lapsed: false }), membersSignInLink: () => (site.reader === undefined ? site.signIn : undefined) }));

const MEMBER = { bearer: 'member.token', enrolee: true } satisfies Reader;

interface Made extends Loaded {
  forMembers?: boolean;
  /** The title an officer gave it in the app after it was loaded. */
  retitled?: string;
  /** When it was loaded: larger is later. */
  loaded: number;
}
let made: Made[] = [];
let down = false;
/** An API that does not say yet which month an issue is of. */
let older = false;
const asked: { pageSize: number; years: [number, number]; authorization: string | null }[] = [];

const id = (kind: string, n: number) => `${kind}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const file = (n: number, audience: FileAudience) => ({ id: id(audience === FileAudience.PUBLIC ? 'f0000000' : 'f1000000', n), filename: 'x.pdf', mimeType: 'application/pdf', audience, role: FileRole.PRIMARY });
const itemOf = (issue: Made, n: number, member: boolean) => {
  const { slug, title, summary } = issueContract(issue);
  const files = [...(issue.forMembers ? [] : [file(n, FileAudience.PUBLIC)]), ...(member ? [file(n, FileAudience.MEMBERS)] : [])];
  return { id: id('d0c00000', n), slug, kind: ContentKind.DOCUMENT, state: ItemState.PUBLISHED, ...(older ? {} : { issueMonth: issue.period, issueExtra: issue.extra !== undefined }), live: { title: issue.retitled ?? title, summary, visibility: issue.forMembers ? ItemVisibility.MEMBERS : ItemVisibility.PUBLIC, files } };
};
/** As the API lists documents by issue date: newest first month first, then the latest loaded. */
const listed = (member: boolean, from: number, to: number) =>
  made
    .map((issue, n) => ({ issue, n }))
    .filter(({ issue }) => (member || !issue.forMembers) && Number(issue.period.slice(0, 4)) >= from && Number(issue.period.slice(0, 4)) <= (to || 9999))
    .sort((a, b) => b.issue.period.localeCompare(a.issue.period) || b.issue.loaded - a.issue.loaded)
    .map(({ issue, n }) => itemOf(issue, n, member));

let close: () => Promise<void> = async () => {};
let container: AstroContainer;

beforeAll(async () => {
  const routes = (router: ConnectRouter) => {
    router.service(ContentService, {
      listPublishedItems: (req, ctx) => {
        if (req.kind !== ContentKind.DOCUMENT) return { items: [] };
        if (down) throw new ConnectError('SECRET detail', Code.Unavailable);
        const authorization = ctx.requestHeader.get('authorization');
        asked.push({ pageSize: req.pageSize, years: [req.issueYearFrom, req.issueYearTo], authorization });
        const all = listed(authorization?.includes('member') === true, req.issueYearFrom, req.issueYearTo);
        const at = Number(req.pageToken || 0);
        return { items: all.slice(at, at + req.pageSize), nextPageToken: all.length > at + req.pageSize ? String(at + req.pageSize) : '' };
      },
    });
    router.service(EventService, { listOccurrences: () => ({ occurrences: [] }) });
  };
  const adapter = connectNodeAdapter({ routes, grpc: true, grpcWeb: false, connect: false });
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer((req, res) => void adapter(req, res));
  server.on('session', (s) => sessions.add(s));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      for (const s of sessions) s.destroy();
    });
  process.env['API_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  container = await AstroContainer.create();
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T18:00:00Z') });
});

afterAll(async () => {
  vi.useRealTimers();
  delete process.env['API_URL'];
  await close();
});

/** The current issue, loaded first; two hundred monthly ones after it, some of them for members only; and extras. */
const ARCHIVE: Made[] = [
  { period: '2026-10', months: 2, volume: 30, number: 5, loaded: 0 },
  { period: '2026-08', months: 2, volume: 30, number: 4, loaded: 1 },
  ...Array.from({ length: 200 }, (_unused, n): Made => ({ period: `${2009 + Math.floor((n + 2) / 12)}-${String(((n + 2) % 12) + 1).padStart(2, '0')}`, months: 1, volume: 13, loaded: 2 + ((n * 37) % 200) })).filter(
    (i) => !['2019-06', '2019-07'].includes(i.period),
  ),
];
const flyer = (period: string, more: Partial<Made> = {}): Made => ({ period, months: 1, extra: { kind: 'flyer' }, loaded: 999, ...more });

beforeEach(() => {
  Object.assign(site, { reader: undefined, noApi: false, signIn: '/sign-in?return=%2Fnews%2F2015' });
  down = false;
  older = false;
  asked.length = 0;
  made = [...ARCHIVE];
});

type Page = Parameters<AstroContainer['renderToResponse']>[0];
const get = async (page: Page, path: string, params: Record<string, string> = {}) => {
  const res = await container.renderToResponse(page, { request: new Request(`http://localhost${path}`), locals: {}, params, routeType: 'page' });
  const html = await res.text();
  return { status: res.status, headers: [...res.headers].sort(), html, main: /<main[\s\S]*<\/main>/.exec(html)?.[0] ?? '' };
};
const news = () => get(News, '/news');
const year = (y: string | number) => get(Year, `/news/${y}`, { year: String(y) });
const words = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
/** The titles of a page's lines, in order: each issue, month and missing period. */
const lines = (main: string) => [...main.matchAll(/<li class="issue-line[^>]*>\s*(?:<a [^>]*>|<span[^>]*>)([^<]*)</g)].map((m) => m[1]);

describe('/news', () => {
  it('has the current issue in its card, whatever was loaded after it, then the ones before it, read once, fewer than 50', async () => {
    made.push(flyer('2026-12'), { period: '2031-02', months: 1, loaded: 1000 });
    const { status, main } = await news();
    expect(status).toBe(200);
    expect(main).toContain('<h2 id="issue-title">Pensa Mensa, October-November 2026</h2>');
    expect(lines(main)).toEqual(['Pensa Mensa, August-September 2026', 'Pensa Mensa, October 2025', 'Pensa Mensa, September 2025', 'Pensa Mensa, August 2025', 'Pensa Mensa, July 2025', 'Pensa Mensa, June 2025']);
    expect(asked.filter(({ years }) => years.join() === '0,0')).toEqual([{ pageSize: 24, years: [0, 0], authorization: null }]);
    expect(main).not.toContain('2031');
  });

  it('links every year from the first to this one, in plain links, for everybody', async () => {
    const { main } = await news();
    const nav = /<nav class="years"[\s\S]*?<\/nav>/.exec(main)![0];
    expect([...nav.matchAll(/href="\/news\/(\d+)"/g)].map((m) => Number(m[1]))).toEqual(Array.from({ length: 21 }, (_unused, n) => 2026 - n));
    site.reader = MEMBER;
    expect(/<nav class="years"[\s\S]*?<\/nav>/.exec((await news()).main)![0]).toBe(nav);
  });

  it('puts the current issue\'s extras with it', async () => {
    made.push(flyer('2026-11'), flyer('2026-08'));
    const { main } = await news();
    const card = /<section class="card issue"[\s\S]*?<\/section>/.exec(main)![0];
    expect(card).toContain('>Pensa Mensa, November 2026: Flyer</a>');
    expect(card).not.toContain('August 2026');
    expect(main.match(/November 2026: Flyer<\/a>/g)).toHaveLength(1);
  });

  it('says the list is unavailable when the API is: 503', async () => {
    down = true;
    const { status, html } = await news();
    expect(status).toBe(503);
    expect(html).toContain('<b>The list of issues is temporarily unavailable.</b>');
    expect(html).not.toContain('SECRET');
  });
});

describe('/news/<year>', () => {
  it('lists every issue of the year, newest first, asking for that year alone', async () => {
    const { status, main, html } = await year(2015);
    expect(status).toBe(200);
    expect(html).toContain('<title>Issues from 2015 | Northwest Florida Mensa</title>');
    expect(main).toContain('<h1>Issues from 2015</h1>');
    const months = ['December', 'November', 'October', 'September', 'August', 'July', 'June', 'May', 'April', 'March', 'February', 'January'];
    expect(lines(main)).toEqual(months.map((m) => `Pensa Mensa, ${m} 2015`));
    expect(asked).toEqual([{ pageSize: 49, years: [2015, 2015], authorization: null }]);
    expect(main).toMatch(/<a class="button[^"]*" href="\/news\/2016" rel="next">Newer: 2016<\/a>/);
    expect(main).toMatch(/<a class="button[^"]*" href="\/news\/2014" rel="prev">Older: 2014<\/a>/);
    expect(main).toContain('href="/news/2015" aria-current="page"');
  });

  it('gives the volume and number only where the issue has them', async () => {
    made = [{ period: '2015-03', months: 1, volume: 19, number: 3, loaded: 0 }, { period: '2015-04', months: 1, loaded: 1 }, { period: '2015-05', months: 1, volume: 19, loaded: 2 }];
    const rows = [...(await year(2015)).main.matchAll(/<li class="issue-line[\s\S]*?<\/li>/g)].map((m) => words(m[0]));
    expect(rows).toEqual([
      'Pensa Mensa, May 2015 Volume 19 PDF file of Pensa Mensa, May 2015',
      'Pensa Mensa, April 2015 PDF file of Pensa Mensa, April 2015',
      'Pensa Mensa, March 2015 Volume 19, Number 3 PDF file of Pensa Mensa, March 2015',
    ]);
  });

  it('puts extras under their issue, or under their month where there is none, never as an issue', async () => {
    made.push(flyer('2019-05'), flyer('2019-06', { extra: { kind: 'calendar' } }), flyer('2019-06', { extra: { kind: 'party-notice' } }));
    const { main } = await year(2019);
    expect(lines(main).slice(-7)).toEqual(['Pensa Mensa, August 2019', 'June 2019', 'Pensa Mensa, May 2019', 'Pensa Mensa, April 2019', 'Pensa Mensa, March 2019', 'Pensa Mensa, February 2019', 'Pensa Mensa, January 2019']);
    const june = /<li class="issue-line[^>]*id="issue-2019-06"[\s\S]*?<\/ul>/.exec(main)![0];
    expect(june).toContain('>Pensa Mensa, June 2019: Calendar</a>');
    expect(june).toContain('>Pensa Mensa, June 2019: Party notice</a>');
  });

  it('is "Page not found" for a year that is none, or no year at all', async () => {
    for (const other of ['2005', '2027', '1999', 'abc', '20150', '02015']) {
      const { status } = await year(other).catch((error: Error) => ({ status: /404/.test(error.message) ? 404 : 0 }));
      expect(status, other).toBe(404);
    }
    expect(asked).toEqual([]);
  });

  it('keeps an issue older than the first year, or dated after this one, within reach', async () => {
    made.push({ period: '1999-04', months: 1, loaded: 9 }, { period: '2027-02', months: 2, loaded: 10 });
    expect(lines((await year(2006)).main)).toEqual(['Pensa Mensa, April 1999']);
    expect(lines((await year(2026)).main)[0]).toBe('Pensa Mensa, February-March 2027');
  });

  it('says the list is unavailable when the API is: 503', async () => {
    down = true;
    expect((await year(2015)).status).toBe(503);
  });

  it('with no API, shows the sample issues of the year, and says that they are samples', async () => {
    site.noApi = true;
    const { status, main } = await year(2025);
    expect(status).toBe(200);
    expect(main).toContain('Sample entries.');
    expect(lines(main)).toEqual(['December 2025 and January 2026']);
  });
});

describe('an issue whose title was changed after it was loaded', () => {
  const TITLES = ['Pensa Mensa, March 2015 ', 'Pensa Mensa, March 2015 (corrected)', 'Pensa Mensa, Marsh 2015', 'Pensa Mensa, March 2016', 'Pensa Mensa', 'The spring issue'];
  it.each(TITLES)('is on the page of its own year, in its place, under the title it has: "%s"', async (retitled) => {
    made = made.map((i) => (i.period === '2015-03' ? { ...i, retitled } : i));
    const list = lines((await year(2015)).main);
    expect(list).toHaveLength(12);
    expect(list[9]).toBe(retitled);
    // On no other page: 2016 has a March issue of its own.
    const file = id('f0000000', made.findIndex((i) => i.period === '2015-03'));
    expect((await year(2015)).main).toContain(file);
    expect((await year(2016)).main).not.toContain(file);
  });

  it('has a line whatever the title is: the list has as many as the API gave documents', async () => {
    // Made from a fixed seed, so a failure can be run again: the loader's own words, other years and months, marks and blanks.
    let seed = 20261223;
    const pick = <T,>(from: readonly T[]): T => from[(seed = (seed * 48271) % 2147483647) % from.length]!;
    const PARTS = ['Pensa Mensa', ', ', 'March', 'May-June', 'December 2014-January', ' 2015', ' 2016', ' 1999', ' 99999', ': ', 'Flyer', ' 2', 'Calendar', ' ', '<b>', '&', '"', '\u00a0', '\u202e', 'é', '-', '(corrected)', '__proto__'];
    const count = async () => new Set([...(await year(2015)).main.matchAll(/<a href="\/read\/([^"]*)">[^<]*[^<\s][^<]*</g)].map((m) => m[1])).size;
    made.push(flyer('2015-03'), flyer('2015-07'));
    for (let round = 0; round < 150; round++) {
      const titles: string[] = [];
      made = made.map((i) => {
        if (!i.period.startsWith('2015')) return i;
        const retitled = Array.from({ length: pick([0, 1, 2, 3, 5, 8]) }, () => pick(PARTS)).join('');
        titles.push(retitled);
        return { ...i, retitled };
      });
      expect(await count(), JSON.stringify(titles)).toBe(14);
    }
  });

  it('is still the current one on News and Home, and an extra is still an extra', async () => {
    made = made.map((i) => (i.period === '2026-10' ? { ...i, retitled: 'Pensa Mensa, autumn 2026' } : i));
    made.push(flyer('2026-10', { retitled: 'Pensa Mensa, a flyer' }), flyer('2015-03', { retitled: 'Pensa Mensa, March 2015: Flier' }));
    for (const { main } of [await news(), await get(Home, '/')]) expect(main).toContain('<h2 id="issue-title">Pensa Mensa, autumn 2026</h2>');
    const { main } = await year(2015);
    expect(lines(main)).toHaveLength(12);
    expect(main).toMatch(/<ul class="extras"[\s\S]*?Pensa Mensa, March 2015: Flier/);
  });

  it('with an API that does not say the month yet, the loader\'s titles are read as before', async () => {
    older = true;
    expect(lines((await year(2015)).main)).toHaveLength(12);
    expect((await news()).main).toContain('<h2 id="issue-title">Pensa Mensa, October-November 2026</h2>');
  });
});

describe('a changed title that names two other months', () => {
  it('says nothing of how many months the issue covers: the gap after it stays', async () => {
    site.reader = MEMBER;
    made = [{ period: '2008-12', months: 1, loaded: 1, retitled: 'Pensa Mensa, March-April 2015' }];
    expect(lines((await year(2009)).main)).toEqual(['February 2009', 'January 2009']);
  });
});

describe('the address a search result has for an issue or an extra', () => {
  it('is a line that is there, and is its own: also for extras of the second month of a double issue', async () => {
    made = [{ period: '2021-06', months: 2, loaded: 1 }, flyer('2021-06'), flyer('2021-07'), flyer('2021-07', { extra: { kind: 'flyer', n: 2 } }), { period: '2022-12', months: 2, loaded: 2 }, flyer('2023-01'), flyer('2019-05', { extra: { kind: 'special-edition' } })];
    for (const issue of made) {
      const { title } = issueContract(issue);
      const [path, anchor] = issuePlace(title, '2026-12-23')!.split('#') as [string, string];
      const { main } = await year(path.slice('/news/'.length));
      expect(main.split(`id="${anchor}"`), title).toHaveLength(2);
      expect(/<a href="\/read\/[^>]*>([^<]*)</.exec(main.split(`id="${anchor}"`)[1]!)?.[1], title).toBe(title);
    }
  });
});

describe('issues still to be added', () => {
  const expected = (y: number): Made[] => EXPECTED[y]!.split(' ').map((month, n) => ({ period: `${y}-${month}`, months: 1, loaded: n }));
  const said = (main: string) => main.split(STILL_ADDING).length - 1;

  it('are told of on the page of their year, above its list, to everybody, until the last one is there', async () => {
    const [last, ...rest] = expected(2009) as [Made, ...Made[]];
    for (const reader of [undefined, MEMBER]) {
      site.reader = reader;
      made = [...rest];
      const { main } = await year(2009);
      expect(said(main)).toBe(1);
      expect(main.indexOf(STILL_ADDING)).toBeLessThan(main.indexOf('class="issues"'));
      // Nobody is asked for a copy of an issue that is only not there yet.
      expect(words(main)).not.toContain('This list may not have every issue');
      made.push(last);
      expect(said((await year(2009)).main)).toBe(0);
    }
  });

  it('never look like missing ones, to a member either', async () => {
    site.reader = MEMBER;
    made = expected(2009).slice(3);
    const { main } = await year(2009);
    expect([...main.matchAll(/<li class="issue-line missing"[\s\S]*?<\/li>/g)].map((m) => words(m[0]).split(' No copy')[0])).toEqual(['February 2009', 'January 2009']);
    expect(said(main)).toBe(1);
  });

  it('are told of on the page of a year that has none yet, which stays in the list of years', async () => {
    made = made.filter((i) => !i.period.startsWith('2012'));
    const { status, main } = await year(2012);
    expect(status).toBe(200);
    expect(words(main)).toContain(`${STILL_ADDING} There is no issue from 2012 to read here.`);
    expect((await news()).main).toContain('href="/news/2012"');
  });

  it('are not told of where the list cannot be had, or is of samples', async () => {
    down = true;
    expect(said((await year(2012)).main)).toBe(0);
    down = false;
    Object.assign(site, { noApi: true });
    for (const { main } of [await year(2025), await news()]) expect(said(main)).toBe(0);
  });

  it('are told of on News, to everybody, in place of the sentence that asks for copies', async () => {
    for (const reader of [undefined, MEMBER]) {
      site.reader = reader;
      const { main } = await news();
      expect(said(main)).toBe(1);
      expect(main).not.toContain('please tell');
    }
  });
});

describe('missing issues', () => {
  it('a January is not named missing where the issue of the December before is of January too', async () => {
    const [y, period] = [2009, '2008-12'];
    site.reader = MEMBER;
    made.push({ period, months: 1, loaded: 5 });
    const gaps = async () => [...(await year(y)).main.matchAll(/<li class="issue-line missing"[\s\S]*?<\/li>/g)].map((m) => words(m[0]).slice(0, 12));
    expect(await gaps()).toContain(`January ${y}`);
    made = made.map((i) => (i.period === period ? { ...i, months: 2 } : i));
    expect(await gaps()).not.toContain(`January ${y}`);
    // That issue is on the page of its own year alone.
    const double = `Pensa Mensa, December ${y - 1}-January ${y}`;
    expect(lines((await year(y)).main)).not.toContain(double);
    expect(lines((await year(y - 1)).main)).toContain(double);
  });


  it('are named to a member, each in its place, and leave by themselves once an issue is there', async () => {
    site.reader = MEMBER;
    const rows = async (y: number) => {
      const { main } = await year(y);
      return [...main.matchAll(/<li class="issue-line missing"[\s\S]*?<\/li>/g)].map((m) => words(m[0]).replace('Editor .', 'Editor.'));
    };
    expect(await rows(2009)).toEqual([`February 2009 ${NO_COPY}`, `January 2009 ${NO_COPY}`]);
    const { main } = await year(2009);
    expect(main).not.toContain('class="not-all"');
    // The Editor is a link in each, as below the public's list.
    expect(main.match(/please tell <a href="\/officers">the Editor<\/a>\./g)).toHaveLength(2);
    made.push({ period: '2009-02', months: 1, loaded: 5 });
    expect(await rows(2009)).toEqual([`January 2009 ${NO_COPY}`]);
  });

  it('are not named to the public: every page says the same of what is not there', async () => {
    made = Object.entries(EXPECTED).flatMap(([y, months]) => months.split(' ').map((month, n): Made => ({ period: `${y}-${month}`, months: 1, loaded: n })));
    for (const y of [2006, 2009, 2015, 2026]) {
      const { main } = await year(y);
      expect(words(main).replace('Editor .', 'Editor.'), String(y)).toContain(NOT_ALL);
      expect(main).not.toContain('No copy known');
    }
    // News asks at most every ten minutes, and nobody waits for the answer.
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await news();
    await vi.waitFor(async () => expect(words((await news()).main).replace('Editor .', 'Editor.')).toContain(NOT_ALL));
    site.reader = MEMBER;
    const { main } = await news();
    for (const sentence of ['This list may not have every issue', STILL_ADDING]) expect(main).not.toContain(sentence);
  });
});

describe('an issue for members only', () => {
  const secret: Made = { period: '2015-03', months: 1, volume: 19, number: 3, forMembers: true, loaded: 5 };

  it('is in a member\'s list, marked as members\' content is, with the members copy', async () => {
    site.reader = MEMBER;
    made = made.filter((i) => i.period !== '2015-03');
    made.push(secret, flyer('2015-03', { forMembers: true }));
    const { main } = await year(2015);
    const row = /<li class="issue-line[^>]*id="issue-2015-03"[\s\S]*?<\/ul>/.exec(main)![0];
    expect(words(row)).toBe("Pensa Mensa, March 2015 Volume 19, Number 3 Members only, please don't forward PDF file of Pensa Mensa, March 2015 Pensa Mensa, March 2015: Flyer Members only, please don't forward PDF file of Pensa Mensa, March 2015: Flyer");
    expect(row).toMatch(/href="\/read\/f1000000/);
    expect(row).not.toContain('f0000000');
  });

  it.each([
    ['a month among others', '2015-03', 2015],
    ['a month in the list of missing issues', '2009-01', 2009],
    ['the only issue of its year', '2007-03', 2007],
    ['the newest issue of all', '2026-12', 2026],
  ])('leaves every page the public sees byte for byte as with no issue there: %s', async (_label, period, y) => {
    // The status, every header, the title, the year links and every other byte.
    const pages = async () => [await news(), await year(y), await year(y - 1 < 2006 ? 2006 : y - 1), await get(Home, '/')];
    made = made.filter((i) => i.period !== period);
    const without = await pages();
    made.push({ ...secret, period }, flyer(period, { forMembers: true }));
    expect(await pages()).toEqual(without);
    // And the control: a public one does change them.
    made.push({ period, months: 1, loaded: 6 });
    expect(await pages()).not.toEqual(without);
  });

  it('leaves all but the list alike when an issue in it is a public one: the title, the links and the sentences are the same', async () => {
    const around = async () => {
      const { status, headers, html } = await year(2007);
      // A longer list is a longer page; nothing else may differ.
      return { status, headers: headers.filter(([name]) => name !== 'content-length'), html: html.replace(/<div class="yr">[\s\S]*?<\/ul><\/div>|<p>There is no issue from 2007 to read here\.<\/p>|<p class="copy-notice">[\s\S]*?<\/p>/g, '') };
    };
    const empty = await around();
    made.push({ period: '2007-03', months: 1, loaded: 6 });
    expect(lines((await year(2007)).main)).toEqual(['Pensa Mensa, March 2007']);
    expect(await around()).toEqual(empty);
  });

  it('says in one sentence to a reader who is signed out that members who sign in may find more, by the public issues alone; and nothing to a member', async () => {
    const said = async (y: number) => [...(await year(y)).main.matchAll(/<p class="copy-notice">[\s\S]*?<\/p>/g)].map((m) => m[0]);
    const WITH_COPIES = 'Public copies: some personal details are hidden for privacy. Members who sign in see the full issues, and may find more here.';
    const WITHOUT = 'Members who sign in may find more here.';
    for (const [y, sentence] of [[2015, WITH_COPIES], [2010, WITH_COPIES], [2026, WITH_COPIES], [2007, WITHOUT]] as const) {
      const lines = await said(y);
      expect(lines.map(words), String(y)).toEqual([sentence]);
      expect(lines[0]!.match(/<a /g), String(y)).toHaveLength(1);
      expect(lines[0]).toContain('<a href="/sign-in?return=%2Fnews%2F2015">sign in</a>');
    }
    // An issue for members only changes neither sentence.
    made.push({ ...secret, period: '2007-03' }, { ...secret, period: '2015-04' });
    expect((await said(2007)).map(words)).toEqual([WITHOUT]);
    expect((await said(2015)).map(words)).toEqual([WITH_COPIES]);
    // News says it too, once.
    expect(words((await news()).main).split(WITH_COPIES)).toHaveLength(2);
    // Where no sign-in is offered, an empty year has nothing to say; a member needs no telling.
    site.signIn = undefined;
    expect(await said(2007)).toEqual([]);
    Object.assign(site, { reader: MEMBER, signIn: '/sign-in' });
    expect(await said(2015)).toEqual([]);
  });

  it('has the search right under the links of the years, on News and on every year, also when the list cannot be had', async () => {
    const SEARCH = /<\/nav>\s*<p><a href="\/search">Search the newsletter archive<\/a><\/p>/;
    for (const read of [news, () => year(2015), () => year(2007)]) {
      const { main } = await read();
      expect(main).toMatch(SEARCH);
      expect(main.match(/href="\/search"/g)).toHaveLength(1);
    }
    down = true;
    expect((await news()).main.match(/href="\/search"/g)).toHaveLength(1);
  });

  it('says nothing false of an empty year: there is none to read here', async () => {
    made.push({ ...secret, period: '2007-03' });
    const { status, main } = await year(2007);
    expect(status).toBe(200);
    expect(words(main)).toContain('There is no issue from 2007 to read here.');
    expect(lines(main)).toEqual([]);
  });

  it('can be a member\'s current issue', async () => {
    made.push({ ...secret, period: '2026-12' });
    site.reader = MEMBER;
    expect((await news()).main).toContain('<h2 id="issue-title">Pensa Mensa, December 2026</h2>');
    site.reader = undefined;
    expect((await news()).main).toContain('<h2 id="issue-title">Pensa Mensa, October-November 2026</h2>');
  });
});

describe('a reader who waits for an answer', () => {
  it('is told what the public is, and named no gap', async () => {
    site.reader = { bearer: 'waiting.token', enrolee: true };
    const { main } = await year(2010);
    expect(main).not.toContain('No copy known');
    expect(main).toContain('class="not-all"');
  });
});

describe('Home', () => {
  it('names a member the newest issue the member may read, also one for members only', async () => {
    made.push({ period: '2026-12', months: 1, forMembers: true, loaded: 5 });
    site.reader = MEMBER;
    expect((await get(Home, '/')).main).toContain('Pensa Mensa, December 2026');
    site.reader = undefined;
    expect((await get(Home, '/')).main).toContain('Pensa Mensa, October-November 2026');
  });


  it('names the current issue by its date, with two hundred older ones loaded after it, a newer extra and one dated later', async () => {
    made.push(flyer('2026-12'), { period: '2031-02', months: 1, loaded: 1000 });
    const { status, main } = await get(Home, '/');
    expect(status).toBe(200);
    const card = /<section class="card issue"[\s\S]*?<\/section>/.exec(main)![0];
    expect(card).toContain('<h2 id="issue-title">Pensa Mensa, October-November 2026</h2>');
    expect(card).toMatch(/<a class="button" href="\/read\/f0000000[^"]*">/);
    expect(card).toContain('href="/news"');
  });

  it('names none where there is none, or where the API cannot say, and is then a 503', async () => {
    made = [];
    expect((await get(Home, '/')).main).toContain('<h2 id="issue-title">Pensa Mensa</h2>');
    down = true;
    const { status, main } = await get(Home, '/');
    expect(status).toBe(503);
    expect(main).toContain('<h2 id="issue-title">Pensa Mensa</h2>');
  });
});
