// NEWS-RENDER R5a: the Editor's proof on the site. "Build proof" on the issue page posts the copy asked
// (members or public) to /officer-area/issues/<id>/proof, which queues it (ContentService BuildProof) and goes to
// the proof's own page, /officer-area/issues/<id>/proof/<job>. That page says where the proof stands, lists its
// warnings as notes (role="note", item 23), and, once it is done, shows it in the site's reader
// (public/scripts/viewer.js), which fetches /officer-area/issues/<id>/proof/<job>.pdf: the PDF read with the
// Editor's own token (ReadProof, audited by the API) and answered private, no-store (S5: a proof holds pieces
// still waiting for approval, so no cache may keep it). Every address is built from the ids alone.
// NEWS-RENDER R5b-1: a frozen issue's stored final PDFs open on the same page, by their job, with words of their own:
// the site makes them at the freeze and again whenever what a copy may print changes; the Editor never builds one.
import { ApiBusy, ApiNotFound, type Reader } from '../api/client';
import { askerOf } from '../files';
import { BUSY_HEADERS, BUSY_TEXT, headOnly, pdfAnswer, readerGone } from '../pdf-answer';
import { openOwn } from '../shared-files';
import { type EditorApi, EditorRefused, type IssueAudience, NotAllowed, type ProofView, SignInAgain } from '../api/editor';
import { type Look, unconfirmed } from '../not-confirmed';
import { ISSUE_LINKS } from './issue';

export const PROOF_LINKS = {
  build: (id: string) => `/officer-area/issues/${id}/proof`,
  page: (id: string, job: string) => `/officer-area/issues/${id}/proof/${job}`,
  pdf: (id: string, job: string) => `/officer-area/issues/${id}/proof/${job}.pdf`,
  download: (id: string, job: string) => `/officer-area/issues/${id}/proof/${job}.pdf?download=1`,
};

const NEVER_STORED = { 'Cache-Control': 'private, no-store' };
const COPY_WORDS: Record<IssueAudience, string> = { members: 'the members copy', public: 'the public copy' };
const PART_WORDS: Record<string, string> = { front: 'the front pages', article: 'the articles', end: 'the end pages', calendar: 'the calendar' };

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** A warning in plain words: what the Editor sees as a note beside the proof. */
export function warningWords(warning: { code: string; count: number; detail: string }): string {
  const { count: n, detail } = warning;
  switch (warning.code) {
    case 'pending':
      return n === 1
        ? '1 piece in this proof still waits for approval. It is shown here only, and is in no members or public copy until it is approved.'
        : `${n} pieces in this proof still wait for approval. They are shown here only, and are in no members or public copy until they are approved.`;
    case 'standing-live':
      return `The ${plural(n, 'page', 'pages')} printed in every issue ${n === 1 ? 'is' : 'are'} shown as ${n === 1 ? 'it reads' : 'they read'} now. Freezing the issue keeps ${n === 1 ? 'it as it reads' : 'them as they read'} then.`;
    case 'no-volume':
      return 'The volume and issue number are not set yet. Set them on the issue before it is frozen.';
    case 'empty-section':
      return `Nothing is in these parts yet: ${detail
        .split(', ')
        .map((part) => PART_WORDS[part] ?? part)
        .join(', ')}.`;
    case 'glyph-missing':
      return `${plural(n, 'character has', 'characters have')} no font to print ${n === 1 ? 'it' : 'them'}. Each shows as its code, such as [U+1F989], and the issue cannot be frozen until ${n === 1 ? 'it is' : 'they are'} changed: ${detail}.`;
    case 'image-refused':
      return `${plural(n, 'picture was', 'pictures were')} not drawn. A picture is drawn only from a file of the piece that shows it.`;
    case 'long-word':
      return `${plural(n, 'very long word was', 'very long words were')} split across lines.`;
    case 'quote-depth':
      return `${plural(n, 'quote was', 'quotes were')} nested too deeply and ${n === 1 ? 'is' : 'are'} set as plain text.`;
    case 'dropped':
      return n === 1
        ? '1 piece or event frozen in this issue is left out: it was taken down, is now for fewer readers than this copy, or holds something now withheld.'
        : `${n} pieces or events frozen in this issue are left out: each was taken down, is now for fewer readers than this copy, or holds something now withheld.`;
    case 'redacted-since':
      return `${plural(n, 'piece reads', 'pieces read')} differently from when the issue was frozen, because what is withheld from this copy has changed since.`;
    case 'gate-refused':
      if (detail === 'withheld') return 'The site’s check found something in this copy that it must not print, so it was not kept. Tell the Webmaster.';
      if (detail === 'active') return 'The site’s check found something in the printed file that may not be in it (an attachment, a script or an action), so it was not kept. Tell the Webmaster.';
      return 'The site’s check could not read the printed file, so it was not kept. Tell the Webmaster.';
    case 'final-tries-spent':
      return `The site tried ${n} times to make this final PDF and could not. It tries again by itself when what this copy prints changes, or now if you ask below.`;
    case 'minutes-to-come':
      return 'This issue has no minutes yet. This proof prints "Minutes to come" where they go; a frozen issue never does. Freezing it without them needs the box "Print without minutes".';
    case 'no-snapshot':
      return 'This issue was frozen before its contents were kept at the freeze, so this proof shows its pinned pieces as they read now.';
    default:
      return `Something to check in this proof (${warning.code}, ${n}).`;
  }
}

