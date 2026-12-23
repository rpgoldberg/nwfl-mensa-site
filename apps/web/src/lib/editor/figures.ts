// NEWS-RENDER R3a: the issue's figures, entered on the site by their officers (no script, one form each, posted
// whole), and what the freeze carries back.
//   - /officer-area/figures: the open issues, each with the form(s) the reader may use;
//   - /officer-area/figures/<id>/treasurer: the Treasurer's report (the Treasurer or the Admin), amounts typed in
//     dollars and cents; the beginning balance plus deposits minus checks must be the ending balance;
//   - /officer-area/figures/<id>/membership: the membership figures (the Membership Officer or the Admin),
//     whole numbers only.
// Each error is said in plain words on its own field (elderly officers first). The API decides again who may,
// and when (only while the issue is open), and checks the sum itself.
import { ApiNotFound, type Reader } from '../api/client';
import { type EditorApi, EditorRefused, type FreezeHashes, type MembershipFigures, NotAllowed, SignInAgain, type TreasurerFigures } from '../api/editor';
import { readerAudience } from './issue';
import { type Look, unconfirmed } from '../not-confirmed';

type Field = (name: string) => string | undefined;

export type FigureForm = 'treasurer' | 'membership';

export const FIGURE_LINKS = {
  list: '/officer-area/figures',
  treasurer: (id: string) => `/officer-area/figures/${id}/treasurer`,
  membership: (id: string) => `/officer-area/figures/${id}/membership`,
};

/** The officer-area link to the figure pages, for whom they admit. */
export const FIGURES_LINK_TEXT = "Enter an issue's figures";

/** Each form's seat (nwfl-office-<slug>); the Admin may use either. */
const SEAT: Record<FigureForm, string> = { treasurer: 'nwfl-office-treasurer', membership: 'nwfl-office-membership' };

/**
 * A17: the form's seat or the Admin, who reads the members' copy (the figures print in it only), as the API decides;
 * whoever reads only the public copy is not offered the forms.
 */
export function mayEnter(groups: readonly string[], form: FigureForm): boolean {
  return (groups.includes('nwfl-admin') || groups.includes(SEAT[form])) && readerAudience(groups) === 'members';
}

/** A figure page's gate: one form's, or (the list) either form's. */
export function figuresGate(session: { groups: readonly string[] } | undefined, form?: FigureForm): 'sign-in' | 'forbidden' | 'ok' {
  if (session === undefined) return 'sign-in';
  const may = form === undefined ? mayEnter(session.groups, 'treasurer') || mayEnter(session.groups, 'membership') : mayEnter(session.groups, form);
  return may ? 'ok' : 'forbidden';
}

/** Every amount is under this many cents in size: ten billion dollars (the API's and the database's bound). */
const MAX_CENTS = 1_000_000_000_000;
const MAX_COUNT = 1_000_000;
const MAX_PERIOD = 120;
const AMOUNT = /^(-)?\$?(-)?(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d{1,2}))?$/;
const NOT_AN_AMOUNT = 'Type an amount in dollars and cents, like 1,234.56.';

