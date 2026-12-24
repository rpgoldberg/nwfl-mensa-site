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
// signedIn: someone is signed in, whether or not `as` is there to send: they have the signed-in readers' places and
// memory (file-places.ts, pdf-answer.ts), and what they are served is the same.
// An issue whose first month is a year ago or more says noindex, so search engines leave it out.
import { oldIssueFile } from '../data/issues';
import type { LiveData } from '../data/live';
import { ApiBusy, ApiUnavailable, type Reader } from './api/client';
import { todayCentral } from './calendar';
import { BUSY_HEADERS, BUSY_TEXT, pdfAnswer } from './pdf-answer';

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

export async function serveFile(live: Pick<LiveData, 'file'> | undefined, id: string | undefined, as?: Reader, { download = false, signedIn = as !== undefined }: { download?: boolean; signedIn?: boolean } = {}): Promise<Response> {
  if (live === undefined || id === undefined) return notFound();
  let file;
  try {
    file = await live.file(id, as, { signedIn });
  } catch (error) {
    if (error instanceof ApiBusy) return busy();
    if (error instanceof ApiUnavailable) return unavailable();
    throw error;
  }
  if (file.kind === 'not_found') return notFound();
  if (file.kind === 'not_ready') return page(503, 'File not ready yet', NOT_READY_TEXT, { 'Retry-After': '60' });
  const filename = SAFE_NAME.test(file.filename) ? file.filename : `${id}.pdf`;
  const headers = {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
    'Content-Length': String(file.size),
    'X-Content-Type-Options': 'nosniff',
    ...(oldIssueFile(file.filename, todayCentral(new Date())) ? { 'X-Robots-Tag': 'noindex' } : {}),
    ...(as === undefined ? {} : { 'Cache-Control': 'private, no-store' }),
  };
  try {
    return (await pdfAnswer(file, headers, signedIn)) ?? busy();
  } catch (error) {
    if (error instanceof ApiUnavailable) return unavailable();
    throw error;
  }
}
