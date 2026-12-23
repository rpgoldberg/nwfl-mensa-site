// COMPOSE C2-9: the new-issue form (/officer-area/issues/new). It opens filled in as the next issue after the last
// regular one (ContentService GetNextEdition); the Editor can change every field, and only the save makes the issue
// (SaveEdition). The issue's name in addresses is its first month (2027-02), with "-xtra" for an extra issue.
import type { Reader } from '../api/client';
import { Duplicate, type EditorApi, EditorRefused, type NewIssue, NotAllowed, SignInAgain } from '../api/editor';
import { ISSUE_LINKS } from './issue';
import type { SaveOutcome } from './layout';
import { unconfirmed } from '../not-confirmed';

type Field = (name: string) => string | undefined;

/** The calendar's rows: a printed calendar holds three months at most. */
export const RANGES = [1, 2, 3] as const;
export type IssueField = 'title' | 'kind' | 'volume' | 'number' | 'start' | 'end' | 'deadline' | `range-${(typeof RANGES)[number]}`;
export type IssueForm = Record<'title' | 'kind' | 'volume' | 'number' | 'start' | 'end' | 'deadline' | `range-${'start' | 'end'}-${(typeof RANGES)[number]}`, string>;

/** The form's fields, filled in from an issue, or empty. */
export function formOf(issue: NewIssue | undefined): IssueForm {
  const number = (n: number | undefined) => (n === undefined || n === 0 ? '' : String(n));
  const form: Partial<IssueForm> = {
    title: issue?.title ?? '',
    kind: issue?.kind ?? 'regular',
    volume: number(issue?.volume),
    number: number(issue?.issueNumber),
    start: issue?.periodStart ?? '',
    end: issue?.periodEnd ?? '',
    deadline: issue?.deadline ?? '',
  };
  for (const n of RANGES) {
    form[`range-start-${n}`] = issue?.ranges[n - 1]?.start ?? '';
    form[`range-end-${n}`] = issue?.ranges[n - 1]?.end ?? '';
  }
  return form as IssueForm;
}

/** F11: the last issue's calendar rows this form has no room for. */
export function leftOutLine(issue: NewIssue | undefined): string | undefined {
  const rows = issue?.ranges.length ?? 0;
  const over = rows - RANGES.length;
  return over > 0 ? `The last issue has ${rows} calendar rows and this form has ${RANGES.length}, so ${over} ${over === 1 ? 'was' : 'were'} left out.` : undefined;
}

/** The form as posted, to show again. */
export const postedForm = (field: Field): IssueForm => Object.fromEntries(Object.keys(formOf(undefined)).map((name) => [name, field(name) ?? ''])) as IssueForm;

const isDay = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
const DAY = 'Choose a date.';
const ORDER = 'The last day is before the first day.';

/** The renderer's limit on the calendar (the API's MAX_CALENDAR_MONTHS): the layout, the proof and the freeze refuse more. */
const MAX_MONTHS = 3;
/** The calendar months from one day to another, both included (the API's monthsBetween; new-issue.test.ts holds the two together). */
const monthsOf = (from: string, to: string): number => Number(to.slice(0, 4)) * 12 + Number(to.slice(5, 7)) - (Number(from.slice(0, 4)) * 12 + Number(from.slice(5, 7))) + 1;

