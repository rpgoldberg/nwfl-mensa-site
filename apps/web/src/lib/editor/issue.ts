// PR2a (NEWS-SITE-ISSUE): putting an issue together. The edition picker on the piece's Send page and on
// the Approve page (an open edition preselected when it is the only one), and the Editor's issue pages:
// the issue as it stands, the freeze for print (confirmed by a post, never by opening a page), and the
// issue's JSON downloaded by a post. The pages are the Editor's and the Admin's alone, as the API's
// GetEditionIssue and FreezeEdition are; the API decides again.
import { ApiNotFound, type Reader } from '../api/client';
import { type EditionIssue, type EditionSummary, type EditorApi, type EditorItem, EditorRefused, type IssueAudience, NotAllowed, SignInAgain, type Targets, VersionChanged } from '../api/editor';
import { freezeHashes } from './figures';
import { parseSubmit } from './form';
import { type Look, unconfirmed } from '../not-confirmed';

type Field = (name: string) => string | undefined;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const ISSUE_LINKS = {
  list: '/officer-area/issues',
  // COMPOSE C2-9: a new issue's form.
  new: '/officer-area/issues/new',
  issue: (id: string) => `/officer-area/issues/${id}`,
  freeze: (id: string) => `/officer-area/issues/${id}/freeze`,
  download: (id: string) => `/officer-area/issues/${id}/download`,
  /** COMPOSE C1-2: the tick's post. */
  tick: (id: string) => `/officer-area/issues/${id}/tick`,
  // NEWS-RENDER R2: the Editor's layout page.
  layout: (id: string) => `/officer-area/issues/${id}/layout`,
};

/** The officer-area link to the issue pages, for whom they admit. */
export const ISSUE_LINK_TEXT = 'Put together an issue';

/** The picker's "no issue yet" choice, posted as its value. */
export const NO_EDITION = 'none';

/** Who puts an issue together: the Newsletter Editor (the editor seat) and the Admin, as the API's requireEditor. */
export function mayPutIssue(groups: readonly string[]): boolean {
  return groups.includes('nwfl-admin') || groups.includes('nwfl-office-editor');
}

/** The issue a page reads: the members one for a member or an officer, else the public one (the API gives no wider). */
export function readerAudience(groups: readonly string[]): IssueAudience {
  return groups.includes('nwfl-members') || groups.includes('nwfl-officers') ? 'members' : 'public';
}

/** What the picker preselects: the edition already chosen while it is open; else the one open edition; else none. */
export function editionChoice(open: readonly EditionSummary[], current: string): string {
  if (open.some((e) => e.id === current)) return current;
  return open.length === 1 ? (open[0] as EditionSummary).id : NO_EDITION;
}

/**
 * The picker's choices: "Not in an issue yet" where the form can clear the edition (`mayClear`: the Send
 * page; the Approve page only while none is chosen, as the API keeps the chosen one when none is sent),
 * then each open edition; the one editionChoice picks is checked.
 */
export function pickerOptions(open: readonly EditionSummary[], current: string, mayClear: boolean): { value: string; label: string; checked: boolean }[] {
  const chosen = editionChoice(open, current);
  return [
    ...(mayClear ? [{ value: NO_EDITION, label: 'Not in an issue yet', checked: chosen === NO_EDITION }] : []),
    ...open.map((e) => ({ value: e.id, label: editionLabel(e), checked: chosen === e.id })),
  ];
}

/** "February–March 2027 (Volume 31, Issue 1)", the numbers only as far as they are set. */
export function editionLabel(edition: EditionSummary): string {
  const numbers = [edition.volume > 0 ? `Volume ${edition.volume}` : '', edition.volume > 0 && edition.issueNumber > 0 ? `Issue ${edition.issueNumber}` : ''].filter((part) => part !== '');
  return numbers.length === 0 ? edition.title : `${edition.title} (${numbers.join(', ')})`;
}

