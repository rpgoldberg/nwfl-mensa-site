// The address of a picture: every answer from the api's own, one 404 for whatever is not to be had, and a
// copy taken whole before it goes on. Made-up bytes; the api is a stand-in with the real one's limits.
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setShare } from '../../server/answer.mjs';
import { createSiteServer, withSitePolicy } from '../../server/siteServer.mjs';
import { SESSION_COOKIE } from '../../server/policy.mjs';
import { ApiTokenRefused, ApiUnavailable, type PictureOptions, type PictureRead, type Reader } from './api/client';
import { PICTURE_LIMITS, PictureRoom, type RoomLimits } from './picture-room';
import { type PictureDeps, servePicture } from './pictures';

const ID = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const MEMBER: Reader = { bearer: 'member', enrolee: true };
const BYTES = randomBytes(200_000);
const ETAG = createHash('sha256').update(BYTES).digest('hex');
const info = { type: 'image/webp', size: BYTES.length, sha256: ETAG, membersOnly: false };

type Api = (id: string, size: string, as: Reader | undefined, options: PictureOptions) => Promise<PictureRead>;
const whole: Api = (_id, _size, _as, { known, room }) => Promise.resolve(known === ETAG ? { kind: 'unchanged', info } : room(info.size) ? { kind: 'picture', info, bytes: BYTES } : { kind: 'no_room', info });
const deps = (picture: Api, over: Partial<PictureDeps> = {}): PictureDeps & { asked: ReturnType<typeof vi.fn> } => {
  const asked = vi.fn(picture);
  return { live: { picture: asked }, room: new PictureRoom(PICTURE_LIMITS), answer: undefined, waitMs: 300, asked, ...over };
};
interface Asked { id?: string | undefined; size?: string | undefined; reader?: Reader; person?: string; etag?: string; method?: string; signal?: AbortSignal }
const get = (d: PictureDeps, { reader, person, etag, method = 'GET', signal, ...where }: Asked = {}) =>
  servePicture(d, { id: ID, size: '1024', ...where, reader, person }, new Request('https://localhost/pictures/x', { method, ...(signal ? { signal } : {}), ...(etag ? { headers: { 'If-None-Match': etag } } : {}) }));
const all = async (response: Response) => ({ status: response.status, headers: [...response.headers], text: await response.text() });

class Answer extends EventEmitter {
  destroyed = false;
  closed = false;
  req = {};
  getHeader = () => undefined;
  destroy = vi.fn(() => {
    this.destroyed = true;
    this.emit('close');
  });
}

describe('a picture', () => {
  it('goes out whole, with its type, length and mark, for no search engine', async () => {
    const response = await get(deps(whole));
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual({
      'accept-ranges': 'none',
      'cache-control': 'private, max-age=60, stale-while-revalidate=60',
      'content-length': String(BYTES.length),
      'content-type': 'image/webp',
      etag: `"${ETAG}"`,
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex',
    });
    expect(Buffer.from(await response.arrayBuffer()).equals(BYTES)).toBe(true);
  });

  it("for members only is kept by nobody", async () => {
    const response = await get(deps((_i, _s, _a, { room }) => Promise.resolve(room(info.size) ? { kind: 'picture', info: { ...info, membersOnly: true }, bytes: BYTES } : { kind: 'no_room', info })), { reader: MEMBER, person: 'sub' });
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.has('etag')).toBe(false);
  });

  it.each([['512', '512'], ['1024', '1024'], ['1600', '1600'], ['1024-jpeg', '1024-jpeg']])('is asked for by its size: %s', async (size, wanted) => {
    const d = deps(whole);
    await get(d, { size });
    expect(d.asked.mock.calls[0]!.slice(0, 2)).toEqual([ID, wanted]);
  });

  it('answers HEAD with the same headers, and takes no bytes for it', async () => {
    const d = deps(whole);
    const [head, full] = [await get(d, { method: 'HEAD' }), await get(deps(whole))];
    expect([head.status, [...head.headers]]).toEqual([200, [...full.headers]]);
    expect(await head.text()).toBe('');
    expect(d.room.held).toEqual({ reads: 0, bytes: 0 });
  });
});

