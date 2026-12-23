// ============================================================================
// An issue of Pensa Mensa as a bundle names it, and what the site calls it:
// slug, title and summary, built here from the bundle's few fields alone, so
// no free text, and so no personal data, reaches them (the S4 contract).
//
//   nwfl-issue/1 and /2   { period, volume, number }: a two-month issue.
//   nwfl-issue/3          { period, months, volume?, number?, extra? }
//     months   1 or 2: "March 2015", or "March-April 2015"; a two-month
//              December issue names both years ("December 2015-January 2016").
//     volume, number   as printed, a wrong one too; left out where the issue
//              prints none. The issue is listed by its period, never by them.
//     extra    a second document of the same period, of a fixed kind, and its
//              number from the second one on: "March 2015: Flyer 2", slug
//              pensa-mensa-2015-03-flyer-2. No kind is free text.
//
// Every slug starts pensa-mensa-YYYY-MM, the first month the issue covers: the
// search and the lists order issues by it (content/issue-order.ts).
// ============================================================================
import { LoadError, known, matching, object, own, wholeNumber } from './input.js';

/** The kinds of extra, and what each is called in a title. A kind is also the end of the slug. */
export const EXTRAS = {
  calendar: 'Calendar',
  errata: 'Errata notice',
  flyer: 'Flyer',
  'party-notice': 'Party notice',
  'proposed-bylaws': 'Proposed bylaws',
  'special-edition': 'Special edition',
} as const;
export type ExtraKind = keyof typeof EXTRAS;

export interface Issue {
  /** The first month of the issue, YYYY-MM. */
  period: string;
  /** How many months it covers; two when absent (nwfl-issue/1 and /2). */
  months?: 1 | 2;
  volume?: number;
  number?: number;
  extra?: { kind: ExtraKind; n?: number };
}

export interface Contract {
  slug: string;
  title: string;
  summary: string;
}

/** The slug of an issue or an extra as this file builds it, and of nothing else. */
export const ISSUE_SLUG = new RegExp(`^pensa-mensa-[0-9]{4}-(0[1-9]|1[0-2])(-(${Object.keys(EXTRAS).join('|')})(-[2-9])?)?$`);

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function monthsOf(issue: Issue): string {
  const [year, month] = issue.period.split('-').map(Number) as [number, number];
  const first = MONTHS[month - 1] as string;
  if (issue.months === 1) return `${first} ${year}`;
  // A December issue runs into January of the next year, so each month carries its own year.
  return month === 12 ? `${first} ${year}-${MONTHS[0] as string} ${year + 1}` : `${first}-${MONTHS[month] as string} ${year}`;
}

/** The S4 contract: built from the issue's fields alone, so it can carry no personal data. */
export function issueContract(issue: Issue): Contract {
  const { volume, number, extra } = issue;
  const nth = extra?.n;
  return {
    slug: `pensa-mensa-${issue.period}${extra === undefined ? '' : `-${extra.kind}${nth === undefined ? '' : `-${nth}`}`}`,
    title: `Pensa Mensa, ${monthsOf(issue)}${extra === undefined ? '' : `: ${EXTRAS[extra.kind]}${nth === undefined ? '' : ` ${nth}`}`}`,
    summary: [...(volume === undefined ? [] : [`Volume ${volume}`]), ...(number === undefined ? [] : [`Number ${number}`])].join(', '),
  };
}

const PERIOD = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

/** The issue of an nwfl-issue/1 or /2 bundle. */
export function parseIssue(value: unknown): Issue {
  const json = object(value, 'issue');
  known(json, 'issue', ['period', 'volume', 'number']);
  // Any month 01-12: the S4 title names a December issue's two years (issueContract).
  const period = matching(own(json, 'period'), PERIOD, 'issue.period', 'the first month, YYYY-MM');
  return { period, volume: wholeNumber(own(json, 'volume'), 'issue.volume', 999), number: wholeNumber(own(json, 'number'), 'issue.number', 12) };
}

/** The issue of an nwfl-issue/3 bundle (see the header). */
export function parseOlderIssue(value: unknown): Issue {
  const json = object(value, 'issue');
  known(json, 'issue', ['period', 'months', 'volume', 'number', 'extra']);
  const issue: Issue = {
    period: matching(own(json, 'period'), PERIOD, 'issue.period', 'the first month, YYYY-MM'),
    months: wholeNumber(own(json, 'months'), 'issue.months', 2) as 1 | 2,
  };
  if (Object.hasOwn(json, 'volume')) issue.volume = wholeNumber(json['volume'], 'issue.volume', 999);
  if (Object.hasOwn(json, 'number')) issue.number = wholeNumber(json['number'], 'issue.number', 999);
  if (Object.hasOwn(json, 'extra')) {
    const extra = object(json['extra'], 'issue.extra');
    known(extra, 'issue.extra', ['kind', 'n']);
    const kind = own(extra, 'kind');
    if (typeof kind !== 'string' || !Object.hasOwn(EXTRAS, kind)) throw new LoadError(`issue.extra.kind must be one of ${Object.keys(EXTRAS).join(', ')}`);
    issue.extra = { kind: kind as ExtraKind };
    // The first of its kind has no number, so each extra has one spelling, and one address.
    if (Object.hasOwn(extra, 'n')) issue.extra.n = wholeNumber(extra['n'], 'issue.extra.n', 9, 2);
  }
  return issue;
}
