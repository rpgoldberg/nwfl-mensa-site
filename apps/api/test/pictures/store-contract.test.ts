// The picture store's contract (media.pictures.v1), vendored, and the fake store the tests use in its place.
//   PROTO    the vendored file is the agreed one, byte for byte; no message carries a tenant, a name or an audience.
//   PUT      five clean copies, never enlarged; the same bytes again give the same answer, other bytes are refused.
//   REFUSE   one fixed code for each refusal, and no other text.
//   GET      the info first, then chunks of 64 KiB at most; missing and another tenant's answer alike.
//   DELETE   counts what it erased; unknown, already erased and another tenant's all answer 0; it stops a running put.
//   LIST     this tenant's finished pictures only, in pages.
//   SWITCHES slow, unavailable, wrong sizes, and "the write succeeded but the answer was lost".
// Every picture is generated here, tiny and made up.
import { type DescMessage } from '@bufbuild/protobuf';
import { MethodOptions_IdempotencyLevel as Idempotency } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http2 from 'node:http2';
import { describe, expect, it } from 'vitest';
import { PictureStoreService, Rendition, file_media_pictures_v1_picture_store } from '../../src/gen/media/pictures/v1/picture_store_pb.js';
import { createConnectHandler } from '../../src/grpc/server.js';
import { animatedPng, animatedWebp, heic, jpeg, losslessWebp, lossyWebp, png, webp } from '../helpers/made-up-pictures.js';
import { FakePictureStore, MAX_CHUNK, putParts } from '../helpers/picture-store.js';
import { closeHard, listen } from '../helpers/servers.js';

const sha = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();
const MIB = 1024 * 1024;

const clientOf = (store: FakePictureStore, tenant = 'nwfl') => createClient(PictureStoreService, createRouterTransport(store.routes(tenant)));
type Client = ReturnType<typeof clientOf>;
const put = (client: Client, id: string, bytes: Uint8Array, head: { sizeBytes?: bigint; sha256?: Uint8Array } = {}, options = {}) => client.putPicture(putParts(id, bytes, head), options);
const read = async (client: Client, pictureId: string, rendition = Rendition.WEBP_512) => {
  const parts = [];
  for await (const message of client.getRendition({ pictureId, rendition })) parts.push(message.part);
  const [info, ...chunks] = parts;
  if (info?.case !== 'info') throw new Error('the info comes first');
  const bytes = chunks.map((part) => {
    if (part.case !== 'chunk') throw new Error('only chunks follow');
    return part.value;
  });
  return { info: info.value, chunks: bytes, body: Buffer.concat(bytes) };
};
/** The status and the whole message a call is refused with, or 'ok'. */
const refusal = async (run: Promise<unknown>): Promise<string> => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    const refused = ConnectError.from(error);
    return `${Code[refused.code]} ${refused.rawMessage}`;
  }
};

describe('the vendored contract', () => {
  it('is the agreed file, byte for byte: a change needs both sides, and then a new hash here', () => {
    const text = readFileSync(new URL('../../proto/media/pictures/v1/picture_store.proto', import.meta.url));
    expect(sha(text).toString('hex')).toBe('bac13182c89db2d20b55ee6d4078771969466b8fc28c10d27cf7d7dc611d36c7');
  });

  it('has four calls; the two reads are free of side effects', () => {
    expect(PictureStoreService.typeName).toBe('media.pictures.v1.PictureStoreService');
    expect(PictureStoreService.methods.map((m) => [m.name, m.methodKind, m.idempotency])).toEqual([
      ['PutPicture', 'client_streaming', Idempotency.IDEMPOTENCY_UNKNOWN],
      ['GetRendition', 'server_streaming', Idempotency.NO_SIDE_EFFECTS],
      ['DeletePicture', 'unary', Idempotency.IDEMPOTENCY_UNKNOWN],
      ['ListPictures', 'unary', Idempotency.NO_SIDE_EFFECTS],
    ]);
  });

  it('carries no tenant, no words about a picture and no audience in any message', () => {
    const fields: string[] = [];
    const walk = (message: DescMessage): void => {
      fields.push(...message.fields.map((field) => field.name));
      message.nestedMessages.forEach(walk);
    };
    file_media_pictures_v1_picture_store.messages.forEach(walk);
    expect(fields.length).toBeGreaterThan(15);
    for (const name of fields) expect(name).not.toMatch(/tenant|caption|alt|people|name|audience|credit|place|event/);
  });
});

