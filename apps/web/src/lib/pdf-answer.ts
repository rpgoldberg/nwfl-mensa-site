// A PDF answered from the copy in memory (shared-files.ts) at the reader's own pace.
//
// The copy is written piece by piece, each once the reader has taken the one before. A reader who takes nothing for
// a while, or takes far too long, is let go: soon when somebody waits whom that helps, and otherwise after a long time only. A closed connection gives its place back at once. The connection closes
// with the answer: its closing says that the reader has taken the end of the file.
import type { ServerResponse } from 'node:http';
import { currentAnswer, headersOnly, readersConnection, takeBytes, turnedAwaySince } from '../../server/answer.mjs';
import { logEntry } from '../../server/log.mjs';
import { ROOM } from './file-room';
import { type OpenFile, countLetGo, nextLetGo } from './shared-files';

/** A reader who takes nothing for this long, and keeps somebody waiting, is let go (patience says more). */
export const IDLE_MS = 30_000;
/**
 * A reader has at least this long for the whole file (wholeTime). A small one is with the connection at once, and what
 * a reader takes of it from there does not show here: so they have this long for its end too.
 */
export const LEAST_MS = 3 * 60_000;
/** The slowest steady reader who gets the whole of any file, in bytes a second. */
export const SLOWEST = 50_000;
/** What a reader takes shows here in steps: a steady one has the time for a step, or at the end for what the connection holds, on top of IDLE_MS. */
const STEP = 1.5 * 1024 * 1024;
/** How long a reader of `size` bytes may seem to take nothing. */
export const patience = (size: number, last = false) => IDLE_MS + (Math.min(size, last ? ROOM.connection : STEP) / SLOWEST) * 1000;
/** How long a reader has for the whole of a file of `size` bytes. */
export const wholeTime = (size: number) => Math.max(LEAST_MS, IDLE_MS + (size / SLOWEST) * 1000);
/** The same while nobody waits: for a reader who takes nothing, and for the whole of a file, at CALM_SLOWEST bytes a second. */
export const CALM_IDLE_MS = 5 * 60_000;
const CALM_SLOWEST = 8_000;
/** Somebody has waited this long before a reader is let go for them; and as often it is looked whether anybody waits. */
export const GRACE_MS = 5_000;
export const calmTime = (size: number) => Math.max(CALM_IDLE_MS, IDLE_MS + (size / CALM_SLOWEST) * 1000);
/** What is written at once. */
const PIECE = 64 * 1024;

export const BUSY_TEXT = 'Many people are reading right now. Please try again in a minute.';
export const BUSY_HEADERS = { 'Retry-After': '30' };

/** Aborted when the reader of the request being served leaves, whatever it is still waiting for; undefined with no request. */
export function readerGone(): AbortSignal | undefined {
  const answer = currentAnswer();
  const socket = answer && readersConnection(answer);
  if (socket === undefined) return undefined;
  const gone = new AbortController();
  if (socket.destroyed) gone.abort();
  else socket.once('close', () => gone.abort());
  return gone.signal;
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

/** Whether the request being served asks for the headers alone. */
export function headOnly(): boolean {
  const answer = currentAnswer();
  return answer !== undefined && headersOnly(answer);
}

/** The 200 answer for the open file with `headers`. It leaves the file when the connection closes. */
export function pdfAnswer(file: OpenFile, headers: Record<string, string>): Response {
  const { size, bytes } = file;
  const answer = currentAnswer();
  const socket = answer && readersConnection(answer);
  let over = false;
  let idle: NodeJS.Timeout | undefined;
  const done = () => {
    if (over) return;
    over = true;
    clearTimeout(idle);
    answer?.off('close', written);
    socket?.off('close', done);
    file.leave();
  };
  const drop = (reason: string) => {
    console.log(logEntry({ level: 'info', msg: 'pdf reader let go', reason }));
    countLetGo();
    // Reset, not closed: what the connection still holds goes with it. Its closing then gives the place back.
    if (socket) socket.resetAndDestroy();
    else done();
  };
  const began = performance.now();
  /** When the reader was last seen to take something, and whether all is with the connection since then. */
  let seen = began;
  let atEnd = false;
  const look = () => {
    const now = performance.now();
    const quiet = atEnd ? Math.max(seen + patience(size, true), began + LEAST_MS) : seen + patience(size);
    const strict = Math.min(quiet, began + wholeTime(size));
    const calm = Math.min(atEnd ? Infinity : seen + CALM_IDLE_MS, began + calmTime(size));
    const since = now < strict ? Infinity : Math.min(file.waitedOn() ?? Infinity, turnedAwaySince() ?? Infinity);
    // Past the time they have while somebody waits: from when they would be let go.
    const due = Math.max(since + GRACE_MS, nextLetGo());
    if (now >= Math.min(calm, due)) return drop(now - seen >= patience(size, atEnd) ? 'idle' : 'too long');
    idle = setTimeout(look, Math.min(calm, now < strict ? strict : Math.min(due, now + GRACE_MS)) - now);
  };
  const waitForReader = (last = false) => {
    seen = performance.now();
    atEnd = last;
    clearTimeout(idle);
    look();
  };
  /** All is written; the place is held until the reader has taken the last of it. (Cut short, the connection closes too.) */
  const written = () => {
    if (answer?.writableFinished) waitForReader(true);
  };
  waitForReader();
  if (answer && socket) {
    // Counted already (file-room.ts), and timed here: the server leaves this one out of its own large answers.
    takeBytes(answer, 0);
    answer.setHeader('Connection', 'close');
    // Node would close its side as soon as all is written; this says so to the reader, and waits for theirs.
    socket.destroySoon = () => void socket.end();
    answer.once('close', written);
    // The socket too: an answer still waiting its turn on a connection is told nothing when that closes.
    socket.once('close', done);
    if (socket.destroyed) done();
  }

  let at = 0;
  const content = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (answer?.writableNeedDrain) await taken(answer);
        if (!over) waitForReader();
        if (over) {
          // Let go. With an answer, its closing has already ended this stream; with none (a test), it ends here.
          if (!answer) controller.error(new Error('the reader was let go'));
          return;
        }
        const piece = bytes.subarray(at, at + PIECE);
        at += piece.length;
        // With no connection to close, the file is left before the last piece is taken: it goes as a copy.
        if (piece.length > 0) controller.enqueue(answer ? piece : Uint8Array.from(piece));
        if (at < size) return;
        controller.close();
        // The last piece is still the reader's to take: the connection's closing gives the place back.
        if (!answer) done();
      },
      cancel() {
        if (!answer) done();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(content, { status: 200, headers });
}