/** Why a proof could not be made, in plain words. */
export function refusalWords(code: string): string {
  switch (code) {
    case 'input':
      return 'The issue could not be read for printing.';
    case 'timeout':
      return 'Printing took longer than it may.';
    case 'limit':
      return 'Printing ran past its memory or time limit.';
    case 'output':
      return 'The printed file came out larger than it may be.';
    case 'typst':
    case 'unreadable':
    case 'root':
      return 'The printer could not make the file.';
    case 'unavailable':
    case 'gave_up':
      return 'The printer could not be reached.';
    case 'aborted':
      return 'Printing was stopped.';
    case 'gate':
      return 'The site’s check of the printed file did not pass it.';
    case 'superseded':
      return 'A newer one was asked for before it was printed.';
    default:
      return 'The proof could not be made.';
  }
}

/** FIX-R5a-1 N-8: a proof queued this long waits for the service that prints proofs, not for its turn. */
const LONG_WAIT_MS = 5 * 60 * 1000;

const CHANGED = 'because what this copy may print has changed';

/** R5b-1: where a final PDF stands, in one sentence or two. */
function finalStatusLine(job: ProofView, now: Date): string {
  const copy = COPY_WORDS[job.audience];
  if (job.status === 'queued') {
    if (job.createdAt !== undefined && now.getTime() - job.createdAt.getTime() >= LONG_WAIT_MS) {
      return `The final PDF of ${copy} has waited 5 minutes or more. The service that prints may not be running yet: tell the Webmaster. It is made once it runs.`;
    }
    return job.again ? `The final PDF of ${copy} is being made again, ${CHANGED} since it was made. It takes a few minutes.` : `The final PDF of ${copy} is being made. It takes a few minutes.`;
  }
  if (job.status === 'refused') return `The final PDF of ${copy} could not be kept. ${refusalWords(job.refusal)} Tell the Webmaster.`;
  if (job.outOfDate) return `The final PDF of ${copy} is out of date and is not given: it is being made again, ${CHANGED}.`;
  if (!job.kept) return `This final PDF of ${copy} was replaced by a newer one.`;
  return `The final PDF of ${copy} is ready: ${plural(job.pages, 'page', 'pages')}.`;
}

/** Where a proof (or, R5b-1, a final PDF) stands, in one sentence or two. */
export function proofStatusLine(job: ProofView, now: Date = new Date()): string {
  if (job.final) return finalStatusLine(job, now);
  const copy = COPY_WORDS[job.audience];
  if (job.status === 'queued') {
    if (job.createdAt !== undefined && now.getTime() - job.createdAt.getTime() >= LONG_WAIT_MS) {
      return `This proof of ${copy} has waited 5 minutes or more. The service that prints proofs may not be running yet: tell the Webmaster. It is built once it runs.`;
    }
    return `This proof of ${copy} is being built. It takes up to a minute.`;
  }
  if (job.status === 'refused') return `This proof of ${copy} could not be made. ${refusalWords(job.refusal)} Try again; if it happens again, tell the Webmaster.`;
  if (job.outOfDate) return `This proof of ${copy} is out of date: the frozen issue no longer prints all that it shows. Build it again.`;
  if (!job.kept) return `This proof of ${copy} is no longer kept: only the newest three of each copy are. Build a new one.`;
  return `This proof of ${copy} is ready: ${plural(job.pages, 'page', 'pages')}.`;
}

