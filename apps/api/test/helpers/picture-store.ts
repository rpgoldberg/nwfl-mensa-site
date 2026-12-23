// ============================================================================
// A fake picture store for the tests: media.pictures.v1 in memory, with the
// contract's answers and refusals. One FakePictureStore is one bucket;
// `routes(tenant)` is what a caller with that identity reaches, so two tenants
// of one bucket are two calls of it.
//
// What it does not do: it decodes nothing. It reads a picture's type and size
// from its header, and what it keeps are stand-in bytes of the right type mark
// and a steady length, not pictures a browser could show. It does not turn a
// picture by its rotation mark, so a turned one keeps the size in its header.
//
// Two answers the contract leaves open, chosen here: a call that breaks the
// form (no head, a chunk over 64 KiB, an id that is no UUID) is refused as
// MALFORMED_REQUEST, and a put stopped by a delete is told UNAVAILABLE.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { PictureStoreService, type PutPictureRequest, type PutPictureResponse, PutPictureResponseSchema, Rendition, type RenditionInfo, RenditionInfoSchema } from '../../src/gen/media/pictures/v1/picture_store_pb.js';

export const MAX_CHUNK = 64 * 1024;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_PIXELS = 50_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PIPELINE = 'fake-1';

/** The five copies: the longest edge and the type of each, and the length of its stand-in bytes. */
const COPIES = [
  { rendition: Rendition.WEBP_512, edge: 512, mime: 'image/webp', length: 20_000 },
  { rendition: Rendition.WEBP_1024, edge: 1024, mime: 'image/webp', length: 60_000 },
  { rendition: Rendition.WEBP_1600, edge: 1600, mime: 'image/webp', length: 140_000 },
  { rendition: Rendition.JPEG_1024, edge: 1024, mime: 'image/jpeg', length: 90_000 },
  { rendition: Rendition.JPEG_2048, edge: 2048, mime: 'image/jpeg', length: 200_000 },
] as const;

const sha = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();
const refuse = (code: Code, name: string): ConnectError => new ConnectError(name, code);
const invalid = (name: string): ConnectError => refuse(Code.InvalidArgument, name);
const malformed = (): ConnectError => invalid('MALFORMED_REQUEST');
const tryAgain = (): ConnectError => refuse(Code.Unavailable, 'UNAVAILABLE');
const notFound = (): ConnectError => refuse(Code.NotFound, 'NOT_FOUND');

/** The messages of one put, as a caller sends them: the head, then the bytes in chunks. `head` states something untrue. */
// eslint-disable-next-line @typescript-eslint/require-await -- a stream of messages already made
export async function* putParts(pictureId: string, bytes: Uint8Array, head: { sizeBytes?: bigint; sha256?: Uint8Array } = {}) {
  yield { part: { case: 'head' as const, value: { pictureId, sizeBytes: head.sizeBytes ?? BigInt(bytes.length), sha256: head.sha256 ?? sha(bytes) } } };
  for (let at = 0; at < bytes.length; at += MAX_CHUNK) yield { part: { case: 'chunk' as const, value: bytes.subarray(at, at + MAX_CHUNK) } };
}

interface Size {
  width: number;
  height: number;
}

/** A read past the end of a header is a picture that cannot be read. */
function decoded(read: () => Size | undefined): Size {
  let size: Size | undefined;
  try {
    size = read();
  } catch {
    size = undefined;
  }
  if (size === undefined || size.width < 1 || size.height < 1) throw invalid('UNDECODABLE');
  return size;
}

function jpegSize(bytes: Buffer): Size | undefined {
  for (let at = 2; ; at += 2 + bytes.readUInt16BE(at + 2)) {
    const marker = bytes.readUInt8(at + 1);
    if (marker >= 0xc0 && marker <= 0xc2) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
  }
}

function webpSize(bytes: Buffer): Size | undefined {
  // Only the extended header, which the tests' own WebP has.
  return bytes.toString('latin1', 12, 16) === 'VP8X' ? { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 } : undefined;
}

function heicSize(bytes: Buffer): Size | undefined {
  const box = bytes.indexOf('ispe', 0, 'latin1');
  return box < 0 ? undefined : { width: bytes.readUInt32BE(box + 8), height: bytes.readUInt32BE(box + 12) };
}

