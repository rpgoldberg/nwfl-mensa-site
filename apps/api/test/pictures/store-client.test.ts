// The api's client of the picture store (pictures/store.ts), against the fake store: over the in-memory transport, and
// once over real gRPC. What it adds to the contract:
//   TIME     a limit of its own on every call; a caller who leaves ends it.
//   RETRY    a read, a list and a delete are asked again when the store says "try again"; a put is not, as its bytes are
//            gone; and nothing ever follows STOPPED_BY_DELETE or MALFORMED_REQUEST.
//   LOST     a put whose answer was lost is looked up in the store, so the picture is not sent twice.
//   CHECKED  no answer is believed: five right copies, or the put failed; the bytes read are those recorded, or none.
// Every picture is made up.
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter, createRouterTransport } from '@connectrpc/connect';
import { createHash, randomUUID } from 'node:crypto';
import http2 from 'node:http2';
import { describe, expect, it } from 'vitest';
import { PictureStoreService, type PutPictureResponse, PutPictureResponseSchema, Rendition, type RenditionInfo, RenditionInfoSchema } from '../../src/gen/media/pictures/v1/picture_store_pb.js';
import { createConnectHandler } from '../../src/grpc/server.js';
import { MAX_COPY_BYTES, NO_STORE, type PictureStore, StoreError, pictureStore, pictureStoreAt } from '../../src/pictures/store.js';
import { png } from '../helpers/made-up-pictures.js';
import { FakePictureStore } from '../helpers/picture-store.js';
import { closeHard, listen } from '../helpers/servers.js';

const sha = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();
const BYTES = png(400, 300);

/** Counts the calls that reach the store. */
const storeOf = (fake: FakePictureStore, limits = {}): { store: PictureStore; calls: string[] } => {
  const calls: string[] = [];
  const transport = createRouterTransport(fake.routes('nwfl'), {
    transport: {
      interceptors: [
        (next) => (request) => {
          calls.push(request.method.name);
          return next(request);
        },
      ],
    },
  });
  return { store: pictureStore(transport, { pauseMs: 1, ...limits }), calls };
};
// eslint-disable-next-line @typescript-eslint/require-await -- a stream of pieces already made
const pieces = async function* (bytes: Uint8Array, size = 100) {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
};
const put = (store: PictureStore, id: string, bytes: Uint8Array = BYTES) => store.put({ id, sizeBytes: bytes.length, sha256: sha(bytes) }, pieces(bytes));
const refusal = async (run: Promise<unknown>): Promise<string> => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    return `${error.reason}${error.final ? ' final' : ''}`;
  }
};
/** A store that answers a put, or a read's info, as `change` makes it. */
const lying = (change: { put?: (answer: PutPictureResponse) => PutPictureResponse; info?: (info: RenditionInfo) => RenditionInfo; body?: (body: Uint8Array) => Uint8Array; empties?: number; bytes?: number }): PictureStore => {
  const fake = new FakePictureStore();
  const inner = createRouterTransport(fake.routes('nwfl'));
  const routes = (router: ConnectRouter): void => {
    router.service(PictureStoreService, {
      putPicture: async (requests) => {
        const answer = (await inner.stream(PictureStoreService.method.putPicture, undefined, undefined, undefined, requests as never)).message;
        for await (const message of answer) return change.put?.(message) ?? message;
        throw new Error('no answer');
      },
      getRendition: async function* (request) {
        // eslint-disable-next-line @typescript-eslint/require-await -- one message
        const one = async function* () { yield request; };
        for await (const message of (await inner.stream(PictureStoreService.method.getRendition, undefined, undefined, undefined, one())).message) {
          if (message.part.case === 'info') yield { part: { case: 'info' as const, value: change.info?.(message.part.value) ?? message.part.value } };
          else if (message.part.case === 'chunk') {
            for (let n = 0; n < (change.empties ?? 0); n += 1) yield { part: { case: 'chunk' as const, value: new Uint8Array() } };
            if (change.bytes !== undefined) {
              for (let at = 0; at < message.part.value.length; at += change.bytes) yield { part: { case: 'chunk' as const, value: message.part.value.subarray(at, at + change.bytes) } };
              continue;
            }
            yield { part: { case: 'chunk' as const, value: change.body?.(message.part.value) ?? message.part.value } };
          }
        }
      },
    });
  };
  return pictureStore(createRouterTransport(routes), { pauseMs: 1 });
};

