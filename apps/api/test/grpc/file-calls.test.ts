// The calls that carry a file (ReadFile, ReadProof) and their own places inside the site's budget: at most
// MAX_FILE_CALLS at once, MAX_ANONYMOUS_FILE_CALLS of them with no token, so the rest stay for every other
// call. A place is held until the call's stream is closed and its work has stopped, and a call whose reader
// takes nothing for FILE_IDLE_MS ends. Every name here is made up.
import { create, toBinary } from '@bufbuild/protobuf';
import type { GenService } from '@bufbuild/protobuf/codegenv2';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { readdirSync } from 'node:fs';
import http2 from 'node:http2';
import { afterEach, describe, expect, it } from 'vitest';
import type { TokenVerifier } from '../../src/auth/caller.js';
import { ContentService, ReadFileRequestSchema } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { PictureService } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { FILE_CALLS, FILE_IDLE_MS, MAX_ANONYMOUS_FILE_CALLS, MAX_FILE_CALLS, MAX_PROOF_CALLS } from '../../src/grpc/file-calls.js';
import { apiInterceptors } from '../../src/grpc/interceptors.js';
import { pictureCallKind } from '../../src/grpc/picture-calls.js';
import { type GrpcServerOptions, MAX_ACTIVE_STREAMS, createGrpcServer } from '../../src/grpc/server.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { grpcFrame } from '../helpers/h2.js';
import { captureLogs, closeHard, listen } from '../helpers/servers.js';

const READ_FILE = '/nwfl.mensa.v1.ContentService/ReadFile';
const SIGNED_IN = { headers: { authorization: 'Bearer reader-token' } };
const CHUNK = 64 * 1024;

const verifier: TokenVerifier = {
  verify: (token) => (token === 'reader-token' ? Promise.resolve({ client: 'site', subject: 'sub-reader', groups: [], scopes: [] }) : Promise.reject(new Error('unknown'))),
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('it did not happen in time');
    await wait(5);
  }
};
const codeOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'ok',
    (error: unknown) => Code[ConnectError.from(error).code],
  );

/** The answer to a call that is refused at once; or that it was let in, as it waits. */
const atOnce = (promise: Promise<unknown>): Promise<string> => Promise.race([codeOf(promise), wait(2_000).then(() => 'let in')]);

/** A stand-in store: the file id says how the file's bytes come. */
interface Store {
  /** Reads begun, and reads whose bytes were found. */
  begun: number;
  found: number;
  /** What a read waits for before it has its bytes. */
  gate: Promise<void>;
  open: () => void;
  /** The size of the file, in bytes. */
  size: number;
}