describe('what is not to be had', () => {
  it('is one and the same 404: not found, no id, an unknown size, no api', async () => {
    const missing = deps(() => Promise.resolve({ kind: 'not_found' }));
    const one = await all(await get(missing));
    expect(one.status).toBe(404);
    expect(one.text).toContain('There is no picture at this address.');
    expect(await all(await get(missing, { reader: MEMBER, person: 'sub' }))).toEqual(one);
    expect(await all(await get(missing, { etag: `"${ETAG}"` }))).toEqual(one);
    missing.asked.mockClear();
    for (const asked of [{ id: 'x' }, { id: undefined }, { id: ID.toUpperCase() }, { size: '2048' }, { size: undefined }, { size: '1024.webp' }]) expect(await all(await get(missing, asked)), JSON.stringify(asked)).toEqual(one);
    expect(missing.asked).not.toHaveBeenCalled();
    expect(await all(await get({ ...missing, live: undefined }))).toEqual(one);
  });

  it('is not said when the api does not answer: that is "try again"', async () => {
    const response = await get(deps(() => Promise.reject(new ApiUnavailable('ReadPicture'))));
    expect([response.status, response.headers.get('cache-control')]).toEqual([503, 'no-store']);
    await expect(get(deps(() => Promise.reject(new TypeError('a bug'))))).rejects.toThrow('a bug');
  });
});

describe('a reader who has the picture already', () => {
  it('gets a 304 only when the api says that it is unchanged, and the api is asked each time', async () => {
    const d = deps(whole);
    for (const etag of [`"${ETAG}"`, `W/"${ETAG}"`, `"other", "${ETAG}"`]) {
      const response = await get(d, { etag });
      expect([response.status, response.headers.get('etag'), response.headers.get('cache-control'), await response.text()], etag).toEqual([304, `"${ETAG}"`, 'private, max-age=60, stale-while-revalidate=60', '']);
    }
    expect(d.asked).toHaveBeenCalledTimes(3);
  });

  it('gets no 304 for a picture that was taken down', async () => {
    let there = true;
    const d = deps((...args) => (there ? whole(...args) : Promise.resolve({ kind: 'not_found' })));
    expect((await get(d, { etag: `"${ETAG}"` })).status).toBe(304);
    there = false;
    expect((await get(d, { etag: `"${ETAG}"` })).status).toBe(404);
  });

  it('gets the picture when what they have is another one, or no mark of ours', async () => {
    const d = deps(whole);
    for (const etag of [`"${'0'.repeat(64)}"`, '*', '"x"', ETAG]) expect((await get(d, { etag })).status, etag).toBe(200);
    expect(d.asked.mock.calls.map(([, , , options]) => (options as PictureOptions).known)).toEqual(['0'.repeat(64), undefined, undefined, undefined]);
  });
});

describe('who is asked for', () => {
  it("is the reader, by their own token; one the api refuses is asked for again as a visitor", async () => {
    const d = deps((id, size, as, options) => (as === undefined ? whole(id, size, as, options) : Promise.reject(new ApiTokenRefused('ReadPicture'))));
    expect((await get(d, { reader: MEMBER, person: 'sub' })).status).toBe(200);
    expect(d.asked.mock.calls.map(([, , as]) => as as Reader | undefined)).toEqual([MEMBER, undefined]);
  });

  it('counts as a visitor from then on, also where the API counts their own four', async () => {
    const d = deps((id, size, as, options) => (as === undefined ? whole(id, size, as, options) : Promise.reject(new ApiTokenRefused('ReadPicture'))));
    const enter = vi.spyOn(d.room, 'enter');
    await get(d, { reader: MEMBER, person: 'sub' });
    await get(d, { reader: { bearer: 'x', enrolee: false }, person: 'other' });
    expect(enter.mock.calls.map(([who]) => who)).toEqual(['sub', undefined, undefined]);
  });

  it('is a visitor when the account is not in the group', async () => {
    const d = deps(whole);
    await get(d, { reader: { bearer: 'x', enrolee: false }, person: 'sub' });
    expect(d.asked.mock.calls[0]![2]).toBeUndefined();
  });
});