/**
 * The edition picked in a form: one from the list, or none. When the list could not be read, any id is
 * passed on and the API decides.
 */
export function parseEdition(field: Field, open: readonly EditionSummary[] | undefined): { ok: true; editionId: string } | { ok: false; error: string } {
  const value = field('edition') ?? NO_EDITION;
  if (value === NO_EDITION || value === '') return { ok: true, editionId: '' };
  const known = open === undefined ? UUID.test(value) : open.some((e) => e.id === value);
  return known ? { ok: true, editionId: value } : { ok: false, error: 'Choose an issue from the list.' };
}

/**
 * The Send page's post: where it shows (parseSubmit), and the issue picked (parseEdition). The issue is
 * sent only with the newsletter ticked, and the newsletter only where the piece may go in it (`newsletter`).
 */
export function parseSend(
  field: Field,
  open: readonly EditionSummary[] | undefined,
  newsletter: boolean,
): { ok: true; value: { targets: Targets; editionId: string } } | { ok: false; errors: Partial<Record<'targets' | 'edition', string>> } {
  const places = parseSubmit((name) => (name === 'edition' ? undefined : field(name)));
  const edition = parseEdition(field, open);
  if (!places.ok || !edition.ok) return { ok: false, errors: { ...(places.ok ? {} : { targets: places.errors['targets'] }), ...(edition.ok ? {} : { edition: edition.error }) } };
  const targets = { ...places.value.targets, newsletter: newsletter && places.value.targets.newsletter };
  return { ok: true, value: { targets, editionId: targets.newsletter ? edition.editionId : '' } };
}

/** The freeze happens only on the confirm page's own post. */
export const parseFreeze = (field: Field): boolean => field('confirm') === 'yes';

/** The copy to download. */
export function parseDownload(field: Field): IssueAudience | undefined {
  const copy = field('copy');
  return copy === 'members' || copy === 'public' ? copy : undefined;
}

/** The file name for a download: plain letters, digits and hyphens only. */
export function downloadName(edition: Pick<EditionSummary, 'slug'>, audience: IssueAudience): string {
  const slug = edition.slug.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return `issue-${slug}-${audience}.json`;
}

/** Who an issue page admits: the signed-out are sent to sign in (303); anyone not the Editor or the Admin is turned away (403). */
export function issueGate(session: { groups: readonly string[] } | undefined): 'sign-in' | 'forbidden' | 'ok' {
  if (session === undefined) return 'sign-in';
  return mayPutIssue(session.groups) ? 'ok' : 'forbidden';
}

const NEVER_STORED = { 'Cache-Control': 'private, no-store' };

/**
 * The download's answer: the issue JSON for the copy asked, read once (one export_read row in the API's
 * audit), as an attachment, never stored. A refusal is a plain line with its status, and nothing else.
 */
export async function runDownload(api: EditorApi, reader: Reader | undefined, editionId: string, copy: IssueAudience | undefined): Promise<Response> {
  const plain = (status: number, text: string) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...NEVER_STORED } });
  if (copy === undefined) return plain(400, 'Choose the members copy or the public copy.');
  if (reader === undefined) return plain(401, 'Your sign-in has run out. Sign in again, then download it.');
  try {
    const issue = await api.getEditionIssue(reader, editionId, copy);
    return new Response(issue.contentJson, {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${downloadName(issue.edition, copy)}"`, ...NEVER_STORED },
    });
  } catch (error) {
    if (error instanceof NotAllowed) return plain(403, 'Only the Newsletter Editor or the Admin can download an issue.');
    if (error instanceof ApiNotFound) return plain(404, 'There is no such issue.');
    if (error instanceof SignInAgain) return plain(401, 'Your sign-in has run out. Sign in again, then download it.');
    return plain(503, 'The site could not reach its records just now. Try again in a few minutes.');
  }
}