describe('calls that carry a file', () => {
  const closers: (() => Promise<unknown> | void)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  const start = async (options: Partial<GrpcServerOptions> = {}, size = 10) => {
    const { lines, sink } = captureLogs();
    const logger = createStructuredLogger({ sink });
    const store: Store = { begun: 0, found: 0, gate: Promise.resolve(), open: () => {}, size };
    const shut = (): void => {
      store.gate = new Promise<void>((resolve) => (store.open = resolve));
    };
    const roster = { waiting: 0, gate: Promise.resolve() };
    const pictures = { begun: 0, gate: Promise.resolve() };
    async function* read() {
      store.begun += 1;
      await store.gate;
      store.found += 1;
      yield { part: { case: 'head' as const, value: { filename: 'a.pdf', sizeBytes: BigInt(store.size) } } };
      for (let at = 0; at < store.size; at += CHUNK) yield { part: { case: 'chunk' as const, value: new Uint8Array(Math.min(CHUNK, store.size - at)) } };
    }
    const server = createGrpcServer({
      routes: (router) => {
        router.service(PictureService, {
          async *readPicture() {
            pictures.begun += 1;
            await pictures.gate;
            yield { part: { case: 'info' as const, value: { sizeBytes: 1n } } };
            yield { part: { case: 'chunk' as const, value: new Uint8Array(1) } };
          },
        });
        router.service(ContentService, {
          readFile: read,
          readProof: read,
          getRoster: async () => {
            roster.waiting += 1;
            await roster.gate;
            return {};
          },
        });
      },
      interceptors: apiInterceptors({ logger, verifier }),
      logger,
      verifier,
      ...options,
    });
    const baseUrl = await listen(server);
    closers.push(() => closeHard(server));
    closers.push(() => store.open());
    const client = createClient(ContentService, createGrpcTransport({ baseUrl }));
    const readFile = async (call: { headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<number> => {
      let got = 0;
      for await (const message of client.readFile({ fileId: 'a' }, call)) if (message.part.case === 'chunk') got += message.part.value.length;
      return got;
    };
    const readProof = async (call: { headers?: Record<string, string> } = {}): Promise<void> => {
      for await (const message of client.readProof({ editionId: 'a', jobId: 'b' }, call)) void message;
    };
    const readPicture = async (call: { signal?: AbortSignal } = {}): Promise<void> => {
      for await (const message of createClient(PictureService, createGrpcTransport({ baseUrl })).readPicture({}, call)) void message;
    };
    return { baseUrl, client, readFile, readProof, readPicture, store, shut, roster, pictures, lines };
  };

  /** A reader that asks for the file and takes nothing the window does not let through. */
  const idleReader = (baseUrl: string, initialWindowSize = 65_535) => {
    const session = http2.connect(baseUrl, { settings: { initialWindowSize } });
    session.on('error', () => {});
    closers.push(() => session.destroy());
    const stream = session.request({ ':method': 'POST', ':path': READ_FILE, 'content-type': 'application/grpc', te: 'trailers' });
    stream.on('error', () => {});
    const closed = new Promise<number>((resolve) => stream.once('close', () => resolve(stream.rstCode ?? -1)));
    stream.end(grpcFrame(toBinary(ReadFileRequestSchema, create(ReadFileRequestSchema, { fileId: 'a' }))));
    return { stream, closed };
  };

  it('are, with the calls that carry a picture, every call that streams, and have places inside the site’s own', async () => {
    const streaming: string[] = [];
    const gen = new URL('../../src/gen/nwfl/mensa/v1/', import.meta.url);
    for (const name of readdirSync(gen)) {
      for (const value of Object.values((await import(new URL(name, gen).href)) as Record<string, unknown>)) {
        const service = value as GenService<never>;
        if ((service as { kind?: string }).kind !== 'service') continue;
        for (const method of service.methods) if (method.methodKind !== 'unary') streaming.push(`${service.typeName}/${method.name}`);
      }
    }
    // Each streaming call has places of one kind: a file's (FILE_CALLS) or a picture's (picture-calls.ts).
    const pictures = streaming.filter((rpc) => pictureCallKind(rpc) !== undefined);
    expect(pictures.length).toBeGreaterThan(0);
    expect([...FILE_CALLS, ...pictures].sort()).toEqual(streaming.sort());
    expect([MAX_FILE_CALLS, MAX_ANONYMOUS_FILE_CALLS, FILE_IDLE_MS]).toEqual([8, 5, 10_000]);
    expect(MAX_PROOF_CALLS).toBe(2);
    expect(MAX_ACTIVE_STREAMS - MAX_FILE_CALLS).toBe(16);
  });

  it('have a number of places, fewer without a token, and leave the others to other calls', async () => {
    const { client, readFile, readProof, store, shut, roster, lines } = await start();
    shut();
    const held = Array.from({ length: 5 }, () => codeOf(readFile()));
    await until(() => store.begun === 5);
    expect(await codeOf(readFile())).toBe('ResourceExhausted');
    held.push(codeOf(readFile(SIGNED_IN)), codeOf(readProof(SIGNED_IN)), codeOf(readFile(SIGNED_IN)));
    await until(() => store.begun === 8);
    expect(await codeOf(readFile(SIGNED_IN))).toBe('ResourceExhausted');
    expect(await codeOf(readProof(SIGNED_IN))).toBe('ResourceExhausted');
    expect(store.begun).toBe(8);
    expect(lines.filter((l) => l['early'] === true && l['code'] === 'resource_exhausted').map((l) => l['rpc'])).toContain('nwfl.mensa.v1.ContentService/ReadFile');

    let go = (): void => {};
    roster.gate = new Promise<void>((resolve) => (go = resolve));
    const others = Array.from({ length: 16 }, () => codeOf(client.getRoster({})));
    await until(() => roster.waiting === 16);
    expect(await codeOf(client.getRoster({}))).toBe('ResourceExhausted');
    go();
    expect(new Set(await Promise.all(others))).toEqual(new Set(['ok']));

    store.open();
    expect(new Set(await Promise.all(held))).toEqual(new Set(['ok']));
    // Every place came back.
    await wait(50);
    expect(await Promise.all(Array.from({ length: 5 }, () => codeOf(readFile())))).toEqual(Array(5).fill('ok'));
  });

  it('and the calls that carry a picture have places of their own: neither kind takes one of the other', async () => {
    const { readFile, readPicture, store, shut, pictures } = await start({ maxFileCalls: 2, maxAnonymousFileCalls: 2, pictures: { reads: 1, anonymousReads: 1 } });
    shut();
    const files = [codeOf(readFile()), codeOf(readFile())];
    await until(() => store.begun === 2);
    expect(await codeOf(readFile())).toBe('ResourceExhausted');
    // Every place for a file is held: a picture has its own.
    let go = (): void => {};
    pictures.gate = new Promise<void>((resolve) => (go = resolve));
    const picture = codeOf(readPicture());
    await until(() => pictures.begun === 1);
    expect(await codeOf(readPicture())).toBe('ResourceExhausted');
    store.open();
    expect(await Promise.all(files)).toEqual(['ok', 'ok']);
    // And the other way round: every place for a picture is held.
    expect(await codeOf(readFile())).toBe('ok');
    go();
    expect(await picture).toBe('ok');
    await wait(20);
    expect(await codeOf(readPicture())).toBe('ok');
  });

  it('that carry a proof have fewer places, inside those of the files, which go on beside them', async () => {
    const { readFile, readProof, store, shut } = await start();
    shut();
    const held = Array.from({ length: MAX_PROOF_CALLS }, () => codeOf(readProof(SIGNED_IN)));
    await until(() => store.begun === MAX_PROOF_CALLS);
    expect(await atOnce(readProof(SIGNED_IN))).toBe('ResourceExhausted');
    // The other places are a file's, and no more of them for the proof that was refused.
    held.push(...Array.from({ length: MAX_FILE_CALLS - MAX_PROOF_CALLS }, () => codeOf(readFile(SIGNED_IN))));
    await until(() => store.begun === MAX_FILE_CALLS);
    expect(await codeOf(readFile(SIGNED_IN))).toBe('ResourceExhausted');
    store.open();
    expect(new Set(await Promise.all(held))).toEqual(new Set(['ok']));
    await wait(50);
    expect(await Promise.all(Array.from({ length: MAX_PROOF_CALLS }, () => codeOf(readProof(SIGNED_IN))))).toEqual(Array(MAX_PROOF_CALLS).fill('ok'));
  });

  it('leave exactly the places there were, whatever way the calls before them ended', async () => {
    const { readFile, readProof, store, shut } = await start({ maxFileCalls: 4, maxAnonymousFileCalls: 3, maxProofCalls: 2 });
    for (let i = 0; i < 6; i += 1) {
      const leave = new AbortController();
      const ends = [codeOf(readFile()), codeOf(readProof(SIGNED_IN)), codeOf(readFile({ headers: { authorization: 'Bearer other' } })), codeOf(readFile({ signal: leave.signal }))];
      leave.abort();
      expect(await Promise.all(ends)).toEqual(['ok', 'ok', 'Unauthenticated', 'Canceled']);
      await wait(30);
    }
    const before = store.begun;
    shut();
    const held: Promise<string>[] = [];
    const refused: string[] = [];
    // One after another, twice as many as there are places of each kind.
    for (const [ask, places] of [[() => readProof(SIGNED_IN), 2], [() => readFile(), 2]] as const) {
      const from = store.begun;
      for (let i = 0; i < places; i += 1) held.push(codeOf(ask()));
      await until(() => store.begun === from + places);
      for (let i = 0; i < 2; i += 1) refused.push(await atOnce(ask()));
    }
    expect(refused).toEqual(Array(4).fill('ResourceExhausted'));
    expect(store.begun - before).toBe(4);
    store.open();
    expect(await Promise.all(held)).toEqual(Array(4).fill('ok'));
  });

  it('that carry a picture hold their place too until the work begun for a reader who left has stopped', async () => {
    const { readPicture, pictures } = await start({ pictures: { reads: 1, anonymousReads: 1 } });
    let go = (): void => {};
    pictures.gate = new Promise<void>((resolve) => (go = resolve));
    const leave = new AbortController();
    const left = codeOf(readPicture({ signal: leave.signal }));
    await until(() => pictures.begun === 1);
    leave.abort();
    expect(await left).toBe('Canceled');
    await wait(100);
    expect(await atOnce(readPicture())).toBe('ResourceExhausted');
    go();
    await wait(50);
    expect(await codeOf(readPicture())).toBe('ok');
  });

  it('answers a refusal whole, in its headers, and lets the calls beside it go on', async () => {
    const { baseUrl, readFile, store, shut } = await start({ maxFileCalls: 1, maxAnonymousFileCalls: 1 });
    shut();
    const held = readFile();
    await until(() => store.begun === 1);
    const session = http2.connect(baseUrl);
    closers.push(() => session.destroy());
    const stream = session.request({ ':method': 'POST', ':path': READ_FILE, 'content-type': 'application/grpc', te: 'trailers' });
    const answer = new Promise<[http2.IncomingHttpHeaders, number]>((resolve) => stream.once('response', (headers, flags) => resolve([headers, flags])));
    stream.end(grpcFrame(new Uint8Array()));
    const [headers, flags] = await answer;
    expect(headers).toMatchObject({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '8', 'grpc-message': 'resource exhausted' });
    expect(flags & http2.constants.NGHTTP2_FLAG_END_STREAM).toBe(http2.constants.NGHTTP2_FLAG_END_STREAM);

    expect(await codeOf(readFile())).toBe('ResourceExhausted');
    store.open();
    expect(await held).toBe(10);
  });

  it('counts a refused file call against nothing, so many at once take no place from another call', async () => {
    const { baseUrl } = await start({ maxActiveStreams: 6, maxFileCalls: 0 });
    const session = http2.connect(baseUrl);
    closers.push(() => session.destroy());
    const ask = (path: string) => session.request({ ':method': 'POST', ':path': path, 'content-type': 'application/grpc', te: 'trailers' });
    const refused = Array.from({ length: 20 }, () => ask(READ_FILE));
    const roster = ask('/nwfl.mensa.v1.ContentService/GetRoster');
    const status = new Promise((resolve) => {
      roster.once('response', (headers) => headers['grpc-status'] !== undefined && resolve(headers['grpc-status']));
      roster.once('trailers', (trailers: http2.IncomingHttpHeaders) => resolve(trailers['grpc-status']));
    });
    roster.resume();
    roster.end(grpcFrame(new Uint8Array()));
    expect(await status).toBe('0');
    // Their requests never come whole; their streams are closed all the same.
    await Promise.all(refused.map((stream) => new Promise<void>((resolve) => (stream.closed ? resolve() : stream.once('close', () => resolve())))));
  });

  it('closes a refused call whose request does not come whole, long before the receive deadline', async () => {
    const { baseUrl } = await start({ maxFileCalls: 0, receiveDeadlineMs: 60_000 });
    const session = http2.connect(baseUrl);
    closers.push(() => session.destroy());
    const stream = session.request({ ':method': 'POST', ':path': READ_FILE, 'content-type': 'application/grpc', te: 'trailers' });
    stream.resume();
    await until(() => stream.closed);
    expect(stream.rstCode).toBe(http2.constants.NGHTTP2_NO_ERROR);
  });

  it('gives the place back after a read, a refused token and a request that cannot be read', async () => {
    const { baseUrl, readFile } = await start({ maxFileCalls: 1, maxAnonymousFileCalls: 1 }, CHUNK * 3);
    for (let i = 0; i < 3; i += 1) {
      expect(await readFile()).toBe(CHUNK * 3);
      await wait(20);
      expect(await codeOf(readFile({ headers: { authorization: 'Bearer other' } }))).toBe('Unauthenticated');
      await wait(20);
      const session = http2.connect(baseUrl);
      const stream = session.request({ ':method': 'POST', ':path': READ_FILE, 'content-type': 'application/grpc', te: 'trailers' });
      stream.resume();
      stream.end(grpcFrame(new Uint8Array([0x0a, 0x30, 1])));
      await new Promise((resolve) => stream.once('close', resolve));
      session.destroy();
      await wait(20);
    }
  });

  it('holds the place of a reader who left until the work begun for them has stopped', async () => {
    const { readFile, store, shut } = await start({ maxFileCalls: 1, maxAnonymousFileCalls: 1 });
    shut();
    const leave = new AbortController();
    const left = codeOf(readFile({ signal: leave.signal }));
    await until(() => store.begun === 1);
    leave.abort();
    expect(await left).toBe('Canceled');
    await wait(100);
    expect(await codeOf(readFile())).toBe('ResourceExhausted');
    expect(store.begun).toBe(1);
    store.open();
    await until(() => store.found === 1);
    await wait(50);
    expect(await codeOf(readFile())).toBe('ok');
  });

  it('ends a call whose reader takes nothing, says so in the log, and gives its place back', async () => {
    const { baseUrl, readFile, lines } = await start({ maxFileCalls: 1, maxAnonymousFileCalls: 1, fileIdleMs: 300 }, CHUNK * 40);
    const { closed } = idleReader(baseUrl);
    await wait(100);
    expect(await codeOf(readFile())).toBe('ResourceExhausted');
    expect(await closed).toBe(http2.constants.NGHTTP2_CANCEL);
    await wait(50);
    expect(lines.filter((l) => l['reader_idle'] === true)).toMatchObject([{ rpc: 'nwfl.mensa.v1.ContentService/ReadFile', code: 'canceled' }]);
    expect(await codeOf(readFile())).toBe('ok');
  });

  it('ends it too when all that is left waits in the reader\'s window', async () => {
    const { baseUrl, readFile } = await start({ maxFileCalls: 1, maxAnonymousFileCalls: 1, fileIdleMs: 300 }, 5_000);
    const { closed } = idleReader(baseUrl, 100);
    expect(await closed).toBe(http2.constants.NGHTTP2_CANCEL);
    await wait(50);
    expect(await codeOf(readFile())).toBe('ok');
  });

  it('lets a reader who takes a little at a time finish, and never counts the time its own work takes', async () => {
    const { client, readFile, store, shut, lines } = await start({ fileIdleMs: 600 }, CHUNK * 12);
    let got = 0;
    const began = Date.now();
    for await (const message of client.readFile({ fileId: 'a' })) {
      if (message.part.case === 'chunk') got += message.part.value.length;
      await wait(100);
    }
    expect(got).toBe(CHUNK * 12);
    expect(Date.now() - began).toBeGreaterThan(1_200);
    shut();
    const slow = readFile();
    await wait(1_000);
    store.open();
    expect(await slow).toBe(CHUNK * 12);
    expect(lines.filter((l) => l['reader_idle'] === true)).toEqual([]);
  });

  it('gives the place of a reader past their own deadline back', async () => {
    const { client, readFile } = await start({ maxFileCalls: 1, maxAnonymousFileCalls: 1 }, CHUNK * 40);
    const messages = client.readFile({ fileId: 'a' }, { timeoutMs: 300 })[Symbol.asyncIterator]();
    await messages.next();
    await wait(600);
    expect(await codeOf(readFile())).toBe('ok');
  });
});
