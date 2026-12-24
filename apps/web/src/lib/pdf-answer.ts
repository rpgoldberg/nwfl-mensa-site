// A PDF from the API, answered from memory at the reader's own pace.
//
// The file is read from the API as fast as it comes, so the API's call ends at once however slow the reader
// is; then it is written piece by piece, each once the reader has taken the one before. The bytes in memory are counted before they are read, against one total for every PDF
// answer: past it there is no answer, and the page says to try again. Signed-out readers may hold a part of
// it only. A reader who takes nothing for a while, or takes far too long, is let go; a closed connection
// gives its bytes back at once. The connection closes with the answer: its closing says that the reader has
// taken the end of the file. Each answer has its own bytes, read for that reader: nothing is shared or kept.
import type { ServerResponse } from 'node:http';
import { currentAnswer, headersOnly, readersConnection, takeBytes } from '../../server/answer.mjs';
import { logEntry } from '../../server/log.mjs';

const MIB = 1024 * 1024;
/** What all PDF answers may hold at once, and the part of it signed-out readers may. */
export const PDF_MEMORY = { all: 64 * MIB, signedOut: 44 * MIB };
/** A reader who takes nothing for this long is let go (patience says more). */
export const IDLE_MS = 30_000;
/** Every reader has this long for the whole file, and longer for a big one (wholeTime). */
export const WHOLE_MS = 5 * 60_000;
/**
 * What a reader takes shows here only in large steps, and at the end of a file not at all. So a slow but
 * steady reader, at SLOWEST bytes a second, is given the time for one step, or for the whole file at its
 * end, on top of IDLE_MS.
 */
const SLOWEST = 20 * 1024;
const STEP = 1.5 * MIB;
/** How long a reader of `size` bytes may seem to take nothing. */
export const patience = (size: number, last = false) => IDLE_MS + ((last ? size : Math.min(size, STEP)) / SLOWEST) * 1000;
/** How long a reader has for the whole of a file of `size` bytes: what one at SLOWEST needs, never less than WHOLE_MS. */
export const wholeTime = (size: number) => Math.max(WHOLE_MS, IDLE_MS + (size / SLOWEST) * 1000);
/** What is written at once. */
const PIECE = 64 * 1024;

export const BUSY_TEXT = 'Many people are reading right now. Please try again in a minute.';
export const BUSY_HEADERS = { 'Retry-After': '30' };

let held = 0;
let heldSignedOut = 0;

/** The bytes PDF answers hold now (for tests and measurement). */
export const pdfBytesHeld = () => ({ all: held, signedOut: heldSignedOut });

/** `size` bytes of the total, given back once with the function answered; or none. */
function reserve(size: number, signedIn: boolean): (() => void) | undefined {
  if (held + size > PDF_MEMORY.all || (!signedIn && heldSignedOut + size > PDF_MEMORY.signedOut)) return undefined;
  held += size;
  if (!signedIn) heldSignedOut += size;
  return () => {
    held -= size;
    if (!signedIn) heldSignedOut -= size;
  };
}

/** Once the reader has taken what was written, or left. */
function taken(answer: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const go = () => {
      answer.off('drain', go);
      answer.off('close', go);
      resolve();
    };
    answer.on('drain', go);
    answer.on('close', go);
  });
}

/**
 * The 200 answer for `file` with `headers`; undefined when there is no room for it now. A HEAD request gets
 * the headers alone, and the file is let go unread. A file that breaks off on its way from the API rejects,
 * as the API's own failure does: no part of it has been sent.
 */
export async function pdfAnswer(file: { size: number; body: ReadableStream<Uint8Array> }, headers: Record<string, string>, signedIn: boolean): Promise<Response | undefined> {
  const { size, body } = file;
  const answer = currentAnswer();
  const ok = (content: ReadableStream<Uint8Array> | null) => new Response(content, { status: 200, headers });
  const letGo = () => body.cancel().catch(() => undefined);
  if (answer && headersOnly(answer)) {
    await letGo();
    return ok(null);
  }
  // The visitor's own share first, then the total.
  const giveBack = answer && !takeBytes(answer, size) ? undefined : reserve(size, signedIn);
  if (giveBack === undefined) {
    await letGo();
    return undefined;
  }

  const socket = answer && readersConnection(answer);
  const source = body.getReader();
  let bytes: Buffer<ArrayBuffer> | undefined;
  let over = false;
  let idle: NodeJS.Timeout | undefined;
  /** The file's memory is given back now, not when the collector next runs: the connection is closed, or has it all. */
  const free = () => {
    if (answer) bytes?.buffer.transfer(0);
    bytes = undefined;
  };
  const done = () => {
    if (over) return;
    over = true;
    clearTimeout(idle);
    clearTimeout(whole);
    answer?.off('close', written);
    socket?.off('close', done);
    free();
    source.cancel().catch(() => undefined);
    giveBack();
  };
  const drop = (reason: string) => {
    console.log(logEntry({ level: 'info', msg: 'pdf reader let go', reason }));
    // Reset, not closed: what the connection still holds goes with it. Its closing then gives the bytes back.
    if (socket) socket.resetAndDestroy();
    else done();
  };
  const whole = setTimeout(drop, wholeTime(size), 'too long');
  const waitForReader = () => {
    clearTimeout(idle);
    idle = setTimeout(drop, patience(size), 'idle');
  };
  /** All is written: the memory is free, and the bytes count until the reader has taken the last of them. (Cut short, the connection closes too.) */
  const written = () => {
    if (!answer?.writableFinished) return;
    free();
    clearTimeout(idle);
    idle = setTimeout(drop, patience(size, true), 'idle');
  };
  if (answer && socket) {
    answer.setHeader('Connection', 'close');
    // Node would close its side as soon as all is written; this says so to the reader, and waits for theirs.
    socket.destroySoon = () => void socket.end();
    answer.once('close', written);
    // The socket too: an answer still waiting its turn on a connection is told nothing when that closes.
    socket.once('close', done);
    if (socket.destroyed) done();
  }

  try {
    // `bytes` from the start, so that a reader who leaves meanwhile gives them back; written to only while it is.
    bytes = over ? undefined : Buffer.allocUnsafeSlow(size);
    let at = 0;
    while (bytes) {
      const { done: end, value } = await source.read();
      if (end || !bytes) break;
      bytes.set(value, at);
      at += value.length;
    }
    // Never a byte the API did not send.
    if (!over && at !== size) throw new Error('the file is not the size its head said');
  } catch (error) {
    done();
    throw error;
  }

  let at = 0;
  if (!over) waitForReader();
  return ok(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (answer?.writableNeedDrain) await taken(answer);
          if (bytes === undefined) {
            // Let go. With an answer, its closing has already ended this stream; with none (a test), it ends here.
            if (!answer) controller.error(new Error('the reader was let go'));
            return;
          }
          waitForReader();
          const piece = bytes.subarray(at, at + PIECE);
          at += piece.length;
          if (piece.length > 0) controller.enqueue(piece);
          if (at < size) return;
          controller.close();
          // The last piece is still the reader's to take: the connection's closing gives the bytes back.
          if (!answer) done();
        },
        cancel() {
          if (!answer) done();
        },
      },
      { highWaterMark: 0 },
    ),
  );
}
