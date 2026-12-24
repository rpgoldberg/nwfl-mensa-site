// NEWS-RENDER R5b-2 (A26): the Member at Large's sign-off page and the publish page. The pages show what the API
// gives (GetSignoff, GetPublishCheck) and post one step at a time, each a plain form that works without script:
//   - the Editor or the Admin asks for a sign-off of the issue as it is now, and records that the Member at Large
//     was told (how);
//   - the Member at Large records "I stand aside for this issue" or "away until <date>";
//   - a signer whose turn is open signs off or sends back (with a note): each first shows a confirm step that names
//     the issue and both short hashes, and only that step's own post decides;
//   - the Webmaster or the Admin publishes, after a confirm.
// The API decides every step again (its turns, exclusions and the pair); the page says its refusal in plain words.
import { ApiNotFound, type Reader } from '../api/client';
import {
  EditorRefused,
  type EditorApi,
  type FreezeHashes,
  NotAllowed,
  type ProofView,
  SignInAgain,
  type SignoffTurnView,
  type SignoffView,
  type SignoffWaitingView,
  type ToldHow,
  VersionChanged,
} from '../api/editor';
import { editionLabel } from './issue';
import { type Look, unconfirmed } from '../not-confirmed';

type Field = (name: string) => string | undefined;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX = /^[0-9a-f]{64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const NOTE_MAX = 2000;

export const SIGN_LINKS = {
  page: (id: string) => `/officer-area/issues/${id}/sign`,
  proof: (id: string, job: string) => `/officer-area/issues/${id}/sign/${job}`,
  pdf: (id: string, job: string) => `/officer-area/issues/${id}/sign/${job}.pdf`,
  download: (id: string, job: string) => `/officer-area/issues/${id}/sign/${job}.pdf?download=1`,
  publish: (id: string) => `/officer-area/issues/${id}/publish`,
};

/** The API's words when the issue moved while the signer read it (S-1). */
export const CHANGED_TEXT = 'The issue changed while you read it; open it again.';

/** Who may open the sign page at all: a signer (the Member at Large, the President, an officer), the Editor or the Admin. */
const SIGN_GROUPS = ['nwfl-office-member-at-large', 'nwfl-office-president', 'nwfl-officers', 'nwfl-office-editor', 'nwfl-admin'];
export function signGate(session: { groups: readonly string[] } | undefined): 'sign-in' | 'forbidden' | 'ok' {
  if (session === undefined) return 'sign-in';
  return session.groups.some((group) => SIGN_GROUPS.includes(group)) ? 'ok' : 'forbidden';
}

/** Who may open the publish page: the Webmaster, or the Admin as backup (A26 S7). */
export function publishGate(session: { groups: readonly string[] } | undefined): 'sign-in' | 'forbidden' | 'ok' {
  if (session === undefined) return 'sign-in';
  return session.groups.includes('nwfl-webmaster') || session.groups.includes('nwfl-admin') ? 'ok' : 'forbidden';
}

export const TURN_NAMES: Record<number, string> = { 1: 'The Member at Large', 2: 'The President', 3: 'Another officer' };

/** The first 12 characters of a hash: what a person compares. */
export const shortHash = (hex: string): string => hex.slice(0, 12);

/** A time as Central, for the pages. */
export const central = (at: Date): string =>
  `${at.toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} Central`;

const REASON_WORDS: Record<string, (turn: SignoffTurnView) => string> = {
  holder: () => 'the Member at Large',
  vacant: () => 'the seat before it is vacant',
  no_answer: (turn) => `no answer in ${turn.waitHours} hours`,
  declared_away: () => 'the Member at Large is away',
  stood_aside: () => 'the Member at Large stood aside',
};

/** One turn in words. */
export function turnLine(turn: SignoffTurnView): string {
  const who = TURN_NAMES[turn.tier] ?? `Turn ${turn.tier}`;
  if (turn.barred) return `${who}: cannot sign this issue as it is (an earlier signer sent it back).`;
  if (turn.open) return `${who}: may sign now${turn.tier === 1 ? '' : ` (${REASON_WORDS[turn.reason]?.(turn) ?? turn.reason})`}.`;
  if (turn.opensAt === undefined) return `${who}: waits until ${turn.hoursAfterTold} hours after the Member at Large is told.`;
  return `${who}: may sign from ${central(turn.opensAt)}.`;
}

/** How a request ended, or where it stands, in words. */
export function statusLine(signoff: SignoffView): string {
  const d = signoff.decision;
  if (d !== undefined) {
    const who = (TURN_NAMES[d.tier] ?? 'A signer').replace(/^The /, 'the ').replace(/^Another/, 'another');
    const when = d.decidedAt === undefined ? '' : `, ${central(d.decidedAt)}`;
    return d.decision === 'signed' ? `Signed off by ${who}${when}.` : `Sent back by ${who}${when}.`;
  }
  if (signoff.status === 'superseded') return 'Replaced by a newer request.';
  return signoff.toldAt === undefined ? 'Waiting for the sign-off. The Member at Large has not been recorded as told yet.' : `Waiting for the sign-off. The Member at Large was told ${central(signoff.toldAt)}.`;
}

export const TOLD_WORDS: Record<ToldHow, string> = { phone: 'by phone', email: 'by email', mail: 'by mail', in_person: 'in person' };

/** The officer home's lines: each issue waiting for the reader's sign-off, linked. */
export function waitingLines(view: SignoffWaitingView): { text: string; href: string }[] {
  return view.waiting.map((w) => ({ text: `${editionLabel(w.edition)} waits for your sign-off.`, href: SIGN_LINKS.page(w.edition.id) }));
}

/** What the page says after a step's redirect. */
export function doneLine(params: URLSearchParams): string | undefined {
  if (params.has('signed')) return 'You signed off this issue. The Editor can freeze it now.';
  if (params.has('sent')) return 'You sent this issue back with your note. The Editor will change it and ask again.';
  if (params.has('asked')) return 'The sign-off was asked for. Tell the Member at Large, then record it here.';
  if (params.has('told')) return 'Recorded: the Member at Large was told.';
  if (params.has('away')) return 'Recorded. The President may sign this issue now.';
  if (params.has('published')) return 'Published. The issue is on the site now.';
  return undefined;
}

export type SignStep =
  | { step: 'ask'; hashes: FreezeHashes }
  | { step: 'told'; requestId: string; how: ToldHow }
  | { step: 'aside' }
  | { step: 'away'; until: string }
  | { step: 'confirm-sign'; requestId: string; hashes: FreezeHashes }
  | { step: 'sign'; requestId: string; hashes: FreezeHashes }
  | { step: 'confirm-back'; requestId: string; hashes: FreezeHashes; note: string }
  | { step: 'back'; requestId: string; hashes: FreezeHashes; note: string };

/** A confirm step: what the page shows before the decision's own post. */
export type SignConfirm = Extract<SignStep, { step: 'confirm-sign' }> | Extract<SignStep, { step: 'confirm-back' }>;

const hashesOf = (field: Field): FreezeHashes | undefined => {
  const members = field('members_hash') ?? '';
  const pub = field('public_hash') ?? '';
  return HEX.test(members) && HEX.test(pub) ? { members, public: pub } : undefined;
};

/** One posted step, checked; or what is wrong with it, in words. */
export function parseSignStep(field: Field): { ok: true; value: SignStep } | { ok: false; error: string } {
  const step = field('step') ?? '';
  const requestId = field('request') ?? '';
  const hashes = hashesOf(field);
  const bad = { ok: false as const, error: 'Use the buttons on this page.' };
  switch (step) {
    case 'ask':
      return hashes === undefined ? bad : { ok: true, value: { step, hashes } };
    case 'told': {
      const how = field('how') ?? '';
      if (!UUID.test(requestId)) return bad;
      if (!(how in TOLD_WORDS)) return { ok: false, error: 'Choose how the Member at Large was told.' };
      return { ok: true, value: { step, requestId, how: how as ToldHow } };
    }
    case 'aside':
      return { ok: true, value: { step } };
    case 'away': {
      const until = field('until') ?? '';
      return DAY.test(until) ? { ok: true, value: { step, until } } : { ok: false, error: 'Give the day you are back, as a date.' };
    }
    case 'confirm-sign':
    case 'sign':
      return !UUID.test(requestId) || hashes === undefined ? bad : { ok: true, value: { step, requestId, hashes } };
    case 'confirm-back':
    case 'back': {
      if (!UUID.test(requestId) || hashes === undefined) return bad;
      const note = (field('note') ?? '').replace(/\r\n?/g, '\n').trim();
      if (note === '') return { ok: false, error: 'Write what should change: the note is required to send the issue back.' };
      if ([...note].length > NOTE_MAX) return { ok: false, error: `The note is at most ${NOTE_MAX} characters.` };
      return { ok: true, value: { step, requestId, hashes, note } };
    }
    default:
      return bad;
  }
}

/** What each step does, for a page that cannot confirm it. */
const STEP_DONE = { ask: 'asked for', told: 'recorded', aside: 'recorded', away: 'recorded', sign: 'signed off', back: 'sent back' } as const;

export type SignOutcome =
  | { redirect: string }
  | { status: number; notice?: string; look?: Look; signIn?: boolean; unavailable?: boolean; gone?: boolean; confirm?: SignConfirm };

/** Runs one posted step of the sign page. Nothing is decided before the confirm step's own post. */
export async function runSignStep(api: EditorApi, reader: Reader | undefined, editionId: string, field: Field): Promise<SignOutcome> {
  const parsed = parseSignStep(field);
  if (!parsed.ok) return { status: 400, notice: `Nothing was changed: ${parsed.error}` };
  const value = parsed.value;
  if (value.step === 'confirm-sign' || value.step === 'confirm-back') return { status: 200, confirm: value };
  if (reader === undefined) return { status: 401, signIn: true };
  const back = (flag: string) => ({ redirect: `${SIGN_LINKS.page(editionId)}?${flag}=1` });
  try {
    switch (value.step) {
      case 'ask':
        await api.openSignoff(reader, editionId, value.hashes);
        return back('asked');
      case 'told':
        await api.recordSignoffTold(reader, value.requestId, value.how);
        return back('told');
      case 'aside':
        await api.declareSignoffAway(reader, editionId, { standAside: true });
        return back('away');
      case 'away':
        await api.declareSignoffAway(reader, editionId, { until: value.until });
        return back('away');
      case 'sign':
        await api.signOffEdition(reader, value.requestId, value.hashes);
        return back('signed');
      default:
        await api.sendBackEdition(reader, value.requestId, value.hashes, value.note);
        return back('sent');
    }
  } catch (error) {
    const look = { href: SIGN_LINKS.page(editionId), label: 'Look at the sign-off' };
    return unconfirmed(error, look, STEP_DONE[value.step]) ?? refusal(error, 'Nothing was changed');
  }
}

function refusal(error: unknown, lead: string): Exclude<SignOutcome, { redirect: string }> {
  const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
  if (error instanceof SignInAgain) return { status: 401, signIn: true };
  if (error instanceof VersionChanged) return { status: 409, notice: `${lead}: ${CHANGED_TEXT}` };
  if (error instanceof ApiNotFound) return { status: 404, gone: true };
  if (error instanceof NotAllowed) return { status: 403, notice: `${lead}: ${sentence(error.reason || 'this step is not yours to take')}` };
  if (error instanceof EditorRefused) return { status: 409, notice: `${lead}: ${sentence(error.reason)}` };
  return { status: 503, unavailable: true, notice: `${lead}: the site could not reach its records just now. Try again in a few minutes.` };
}

/** The publish page's post: only its own confirm publishes. */
export async function runPublish(api: EditorApi, reader: Reader | undefined, editionId: string, field: Field): Promise<SignOutcome> {
  if (field('confirm') !== 'yes') return { status: 400, notice: 'Nothing was published: use the Publish button.' };
  if (reader === undefined) return { status: 401, signIn: true };
  try {
    await api.publishEdition(reader, editionId);
    return { redirect: `${SIGN_LINKS.publish(editionId)}?published=1` };
  } catch (error) {
    const look = { href: SIGN_LINKS.publish(editionId), label: 'Look at the issue' };
    return unconfirmed(error, look, 'published') ?? refusal(error, 'Nothing was published');
  }
}

/**
 * RS-1 (fix round 2), N-1 (recheck 2): a sign-off copy's line on the sign page, in its own words in every state. The
 * signer cannot build or retry a copy: the Editor asks for the sign-off again. Never the proof page's words.
 */
export function signCopyLine(copy: ProofView): string {
  if (copy.status === 'queued') return 'The sign-off copy is being made.';
  if (copy.status === 'refused') return 'The sign-off copy could not be made. The Editor asks for the sign-off again to build it.';
  if (copy.outOfDate) return 'The sign-off copy is out of date: the issue changed since it was made.';
  if (!copy.kept) return 'This sign-off copy is no longer kept. Build the sign-off copies again: the Editor asks for the sign-off again.';
  return `The sign-off copy is ready: ${copy.pages === 1 ? '1 page' : `${copy.pages} pages`}.`;
}
