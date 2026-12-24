// A reader whose sign-in has run out, or whose token the API refuses, is shown the public's view on the
// pages that differ by reader. Each of them says so, once, in one plain line with the way back in, so the
// page never passes for a member's. Rendered by Astro's container from an API on loopback; all made up.
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContentKind, ContentService, FileAudience, ItemState, ItemVisibility, LinkTargetKind, LinkTargetStatus } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import Finances from '../../src/pages/finances.astro';
import Home from '../../src/pages/index.astro';
import Minutes from '../../src/pages/minutes.astro';
import News from '../../src/pages/news.astro';
import Out from '../../src/pages/out/[id].astro';
import Read from '../../src/pages/read/[id].astro';
import Search from '../../src/pages/search.astro';

type Who = 'nobody' | 'lapsed' | 'refused' | 'member';
const auth = vi.hoisted(() => ({ who: 'nobody' as string, offered: true }));
vi.mock('../../src/lib/auth/bearer', async (actual) => {
  const real = await actual<typeof import('../../src/lib/auth/bearer')>();
  return {
    ...real,
    readerFor: () => (auth.who === 'lapsed' ? { reader: undefined, lapsed: true } : { reader: auth.who === 'nobody' ? undefined : { bearer: `${auth.who}.token`, enrolee: true }, lapsed: false }),
    signInLink: (_auth: unknown, _publicOnly: boolean, back: string) => (auth.offered ? `/sign-in?return=${encodeURIComponent(back)}&again=1` : undefined),
  };
});

const FILE = { open: 'f0000000-0000-4000-8000-000000000001', members: 'f0000000-0000-4000-8000-000000000002' };
const LINK = { open: 'a'.repeat(26), members: 'b'.repeat(26) };
let close: () => Promise<void> = async () => {};
let container: AstroContainer;

beforeAll(async () => {
  const audience = (headers: Headers) => {
    const authorization = headers.get('authorization');
    if (authorization === 'Bearer refused.token') throw new ConnectError('token refused', Code.Unauthenticated);
    return authorization === null ? 'public' : 'member';
  };
  const routes = (router: ConnectRouter) => {
    router.service(ContentService, {
      listPublishedItems: (req, ctx) => {
        audience(ctx.requestHeader);
        const withheld = { blocks: [{ kind: { case: 'redacted' as const, value: {} } }, { kind: { case: 'redacted' as const, value: {} } }] };
        // Two pieces of each kind, each with two parts the public may not read.
        return { items: req.kind === ContentKind.DOCUMENT ? [] : ['one', 'two'].map((slug) => ({ id: FILE.open, slug, kind: req.kind, state: ItemState.PUBLISHED, live: { title: `Piece ${slug}`, visibility: ItemVisibility.PUBLIC, publishedAt: timestampFromDate(new Date('2026-11-15T18:00:00Z')), body: withheld } })) };
      },
      getFileHead: (req, ctx) => {
        const who = audience(ctx.requestHeader);
        if (req.fileId !== FILE.open && who === 'public') throw new ConnectError('none', Code.NotFound);
        return { answer: { case: 'head' as const, value: { filename: 'issue.pdf', sizeBytes: 1n, sha256: new Uint8Array(32), audience: who === 'public' ? FileAudience.PUBLIC : FileAudience.MEMBERS } } };
      },
      readFile: async function* (req, ctx) {
        if (req.fileId !== FILE.open && audience(ctx.requestHeader) === 'public') throw new ConnectError('none', Code.NotFound);
        audience(ctx.requestHeader);
        yield { part: { case: 'head' as const, value: { filename: 'issue.pdf', sizeBytes: 1n } } };
        yield { part: { case: 'chunk' as const, value: new Uint8Array(1) } };
      },
      getLinkTarget: (req, ctx) => {
        if (audience(ctx.requestHeader) === 'public' && req.linkId !== LINK.open) throw new ConnectError('none', Code.NotFound);
        return { status: LinkTargetStatus.ACTIVE, kind: LinkTargetKind.WEB, url: 'https://club.example/a', host: 'club.example', fileId: FILE.open, page: 1 };
      },
    });
    router.service(SearchService, { search: (_req, ctx) => (audience(ctx.requestHeader), { hits: [], hasMore: false }) });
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
  // Read once per process (src/data/index.ts): set before the first render.
  process.env['API_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  container = await AstroContainer.create();
});

afterAll(async () => {
  delete process.env['API_URL'];
  await close();
});

beforeEach(() => {
  auth.offered = true;
});

const PAGES = [
  ['Home', Home, '/', undefined, '/'],
  ['/news', News, '/news', undefined, '/news'],
  ['/minutes', Minutes, '/minutes', undefined, '/minutes'],
  ['/finances', Finances, '/finances', undefined, '/finances'],
  // Never the words searched for.
  ['/search', Search, '/search?q=picnic', undefined, '/search'],
  ['/read, a public copy', Read, `/read/${FILE.open}`, FILE.open, `/read/${FILE.open}`],
  ['/read, a file only members have', Read, `/read/${FILE.members}`, FILE.members, `/read/${FILE.members}`],
  ['/out, a link only members have', Out, `/out/${LINK.members}`, LINK.members, `/out/${LINK.members}`],
] as const;

const get = async (page: (typeof PAGES)[number][1], path: string, id: string | undefined, who: Who): Promise<string> => {
  auth.who = who;
  const res = await container.renderToResponse(page, { request: new Request(`http://localhost${path}`), locals: {}, ...(id === undefined ? {} : { params: { id } }) });
  return res.text();
};
const lines = (html: string) => [...html.matchAll(/<p class="notice run-out" role="note">(Your sign-in[\s\S]*?)<\/p>/g)].map((m) => m[1]!.replace(/&#39;/g, "'").replace(/&amp;/g, '&'));

describe('a sign-in that has run out', () => {
  for (const [name, page, path, id, back] of PAGES) {
    it(`${name}: says it once, with the way back to the same page, when the token has run out and when the API refuses it`, async () => {
      for (const who of ['lapsed', 'refused'] as const) {
        const html = await get(page, path, id, who);
        expect(lines(html), who).toEqual([`Your sign-in has run out. <a href="/sign-in?return=${encodeURIComponent(back)}&again=1">Sign in again</a> to see members' pages.`]);
        expect(html, who).not.toContain('Your account does not have member access yet');
        expect(html, who).not.toContain('has expired');
        expect(html, who).not.toContain('not available for this sign-in');
      }
    });

    it(`${name}: says nothing of it to anybody else`, async () => {
      for (const who of ['nobody', 'member'] as const) expect(lines(await get(page, path, id, who)), who).toEqual([]);
    });
  }

  it('says it in plain words where sign-in is not offered', async () => {
    auth.offered = false;
    expect(lines(await get(Minutes, '/minutes', undefined, 'refused'))).toEqual(["Your sign-in has run out. Sign in again to see members' pages."]);
  });

  it('is not on a page that is the same for everybody: a link the public may follow', async () => {
    for (const who of ['lapsed', 'refused'] as const) expect(lines(await get(Out, `/out/${LINK.open}`, LINK.open, who)), who).toEqual([]);
  });
});
