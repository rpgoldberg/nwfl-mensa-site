// /pictures/<id>/<size>: a picture's bytes, as the API lets this reader have them now.
//
//   Asked     the API is asked for every request, with the reader's own token, and only its answer decides. The
//             site remembers no picture and no answer. Whatever a reader may not have, for whatever reason, is one
//             and the same 404 page.
//   Kept      a picture for everyone stays a minute in the reader's own browser, a signed-in reader's too, and in
//             no cache between (server/policy.mjs); a members' picture is kept nowhere.
//   304       what the browser has already is told to the API, and the API alone says that it is unchanged: a
//             picture taken down since is a 404.
//   Waiting   for a place and for memory (picture-room.ts), and a moment when the API has no place: a wait is no
//             error, up to WAIT_MS. After each wait the API is asked anew.
//   Memory    the copy counts until its reader has it (whenTaken, server/answer.mjs), as Astro's adapter writes it
//             without waiting for them. Each reader has a set time for it (PATIENCE_MS, SLOWEST).
//   Names     the address has no file ending, on purpose: a cache at the edge keeps files by their ending.
import type { ServerResponse } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { readersConnection, takeBytes, whenTaken } from '../../server/answer.mjs';
import { PRIVATE_CACHE } from '../../server/policy.mjs';
import { ApiTokenRefused, ApiUnavailable, PICTURE_SIZES, type PictureInfo, type PictureOptions, type PictureRead, type PictureSizeName, type Reader } from './api/client';
import { type PictureRoom, type Who } from './picture-room';

/** The longest a reader waits before their picture is fetched. */
export const WAIT_MS = 20_000;
/** A reader has this long for a picture, and the time one at SLOWEST bytes a second needs. */
const PATIENCE_MS = 15_000;
const SLOWEST = 20 * 1024;

export interface PictureDeps {
  live: { picture(id: string, size: PictureSizeName, as: Reader | undefined, options: PictureOptions): Promise<PictureRead> } | undefined;
  room: PictureRoom;
  /** Node's answer to this request (server/answer.mjs). */
  answer: ServerResponse | undefined;
  waitMs?: number;
}

export interface PictureAsked {
  id: string | undefined;
  size: string | undefined;
  reader: Reader | undefined;
  /** The signed-in person, however many tabs and devices they have. */
  person: string | undefined;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function page(status: number, title: string, text: string, headers: Record<string, string>): Response {
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} | Northwest Florida Mensa</title></head>
<body><main><h1>${title}</h1><p>${text}</p><p><a href="/">Go to the home page</a></p></main></body>
</html>
`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store', ...headers } });
}
const notFound = () => page(404, 'No such picture', 'There is no picture at this address.', {});
const later = () => page(503, 'Picture temporarily unavailable', 'This picture is temporarily unavailable. Please try again in a minute.', { 'Retry-After': '30' });

/** What the reader says they have: the first mark that can be one of ours, a picture's sha256. */
const known = (header: string | null): string | undefined => /"([0-9a-f]{64})"/.exec(header ?? '')?.[1];

function headersOf(info: PictureInfo): Record<string, string> {
  return {
    'Accept-Ranges': 'none',
    'X-Robots-Tag': 'noindex',
    'X-Content-Type-Options': 'nosniff',
    ...(info.membersOnly ? { 'Cache-Control': 'private, no-store' } : { 'Cache-Control': PRIVATE_CACHE, ETag: `"${info.sha256}"` }),
  };
}

/** Calls `giveBack` once the reader has the answer; ends it for one who takes too long. */
function untilTaken(answer: ServerResponse | undefined, size: number, giveBack: () => void): void {
  if (answer === undefined) return giveBack();
  const slow = setTimeout(() => (readersConnection(answer) ?? answer).destroy(), PATIENCE_MS + (size / SLOWEST) * 1000);
  whenTaken(answer, () => {
    clearTimeout(slow);
    giveBack();
  });
}

export async function servePicture({ live, room, answer, waitMs = WAIT_MS }: PictureDeps, { id, size, reader, person }: PictureAsked, request: Request): Promise<Response> {
  if (live === undefined || id === undefined || !ID.test(id) || !(PICTURE_SIZES as readonly (string | undefined)[]).includes(size)) return notFound();
  const { signal } = request;
  const headOnly = request.method === 'HEAD';
  const has = known(request.headers.get('if-none-match'));
  const until = performance.now() + waitMs;
  // The token goes only for an account in the group, as with every read (src/data/live.ts); without it, a visitor.
  let as = reader?.enrolee === true ? reader : undefined;
  let bytes = 0;
  // The visitor's own share, where the server counts one: one address leaves the pictures of the others room.
  let counted = answer === undefined;
  const share = (wanted: number) => (counted ||= takeBytes(answer as ServerResponse, wanted, 'pictures'));
  const moment = () => pause(100 + Math.random() * 300, undefined, { signal }).catch(() => undefined);
  for (;;) {
    // Its size is known by now: the API is asked again once the share has room for it.
    while (bytes > 0 && !share(bytes)) {
      await moment();
      if (signal.aborted || performance.now() >= until) return later();
    }
    const who: Who = as === undefined ? undefined : person;
    const place = await room.enter(who, { until, bytes, signal });
    if (place === undefined) return later();
    let held = place.held;
    let got: PictureRead;
    try {
      got = await live.picture(id, size as PictureSizeName, as, {
        known: has,
        signal,
        room: (wanted) => {
          if (headOnly) return false;
          if (wanted > bytes) {
            held?.();
            held = place.hold(wanted);
          }
          return held !== undefined && share(wanted);
        },
      });
    } catch (error) {
      held?.();
      if (error instanceof ApiTokenRefused && as !== undefined) {
        as = undefined;
        continue;
      }
      if (error instanceof ApiUnavailable) return later();
      throw error;
    } finally {
      place.leave();
    }
    if (got.kind === 'picture' && held !== undefined) {
      untilTaken(answer, got.bytes.length, held);
      return new Response(got.bytes as Uint8Array<ArrayBuffer>, { headers: { ...headersOf(got.info), 'Content-Type': got.info.type, 'Content-Length': String(got.info.size) } });
    }
    held?.();
    switch (got.kind) {
      case 'not_found':
        return notFound();
      case 'unchanged':
        return new Response(null, { status: 304, headers: headersOf(got.info) });
      case 'no_room':
        if (headOnly) return new Response(null, { headers: { ...headersOf(got.info), 'Content-Type': got.info.type, 'Content-Length': String(got.info.size) } });
        bytes = got.info.size;
        // Full here: the room says when. Past the visitor's own share: asked for above.
        continue;
      case 'busy':
        break;
      default:
        return later();
    }
    await moment();
    if (performance.now() >= until) return later();
  }
}