describe('the fake store: put', () => {
  it('answers with all five copies: long edges 512, 1024, 1600, 1024 and 2048, in WebP and JPEG', async () => {
    const id = randomUUID();
    const answer = await put(clientOf(new FakePictureStore()), id, png(4000, 3000));
    expect(answer.pictureId).toBe(id);
    expect(answer.pipelineVersion).not.toBe('');
    expect(answer.renditions.map((r) => [r.rendition, r.mimeType, r.width, r.height])).toEqual([
      [Rendition.WEBP_512, 'image/webp', 512, 384],
      [Rendition.WEBP_1024, 'image/webp', 1024, 768],
      [Rendition.WEBP_1600, 'image/webp', 1600, 1200],
      [Rendition.JPEG_1024, 'image/jpeg', 1024, 768],
      [Rendition.JPEG_2048, 'image/jpeg', 2048, 1536],
    ]);
    for (const info of answer.renditions) {
      expect(info.sizeBytes).toBeGreaterThan(0n);
      expect(info.sha256).toHaveLength(32);
    }
  });

  it('never enlarges: a small or tall picture keeps its own size', async () => {
    const answer = await put(clientOf(new FakePictureStore()), randomUUID(), png(300, 900));
    expect(answer.renditions.map((r) => [r.width, r.height])).toEqual([[171, 512], [300, 900], [300, 900], [300, 900], [300, 900]]);
  });

  it('takes JPEG, PNG, WebP and HEIC, by content', async () => {
    const client = clientOf(new FakePictureStore());
    for (const bytes of [jpeg(40, 30), png(40, 30), webp(40, 30), lossyWebp(40, 30), losslessWebp(40, 30), heic(40, 30)]) {
      expect((await put(client, randomUUID(), bytes)).renditions.at(-1)).toMatchObject({ width: 40, height: 30 });
    }
  });

  it('gives the same answer for the same id and bytes again, and refuses other bytes', async () => {
    const store = new FakePictureStore();
    const client = clientOf(store);
    const id = randomUUID();
    const first = await put(client, id, png(40, 30));
    expect(await put(client, id, png(40, 30))).toEqual(first);
    expect(store.puts).toBe(1);
    expect(await refusal(put(client, id, png(41, 30)))).toBe('AlreadyExists ALREADY_EXISTS');
    expect((await read(client, id)).body.equals((await read(client, id)).body)).toBe(true);
  });

  it('keeps none of the bytes it was sent', async () => {
    const store = new FakePictureStore();
    const bytes = png(40, 30, 'planted words');
    await put(clientOf(store), randomUUID(), bytes);
    for (const kept of store.objects.values()) {
      expect(kept.includes('planted words')).toBe(false);
      expect(kept.includes(Buffer.from(bytes))).toBe(false);
    }
  });
});