describe('the picture store client: put', () => {
  it('sends the picture and gives back its five copies, by the names the database keeps', async () => {
    const { store } = storeOf(new FakePictureStore());
    const stored = await put(store, randomUUID());
    expect(stored.pipelineVersion).toBe('fake-1');
    expect(stored.copies.map((c) => [c.rendition, c.mimeType, c.width, c.height])).toEqual([
      ['webp_512', 'image/webp', 400, 300],
      ['webp_1024', 'image/webp', 400, 300],
      ['webp_1600', 'image/webp', 400, 300],
      ['jpeg_1024', 'image/jpeg', 400, 300],
      ['jpeg_2048', 'image/jpeg', 400, 300],
    ]);
    for (const copy of stored.copies) expect([copy.sha256.length, copy.sizeBytes > 0]).toEqual([32, true]);
  });

  it('cuts any piece into chunks the store takes', async () => {
    const large = Buffer.concat([BYTES, Buffer.alloc(200_000)]);
    const { store } = storeOf(new FakePictureStore());
    expect(await refusal(store.put({ id: randomUUID(), sizeBytes: large.length, sha256: sha(large) }, pieces(large, large.length)))).toBe('ok');
  });

  it.each([
    ['UNSUPPORTED_FORMAT', Buffer.from('only words, no picture')],
    ['TOO_MANY_PIXELS', png(10_000, 6_000)],
  ])('says why the store refused: %s', async (reason, bytes) => {
    const { store, calls } = storeOf(new FakePictureStore());
    expect(await refusal(put(store, randomUUID(), bytes))).toBe(`${reason} final`);
    expect(calls).toEqual(['PutPicture']);
  });

  it('refuses a copy larger than a reader is ever given, but for the largest, which no reader gets', async () => {
    const sized = (name: Rendition) => lying({ put: (answer) => ({ ...answer, renditions: answer.renditions.map((one) => (one.rendition === name ? { ...one, sizeBytes: BigInt(MAX_COPY_BYTES) + 1n } : one)) }) });
    for (const name of [Rendition.WEBP_512, Rendition.WEBP_1600, Rendition.JPEG_1024]) expect(await refusal(put(sized(name), randomUUID()))).toBe('COPY_TOO_LARGE final');
    expect(await refusal(put(sized(Rendition.JPEG_2048), randomUUID()))).toBe('ok');
  });

  it('refuses a read with an empty piece in it, though every byte is there: such pieces are never at an end', async () => {
    const id = randomUUID();
    const change = { empties: 0 };
    const store = lying(change);
    const { copies } = await put(store, id);
    expect((await store.read(id, copies[0]!)).length).toBe(copies[0]!.sizeBytes);
    change.empties = 1;
    expect(await refusal(store.read(id, copies[0]!))).toBe('WRONG_ANSWER final');
  });

  it('ends a read that comes in more pieces than its size can need: one for each KiB, and 16', async () => {
    const id = randomUUID();
    const change: { bytes?: number } = {};
    const store = lying(change);
    const { copies } = await put(store, id);
    const copy = copies.find((one) => one.rendition === 'webp_1600')!;
    // 140,000 bytes in the store's own chunks of 64 KiB: 3 of them, each cut here, so up to 3 pieces are short.
    const most = Math.ceil(copy.sizeBytes / 1024) + 16;
    change.bytes = Math.ceil(copy.sizeBytes / (most - 3));
    expect((await store.read(id, copy)).length).toBe(copy.sizeBytes);
    change.bytes = Math.floor(copy.sizeBytes / (most + 1));
    expect(await refusal(store.read(id, copy))).toBe('WRONG_ANSWER final');
  });

  it('never sends a put again: "try again" is for the person, with a new id', async () => {
    const fake = new FakePictureStore();
    fake.unavailable = true;
    const { store, calls } = storeOf(fake);
    expect(await refusal(put(store, randomUUID()))).toBe('UNAVAILABLE');
    expect(calls.filter((name) => name === 'PutPicture')).toHaveLength(1);
  });

  it('finds a picture whose answer was lost by asking for its copies, and does not send it twice', async () => {
    const fake = new FakePictureStore();
    const { store, calls } = storeOf(fake);
    fake.loseNextAnswer = 'put';
    const id = randomUUID();
    const stored = await put(store, id);
    expect(stored.copies.map((c) => c.rendition)).toEqual(['webp_512', 'webp_1024', 'webp_1600', 'jpeg_1024', 'jpeg_2048']);
    expect(stored.pipelineVersion).toBe('not said');
    expect([fake.puts, calls.filter((name) => name === 'PutPicture').length, calls.filter((name) => name === 'GetRendition').length]).toEqual([1, 1, 5]);
    expect((await store.list('')).ids).toEqual([id]);
  });

  it('stops at STOPPED_BY_DELETE and MALFORMED_REQUEST: no second call of any kind', async () => {
    const fake = new FakePictureStore();
    const { store, calls } = storeOf(fake);
    const id = randomUUID();
    await store.delete(id);
    calls.length = 0;
    expect(await refusal(put(store, id))).toBe('STOPPED_BY_DELETE final');
    expect(await refusal(put(store, 'no-id'))).toBe('MALFORMED_REQUEST final');
    expect(calls).toEqual(['PutPicture', 'PutPicture']);
    expect(fake.objects.size).toBe(0);
  });

  it('has a time limit: a slow store leaves no picture and is told as one to try again', async () => {
    const fake = new FakePictureStore();
    fake.slowMs = 150;
    const { store } = storeOf(fake, { putMs: 30, readMs: 30 });
    expect(await refusal(put(store, randomUUID()))).toBe('TIMED_OUT');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(fake.objects.size).toBe(0);
  });

  it.each<[string, (answer: PutPictureResponse) => PutPictureResponse]>([
    ['one copy too few', (a) => create(PutPictureResponseSchema, { ...a, renditions: a.renditions.slice(1) })],
    ['one copy twice', (a) => create(PutPictureResponseSchema, { ...a, renditions: [...a.renditions.slice(1), a.renditions[1]!] })],
    ['another picture', (a) => create(PutPictureResponseSchema, { ...a, pictureId: randomUUID() })],
    ['a copy larger than its name', (a) => create(PutPictureResponseSchema, { ...a, renditions: a.renditions.map((r) => create(RenditionInfoSchema, { ...r, width: 5000 })) })],
    ['a wrong type', (a) => create(PutPictureResponseSchema, { ...a, renditions: a.renditions.map((r) => create(RenditionInfoSchema, { ...r, mimeType: 'image/gif' })) })],
    ['no size', (a) => create(PutPictureResponseSchema, { ...a, renditions: a.renditions.map((r) => create(RenditionInfoSchema, { ...r, sizeBytes: 0n })) })],
    ['no hash', (a) => create(PutPictureResponseSchema, { ...a, renditions: a.renditions.map((r) => create(RenditionInfoSchema, { ...r, sha256: new Uint8Array(5) })) })],
    ['no pipeline', (a) => create(PutPictureResponseSchema, { ...a, pipelineVersion: '' })],
  ])('does not believe an answer with %s', async (_what, change) => {
    expect(await refusal(put(lying({ put: change }), randomUUID()))).toBe('WRONG_ANSWER final');
  });
});