export type BuildOutcome = { redirect: string } | { status: number; notice?: string; look?: Look; signIn?: true; gone?: true; unavailable?: true };

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** The Build proof post: queue the copy asked, then its page; or what the issue page says instead. */
export async function runBuildProof(api: EditorApi, reader: Reader | undefined, editionId: string, copy: IssueAudience | undefined): Promise<BuildOutcome> {
  if (copy === undefined) return { status: 400, notice: 'No proof was built: choose the members copy or the public copy.' };
  if (reader === undefined) return { status: 401, signIn: true };
  try {
    const job = await api.buildProof(reader, editionId, copy);
    return { redirect: PROOF_LINKS.page(editionId, job.id) };
  } catch (error) {
    if (error instanceof SignInAgain) return { status: 401, signIn: true };
    if (error instanceof NotAllowed) return { status: 403, notice: 'No proof was built: only the Newsletter Editor or the Admin can build one, of a copy they may read.' };
    if (error instanceof ApiNotFound) return { status: 404, gone: true };
    if (error instanceof EditorRefused) return { status: 409, notice: `No proof was built: ${sentence(error.reason)}` };
    return unconfirmed(error, { href: ISSUE_LINKS.issue(editionId), label: 'Look at the issue' }, 'asked for') ?? { status: 503, unavailable: true, notice: 'No proof was built: the site could not reach its records just now. Try again in a few minutes.' };
  }
}

/** R5b-1 fix round 1 (B-3): where "Make the final PDFs again" posts. */
export const FINALS_LINKS = { remake: (id: string) => `/officer-area/issues/${id}/finals` };

/** "Make the final PDFs again": ask (RemakeFinals), then back to the issue page; or what the page says instead. */
export async function runRemakeFinals(api: EditorApi, reader: Reader | undefined, editionId: string): Promise<BuildOutcome> {
  if (reader === undefined) return { status: 401, signIn: true };
  try {
    await api.remakeFinals(reader, editionId);
    return { redirect: `/officer-area/issues/${editionId}?finals=asked` };
  } catch (error) {
    if (error instanceof SignInAgain) return { status: 401, signIn: true };
    if (error instanceof NotAllowed) return { status: 403, notice: 'Nothing was asked: only the Newsletter Editor or the Admin can ask for the final PDFs again.' };
    if (error instanceof ApiNotFound) return { status: 404, gone: true };
    if (error instanceof EditorRefused) return { status: 409, notice: `Nothing was asked: ${sentence(error.reason)}` };
    return unconfirmed(error, { href: ISSUE_LINKS.issue(editionId), label: 'Look at the issue' }, 'asked for') ?? { status: 503, unavailable: true, notice: 'Nothing was asked: the site could not reach its records just now. Try again in a few minutes.' };
  }
}

const SAFE_NAME = /^[a-z0-9][a-z0-9-]{0,99}\.pdf$/;

/** The proof's PDF for the reader (or as an attachment): read with the Editor's own token, never stored. */
export async function serveProof(api: EditorApi, reader: Reader | undefined, editionId: string, jobId: string, download: boolean, person?: string): Promise<Response> {
  const plain = (status: number, text: string) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...NEVER_STORED } });
  const busy = () => new Response(BUSY_TEXT, { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...NEVER_STORED, ...BUSY_HEADERS } });
  if (reader === undefined) return plain(401, 'Your sign-in has run out. Sign in again, then open the proof.');
  try {
    const read = await api.readProof(reader, editionId, jobId);
    if (read.kind === 'not_found') return plain(404, 'There is no such proof, or it is not ready or no longer kept.');
    const filename = SAFE_NAME.test(read.filename) ? read.filename : `proof-${jobId}.pdf`;
    const headers = {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
      'Content-Length': String(read.size),
      'Accept-Ranges': 'none',
      'X-Content-Type-Options': 'nosniff',
      ...NEVER_STORED,
    };
    if (headOnly()) {
      await read.body.cancel().catch(() => undefined);
      return new Response(null, { status: 200, headers });
    }
    const file = await openOwn(read, askerOf(person ?? 'editor'), readerGone());
    return file.kind === 'pdf' ? pdfAnswer(file, headers) : busy();
  } catch (error) {
    if (error instanceof ApiBusy) return busy();
    if (error instanceof NotAllowed) return plain(403, 'Only the Newsletter Editor or the Admin can read a proof, of a copy they may read.');
    if (error instanceof SignInAgain) return plain(401, 'Your sign-in has run out. Sign in again, then open the proof.');
    if (error instanceof EditorRefused) return plain(409, 'This proof is out of date. Go back to it and build it again.');
    return plain(503, 'The site could not reach its records just now. Try again in a few minutes.');
  }
}