/** The form's post: the issue to save, or what is wrong, by field. */
export function parseNewIssue(field: Field): { ok: true; value: NewIssue } | { ok: false; errors: Partial<Record<IssueField, string>> } {
  const errors: Partial<Record<IssueField, string>> = {};
  const value = (name: keyof IssueForm) => (field(name) ?? '').trim();
  const title = value('title');
  if (title === '' || [...title].length > 120) errors.title = 'Type a title, 120 characters at most.';
  const kind = value('kind');
  if (kind !== 'regular' && kind !== 'xtra') errors.kind = 'Choose which kind of issue it is.';
  const numbers = [value('volume'), value('number')];
  const bad = numbers.map((n) => n !== '' && !/^[1-9]\d{0,3}$/.test(n));
  if (bad[0]) errors.volume = 'Type a whole number, like 31.';
  if (bad[1]) errors.number = 'Type a whole number, like 1.';
  if (numbers[0] === '' && numbers[1] !== '' && !bad[1]) errors.volume = 'Type the volume too, or leave both empty.';
  // F1: the freeze needs both, and no page adds them to an issue later.
  if (kind === 'regular' && numbers[0] === '') errors.volume = 'A regular issue needs a volume.';
  if (kind === 'regular' && numbers[1] === '') errors.number = 'A regular issue needs an issue number.';
  const [start, end, deadline] = [value('start'), value('end'), value('deadline')];
  if (!isDay(start)) errors.start = DAY;
  if (!isDay(end)) errors.end = DAY;
  else if (errors.start === undefined && end < start) errors.end = ORDER;
  if (deadline !== '' && !isDay(deadline)) errors.deadline = DAY;
  const ranges: NewIssue['ranges'] = [];
  for (const n of RANGES) {
    const range = { start: value(`range-start-${n}`), end: value(`range-end-${n}`) };
    if (range.start === '' && range.end === '') continue;
    if (!isDay(range.start) || !isDay(range.end)) errors[`range-${n}`] = 'Choose both dates, or leave both empty.';
    else if (range.end < range.start) errors[`range-${n}`] = ORDER;
    else if (ranges.some((r) => range.start <= r.end && r.start <= range.end)) errors[`range-${n}`] = 'These dates are already in another row.';
    else ranges.push(range);
  }
  // F1: the calendar runs from the first date of the rows to the last, or over the period when there is no row.
  if (ranges.length > 0) {
    const months = monthsOf(ranges.map((r) => r.start).sort()[0] as string, ranges.map((r) => r.end).sort().at(-1) as string);
    const last = RANGES.findLast((n) => value(`range-start-${n}`) !== '') as (typeof RANGES)[number];
    if (months > MAX_MONTHS) errors[`range-${last}`] ??= `The calendar holds three months at most. From the first date to the last, these rows cover ${months}.`;
  } else if (errors.start === undefined && errors.end === undefined && !RANGES.some((n) => errors[`range-${n}`] !== undefined)) {
    const months = monthsOf(start, end);
    if (months > MAX_MONTHS) errors.end = `The calendar holds three months at most, and these days cover ${months}. Choose an earlier last day, or fill in the calendar rows below.`;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { title, kind: kind as NewIssue['kind'], slug: `${start.slice(0, 7)}${kind === 'xtra' ? '-xtra' : ''}`, volume: Number(numbers[0]), issueNumber: Number(numbers[1]), periodStart: start, periodEnd: end, ranges, deadline },
  };
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Saves the new issue, and opens it. */
export async function runNewIssue(api: EditorApi, reader: Reader | undefined, issue: NewIssue): Promise<SaveOutcome> {
  if (reader === undefined) return { status: 401, signIn: true };
  try {
    return { redirect: ISSUE_LINKS.issue((await api.createEdition(reader, issue)).id) };
  } catch (error) {
    if (error instanceof SignInAgain) return { status: 401, signIn: true };
    if (error instanceof Duplicate) return { status: 409, notice: 'Nothing was saved: there is already an issue that starts in this month. Change the first day, or open that issue from the list.' };
    if (error instanceof NotAllowed) return { status: 403, notice: 'Nothing was saved: only the Newsletter Editor or the Admin can start an issue.' };
    if (error instanceof EditorRefused) return { status: 409, notice: `Nothing was saved: ${sentence(error.reason)}` };
    return unconfirmed(error, { href: ISSUE_LINKS.list, label: 'Look at the list of issues' }) ?? { status: 503, unavailable: true, notice: 'Nothing was saved: the site could not reach its records just now. Try again in a few minutes.' };
  }
}
