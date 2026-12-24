// PDFVIEW: /read/<id>, an issue read inside the site (src/pages/read/[id].astro,
// public/scripts/viewer.js). The page never chooses a copy: the browser fetches
// the same-origin /documents/<id>.pdf with the reader's cookies, and the site
// serves whatever copy the API gives that reader (src/lib/files.ts). Here the
// page only learns, from the file's head and never its bytes, whether the
// reader may have the file at all (else the same 404 as a missing file) and
// which copy it is: the public's, or one with more in it than the public's (a
// members copy, or a member's or officer's copy of a public file), so the page
// can say so. Every path it gives is built from the id, a
// file id or nothing; no URL ever comes from the query.
import type { FileOptions, LiveData } from '../data/live';
import { ApiBusy, type FileRead, type HeadRead, type Reader } from './api/client';
import { readerGone } from './pdf-answer';
import { WAIT_MS, patiently } from './shared-files';

/** Above a list with public copies in it, for a reader without the members copies. True whatever else the site holds, so it tells nothing of an issue for members only. */
export const PUBLIC_COPY = 'Public copies: some personal details are hidden for privacy. Members who sign in see the full issues, and may find more here.';
/** A member's view, on an issue the API gave this reader as a public copy alone: its own short line, in its card or row. */
export const PUBLIC_COPY_ONLY = 'Public copy only';
export const MEMBERS_COPY = 'Members copy';
/** W-LOOK3: on /read, the public copy's pill, and the short line beside it ("sign in" its link where sign-in works). */
export const PUBLIC_TAG = 'Public copy';
export const PUBLIC_TAG_NOTE = 'Members can sign in for the full issue';
export const NEEDS_SCRIPT = 'Reading the issue on this page needs JavaScript, which is off or blocked. You can still open it in another app, or download it.';

/**
 * DARKPDF-IMAGES: whether the reader sorts each picture for the dark view (public/scripts/viewer-picture.js), from
 * the server's READER_PICTURES, which the deploy sets; on only when it is exactly "sort". Off, the reader is as it
 * was: PdfReader.astro writes no data-pictures and the script loads nothing more.
 */
export function picturesSorted(env: Record<string, string | undefined>): boolean {
  return env['READER_PICTURES'] === 'sort';
}

const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type Copy = 'public' | 'members';
export type ReadView = { kind: 'not_found' } | { kind: 'not_ready' } | ({ kind: 'ok'; copy: Copy; filename: string } & ReturnType<typeof readPaths>);

/** The file the reader shows, the same file to download, and the reader's own page. */
export function readPaths(id: string): { pdf: string; download: string; read: string } {
  return { pdf: `/documents/${id}.pdf`, download: `/documents/${id}.pdf?download=1`, read: `/read/${id}` };
}

const FILE_PATH = /^\/documents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pdf$/;

/** Where /news sends a reader for a file: /read/<id> for /documents/<id>.pdf, and the file itself for anything else. */
export function readerPath(href: string): string {
  const id = FILE_PATH.exec(href)?.[1];
  return id === undefined ? href : readPaths(id).read;
}

/** The head was enough: the bytes are let go unread. */
async function letGo(read: FileRead): Promise<void> {
  if (read.kind !== 'pdf') return;
  try {
    await read.body.cancel();
  } catch {
    // Nothing was waiting on it.
  }
}

/**
 * What /read/<id> shows this reader: their copy and which it is, not ready, or not found. A signed-in
 * reader's copy is the public's when the public may have the same file; otherwise it is a members copy.
 * The API being unavailable is let through (ApiUnavailable), for the page to say so; a token it refused is
 * told to `onTokenRefused`. `signedIn`: someone is signed in, whether or not `as` is there to send (LiveData.file).
 */
export async function readView(live: Pick<LiveData, 'file' | 'fileHead'> | undefined, id: string | undefined, as: Reader | undefined, { signedIn = as !== undefined, onTokenRefused }: FileOptions = {}, ms = WAIT_MS, gone = readerGone()): Promise<ReadView> {
  const until = Date.now() + ms;
  if (live === undefined || id === undefined || !FILE_ID.test(id)) return { kind: 'not_found' };
  /** Its head; an older API has none to ask for, and the file is let go at its own. */
  const headOf = async (reader: Reader | undefined, options: FileOptions): Promise<FileRead | HeadRead> => {
    const head = await live.fileHead(id, reader, options);
    if (head.kind !== 'unnamed') return head;
    const file = await live.file(id, reader, options);
    await letGo(file);
    return file;
  };
  const mine = await patiently(() => headOf(as, { signedIn, onTokenRefused }), until, () => gone?.aborted ?? false);
  if (mine.kind !== 'pdf') return { kind: mine.kind };
  let copy: Copy = 'public';
  if (as !== undefined) {
    // The public's copy of the same file, by its head: the reader's is the public's only when the public
    // has it too, under the same name, at the same size and with the same hash. Otherwise it is a members copy, or a member's
    // or an officer's own copy of a public file, with more in it than the public's: never "public".
    // With no room at the API for that look, the page still opens, and the copy is not called public.
    const publics = await headOf(undefined, { signedIn: true }).catch((error: unknown) => {
      if (error instanceof ApiBusy) return undefined;
      throw error;
    });
    if (publics?.kind !== 'pdf' || publics.size !== mine.size || publics.sha256 !== mine.sha256 || publics.filename !== mine.filename) copy = 'members';
  }
  return { kind: 'ok', copy, filename: mine.filename, ...readPaths(id) };
}
