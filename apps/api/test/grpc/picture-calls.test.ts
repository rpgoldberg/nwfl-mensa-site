// The places of the calls that carry a picture (grpc/picture-calls.ts), on the real server with a stand-in service:
//   BESIDE   pictures held to their limit leave every place of the site's own calls free, and the other way round.
//   ANON     visitors cannot hold the places of signed-in readers.
//   IDLE     a reader who takes nothing has the call ended; the API's own time does not count.
//   WHOLE    nor may a reader take a little now and then: each read has a whole time, by its size.
//   HELD     a place comes back when the stream is closed AND the work for it has stopped.
//   UPLOAD   no token: refused on the headers. A place only once the caller was looked at, and one for each person. Its own
//            time limit, whole.
import { type Client, Code, ConnectError, type ConnectRouter, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import http2 from 'node:http2';
import { setTimeout as pause } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { PictureService, PictureSize } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { accessLogInterceptor } from '../../src/grpc/interceptors.js';
import { PICTURE_CALL_LIMITS, type PictureCallLimits, PicturePlaces, enterUpload, pictureCallInterceptor, pictureCallKind } from '../../src/grpc/picture-calls.js';
import { createGrpcServer } from '../../src/grpc/server.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { captureLogs, closeHard, listen } from '../helpers/servers.js';

const TOKEN = { headers: { authorization: 'Bearer made-up' } };
const ASK = { pictureId: 'made-up', size: PictureSize.WEBP_512 };

describe('the places of picture calls', () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await stop?.();
    stop = undefined;
  });

  /** `gate` holds every read before its first message until opened. */
  const serve = async (pictures: Partial<PictureCallLimits>, more: { maxActiveStreams?: number; receiveDeadlineMs?: number; chunks?: number; workMs?: number; sizeBytes?: number } = {}) => {
    let open = (): void => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const seen = { reads: 0, uploads: 0, bytes: 0, uploadEnd: '' };
    const { lines, sink } = captureLogs();
    const routes = (router: ConnectRouter): void => {
      router.service(PictureService, {
        async *readPicture() {
          seen.reads += 1;
          await gate;
          yield { part: { case: 'info' as const, value: { mimeType: 'image/webp', sizeBytes: BigInt(more.sizeBytes ?? 0) } } };
          for (let n = 0; n < (more.chunks ?? 0); n += 1) {
            if (more.workMs !== undefined) await pause(more.workMs);
            yield { part: { case: 'chunk' as const, value: new Uint8Array(64 * 1024) } };
          }
        },
        addPicture: async (requests, ctx) => {
          const who = ctx.requestHeader.get('x-who') ?? 'sub-one';
          if (who === 'slow-look') await gate;
          if (who === 'nobody' || who === 'slow-look') throw new ConnectError('not permitted', Code.PermissionDenied);
          enterUpload(ctx.values, who);
          seen.uploads += 1;
          try {
            for await (const { part } of requests) if (part.case === 'chunk') seen.bytes += part.value.length;
            seen.uploadEnd = 'whole';
          } catch {
            seen.uploadEnd = 'cut';
          }
          return {};
        },
      });
      router.service(ContentService, {
        listPublishedItems: async (_request, ctx) => {
          if (ctx.requestHeader.get('x-hold') !== null) await gate;
          return {};
        },
      });
    };
    const logger = createStructuredLogger({ sink });
    const server = createGrpcServer({ routes, interceptors: [pictureCallInterceptor(), accessLogInterceptor(logger)], logger, pictures, ...more });
    const baseUrl = await listen(server);
    stop = async () => {
      open();
      await closeHard(server);
    };
    const transport = createGrpcTransport({ baseUrl });
    return { baseUrl, open, seen, lines, pictures: createClient(PictureService, transport), content: createClient(ContentService, transport) };
  };

  /** Starts a read; resolves with its code, or 'ok' when it ended well. */
  const read = async (client: Client<typeof PictureService>, options: { headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<string> => {
    try {
      for await (const _ of client.readPicture(ASK, options)) void _;
      return 'ok';
    } catch (error) {
      return Code[(error as { code: Code }).code];
    }
  };

  it('knows which calls carry a picture', () => {
    expect(['ReadPicture', 'PreviewPicture', 'AddPicture', 'GetPlacedPicture', 'SavePictureSet'].map((name) => pictureCallKind(`nwfl.mensa.v1.PictureService/${name}`))).toEqual(['read', 'read', 'upload', undefined, undefined]);
  });

  it('BESIDE: pictures at their limit leave pages every place, and pages at theirs leave pictures every place', async () => {
    const s = await serve({ reads: 2, anonymousReads: 2 }, { maxActiveStreams: 1 });
    const held = [read(s.pictures), read(s.pictures)];
    await vi.waitFor(() => expect(s.seen.reads).toBe(2));
    expect(await read(s.pictures)).toBe('ResourceExhausted');
    await expect(s.content.listPublishedItems({})).resolves.toBeDefined();
    s.open();
    expect(await Promise.all(held)).toEqual(['ok', 'ok']);
    expect(await read(s.pictures)).toBe('ok');
    await stop?.();

    const t = await serve({ reads: 1 }, { maxActiveStreams: 1 });
    const page = t.content.listPublishedItems({}, { headers: { 'x-hold': '1' } });
    await pause(50);
    await expect(t.content.listPublishedItems({})).rejects.toMatchObject({ code: Code.ResourceExhausted });
    const picture = read(t.pictures);
    await vi.waitFor(() => expect(t.seen.reads).toBe(1));
    t.open();
    expect(await picture).toBe('ok');
    await page;
  });

  it('ANON: visitors hold only their part, and a signed-in reader still finds a place', async () => {
    const s = await serve({ reads: 2, anonymousReads: 1 });
    const first = read(s.pictures);
    await vi.waitFor(() => expect(s.seen.reads).toBe(1));
    expect(await read(s.pictures)).toBe('ResourceExhausted');
    const member = read(s.pictures, TOKEN);
    await vi.waitFor(() => expect(s.seen.reads).toBe(2));
    s.open();
    expect(await Promise.all([first, member])).toEqual(['ok', 'ok']);
  });

  it('IDLE: ends the call of a reader who takes nothing, says so in the log, and gives the place back', async () => {
    const s = await serve({ reads: 1, anonymousReads: 1, idleMs: 500 }, { chunks: 60 });
    s.open();
    const session = http2.connect(s.baseUrl, { settings: { initialWindowSize: 1024 } });
    session.on('error', () => {});
    const stream = session.request({ ':method': 'POST', ':path': '/nwfl.mensa.v1.PictureService/ReadPicture', 'content-type': 'application/grpc', te: 'trailers' });
    stream.on('error', () => {});
    stream.end(new Uint8Array(5));
    stream.pause();
    await vi.waitFor(() => expect(s.lines).toContainEqual(expect.objectContaining({ rpc: 'nwfl.mensa.v1.PictureService/ReadPicture', code: 'canceled', reader_idle: true })), 15_000);
    await vi.waitFor(async () => expect(await read(s.pictures)).toBe('ok'), 15_000);
    session.destroy();
  });

  it("IDLE: the API's own time between two messages never counts", async () => {
    const s = await serve({ idleMs: 40 }, { chunks: 3, workMs: 120 });
    s.open();
    expect(await read(s.pictures)).toBe('ok');
  });

  /** Reads over a small window and takes 64 KiB every `everyMs`, by the real clock; answers how long the call lasted and what it took. */
  const takeSlowly = async (baseUrl: string, everyMs: number, forMs: number): Promise<{ lasted: number; taken: number; ended: boolean }> => {
    const session = http2.connect(baseUrl, { settings: { initialWindowSize: 64 * 1024 } });
    session.on('error', () => {});
    const stream = session.request({ ':method': 'POST', ':path': '/nwfl.mensa.v1.PictureService/ReadPicture', 'content-type': 'application/grpc', te: 'trailers' });
    stream.on('error', () => {});
    stream.end(new Uint8Array(5));
    const from = performance.now();
    let ended = false;
    let taken = 0;
    const over = new Promise<void>((resolve) => stream.once('close', () => ((ended = true), resolve())));
    while (!ended && performance.now() - from < forMs) {
      const part = stream.read() as Buffer | null;
      taken += part?.length ?? 0;
      await Promise.race([over, pause(everyMs)]);
    }
    const lasted = performance.now() - from;
    session.destroy();
    return { lasted, taken, ended };
  };

  it('WHOLE: ends the call of a reader who takes a little at a time, though never idle, and gives the place back', async () => {
    const s = await serve({ reads: 1, anonymousReads: 1, idleMs: 1_500, wholeMs: 2_000, bytesPerSecond: 400_000 }, { chunks: 200, sizeBytes: 400_000 });
    s.open();
    // 2 s, and 400 KB at 400 KB/s: three seconds in all. 64 KiB every 100 ms would take 20 seconds.
    const { lasted, taken, ended } = await takeSlowly(s.baseUrl, 100, 20_000);
    expect(ended).toBe(true);
    expect(taken).toBeGreaterThan(3 * 64 * 1024);
    expect(lasted).toBeGreaterThan(2_900);
    expect(lasted).toBeLessThan(10_000);
    expect(s.lines).toContainEqual(expect.objectContaining({ rpc: 'nwfl.mensa.v1.PictureService/ReadPicture', code: 'canceled', reader_slow: true }));
    expect(s.lines.some((line) => line['reader_idle'] === true)).toBe(false);
    await vi.waitFor(async () => expect(await read(s.pictures)).toBe('ok'), 15_000);
  });

  it("WHOLE: counts from the call's admission, by the size once it is known, and never for an upload", async () => {
    vi.useFakeTimers();
    try {
      const said: string[] = [];
      const places = new PicturePlaces({ ...PICTURE_CALL_LIMITS, idleMs: 1_000_000, wholeMs: 2_000, bytesPerSecond: 1_000 });
      const place = places.admit('read', false, (why) => said.push(why))!;
      places.admit('upload', false, (why) => said.push(why));
      await vi.advanceTimersByTimeAsync(1_500);
      place.carries(3_000);
      await vi.advanceTimersByTimeAsync(3_499);
      expect(said).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(said).toEqual(['reader_slow']);
      // One that is over has no time left to run out.
      places.admit('read', false, (why) => said.push(why))!.close();
      await vi.advanceTimersByTimeAsync(10_000_000);
      expect(said).toEqual(['reader_slow']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('WHOLE: the same reader is left alone while the time for its size lasts', async () => {
    const s = await serve({ idleMs: 1_500, wholeMs: 600, bytesPerSecond: 1_000_000 }, { chunks: 400, sizeBytes: 60_000_000 });
    s.open();
    const { ended, taken } = await takeSlowly(s.baseUrl, 100, 2_500);
    expect(ended).toBe(false);
    expect(taken).toBeGreaterThan(10 * 64 * 1024);
  });

  it('WHOLE: a read that says nothing has the time without a size', async () => {
    const s = await serve({ wholeMs: 300 });
    const from = performance.now();
    expect(await read(s.pictures)).toBe('Canceled');
    expect(performance.now() - from).toBeGreaterThan(290);
  });

  it('HELD: a reader who leaves while a copy is fetched makes no room before the fetch is over', async () => {
    const s = await serve({ reads: 1 });
    const away = new AbortController();
    const left = read(s.pictures, { signal: away.signal });
    await vi.waitFor(() => expect(s.seen.reads).toBe(1));
    away.abort();
    expect(await left).toBe('Canceled');
    await pause(50);
    expect(await read(s.pictures)).toBe('ResourceExhausted');
    s.open();
    await vi.waitFor(async () => expect(await read(s.pictures)).toBe('ok'));
  });

  describe('UPLOAD', () => {
    const person = (who: string) => ({ headers: { ...TOKEN.headers, 'x-who': who } });
    async function* slowly(count: number, everyMs: number) {
      yield { part: { case: 'head' as const, value: {} } };
      for (let n = 0; n < count; n += 1) {
        await pause(everyMs);
        yield { part: { case: 'chunk' as const, value: new Uint8Array(1000) } };
      }
    }

    it('with no token is refused before the handler is asked', async () => {
      const s = await serve({});
      await expect(s.pictures.addPicture(slowly(1, 1))).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect(s.seen.uploads).toBe(0);
    });

    it('has places of its own, and leaves those of readers', async () => {
      const s = await serve({ uploads: 1, reads: 1 });
      s.open();
      const first = s.pictures.addPicture(slowly(4, 60), TOKEN);
      await vi.waitFor(() => expect(s.seen.uploads).toBe(1));
      await expect(s.pictures.addPicture(slowly(1, 1), person('sub-two'))).rejects.toMatchObject({ code: Code.ResourceExhausted, rawMessage: 'Others are sending pictures just now. Try again in a minute.' });
      expect(await read(s.pictures)).toBe('ok');
      await first;
      await expect(s.pictures.addPicture(slowly(1, 1), TOKEN)).resolves.toBeDefined();
    });

    it('gives one person one place, and it back', async () => {
      // Only one caller is looked at at a time: whoever has a place is not looked at any more.
      const s = await serve({ uploads: 2, looks: 1 });
      const first = s.pictures.addPicture(slowly(4, 60), person('sub-one'));
      await vi.waitFor(() => expect(s.seen.uploads).toBe(1));
      await expect(s.pictures.addPicture(slowly(1, 1), person('sub-one'))).rejects.toMatchObject({ code: Code.ResourceExhausted, rawMessage: 'You are sending a picture already. Wait until it is done.' });
      await expect(s.pictures.addPicture(slowly(1, 1), person('sub-two'))).resolves.toBeDefined();
      await first;
      await expect(s.pictures.addPicture(slowly(1, 1), person('sub-one'))).resolves.toBeDefined();
    });

    /** A call that sends its headers and nothing else. */
    const silent = (baseUrl: string, who: string) => {
      const session = http2.connect(baseUrl);
      session.on('error', () => {});
      const stream = session.request({ ':method': 'POST', ':path': '/nwfl.mensa.v1.PictureService/AddPicture', 'content-type': 'application/grpc', te: 'trailers', authorization: 'Bearer made-up', 'x-who': who });
      stream.on('error', () => {});
      stream.resume();
      const state = { ended: false };
      stream.once('close', () => (state.ended = true));
      return { state, stop: () => session.destroy() };
    };

    it('gives none to a caller who may not send, however many of their calls say nothing', async () => {
      const s = await serve({ uploads: 1 });
      const calls = [1, 2, 3].map(() => silent(s.baseUrl, 'nobody'));
      try {
        await vi.waitFor(() => expect(calls.map((call) => call.state.ended)).toEqual([true, true, true]), 3_000);
        await expect(s.pictures.addPicture(slowly(1, 1), person('sub-one'))).resolves.toBeDefined();
      } finally {
        for (const call of calls) call.stop();
      }
    });

    it('looks at no more than a few callers at once, and holds no place while it looks', async () => {
      const s = await serve({ uploads: 1, looks: 2 });
      const first = silent(s.baseUrl, 'slow-look');
      await pause(100);
      await expect(s.pictures.addPicture(slowly(1, 1), person('sub-one'))).resolves.toBeDefined();
      const second = silent(s.baseUrl, 'slow-look');
      await pause(100);
      await expect(s.pictures.addPicture(slowly(1, 1), person('sub-one'))).rejects.toMatchObject({ code: Code.ResourceExhausted });
      s.open();
      await vi.waitFor(() => expect([first.state.ended, second.state.ended]).toEqual([true, true]), 3_000);
      await expect(s.pictures.addPicture(slowly(1, 1), person('sub-one'))).resolves.toBeDefined();
      first.stop();
      second.stop();
    });

    it('may take longer than any other call, and not longer than its own limit', async () => {
      const s = await serve({ uploadMs: 500 }, { receiveDeadlineMs: 60 });
      await expect(s.pictures.addPicture(slowly(3, 50), TOKEN)).resolves.toBeDefined();
      expect(s.seen).toMatchObject({ bytes: 3000, uploadEnd: 'whole' });
      const from = Date.now();
      await expect(s.pictures.addPicture(slowly(100, 50), TOKEN)).rejects.toBeDefined();
      expect(Date.now() - from).toBeLessThan(2_500);
      await vi.waitFor(() => expect(s.seen.uploadEnd).toBe('cut'));
    });
  });
});