describe('the fake store: refusals', () => {
  it.each<[string, () => Uint8Array, string]>([
    ['text', () => Buffer.from('not a picture at all, only words'), 'UNSUPPORTED_FORMAT'],
    ['SVG', () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'UNSUPPORTED_FORMAT'],
    ['PDF', () => Buffer.from('%PDF-1.7\n'), 'UNSUPPORTED_FORMAT'],
    ['AVIF', () => heic(40, 30, 'avif'), 'UNSUPPORTED_FORMAT'],
    ['an animated PNG', () => animatedPng(40, 30), 'ANIMATED'],
    ['an animated WebP', () => animatedWebp(40, 30), 'ANIMATED'],
    ['more than 50 megapixels', () => png(10_000, 5_001), 'TOO_MANY_PIXELS'],
    ['a cut-off JPEG', () => jpeg(40, 30).subarray(0, 18), 'UNDECODABLE'],
    ['a cut-off PNG', () => png(40, 30).subarray(0, 18), 'UNDECODABLE'],
    ['a cut-off WebP', () => webp(40, 30).subarray(0, 18), 'UNDECODABLE'],
    ['a HEIC with no size', () => heic(40, 30).subarray(0, 24), 'UNDECODABLE'],
  ])('refuses %s with one fixed code and keeps nothing', async (_what, bytes, code) => {
    const store = new FakePictureStore();
    expect(await refusal(put(clientOf(store), randomUUID(), bytes()))).toBe(`InvalidArgument ${code}`);
    expect(store.objects.size).toBe(0);
  });

  it('exactly 50 megapixels are taken', async () => {
    expect(await refusal(put(clientOf(new FakePictureStore()), randomUUID(), png(10_000, 5_000)))).toBe('ok');
  });

  it('refuses more than 20 MiB, as stated and as sent', async () => {
    const client = clientOf(new FakePictureStore());
    const small = png(40, 30);
    expect(await refusal(put(client, randomUUID(), small, { sizeBytes: BigInt(20 * MIB + 1) }))).toBe('InvalidArgument TOO_MANY_BYTES');
    const large = Buffer.concat([small, Buffer.alloc(20 * MIB + 1 - small.length)]);
    expect(await refusal(put(client, randomUUID(), large, { sizeBytes: 100n }))).toBe('InvalidArgument TOO_MANY_BYTES');
    expect(await refusal(put(client, randomUUID(), large.subarray(0, 20 * MIB)))).toBe('ok');
  });

  it('refuses bytes that are not the ones stated', async () => {
    const client = clientOf(new FakePictureStore());
    expect(await refusal(put(client, randomUUID(), png(40, 30), { sha256: sha(Buffer.from('other')) }))).toBe('InvalidArgument HASH_MISMATCH');
    expect(await refusal(put(client, randomUUID(), png(40, 30), { sizeBytes: 5n }))).toBe('InvalidArgument HASH_MISMATCH');
  });

  it('refuses HEIC when the store cannot read it: nothing else changes', async () => {
    const store = new FakePictureStore();
    store.heic = false;
    expect(await refusal(put(clientOf(store), randomUUID(), heic(40, 30)))).toBe('InvalidArgument UNSUPPORTED_FORMAT');
    expect(await refusal(put(clientOf(store), randomUUID(), jpeg(40, 30)))).toBe('ok');
  });

  it('refuses a caller that breaks the form of the call', async () => {
    const client = clientOf(new FakePictureStore());
    const bytes = png(40, 30);
    const head = { part: { case: 'head' as const, value: { pictureId: randomUUID(), sizeBytes: BigInt(bytes.length), sha256: sha(bytes) } } };
    const chunk = { part: { case: 'chunk' as const, value: new Uint8Array(bytes) } };
    // eslint-disable-next-line @typescript-eslint/require-await -- a stream of messages already made
    const send = (...messages: (typeof head | typeof chunk)[]) => refusal(client.putPicture((async function* () { yield* messages; })()));
    const malformed = 'InvalidArgument MALFORMED_REQUEST';
    expect(await send()).toBe(malformed);
    expect(await send(chunk)).toBe(malformed);
    expect(await send(head, head)).toBe(malformed);
    expect(await send(head, { part: { case: 'chunk', value: new Uint8Array(MAX_CHUNK + 1) } })).toBe(malformed);
    expect(await refusal(put(client, 'not-an-id', bytes))).toBe(malformed);
    expect(await refusal(read(client, randomUUID(), Rendition.UNSPECIFIED))).toBe(malformed);
    expect(await refusal(client.deletePicture({ pictureId: 'x' }))).toBe(malformed);
  });
});