describe('when there is no room', () => {
  const small: RoomLimits = { ...PICTURE_LIMITS, bytes: 300_000, visitorBytes: 300_000 };

  it('waits, and asks the api again after it: what was taken down meanwhile does not go out', async () => {
    const room = new PictureRoom(small);
    const other = (await room.enter('other', { until: performance.now() + 1000 }))!;
    const back = other.hold(200_000)!;
    other.leave();
    let there = true;
    const d = deps((...args) => (there ? whole(...args) : Promise.resolve({ kind: 'not_found' })), { room, waitMs: 5_000 });
    const response = get(d);
    await vi.waitFor(() => expect(d.asked).toHaveBeenCalledTimes(1));
    there = false;
    back();
    expect((await response).status).toBe(404);
    expect(d.asked).toHaveBeenCalledTimes(2);
    expect(room.held).toEqual({ reads: 0, bytes: 0 });
  });

  it("waits for the visitor's own share of large answers too, and takes it once", async () => {
    let free = false;
    const may = vi.fn(() => free);
    const answer = new Answer() as unknown as NonNullable<PictureDeps['answer']>;
    setShare(answer, may);
    const d = deps(whole, { answer, waitMs: 5_000 });
    const response = get(d);
    await vi.waitFor(() => expect(may).toHaveBeenCalled());
    free = true;
    expect((await response).status).toBe(200);
    expect(new Set(may.mock.calls.map(String))).toEqual(new Set([`${BYTES.length},pictures`]));
    expect(may.mock.results.filter((r) => r.value === true)).toHaveLength(1);
    expect(d.room.held).toEqual({ reads: 0, bytes: BYTES.length });
  });

  it("asks the api no more while the visitor's own share is taken: once for the size, and once when there is room", async () => {
    const answer = Object.assign(new EventEmitter(), { destroyed: false, closed: false, req: {}, getHeader: () => undefined, destroy: () => undefined }) as never;
    let tries = 0;
    setShare(answer, () => ++tries > 4);
    const d = deps(whole, { answer, waitMs: 5000 });
    expect((await get(d)).status).toBe(200);
    expect([tries, d.asked.mock.calls.length]).toEqual([5, 2]);
  });

  it("waits for the visitor's own share for its waiting time only, then says try again", async () => {
    const answer = new Answer() as unknown as NonNullable<PictureDeps['answer']>;
    setShare(answer, () => false);
    const d = deps(whole, { answer, waitMs: 600 });
    const response = await get(d);
    expect([response.status, response.headers.get('retry-after')]).toEqual([503, '30']);
    expect(d.room.held).toEqual({ reads: 0, bytes: 0 });
  });

  it('waits a moment when the api has no place, and asks again', async () => {
    let busy = 2;
    const d = deps((...args) => (busy-- > 0 ? Promise.resolve({ kind: 'busy' }) : whole(...args)), { waitMs: 5_000 });
    expect((await get(d)).status).toBe(200);
    expect(d.asked).toHaveBeenCalledTimes(3);
  });

  it('waits while the API has no place, and goes on once it has one', async () => {
    // Two servers, each with its own room, ask one API with twelve places, nine of them for visitors.
    let held = 0;
    const gates: (() => void)[] = [];
    const api = (hold: boolean): Api => async (...args) => {
      if (held >= 9) return { kind: 'busy' };
      held += 1;
      if (hold) await new Promise<void>((resolve) => gates.push(resolve));
      held -= 1;
      return whole(...args);
    };
    const other = deps(api(true), { waitMs: 5_000 });
    const one = deps(api(false), { waitMs: 5_000 });
    const theirs = Array.from({ length: 8 }, () => get(other));
    held += 1;
    await vi.waitFor(() => expect(gates).toHaveLength(8));
    let answered = 0;
    const ours = Array.from({ length: 12 }, () => get(one).then((response) => ((answered += 1), response.status)));
    await vi.waitFor(() => expect(one.asked.mock.calls.length).toBeGreaterThan(8));
    expect(answered).toBe(0);
    gates.forEach((go) => go());
    expect(new Set(await Promise.all(ours))).toEqual(new Set([200]));
    expect((await Promise.all(theirs)).every((response) => response.status === 200)).toBe(true);
  });

  it('says "try again" once the time is over, and stops for a reader who has left', async () => {
    const d = deps(() => Promise.resolve({ kind: 'busy' }));
    const late = await get(d);
    expect([late.status, late.headers.get('retry-after'), late.headers.get('cache-control')]).toEqual([503, '30', 'no-store']);
    const away = new AbortController();
    const gone = get({ ...d, waitMs: 60_000 }, { signal: away.signal });
    away.abort();
    expect((await gone).status).toBe(503);
  });
});