/** The picture's size, by its content; a refusal for every kind the store does not take. */
function inspect(bytes: Buffer, heicAllowed: boolean): Size {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return decoded(() => jpegSize(bytes));
  if (bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
    const size = decoded(() => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }));
    const moves = bytes.indexOf('acTL', 0, 'latin1');
    if (moves >= 0 && moves < bytes.indexOf('IDAT', 0, 'latin1')) throw invalid('ANIMATED');
    return size;
  }
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    const size = decoded(() => webpSize(bytes));
    if ((bytes.readUInt8(20) & 0x02) !== 0) throw invalid('ANIMATED');
    return size;
  }
  if (heicAllowed && ['ftypheic', 'ftypheix'].includes(bytes.toString('latin1', 4, 12))) return decoded(() => heicSize(bytes));
  throw invalid('UNSUPPORTED_FORMAT');
}

/** Stand-in bytes for one copy: its type's mark, then a pattern made from the picture's hash. */
function standIn(source: Buffer, copy: (typeof COPIES)[number]): Buffer {
  const mark = copy.mime === 'image/webp' ? Buffer.from('RIFF\0\0\0\0WEBP', 'latin1') : Buffer.from([0xff, 0xd8, 0xff]);
  return Buffer.concat([mark, Buffer.alloc(copy.length - mark.length, sha(Buffer.concat([source, Buffer.from([copy.rendition])])))]);
}

interface Manifest {
  sha256: Buffer;
  answer: PutPictureResponse;
}

export class FakePictureStore {
  /** The bucket: `<tenant>/<picture id>/<rendition>` and `<tenant>/<picture id>/manifest`. */
  readonly objects = new Map<string, Buffer>();
  /** Puts that stored a picture: a repeat stores nothing. */
  puts = 0;

  /** Every get, delete and list takes this long before it does anything; a put, before it writes. */
  slowMs = 0;
  /** Every call is refused with UNAVAILABLE and does nothing. */
  unavailable = false;
  /** Put answers one copy too few, and a read's info states a byte more than follows. What is stored is right. */
  wrongSizes = false;
  /** The next call of this kind does its work, and its answer is lost: the caller sees UNAVAILABLE. Once. */
  loseNextAnswer: 'put' | 'delete' | undefined;
  /** The store gives up on every picture. */
  timesOut = false;
  /** Whether the store can read HEIC. */
  heic = true;
  /** How long a second put waits for the first. */
  waitMs = 10_000;

  private readonly manifests = new Map<string, Manifest>();
  private readonly running = new Map<string, Set<AbortController>>();
  private busy: Promise<void> = Promise.resolve();

  /** The files of a put that was cut off: two copies and no manifest. */
  leavePieces(tenant: string, pictureId: string): void {
    for (const copy of COPIES.slice(0, 2)) this.objects.set(`${tenant}/${pictureId}/${copy.rendition}`, standIn(Buffer.from('cut off'), copy));
  }

  /** The service as a caller with this identity reaches it. */
  routes(tenant: string): (router: ConnectRouter) => void {
    return (router) => {
      router.service(PictureStoreService, {
        putPicture: async (requests, ctx) => {
          if (this.unavailable) throw tryAgain();
          // Running from its head on: a delete of the same id stops it, whatever it is doing.
          const stop = new AbortController();
          let key = '';
          const started = (id: string): void => {
            key = `${tenant}/${id}`;
            this.running.set(key, (this.running.get(key) ?? new Set()).add(stop));
          };
          let answer: PutPictureResponse;
          try {
            const sent = await receive(requests, started);
            answer = await this.oneAtATime(() => this.store(key, sent, () => stop.signal.aborted || ctx.signal.aborted));
          } finally {
            this.running.get(key)?.delete(stop);
          }
          this.mayLose('put');
          return this.wrongSizes ? create(PutPictureResponseSchema, { ...answer, renditions: answer.renditions.slice(0, 4) }) : answer;
        },
        getRendition: async function* (this: FakePictureStore, { pictureId, rendition }: { pictureId: string; rendition: Rendition }, ctx: { signal: AbortSignal }) {
          await this.answering(ctx.signal);
          if (!UUID.test(pictureId) || !COPIES.some((copy) => copy.rendition === rendition)) throw malformed();
          const info = this.manifests.get(`${tenant}/${pictureId}`)?.answer.renditions.find((one) => one.rendition === rendition);
          const body = this.objects.get(`${tenant}/${pictureId}/${rendition}`);
          if (info === undefined || body === undefined) throw notFound();
          yield { part: { case: 'info' as const, value: this.wrongSizes ? create(RenditionInfoSchema, { ...info, sizeBytes: info.sizeBytes + 1n }) : info } };
          for (let at = 0; at < body.length; at += MAX_CHUNK) yield { part: { case: 'chunk' as const, value: body.subarray(at, at + MAX_CHUNK) } };
        }.bind(this),
        deletePicture: async ({ pictureId }, ctx) => {
          if (!UUID.test(pictureId)) throw malformed();
          await this.answering(ctx.signal);
          for (const put of this.running.get(`${tenant}/${pictureId}`) ?? []) put.abort();
          const objectsDeleted = this.erase(`${tenant}/${pictureId}`);
          this.mayLose('delete');
          return { objectsDeleted };
        },
        listPictures: async ({ pageSize, pageToken }, ctx) => {
          await this.answering(ctx.signal);
          const size = Math.min(pageSize > 0 ? pageSize : 100, 1000);
          const ids = [...this.manifests.keys()].filter((key) => key.startsWith(`${tenant}/`)).map((key) => key.slice(tenant.length + 1)).sort();
          const from = ids.filter((id) => id > pageToken);
          const page = from.slice(0, size);
          return { pictureIds: page, nextPageToken: from.length > size ? (page.at(-1) as string) : '' };
        },
      });
    };
  }