describe('the fake store: get, list and tenants', () => {
  it('sends the info first, then chunks of 64 KiB at most that match it', async () => {
    const client = clientOf(new FakePictureStore());
    const id = randomUUID();
    const answer = await put(client, id, png(4000, 3000));
    for (const info of answer.renditions) {
      const got = await read(client, id, info.rendition);
      expect(got.info).toEqual(info);
      expect(BigInt(got.body.length)).toBe(info.sizeBytes);
      expect(sha(got.body).equals(Buffer.from(info.sha256))).toBe(true);
      for (const chunk of got.chunks) expect(chunk.length).toBeLessThanOrEqual(MAX_CHUNK);
    }
    expect((await read(client, id, Rendition.WEBP_1600)).chunks.length).toBeGreaterThan(1);
  });

  it("answers the same for a missing picture and another tenant's, on every call", async () => {
    const store = new FakePictureStore();
    const [ours, theirs] = [clientOf(store), clientOf(store, 'other')];
    const id = randomUUID();
    await put(ours, id, png(40, 30));
    const missing = await refusal(read(theirs, randomUUID()));
    expect(missing).toBe('NotFound NOT_FOUND');
    expect(await refusal(read(theirs, id))).toBe(missing);
    expect((await theirs.deletePicture({ pictureId: id })).objectsDeleted).toBe(0);
    expect((await theirs.listPictures({})).pictureIds).toEqual([]);
    expect((await put(clientOf(store, 'third'), id, png(50, 30))).renditions[0]).toMatchObject({ width: 50 });
    expect((await read(ours, id)).info.width).toBe(40);
  });

  it('lists finished pictures only, a page at a time', async () => {
    const store = new FakePictureStore();
    const client = clientOf(store);
    const ids = Array.from({ length: 5 }, () => randomUUID()).sort();
    for (const id of ids) await put(client, id, png(40, 30));
    store.leavePieces('nwfl', randomUUID());
    const seen: string[] = [];
    let pageToken = '';
    let pages = 0;
    do {
      const page = await client.listPictures({ pageSize: 2, pageToken });
      seen.push(...page.pictureIds);
      pageToken = page.nextPageToken;
      pages += 1;
    } while (pageToken !== '');
    expect(seen).toEqual(ids);
    expect(pages).toBe(3);
  });
});

