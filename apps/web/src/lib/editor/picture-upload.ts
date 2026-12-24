// One event picture from an officer's form (POST /officer-area/pictures/<set>/add).
//
// Astro caps every body it reads at 64 KiB (astro.config.mjs), and that stays so for every address. It reads nothing
// until a page asks for the body; the page of an upload never does. It takes Node's own request (server/answer.mjs), and
// only once it knows the officer and the set, and reads that here, past Astro's cap and within these:
//
//   Length  stated beforehand, and at most a picture of 20 MiB and the form around it;
//   Memory  one buffer of that length, for one picture at a time in the whole server (UploadPlace);
//   Time    IDLE_MS without a byte, or WHOLE_MS in all, and the sender is given up.
//
// This is the one file under src that may read a body past Astro: test/body-limit.test.ts holds every other to that.
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';

/** Node's own request, for the one page that reads it. */
export type Incoming = IncomingMessage;
export const requestOf = (answer: ServerResponse): Incoming => answer.req;

/** The API's limit for a picture (apps/api/src/pictures/upload.ts). */
export const MAX_PICTURE_BYTES = 20 * 1024 * 1024;
/** What the form may add around the picture: its boundaries and the file's name. */
export const FORM_ROOM = 16 * 1024;
export const UPLOAD_TIMES = { idleMs: 20_000, wholeMs: 120_000 };
/** How much of a refused upload is read away, and for how long, so that the officer's browser reads the answer. */
export const DISCARD = { most: MAX_PICTURE_BYTES + FORM_ROOM, wholeMs: 60_000 };

export type UploadRefusal = 'no_length' | 'no_picture' | 'not_the_form' | 'too_large';

const BOUNDARY = /^multipart\/form-data;\s*boundary=(?:"([^"\r\n]{1,70})"|([^\s;"]{1,70}))\s*$/i;
const boundaryOf = (contentType: string | undefined): string | undefined => {
  const [, quoted, plain] = BOUNDARY.exec(contentType ?? '') ?? [];
  return quoted ?? plain;
};

/** The body's length as its head states it, or why it is not read. */
export function statedLength(headers: IncomingHttpHeaders): number | UploadRefusal {
  if (boundaryOf(headers['content-type']) === undefined) return 'not_the_form';
  const stated = headers['content-length'];
  if (stated === undefined || !/^\d+$/.test(stated)) return 'no_length';
  const length = Number(stated);
  if (length === 0) return 'no_picture';
  return length > MAX_PICTURE_BYTES + FORM_ROOM ? 'too_large' : length;
}

/** The one place of this server for a picture on its way through. */
export class UploadPlace {
  #holder: symbol | undefined;

  get taken(): boolean {
    return this.#holder !== undefined;
  }

  /** What gives the place back, or nothing while somebody has it. */
  take(): (() => void) | undefined {
    if (this.#holder !== undefined) return undefined;
    const mine = Symbol('upload');
    this.#holder = mine;
    return () => {
      if (this.#holder === mine) this.#holder = undefined;
    };
  }
}
export const uploadPlace = new UploadPlace();

/** Calls `each` with every piece until the body ends: true then, or why it did not. */
function read(req: IncomingMessage, each: (piece: Buffer) => boolean, { idleMs, wholeMs }: { idleMs: number; wholeMs: number }): Promise<true | 'left' | 'slow' | 'stopped'> {
  return new Promise((resolve) => {
    const finish = (how: true | 'left' | 'slow' | 'stopped') => {
      clearTimeout(idle);
      clearTimeout(whole);
      req.off('data', onData).off('end', onEnd).off('close', onClose);
      if (how !== true) req.pause();
      resolve(how);
    };
    const onData = (piece: Buffer) => {
      idle.refresh();
      if (!each(piece)) finish('stopped');
    };
    const onEnd = () => finish(true);
    const onClose = () => finish('left');
    const idle = setTimeout(() => finish('slow'), idleMs);
    const whole = setTimeout(() => finish('slow'), wholeMs);
    // A connection that breaks closes too; its error is no news then, and later neither.
    req.on('error', () => undefined);
    req.on('data', onData).on('end', onEnd).on('close', onClose);
    if (req.destroyed) finish('left');
  });
}

/** The body, `length` bytes as stated, or why it did not come. */
export async function receive(req: IncomingMessage, length: number, times = UPLOAD_TIMES): Promise<Buffer | 'left' | 'slow'> {
  const body = Buffer.allocUnsafe(length);
  let at = 0;
  const how = await read(
    req,
    (piece) => {
      if (at + piece.length > length) return false;
      at += piece.copy(body, at);
      return true;
    },
    times,
  );
  if (how === true && at === length) return body;
  return how === 'slow' ? 'slow' : 'left';
}

/** Reads a refused upload away, keeping nothing. Whether it came whole: if not, the connection cannot go on. */
export async function discard(req: IncomingMessage, { most, wholeMs } = DISCARD): Promise<boolean> {
  if (Number(req.headers['content-length'] ?? Infinity) > most) return false;
  return (await read(req, () => true, { idleMs: wholeMs, wholeMs })) === true;
}

const HEAD_MAX = 4096;
const PARTS_MAX = 10;
const NAME = /^content-disposition:\s*form-data;(?:.*;)?\s*name="picture"(?:;|\s*$)/im;
const FILE = /^content-disposition:.*;\s*filename\*?=/im;

/** The one picture in the form, as a view of `body`. Only what a browser sends for this one form is read: anything else is refused. */
export function pictureIn(body: Buffer, contentType: string | undefined): Buffer | UploadRefusal {
  const boundary = boundaryOf(contentType);
  if (boundary === undefined) return 'not_the_form';
  const line = Buffer.from(`--${boundary}`);
  const between = Buffer.from(`\r\n--${boundary}`);
  if (!body.subarray(0, line.length).equals(line)) return 'not_the_form';
  let picture: Buffer | undefined;
  let at = line.length;
  for (let parts = 0; parts <= PARTS_MAX; parts++) {
    const after = body.toString('latin1', at, at + 2);
    if (after === '--') return picture === undefined || picture.length === 0 ? 'no_picture' : picture.length > MAX_PICTURE_BYTES ? 'too_large' : picture;
    if (after !== '\r\n') return 'not_the_form';
    const headEnd = body.subarray(at, at + HEAD_MAX).indexOf('\r\n\r\n');
    if (headEnd < 0) return 'not_the_form';
    const head = body.toString('latin1', at + 2, at + headEnd);
    const start = at + headEnd + 4;
    // The boundary ends a part only where the form's next line, or its end, follows; a browser never picks one the file has.
    let end = body.indexOf(between, start);
    while (end >= 0 && !['\r\n', '--'].includes(body.toString('latin1', end + between.length, end + between.length + 2))) end = body.indexOf(between, end + 1);
    if (end < 0) return 'not_the_form';
    if (NAME.test(head) && FILE.test(head)) {
      if (picture !== undefined) return 'not_the_form';
      picture = body.subarray(start, end);
    }
    at = end + between.length;
  }
  return 'not_the_form';
}

/** An iPhone's own format (HEIC), by the file's first bytes. */
export const isHeic = (file: Buffer): boolean => /^ftyp(?:hei[cxms]|hev[cxms]|mif1|msf1)$/.test(file.toString('latin1', 4, 12));
