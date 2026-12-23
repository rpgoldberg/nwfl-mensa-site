// The places for reading files (src/lib/api/file-places.ts), asked for by the pages themselves: /read/<id> and
// /documents/<id>.pdf, the session read from the cookie as on the site. While signed-out readers hold every place
// of theirs, anyone signed in is answered at once; and no cookie or header makes a signed-out reader signed in.
import { randomBytes } from 'node:crypto';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { Code, ConnectError } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import type { APIRoute } from 'astro';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SESSION_COOKIE, newSession, sessionSetCookie } from '../../server/session.mjs';
import { sharedTokenStore } from '../../server/token-store.mjs';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';

const FILE = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';
const HELD = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b8';
const PLACES = 4;
const KEY = randomBytes(32);
const REFUSED = 'refused.token';

const api = { calls: 0, noToken: 0, mostNoToken: 0, full: false, letGo: () => {} };
const held = new Promise<void>((resolve) => (api.letGo = resolve));
let server: http2.Http2Server;
const sessions = new Set<http2.ServerHttp2Session>();
let read: (request: Request) => Promise<Response>;
let documents: (request: Request) => Promise<Response>;

beforeAll(async () => {
  server = http2.createServer(
    connectNodeAdapter({
      routes: (router) =>
        router.service(ContentService, {
          async *readFile(req, ctx) {
            const token = ctx.requestHeader.get('authorization');
            api.calls++;
            if (token === `Bearer ${REFUSED}`) throw new ConnectError('no', Code.Unauthenticated);
            if (token === null && api.full && req.fileId !== HELD) throw new ConnectError('full', Code.ResourceExhausted);
            if (token === null) api.mostNoToken = Math.max(api.mostNoToken, ++api.noToken);
            try {
              if (req.fileId === HELD) await held;
              yield { part: { case: 'head', value: { filename: 'pensa-mensa.pdf', mimeType: 'application/pdf', sizeBytes: 6n } } };
              yield { part: { case: 'chunk', value: new TextEncoder().encode('%PDF-1') } };
            } finally {
              if (token === null) api.noToken--;
            }
          },
        }),
    }),
  );
  server.on('session', (s) => sessions.add(s));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  vi.stubEnv('API_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv('SESSION_KEY', KEY.toString('base64'));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { makeSessionStep } = await import('../../src/lib/auth/middleware');
  const { runtimeDeps } = await import('../../src/lib/auth/flow');
  const { default: ReadPage } = await import('../../src/pages/read/[id].astro');
  const { GET } = await import('../../src/pages/documents/[id].pdf');
  const container = await AstroContainer.create();
  const step = makeSessionStep(runtimeDeps);
  const at = (answer: (request: Request, id: string, locals: App.Locals) => Promise<Response>) => (request: Request) => {
    const locals: App.Locals = {};
    const id = /([0-9a-f-]{36})/.exec(request.url)![1]!;
    return step({ request, locals, isPrerendered: false } as never, () => answer(request, id, locals)) as Promise<Response>;
  };
  read = at((request, id, locals) => container.renderToResponse(ReadPage, { params: { id }, locals, request }));
  documents = at(async (request, id, locals) => (await GET({ params: { id }, locals, url: new URL(request.url), request } as unknown as Parameters<APIRoute>[0])) as Response);
});

afterAll(async () => {
  api.letGo();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const s of sessions) s.destroy();
  await new Promise((resolve) => server.close(resolve));
});

const now = Math.floor(Date.now() / 1000);
/** The cookie of someone signed in with `groups`, their token good for `lasts` seconds. */
function cookieOf(groups: string[], token = 'good.token', lasts = 3000): string {
  const session = newSession({ sub: 'u', name: 'Pat Example', groups }, now);
  sharedTokenStore().put(session.sid, { access_token: token, expires_at: now + lasts }, session.exp);
  return sessionSetCookie(session, KEY, now).split(';')[0]!;
}
const page = (headers: Record<string, string> = {}, id = FILE) => new Request(`https://localhost/read/${id}`, { headers });
const pdf = (headers: Record<string, string> = {}, id = FILE) => new Request(`https://localhost/documents/${id}.pdf`, { headers });

/** The status of an answer, or 'waiting' when none has come within a second. */
const soon = (answer: Promise<Response>) => Promise.race([answer.then(async (res) => (await res.arrayBuffer(), res.status)), new Promise<'waiting'>((resolve) => setTimeout(resolve, 1000, 'waiting'))]);

describe('while signed-out readers hold every place of theirs', () => {
  const waiting: Promise<Response>[] = [];
  beforeAll(async () => {
    for (let i = 0; i < PLACES; i++) waiting.push(documents(pdf({}, HELD)));
    await vi.waitFor(() => expect(api.noToken).toBe(PLACES));
  });

  it.each([
    ['a member', ['nwfl-members'], undefined, undefined],
    ['an officer', ['nwfl-members', 'nwfl-officers', 'nwfl-office-president'], undefined, undefined],
    ['a guest', ['nwfl-users'], undefined, undefined],
    ['an officer whose claim has no enrolee group', ['nwfl-officers'], undefined, undefined],
    ['someone signed in with no group yet', [], undefined, undefined],
    ['a member whose token has run out', ['nwfl-members'], 'good.token', -10],
    ['a member whose token the API refuses', ['nwfl-members'], REFUSED, undefined],
  ])('answers %s at once, on /read and for the file', async (_who, groups, token, lasts) => {
    const cookie = cookieOf(groups, token, lasts);
    expect(await soon(read(page({ cookie })))).toBe(200);
    expect(await soon(documents(pdf({ cookie })))).toBe(200);
  });

  it('shows a member their page when the API itself has no room for the look at the public copy, and never calls the copy public then', async () => {
    api.full = true;
    try {
      const res = await read(page({ cookie: cookieOf(['nwfl-members']) }));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Members copy');
      expect(html).not.toContain('Public copy');
    } finally {
      api.full = false;
    }
  });

  it('keeps a signed-out reader in line, whatever cookie or header they send', async () => {
    const gone = cookieOf(['nwfl-members']);
    const { readSession } = await import('../../server/session.mjs');
    sharedTokenStore().take(readSession(gone, KEY, now, sharedTokenStore())!.sid, now);
    const otherKey = sessionSetCookie(newSession({ sub: 'u', name: 'Pat Example', groups: ['nwfl-members'] }, now), randomBytes(32), now).split(';')[0]!;
    const calls = api.calls;
    const line = [
      {},
      { cookie: `${SESSION_COOKIE}=v1.made-up` },
      { cookie: otherKey },
      { cookie: gone },
      { authorization: 'Bearer good.token' },
      { 'x-forwarded-user': 'pat', 'x-forwarded-groups': 'nwfl-members', 'l5d-client-id': 'web' },
    ].flatMap((headers) => [read(page(headers)), documents(pdf(headers))]);
    waiting.push(...line);
    expect(await Promise.all(line.map(soon))).toEqual(line.map(() => 'waiting'));
    expect(api.calls).toBe(calls);
  });

  it('never has more than five calls with no token at the API, and answers the line once places come free', async () => {
    expect(api.mostNoToken).toBeLessThanOrEqual(PLACES + 1);
    api.letGo();
    expect((await Promise.all(waiting)).map((res) => res.status)).toEqual(waiting.map(() => 200));
    expect(api.mostNoToken).toBeLessThanOrEqual(PLACES + 1);
  }, 20_000);
});