describe('the fake store: delete', () => {
  it('erases every object and counts them; again, or for an unknown id, it answers 0', async () => {
    const store = new FakePictureStore();
    const client = clientOf(store);
    const id = randomUUID();
    await put(client, id, png(40, 30));
    expect((await client.deletePicture({ pictureId: id })).objectsDeleted).toBe(6);
    expect(store.objects.size).toBe(0);
    expect((await client.deletePicture({ pictureId: id })).objectsDeleted).toBe(0);
    expect((await client.deletePicture({ pictureId: randomUUID() })).objectsDeleted).toBe(0);
    expect(await refusal(read(client, id))).toBe('NotFound NOT_FOUND');
  });

  it('erases and counts the files left without a manifest', async () => {
    const store = new FakePictureStore();
    const id = randomUUID();
    store.leavePieces('nwfl', id);
    expect(await refusal(read(clientOf(store), id))).toBe('NotFound NOT_FOUND');
    expect((await clientOf(store).deletePicture({ pictureId: id })).objectsDeleted).toBe(2);
    expect(store.objects.size).toBe(0);
  });

  it('stops a put that is still running: nothing of it is there after the delete has answered', async () => {
    const store = new FakePictureStore();
    const client = clientOf(store);
    const id = randomUUID();
    store.slowMs = 80;
    const running = refusal(put(client, id, png(40, 30)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    store.slowMs = 0;
    expect((await client.deletePicture({ pictureId: id })).objectsDeleted).toBe(0);
    expect(await running).toBe('FailedPrecondition STOPPED_BY_DELETE');
    expect(store.objects.size).toBe(0);
  });

  it('refuses a late retry while it still knows the erase; after a restart the retry brings the picture back', async () => {
    const store = new FakePictureStore();
    const client = clientOf(store);
    const id = randomUUID();
    await put(client, id, png(40, 30));
    await client.deletePicture({ pictureId: id });
    expect(await refusal(put(client, id, png(40, 30)))).toBe('FailedPrecondition STOPPED_BY_DELETE');
    store.restart();
    expect(await refusal(put(client, id, png(40, 30)))).toBe('ok');
  });
});

describe('the fake store: switches', () => {
  it('slow: a put past its deadline leaves no picture', async () => {
    const store = new FakePictureStore();
    store.slowMs = 200;
    expect(await refusal(put(clientOf(store), randomUUID(), png(40, 30), {}, { timeoutMs: 30 }))).toMatch(/^DeadlineExceeded /);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(store.objects.size).toBe(0);
  });

  it('timed out: the store itself gives up on a picture', async () => {
    const store = new FakePictureStore();
    store.timesOut = true;
    expect(await refusal(put(clientOf(store), randomUUID(), png(40, 30)))).toBe('DeadlineExceeded TIMED_OUT');
    expect(store.objects.size).toBe(0);
  });

  it('one at a time: a second put waits, then is told to try again', async () => {
    const store = new FakePictureStore();
    const client = clientOf(store);
    store.slowMs = 100;
    store.waitMs = 20;
    const [first, second] = await Promise.all([refusal(put(client, randomUUID(), png(40, 30))), refusal(put(client, randomUUID(), png(50, 30)))]);
    expect([first, second].sort()).toEqual(['Unavailable UNAVAILABLE', 'ok']);
    store.waitMs = 1_000;
    store.slowMs = 20;
    expect(await Promise.all([refusal(put(client, randomUUID(), png(40, 30))), refusal(put(client, randomUUID(), png(50, 30)))])).toEqual(['ok', 'ok']);
  });

  it('unavailable: every call, until it is switched back, and nothing is done', async () => {
    const store = new FakePictureStore();
    const client = clientOf(store);
    const id = randomUUID();
    await put(client, id, png(40, 30));
    store.unavailable = true;
    const again = 'Unavailable UNAVAILABLE';
    expect(await refusal(put(client, randomUUID(), png(40, 30)))).toBe(again);
    expect(await refusal(read(client, id))).toBe(again);
    expect(await refusal(client.deletePicture({ pictureId: id }))).toBe(again);
    expect(await refusal(client.listPictures({}))).toBe(again);
    store.unavailable = false;
    expect((await client.listPictures({})).pictureIds).toEqual([id]);
  });

  it('the write succeeded but the answer was lost: once, and the repeat is told the truth', async () => {
    const store = new FakePictureStore();
    const client = clientOf(store);
    const id = randomUUID();
    store.loseNextAnswer = 'put';
    expect(await refusal(put(client, id, png(40, 30)))).toBe('Unavailable UNAVAILABLE');
    expect((await client.listPictures({})).pictureIds).toEqual([id]);
    expect((await put(client, id, png(40, 30))).renditions).toHaveLength(5);
    expect(store.puts).toBe(1);
    store.loseNextAnswer = 'delete';
    expect(await refusal(client.deletePicture({ pictureId: id }))).toBe('Unavailable UNAVAILABLE');
    expect((await client.deletePicture({ pictureId: id })).objectsDeleted).toBe(0);
  });

  it('wrong sizes: a put that answers four copies, and a read whose bytes are not what its info says', async () => {
    const store = new FakePictureStore();
    const client = clientOf(store);
    const id = randomUUID();
    store.wrongSizes = true;
    expect((await put(client, id, png(40, 30))).renditions).toHaveLength(4);
    const got = await read(client, id);
    expect(BigInt(got.body.length)).not.toBe(got.info.sizeBytes);
    store.wrongSizes = false;
    expect((await put(client, id, png(40, 30))).renditions).toHaveLength(5);
  });
});

describe('the fake store over real gRPC', () => {
  it('gives the same answers and the same whole status message on the wire', async () => {
    const store = new FakePictureStore();
    const server = http2.createServer(createConnectHandler({ routes: store.routes('nwfl') }));
    try {
      const client = createClient(PictureStoreService, createGrpcTransport({ baseUrl: await listen(server) }));
      const id = randomUUID();
      expect((await put(client, id, jpeg(400, 300))).renditions).toHaveLength(5);
      expect((await read(client, id, Rendition.JPEG_2048)).info).toMatchObject({ width: 400, height: 300, mimeType: 'image/jpeg' });
      expect(await refusal(put(client, randomUUID(), animatedPng(40, 30)))).toBe('InvalidArgument ANIMATED');
      expect(await refusal(read(client, randomUUID()))).toBe('NotFound NOT_FOUND');
    } finally {
      await closeHard(server);
    }
  });
});