describe('the bytes of an answer', () => {
  const answered = () => new Answer() as Answer & NonNullable<PictureDeps['answer']>;

  it('count until the answer has closed, or at once if its reader has left already', async () => {
    const answer = answered();
    const d = deps(whole, { answer });
    await get(d);
    expect(d.room.held).toEqual({ reads: 0, bytes: BYTES.length });
    answer.emit('close');
    expect(d.room.held.bytes).toBe(0);
    const gone = answered();
    gone.destroyed = true;
    const e = deps(whole, { answer: gone });
    await get(e);
    expect(e.room.held.bytes).toBe(0);
  });

  it('of a large one count until its reader has taken them, not only until all is written', async () => {
    const size = 2 * 1024 * 1024;
    const large: Api = (_i, _s, _a, { room }) => Promise.resolve(room(size) ? { kind: 'picture', info: { ...info, size }, bytes: Buffer.alloc(size) } : { kind: 'no_room', info: { ...info, size } });
    const room = new PictureRoom(PICTURE_LIMITS);
    let written = false;
    const server = createSiteServer(
      async (_req, res) => {
        res.once('close', () => (written = true));
        const response = await get(deps(large, { room, answer: res }));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      },
      { connections: { log: () => undefined } },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const socket = net.connect((server.address() as AddressInfo).port, '127.0.0.1');
    socket.pause();
    socket.write('GET /pictures/x HTTP/1.1\r\nHost: localhost\r\n\r\n');
    try {
      await vi.waitFor(() => expect(written).toBe(true), { timeout: 5000 });
      expect(room.held).toEqual({ reads: 0, bytes: size });
      socket.on('data', () => undefined).on('end', () => socket.end()).resume();
      await vi.waitFor(() => expect(room.held.bytes).toBe(0), { timeout: 5000 });
    } finally {
      socket.destroy();
      server.closeAllConnections();
      server.close();
    }
  });

  it('of one address have a part of their own, and leave everybody else room', async () => {
    const room = new PictureRoom(PICTURE_LIMITS);
    const size = 500_000;
    const half: Api = (_i, _s, _a, { room: has }) => Promise.resolve(has(size) ? { kind: 'picture', info: { ...info, size }, bytes: Buffer.alloc(size) } : { kind: 'no_room', info: { ...info, size } });
    const server = createSiteServer(
      async (_req, res) => {
        const response = await get(deps(half, { room, answer: res }));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      },
      { connections: { shares: true, log: () => undefined } },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const from = (ip: string) => ({ 'l5d-client-id': 'cloudflared.nwfl-edge.serviceaccount.identity.linkerd.mesh.example', 'cf-connecting-ip': ip });
    const idle = Array.from({ length: 30 }, () => {
      const socket = net.connect(port, '127.0.0.1').on('error', () => undefined);
      socket.pause();
      socket.write(`GET /pictures/x HTTP/1.1\r\nHost: localhost\r\n${Object.entries(from('192.0.2.1')).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
      return socket;
    });
    try {
      // One address has as much as one picture of the largest size.
      await vi.waitFor(() => expect(room.held.bytes).toBe(8 * size), { timeout: 3000 });
      const others = await Promise.all(Array.from({ length: 6 }, (_, n) => fetch(`http://127.0.0.1:${port}/pictures/x`, { headers: from(`198.51.100.${n}`) }).then(async (r) => [r.status, (await r.arrayBuffer()).byteLength])));
      expect(others).toEqual(Array(6).fill([200, size]));
    } finally {
      for (const socket of idle) socket.destroy();
      server.closeAllConnections();
      server.close();
    }
  });

  it("are given back when a reader's time for a picture is over", async () => {
    vi.useFakeTimers();
    const answer = answered();
    const d = deps(whole, { answer });
    await get(d);
    vi.advanceTimersByTime(24_000);
    expect(answer.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(answer.destroy).toHaveBeenCalled();
    expect(d.room.held.bytes).toBe(0);
    vi.useRealTimers();
  });

  it('are given back when the read breaks off', async () => {
    const d = deps((_i, _s, _a, { room }) => (room(500), Promise.reject(new ApiUnavailable('ReadPicture'))), { answer: answered() });
    expect((await get(d)).status).toBe(503);
    expect(d.room.held).toEqual({ reads: 0, bytes: 0 });
  });
});

describe('a page of twelve pictures in two tabs', () => {
  type Handler = Parameters<typeof withSitePolicy>[0];
  const servers: http.Server[] = [];
  afterEach(() => servers.splice(0).forEach((server) => (server.closeAllConnections(), server.close())));

  it.each([
    ['alone', (handler: Handler) => http.createServer(withSitePolicy(handler))],
    ["within the server's limits", (handler: Handler) => createSiteServer(handler, { connections: { log: () => undefined } })],
  ])('shows all 24 to one signed-in reader, as each reader has a number of places and the others wait: %s', async (_how, serverOf) => {
    let [now, most, refused] = [0, 0, 0];
    const strict: Api = async (...args) => {
      if (now >= 4) return (refused += 1), { kind: 'busy' };
      most = Math.max(most, (now += 1));
      await new Promise((resolve) => setTimeout(resolve, 15));
      now -= 1;
      return whole(...args);
    };
    const d = deps(strict, { waitMs: 20_000 });
    const { currentAnswer } = await import('../../server/answer.mjs');
    const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
      const [, , id, size] = String(req.url).split('/');
      const response = await servePicture({ ...d, answer: currentAnswer() }, { id, size, reader: MEMBER, person: 'sub' }, new Request(`https://localhost${req.url}`));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    };
    const server = serverOf(handler);
    servers.push(server.listen(0, '127.0.0.1'));
    await once(server, 'listening');
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const got = await Promise.all(Array.from({ length: 24 }, () => fetch(`${at}/pictures/${ID}/1024`, { headers: { cookie: `${SESSION_COOKIE}=x` } }).then(async (r) => [r.status, (await r.arrayBuffer()).byteLength, r.headers.get('cache-control'), r.headers.get('cdn-cache-control')])));
    expect(new Set(got.map(String))).toEqual(new Set([String([200, BYTES.length, 'private, max-age=60, stale-while-revalidate=60', 'no-store'])]));
    expect([most, refused]).toEqual([4, 0]);
    await vi.waitFor(() => expect(d.room.held).toEqual({ reads: 0, bytes: 0 }));
  });
});
