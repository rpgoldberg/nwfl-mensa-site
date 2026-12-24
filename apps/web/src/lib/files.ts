// /documents/<id>.pdf (REDACT R3c): a PDF streamed from the API as the public may
// have it (the API picks the redacted copy, or the original when nothing is
// withheld). Inline, under the name the API built from the redacted title,
// kept only when it is plain ASCII; otherwise the file's id. The cache rule is
// the site's (server/policy.mjs): the reader's browser only, briefly, when
// anonymous (CACHEPREF: a member gets another copy at the same URL), never
// stored with a session cookie, never stored for a 404 or a 503.
// A14: with a signed-in reader, the file is read with their token (a member
// gets the members copy), and the PDF itself says private, no-store, which
// the site policy keeps. A file the reader may not have is the same 404 as a
// missing one, byte for byte, and not ready is the public's answer too.
// PDFVIEW: { download: true } (the reader's Download, ?download=1) answers the
// same file as an attachment under the same name; nothing else changes.
// person: who is signed in, whether or not `as` is there to send: they have the signed-in readers' places
// (file-places.ts, file-room.ts), and what they are served is the same. visitor: the address of one who is not.
// An issue whose first month is a year ago or more says noindex, so search engines leave it out.
import { oldIssueFile } from '../data/issues';
import type { LiveData } from '../data/live';
import { logEntry } from '../../server/log.mjs';
import { UNNAMED_VISITOR } from '../../server/visitor.mjs';
import { ApiBusy, ApiUnavailable, type HeadRead, type Reader } from './api/client';
import { todayCentral } from './calendar';
import type { Asker } from './file-room';
import { BUSY_HEADERS, BUSY_TEXT, headOnly, pdfAnswer, readerGone } from './pdf-answer';
import { type Opened, openFile, openOwn } from './shared-files';

export const NOT_READY_TEXT = 'This file is being prepared; try again in a minute.';
const SAFE_NAME = /^[a-z0-9][a-z0-9-]{0,79}\.pdf$/;

/** A plain page: the site's text only, readable without the site's styles. */
function page(status: number, title: string, text: string, extra: Record<string, string> = {}): Response {
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} | Northwest Florida Mensa</title></head>
<body><main><h1>${title}</h1><p>${text}</p><p><a href="/">Go to the home page</a></p></main></body>
</html>
`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', ...extra } });
}

const unavailable = () => page(503, 'File temporarily unavailable', 'This file is temporarily unavailable. Please try again later.');
const busy = () => page(503, 'Please wait a minute', BUSY_TEXT, BUSY_HEADERS);
const notFound = () => page(404, 'No such file', 'There is no file at this address. It may have been moved or taken down.');

export interface Serve {
  download?: boolean;
  /** Who is signed in (the session's subject), whether or not `as` is there to send. */
  person?: string | undefined;
  /** The visitor's address (server/visitor.mjs), when nobody is. */
  visitor?: string;
  /** Aborted when the reader leaves; the request's own connection when not given. */
  gone?: AbortSignal | undefined;
}

/** Whether any request since the start has named its visitor's address over the tunnel, and whether the log was told that none has. */
const visitors = { named: false, told: false };

/**
 * Who the memory a file takes is counted against (file-room.ts): the person, or the visitor's address. A visitor
 * without one shares a share with all others like them. But while nobody at all has been named, something is amiss on
 * our side, not theirs: then visitors have only their part of the whole, together, and the log says so once.
 */
export function askerOf(person: string | undefined, visitor = UNNAMED_VISITOR): Asker {
  if (visitor !== UNNAMED_VISITOR) visitors.named = true;
  if (person !== undefined) return { who: `person ${person}`, signedIn: true };
  if (!visitors.named && !visitors.told) {
    visitors.told = true;
    console.log(logEntry({ level: 'warn', msg: 'no request has named its visitor: files are shared out without a share for each address' }));
  }
  return { who: `address ${visitor}`, signedIn: false, shareless: !visitors.named };
}

/** For tests: as after a start. */
export const forgetVisitors = (): void => void Object.assign(visitors, { named: false, told: false });

export async function serveFile(live: Pick<LiveData, 'file' | 'fileHead'> | undefined, id: string | undefined, as?: Reader, { download = false, person, visitor, gone = readerGone() }: Serve = {}): Promise<Response> {
  if (live === undefined || id === undefined) return notFound();
  const asker = askerOf(person, visitor);
  const headers = (file: { size: number; filename: string }) => ({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${SAFE_NAME.test(file.filename) ? file.filename : `${id}.pdf`}"`,
    'Content-Length': String(file.size),
    // Always the whole file: each part of one would be a request of its own.
    'Accept-Ranges': 'none',
    'X-Content-Type-Options': 'nosniff',
    ...(oldIssueFile(file.filename, todayCentral(new Date())) ? { 'X-Robots-Tag': 'noindex' } : {}),
    ...(as === undefined ? {} : { 'Cache-Control': 'private, no-store' }),
  });
  const read = () => live.file(id, as, { signedIn: person !== undefined });
  try {
    let unnamed = false;
    const head = async (): Promise<HeadRead> => {
      const named = await live.fileHead(id, as, { signedIn: person !== undefined });
      if (named.kind !== 'unnamed') return named;
      unnamed = true;
      return { kind: 'not_ready' };
    };
    if (headOnly()) {
      const named = await head();
      if (!unnamed) return named.kind === 'pdf' ? new Response(null, { status: 200, headers: headers(named) }) : other(named.kind);
      const file = await read();
      if (file.kind !== 'pdf') return other(file.kind);
      await file.body.cancel().catch(() => undefined);
      return new Response(null, { status: 200, headers: headers(file) });
    }
    let file: Opened = await openFile({ id, head, read }, asker, gone);
    if (unnamed) {
      const own = await read();
      file = own.kind === 'pdf' ? await openOwn(own, asker, gone) : own;
    }
    return file.kind === 'pdf' ? pdfAnswer(file, headers(file)) : other(file.kind);
  } catch (error) {
    if (error instanceof ApiBusy) return busy();
    if (error instanceof ApiUnavailable) return unavailable();
    throw error;
  }
}

/** The page for anything that is no file. One who left is answered too: nobody reads it. */
function other(kind: Exclude<Opened['kind'], 'pdf'>): Response {
  if (kind === 'not_found') return notFound();
  if (kind === 'not_ready') return page(503, 'File not ready yet', NOT_READY_TEXT, { 'Retry-After': '60' });
  return busy();
}