describe('the picture store client: read', () => {
  const expected = (stored: Awaited<ReturnType<typeof put>>, name = 'webp_512') => stored.copies.find((copy) => copy.rendition === name)!;

  it('gives the bytes that were recorded, whole', async () => {
    const { store } = storeOf(new FakePictureStore());
    const id = randomUUID();
    const copy = expected(await put(store, id), 'webp_1600');
    const bytes = await store.read(id, copy);
    expect([bytes.length, sha(bytes).equals(copy.sha256)]).toEqual([copy.sizeBytes, true]);
  });

  it('asks again when the store says so, twice at most', async () => {
    const fake = new FakePictureStore();
    const { store, calls } = storeOf(fake);
    const id = randomUUID();
    const copy = expected(await put(store, id));
    fake.unavailable = true;
    calls.length = 0;
    expect(await refusal(store.read(id, copy))).toBe('UNAVAILABLE');
    expect(calls).toHaveLength(3);
    const again = store.read(id, copy);
    fake.unavailable = false;
    expect((await again).length).toBe(copy.sizeBytes);
  });

  it('gives nothing that is not what was recorded: other bytes, too many, too few, another size', async () => {
    const { store: right } = storeOf(new FakePictureStore());
    const id = randomUUID();
    const copy = expected(await put(right, id));
    const wrong = {
      bytes: lying({ body: (body) => Buffer.from(body).fill(1, 0, 1) }),
      more: lying({ body: (body) => Buffer.concat([body, Buffer.from('x')]) }),
      fewer: lying({ body: (body) => body.subarray(1) }),
      size: lying({ info: (info) => create(RenditionInfoSchema, { ...info, sizeBytes: info.sizeBytes + 1n }) }),
      kind: lying({ info: (info) => create(RenditionInfoSchema, { ...info, rendition: Rendition.JPEG_1024 }) }),
    };
    for (const [what, store] of Object.entries(wrong)) {
      await put(store, id);
      expect(await refusal(store.read(id, copy)), what).toBe('WRONG_ANSWER final');
    }
  });

  it('says a picture is not there once, without asking again; and has its time limit', async () => {
    const fake = new FakePictureStore();
    const { store, calls } = storeOf(fake, { readMs: 30 });
    const id = randomUUID();
    const copy = expected(await put(store, id));
    calls.length = 0;
    expect(await refusal(store.read(randomUUID(), copy))).toBe('NOT_FOUND final');
    expect(calls).toHaveLength(1);
    fake.slowMs = 200;
    expect(await refusal(store.read(id, copy))).toBe('TIMED_OUT');
  });

  it('ends when the reader leaves', async () => {
    const fake = new FakePictureStore();
    const { store, calls } = storeOf(fake);
    const id = randomUUID();
    const copy = expected(await put(store, id));
    fake.slowMs = 5_000;
    calls.length = 0;
    const left = new AbortController();
    const reading = refusal(store.read(id, copy, left.signal));
    setTimeout(() => left.abort(), 20);
    expect(await reading).toBe('LEFT final');
    expect(calls).toHaveLength(1);
  });
});

