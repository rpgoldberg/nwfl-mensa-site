// The officers' lists from an API that has a kind of piece this site was built without: the page shows the others and
// says in one line that there is one more. The pages are rendered by Astro's container; every piece is made up.
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const site = vi.hoisted(() => ({ url: '' }));
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({ now: () => 0, tokens: { get: () => undefined } }) }));
vi.mock('../../src/lib/api/editor', async (actual) => {
  const real = await actual<typeof import('../../src/lib/api/editor')>();
  return { ...real, editorReader: () => ({ reader: { bearer: 'officer.token' }, lapsed: false }), editorApi: () => real.grpcEditor({ baseUrl: site.url, timeoutMs: 2000 }, () => {}) };
});
import { ContentKind, ContentService, ItemState, ItemVisibility, VersionStatus } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import Approvals from '../../src/pages/officer-area/approvals/index.astro';
import News from '../../src/pages/officer-area/news/index.astro';
import Piece from '../../src/pages/officer-area/news/[id].astro';

const OFFICE = '0ff1ce00-0000-4000-8000-000000000001';
const LATER = 99 as ContentKind;
const session = { sid: 's', name: 'Sunny Madeup', groups: ['nwfl-officers', 'nwfl-office-treasurer'], enrolee: true, officer: true, exp: 4102444800 };
let kinds: ContentKind[] = [];
const item = (kind: ContentKind, n: number) => ({ id: `c0e20000-0000-4000-8000-00000000000${n}`, slug: `piece-${n}`, kind, officeId: OFFICE, state: ItemState.READY, working: { id: `v${n}`, number: 1, title: `Made-up piece ${n}`, status: VersionStatus.READY, visibility: ItemVisibility.PUBLIC } });

const server = http2.createServer(
  connectNodeAdapter({
    grpc: true, grpcWeb: false, connect: false,
    routes: (router) =>
      router.service(ContentService, {
        getRoster: () => ({ offices: [{ id: OFFICE, slug: 'treasurer', title: 'Treasurer', active: true }] }),
        listWorkingItems: (req) => ({ items: kinds.map(item), total: kinds.length, list: req.list }),
        getWorkingItem: () => ({ item: item(kinds[0]!, 0) }),
      }),
  }),
);
let container: AstroContainer;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  site.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  container = await AstroContainer.create();
});
afterAll(() => void server.close());

const open = async (page: Parameters<AstroContainer['renderToResponse']>[0], path: string, given: ContentKind[], params = {}) => {
  kinds = given;
  const res = await container.renderToResponse(page, { request: new Request(`https://example.org${path}`), locals: { session } as never, params });
  return { status: res.status, text: (await res.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') };
};

describe.each([
  ['the news list', News, '/officer-area/news', 'Your office has no news here yet.'],
  ['the approval list', Approvals, '/officer-area/approvals', 'Nothing is waiting for approval.'],
] as const)('%s', (_name, page, path, none) => {
  it('shows what it knows, and says that there is one more', async () => {
    const { status, text } = await open(page, path, [ContentKind.ARTICLE, LATER]);
    expect(status).toBe(200);
    expect(text).toContain('Made-up piece 0');
    expect(text).not.toContain('Made-up piece 1');
    expect(text).toContain('1 piece of a kind this page cannot show yet.');
  });

  it('does not say that there is nothing when there is only such a piece', async () => {
    const { status, text } = await open(page, path, [LATER, LATER]);
    expect(status).toBe(200);
    expect(text).toContain('2 pieces of a kind this page cannot show yet.');
    expect(text).not.toContain(none);
  });

  it('says nothing of it otherwise', async () => {
    expect((await open(page, path, [ContentKind.ARTICLE])).text).not.toContain('cannot show yet');
    expect((await open(page, path, [])).text).toContain(none);
  });
});

it('one piece of such a kind, opened by its address, is the page that is not found', async () => {
  const piece = (kind: ContentKind) => open(Piece, '/officer-area/news/c0e20000-0000-4000-8000-000000000000', [kind], { id: 'c0e20000-0000-4000-8000-000000000000' });
  expect((await piece(ContentKind.ARTICLE)).text).toContain('Made-up piece 0');
  // The container knows no other page, so it says which one it was sent to.
  await expect(piece(LATER)).rejects.toThrow('/404');
});