export type FreezeOutcome =
  | { redirect: string }
  | { status: number; notice?: string; look?: Look; signIn?: true; gone?: true; unavailable?: true };

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** The freeze confirm page's post: only its own button (confirm=yes) freezes; then the issue page says how many were pinned. */
export async function runFreeze(api: EditorApi, reader: Reader | undefined, editionId: string, field: Field): Promise<FreezeOutcome> {
  if (!parseFreeze(field)) return { status: 400, notice: 'Nothing was frozen: use the Freeze for print button.' };
  if (reader === undefined) return { status: 401, signIn: true };
  try {
    // NEWS-RENDER R3a (S11): the freeze carries the input hashes of the check this page showed.
    // COMPOSE C1-6: "Print without minutes", only when its box is ticked; the API checks it again.
    const { pinnedItems } = await api.freezeEdition(reader, editionId, freezeHashes(field), field('without_minutes') === 'yes');
    return { redirect: `${ISSUE_LINKS.issue(editionId)}?frozen=${pinnedItems}` };
  } catch (error) {
    if (error instanceof SignInAgain) return { status: 401, signIn: true };
    if (error instanceof VersionChanged) {
      return { status: 409, notice: 'Nothing was frozen: the issue changed since this page was opened (a figure or a piece). Look at it again below, then freeze it.' };
    }
    if (error instanceof ApiNotFound) return { status: 404, gone: true };
    if (error instanceof NotAllowed) return { status: 403, notice: 'Nothing was frozen: only the Newsletter Editor or the Admin can freeze an issue.' };
    if (error instanceof EditorRefused) return { status: 409, notice: `Nothing was frozen: ${sentence(error.reason)}` };
    return unconfirmed(error, { href: ISSUE_LINKS.issue(editionId), label: 'Look at the issue' }, 'frozen') ?? { status: 503, unavailable: true, notice: 'Nothing was frozen: the site could not reach its records just now. Try again in a few minutes.' };
  }
}

/** An edition's status in words. */
export const EDITION_STATUS_WORDS: Record<EditionSummary['status'], string> = {
  planning: 'being planned',
  collecting: 'collecting pieces',
  drafting: 'being put together',
  proof: 'frozen for print',
  published: 'published',
};

const pieces = (n: number) => (n === 1 ? '1 piece is' : `${n} pieces are`);

/** After the freeze's redirect (?frozen=): said only when the issue read from the API is frozen, with the API's own count. */
export function frozenLine(params: URLSearchParams, issue: Pick<EditionIssue, 'edition' | 'pinCount'> | undefined): string | undefined {
  if (!params.has('frozen') || issue === undefined || issue.edition.status !== 'proof') return undefined;
  return `Frozen for print: ${pieces(issue.pinCount)} pinned in it. It cannot be changed now.`;
}

/**
 * FIX-PR2A-1 (N2): the pieces picked for the issue that the freeze leaves out (GetEditionIssue's pending:
 * ready or approved, not published), approved ones first, each named with its status, said on the confirm
 * page before the freeze: after it, Publish refuses them in this issue. Undefined when there are none.
 */
export function leftOut(pending: readonly EditorItem[]): { lead: string; pieces: { id: string; text: string }[] } | undefined {
  if (pending.length === 0) return undefined;
  const approved = (i: EditorItem) => i.working?.status === 'cleared';
  const pieces = [...pending.filter(approved), ...pending.filter((i) => !approved(i))].map((i) => ({
    id: i.id,
    text: `${i.working?.title ?? i.live?.title ?? i.slug} (${approved(i) ? 'approved, not published yet' : 'waiting for approval'})`,
  }));
  const lead =
    pending.length === 1
      ? '1 piece picked for this issue is not published yet. The freeze leaves it out, and it cannot be published in this issue afterwards:'
      : `${pending.length} pieces picked for this issue are not published yet. The freeze leaves them out, and they cannot be published in this issue afterwards:`;
  return { lead, pieces };
}