  private async answering(signal: AbortSignal): Promise<void> {
    if (this.unavailable) throw tryAgain();
    if (this.slowMs > 0) await pause(this.slowMs, undefined, { signal });
  }

  private mayLose(kind: 'put' | 'delete'): void {
    if (this.loseNextAnswer !== kind) return;
    this.loseNextAnswer = undefined;
    throw tryAgain();
  }

  private erase(key: string): number {
    this.manifests.delete(key);
    const mine = [...this.objects.keys()].filter((name) => name.startsWith(`${key}/`));
    for (const name of mine) this.objects.delete(name);
    return mine.length;
  }

  private async oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const before = this.busy;
    let done = (): void => undefined;
    const turn = new Promise<void>((resolve) => (done = resolve));
    this.busy = before.then(() => turn);
    const mine = await Promise.race([before.then(() => true), pause(this.waitMs, false)]);
    try {
      if (!mine) throw tryAgain();
      return await work();
    } finally {
      done();
    }
  }

  private async store(key: string, { id, bytes, sha256 }: Sent, stopped: () => boolean): Promise<PutPictureResponse> {
    const known = this.manifests.get(key);
    if (known !== undefined) {
      if (!known.sha256.equals(sha256)) throw refuse(Code.AlreadyExists, 'ALREADY_EXISTS');
      return known.answer;
    }
    const { width, height } = inspect(bytes, this.heic);
    if (width * height > MAX_PIXELS) throw invalid('TOO_MANY_PIXELS');
    if (this.timesOut) throw refuse(Code.DeadlineExceeded, 'TIMED_OUT');
    if (this.slowMs > 0) await pause(this.slowMs);
    if (stopped()) throw tryAgain();
    // From here to the manifest nothing waits, so no delete comes between.
    const renditions = COPIES.map((copy): RenditionInfo => {
      const body = standIn(sha256, copy);
      const scale = Math.min(1, copy.edge / Math.max(width, height));
      this.objects.set(`${key}/${copy.rendition}`, body);
      return create(RenditionInfoSchema, {
        rendition: copy.rendition,
        mimeType: copy.mime,
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
        sizeBytes: BigInt(body.length),
        sha256: sha(body),
      });
    });
    const answer = create(PutPictureResponseSchema, { pictureId: id, renditions, pipelineVersion: PIPELINE });
    this.objects.set(`${key}/manifest`, sha256);
    this.manifests.set(key, { sha256, answer });
    this.puts += 1;
    return answer;
  }
}

interface Sent {
  id: string;
  bytes: Buffer;
  sha256: Buffer;
}

/** A put's messages, checked for their form, their number of bytes and their hash. */
async function receive(requests: AsyncIterable<PutPictureRequest>, started: (id: string) => void): Promise<Sent> {
  let head: { pictureId: string; sizeBytes: bigint; sha256: Uint8Array } | undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const { part } of requests) {
    if (part.case === 'head') {
      if (head !== undefined || !UUID.test(part.value.pictureId)) throw malformed();
      head = part.value;
      started(head.pictureId);
      if (head.sizeBytes > BigInt(MAX_BYTES)) throw invalid('TOO_MANY_BYTES');
      continue;
    }
    if (head === undefined || part.case !== 'chunk' || part.value.length > MAX_CHUNK) throw malformed();
    total += part.value.length;
    if (total > MAX_BYTES) throw invalid('TOO_MANY_BYTES');
    chunks.push(part.value);
  }
  if (head === undefined) throw malformed();
  const bytes = Buffer.concat(chunks);
  const sha256 = sha(bytes);
  if (BigInt(total) !== head.sizeBytes || !sha256.equals(Buffer.from(head.sha256))) throw invalid('HASH_MISMATCH');
  return { id: head.pictureId, bytes, sha256 };
}
