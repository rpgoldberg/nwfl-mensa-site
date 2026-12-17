// MINUTES-LIVE: /minutes rendered by Astro's container from an API on loopback that answers as each test
// says: what officers published, nothing yet, more than it should, or no answer. All names and text are made up.
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureData } from '../../src/data/fixtures';
import { formatDate } from '../../src/data/format';
import { ContentKind, ContentService, FileAudience, FileRole, ItemState, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import Minutes from '../../src/pages/minutes.astro';

// No API configured, and the public-only build, while set; the real ones otherwise.
const site = vi.hoisted(() => ({ noApi: false, publicOnly: false }));
vi.mock('../../src/data', async (actual) => {
  const real = await actual<typeof import('../../src/data')>();
  return { ...real, liveData: () => (site.noApi ? undefined : real.liveData()) };
});
vi.mock('astro:env/server', async (actual) => ({
  ...(await actual<object>()),
  get PUBLIC_ONLY() {
    return site.publicOnly;
  },
}));

const id = (n: number) => `c0000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const paragraph = (text: string) => ({ kind: { case: 'paragraph' as const, value: { inlines: [{ kind: { case: 'text' as const, value: { text } } }] } } });
const heading = (text: string) => ({ kind: { case: 'heading' as const, value: { level: 1, inlines: [{ kind: { case: 'text' as const, value: { text } } }] } } });
const pdf = (n: number, audience: FileAudience, filename: string) => ({ id: id(n), filename, mimeType: 'application/pdf', audience, role: FileRole.PRIMARY });

/** One item as the API would send it, every text of it naming `word`, so a leak of any part is found. */
const item = (n: number, word: string, { kind = ContentKind.MINUTES, state = ItemState.PUBLISHED, visibility = ItemVisibility.PUBLIC, on = '2026-11-15T18:00:00Z' } = {}) => ({
  id: id(n),
  slug: `slug-${word}`,
  kind,
  state,
  live: {
    title: `Title ${word}`,
    summary: `Summary ${word}`,
    visibility,
    publishedAt: timestampFromDate(new Date(on)),
    body: { blocks: [heading(`Heading ${word}`), paragraph(`Body ${word}`)] },
    files: [pdf(n + 50, FileAudience.PUBLIC, `File ${word}.pdf`)],
  },
});

type Item = ReturnType<typeof item>;
let answer: () => Item[] | Promise<Item[]>;
const asked: { kind: ContentKind; pageSize: number; authorization: string | null }[] = [];
let close: () => Promise<void> = async () => {};
let container: AstroContainer;

beforeAll(async () => {
  const routes = (router: ConnectRouter) =>
    void router.service(ContentService, {
      listPublishedItems: async (req, ctx) => {
        asked.push({ kind: req.kind, pageSize: req.pageSize, authorization: ctx.requestHeader.get('authorization') });
        return { items: await answer() };
      },
    });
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
  // Read once per process (src/data/index.ts): set before the first render.
  process.env['API_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env['API_TIMEOUT_MS'] = '1000';
  container = await AstroContainer.create();
});

afterAll(async () => {
  delete process.env['API_URL'];
  delete process.env['API_TIMEOUT_MS'];
  await close();
});

beforeEach(() => {
  Object.assign(site, { noApi: false, publicOnly: false });
  asked.length = 0;
  answer = () => [];
});

const get = async () => {
  const res = await container.renderToResponse(Minutes, { request: new Request('http://localhost/minutes'), locals: {} });
  return { status: res.status, cache: res.headers.get('cache-control'), html: await res.text() };
};

/** Everything the made-up fixtures would put on the page, and the word that marks them. */
async function expectNoFixtures(html: string) {
  expect(html).not.toMatch(/sample/i);
  for (const meeting of await fixtureData.meetings()) {
    for (const text of [meeting.date, formatDate(meeting.date), meeting.summary, ...meeting.reports.map((r) => r.title)]) expect(html).not.toContain(text);
  }
  expect(html).not.toContain('class="meeting');
}

describe('/minutes with the API set', () => {
  it('shows each published piece in the order given: title, summary, body, files and the day it was published', async () => {
    answer = () => [item(1, 'newer'), item(2, 'older', { on: '2026-09-13T03:00:00Z' })];
    const { status, html } = await get();
    expect(status).toBe(200);
    expect(asked).toEqual([{ kind: ContentKind.MINUTES, pageSize: 50, authorization: null }]);
    expect([...html.matchAll(/<h2[^>]*>(.*?)<\/h2>/g)].map((m) => m[1]).filter((t) => t!.startsWith('Title'))).toEqual(['Title newer', 'Title older']);
    const [newer, older] = [...html.matchAll(/<section class="minutes item"[\s\S]*?<\/section>/g)].map((m) => m[0]);
    expect(newer).toContain('data-source="submitted" aria-labelledby="minutes-slug-newer"');
    expect(newer).toContain('<h2 id="minutes-slug-newer">Title newer</h2>');
    expect(newer).toContain('<p>Summary newer</p>');
    expect(newer).toContain('<div class="prose"><h3>Heading newer</h3><p>Body newer</p></div>');
    expect(newer).toContain(`<a href="/documents/${id(51)}.pdf">File newer.pdf (PDF)</a>`);
    expect(newer).toContain('Published on Sunday, 15 November 2026.');
    expect(older).toContain('Published on Saturday, 12 September 2026.');
    expect(html.match(/<h1/g)).toHaveLength(1);
    await expectNoFixtures(html);
  });

  it('leaves out a summary and a date the API did not give', async () => {
    const bare = item(1, 'bare');
    answer = () => [{ ...bare, live: { title: 'Title bare', visibility: ItemVisibility.PUBLIC } } as unknown as Item];
    const { html } = await get();
    const section = /<section class="minutes item"[\s\S]*?<\/section>/.exec(html)![0];
    expect(section).not.toMatch(/<p[ >]/);
  });

  it('says so in one plain line when nothing has been published', async () => {
    const { status, html } = await get();
    expect(status).toBe(200);
    expect(html).toContain('<p>No minutes have been published yet.</p>');
    expect(html).not.toContain('class="minutes item"');
    await expectNoFixtures(html);
  });

  it('shows nothing of an item that is not public, not published or not minutes, even when the API sends it', async () => {
    const hidden = [
      item(3, 'membersonly', { visibility: ItemVisibility.MEMBERS }),
      item(4, 'officersonly', { visibility: ItemVisibility.OFFICERS }),
      item(5, 'unmarked', { visibility: ItemVisibility.UNSPECIFIED }),
      item(6, 'draft', { state: ItemState.DRAFT }),
      item(7, 'ready', { state: ItemState.READY }),
      item(8, 'withdrawn', { state: ItemState.WITHDRAWN }),
      item(9, 'nostate', { state: ItemState.UNSPECIFIED }),
      item(10, 'treasurer', { kind: ContentKind.TREASURER_SUMMARY }),
      item(11, 'nokind', { kind: ContentKind.UNSPECIFIED }),
    ];
    const words = ['membersonly', 'officersonly', 'unmarked', 'draft', 'ready', 'withdrawn', 'nostate', 'treasurer', 'nokind'];
    const expectHidden = (html: string) => {
      for (const word of words) for (const part of ['Title', 'Summary', 'Heading', 'Body', 'File']) expect(html).not.toContain(`${part} ${word}`);
      for (const { id: own, slug, live } of hidden) for (const key of [own, slug, live.files[0]!.id]) expect(html).not.toContain(key);
    };
    answer = () => [hidden[0]!, item(1, 'shown'), ...hidden.slice(1)];
    const mixed = (await get()).html;
    expect(mixed).toContain('Title shown');
    expect(mixed.match(/class="minutes item"/g)).toHaveLength(1);
    expectHidden(mixed);
    answer = () => hidden;
    const none = (await get()).html;
    expect(none).toContain('<p>No minutes have been published yet.</p>');
    expectHidden(none);
  });

  it.each([
    ['is down', () => Promise.reject(new ConnectError('SECRET detail', Code.Unavailable))],
    ['fails', () => Promise.reject(new ConnectError('SECRET detail', Code.Internal))],
    ['is too slow', () => new Promise<Item[]>((resolve) => setTimeout(() => resolve([item(1, 'late')]), 1500))],
  ])('says the minutes are unavailable when the API %s: 503, never stored, never the fixtures', async (_name, reply) => {
    answer = reply;
    const { status, cache, html } = await get();
    expect(status).toBe(503);
    expect(cache).toBe('no-store');
    expect(html).toContain('<b>The minutes list is temporarily unavailable.</b>');
    expect(html).not.toMatch(/SECRET|No minutes have been published yet|Title late/);
    await expectNoFixtures(html);
  });
});

describe('/minutes with no API', () => {
  it('shows the made-up meetings under the sample note, each at its date and its month', async () => {
    site.noApi = true;
    const { status, html } = await get();
    expect(status).toBe(200);
    expect(html).toContain('<b>Sample entries.</b>');
    expect([...html.matchAll(/<article class="meeting card" id="([^"]+)"/g)].map((m) => m[1])).toEqual(['2026-09-19', '2026-06-20', '2026-03-21']);
    expect(html).toContain('<span class="month-anchor" id="2026-09"></span>');
    expect(html).toContain('President, Vice President, Secretary, Newsletter Editor, and 3 other members');
    expect(html).not.toContain('No minutes have been published yet');
    expect(asked).toEqual([]);
  });

  it('shows the public-only note in the public-only build', async () => {
    Object.assign(site, { noApi: true, publicOnly: true });
    const { html } = await get();
    expect(html).toContain('The minutes list');
    expect(html).not.toMatch(/class="meeting|data-source="submitted"|No minutes have been published yet/);
  });
});