const grouped = (whole: string): string => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** Cents as the form shows them: "1,234.56", "-30.00". */
export function centsField(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${grouped(String(Math.floor(abs / 100)))}.${String(abs % 100).padStart(2, '0')}`;
}

/** Cents as a sentence says them: "$1,234.56", "-$30.00". */
export function dollars(cents: number): string {
  const field = centsField(Math.abs(cents));
  return `${cents < 0 ? '-' : ''}$${field}`;
}

/** What an officer typed, as cents: "1,234.56", "$1,234.56", "1234.5", "-30" (only where `negative`). */
export function parseDollars(typed: string, negative: boolean): { ok: true; cents: number } | { ok: false; error: string } {
  const match = AMOUNT.exec(typed.trim());
  if (match === null || (match[1] !== undefined && match[2] !== undefined) || (match[3] === undefined && match[4] === undefined)) return { ok: false, error: NOT_AN_AMOUNT };
  const minus = match[1] !== undefined || match[2] !== undefined;
  const whole = (match[3] ?? '0').replace(/,/g, '');
  if (whole.length > 10) return { ok: false, error: `That amount is too large: it must be less than ${dollars(MAX_CENTS)}.` };
  const cents = Number(whole) * 100 + Number((match[4] ?? '').padEnd(2, '0'));
  if (cents >= MAX_CENTS) return { ok: false, error: `That amount is too large: it must be less than ${dollars(MAX_CENTS)}.` };
  if (minus && cents > 0 && !negative) return { ok: false, error: 'This cannot be less than zero.' };
  return { ok: true, cents: minus && cents > 0 ? -cents : cents };
}

/** A count as the page shows it: grouped as money is, "1,234" (N-5). */
export const countText = (count: number): string => grouped(String(count));

/** A count an officer typed: a whole number of 0 or more, "1,204" too (grouped in threes, never ",123"). */
export function parseCount(typed: string): { ok: true; count: number } | { ok: false; error: string } {
  const trimmed = typed.trim();
  if (!/^(\d{1,3}(?:,\d{3})+|\d+)$/.test(trimmed)) return { ok: false, error: 'Type a whole number, like 12.' };
  const plain = trimmed.replace(/,/g, '');
  const count = Number(plain);
  if (count >= MAX_COUNT) return { ok: false, error: 'That number is too large.' };
  return { ok: true, count };
}

function periodOf(field: Field, errors: Record<string, string>): string {
  const period = (field('period') ?? '').replace(/\r\n?/g, '\n').trim();
  if (period === '') errors['period'] = 'Type the period these figures cover, for example October and November 2026.';
  else if ([...period].length > MAX_PERIOD) errors['period'] = `The period can be at most ${MAX_PERIOD} characters.`;
  return period;
}

export type TreasurerField = 'period' | 'beginning' | 'deposits' | 'checks' | 'ending';
export type MembershipField = 'period' | 'entered' | 'exited' | 'total';

/** The Treasurer's form: each error on its field; the sum on the ending balance, once every amount reads. */
export function planTreasurer(field: Field): { ok: true; report: TreasurerFigures } | { ok: false; errors: Partial<Record<TreasurerField, string>> } {
  const errors: Partial<Record<TreasurerField, string>> = {};
  const periodLabel = periodOf(field, errors);
  const amount = (name: TreasurerField, negative: boolean): number => {
    const read = parseDollars(field(name) ?? '', negative);
    if (read.ok) return read.cents;
    errors[name] = read.error;
    return 0;
  };
  const beginningCents = amount('beginning', true);
  const depositsCents = amount('deposits', false);
  const checksCents = amount('checks', false);
  const endingCents = amount('ending', true);
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const sum = beginningCents + depositsCents - checksCents;
  if (sum !== endingCents) return { ok: false, errors: { ending: `This does not add up: the beginning balance plus deposits minus checks is ${dollars(sum)}. Check each amount.` } };
  return { ok: true, report: { periodLabel, beginningCents, depositsCents, checksCents, endingCents } };
}

/** The Membership Officer's form: three counts and the period, each error on its field. */
export function planMembership(field: Field): { ok: true; stats: MembershipFigures } | { ok: false; errors: Partial<Record<MembershipField, string>> } {
  const errors: Partial<Record<MembershipField, string>> = {};
  const periodLabel = periodOf(field, errors);
  const count = (name: MembershipField): number => {
    const read = parseCount(field(name) ?? '');
    if (read.ok) return read.count;
    errors[name] = read.error;
    return 0;
  };
  const entered = count('entered');
  const exited = count('exited');
  const total = count('total');
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, stats: { periodLabel, entered, exited, total } };
}

export type FigureSave = { form: 'treasurer'; report: TreasurerFigures } | { form: 'membership'; stats: MembershipFigures };
export type FigureOutcome =
  | { redirect: string }
  | { status: number; notice?: string; look?: Look; signIn?: true; gone?: true; unavailable?: true; errors?: { period: string } };

const CORRECT = 'Nothing was saved: please correct the boxes marked below.';

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const WHO: Record<FigureForm, string> = {
  treasurer: "only the Treasurer or the Admin can enter the Treasurer's report",
  membership: 'only the Membership Officer or the Admin can enter the membership figures',
};

/** A form's save; then its page again (303), saying so. */
export async function runFigureSave(api: EditorApi, reader: Reader | undefined, editionId: string, save: FigureSave): Promise<FigureOutcome> {
  if (reader === undefined) return { status: 401, signIn: true };
  try {
    if (save.form === 'treasurer') await api.saveTreasurerReport(reader, editionId, save.report);
    else await api.saveMembershipStats(reader, editionId, save.stats);
    return { redirect: `${FIGURE_LINKS[save.form](editionId)}?saved=1` };
  } catch (error) {
    if (error instanceof SignInAgain) return { status: 401, signIn: true };
    if (error instanceof ApiNotFound) return { status: 404, gone: true };
    if (error instanceof NotAllowed) return { status: 403, notice: `Nothing was saved: ${WHO[save.form]}.` };
    // S-4: the save rule's refusal of the period (a hidden character, too long) goes on the period's own field.
    if (error instanceof EditorRefused && error.reason.startsWith('The period ')) return { status: 400, notice: CORRECT, errors: { period: sentence(error.reason) } };
    if (error instanceof EditorRefused) return { status: 409, notice: `Nothing was saved: ${sentence(error.reason)}` };
    return unconfirmed(error, { href: FIGURE_LINKS[save.form](editionId), label: 'Look at the figures' }) ?? { status: 503, unavailable: true, notice: 'Nothing was saved: the site could not reach its records just now. Try again in a few minutes.' };
  }
}

/** After a save's redirect (?saved=1). */
export function savedFigures(params: URLSearchParams): string | undefined {
  return params.get('saved') === '1' ? 'Saved. The figures below are what the members’ copy will print.' : undefined;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** R3a (S11): the hashes the freeze form carries back from the check it showed; anything else as none. */
export function freezeHashes(field: Field): FreezeHashes {
  const members = field('members_hash') ?? '';
  const pub = field('public_hash') ?? '';
  return HEX64.test(members) && HEX64.test(pub) ? { members, public: pub } : { members: '', public: '' };
}