describe('the picture store client: delete and list', () => {
  it('deletes until the store has answered, also when an answer is lost', async () => {
    const fake = new FakePictureStore();
    const { store, calls } = storeOf(fake);
    const id = randomUUID();
    await put(store, id);
    fake.loseNextAnswer = 'delete';
    calls.length = 0;
    expect(await store.delete(id)).toBe(0);
    expect(calls).toEqual(['DeletePicture', 'DeletePicture']);
    expect(fake.objects.size).toBe(0);
    fake.unavailable = true;
    expect(await refusal(store.delete(id))).toBe('UNAVAILABLE');
  });

  it('lists ids a page at a time', async () => {
    const { store } = storeOf(new FakePictureStore());
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
    for (const id of ids) await put(store, id);
    const first = await store.list('', 2);
    expect(first.ids).toEqual(ids.slice(0, 2));
    expect(await store.list(first.next, 2)).toEqual({ ids: ids.slice(2), next: '' });
  });
});

describe('the picture store client: its address', () => {
  it('works over real gRPC', async () => {
    const fake = new FakePictureStore();
    const server = http2.createServer(createConnectHandler({ routes: fake.routes('nwfl') }));
    try {
      const store = pictureStoreAt(await listen(server));
      const id = randomUUID();
      const stored = await put(store, id);
      expect((await store.read(id, stored.copies[0]!)).length).toBe(stored.copies[0]!.sizeBytes);
      expect(await refusal(put(store, randomUUID(), Buffer.from('only words')))).toBe('UNSUPPORTED_FORMAT final');
      expect(await store.delete(id)).toBe(6);
    } finally {
      await closeHard(server);
    }
  });

  it('with none configured, every call says "try again" and nothing is sent', async () => {
    const copy = { rendition: 'webp_512' as const, mimeType: 'image/webp', width: 1, height: 1, sizeBytes: 1, sha256: Buffer.alloc(32) };
    for (const call of [put(NO_STORE, randomUUID()), NO_STORE.read(randomUUID(), copy), NO_STORE.delete(randomUUID()), NO_STORE.list('')]) expect(await refusal(call)).toBe('UNAVAILABLE');
  });

  it('keeps an error of another kind as it is', () => {
    expect(StoreError.from(new ConnectError('something else', Code.Internal))).toMatchObject({ reason: 'UNAVAILABLE', final: false });
    expect(StoreError.from(new ConnectError('words the contract does not know', Code.InvalidArgument))).toMatchObject({ reason: 'WRONG_ANSWER', final: true });
  });
});
