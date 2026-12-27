// ============================================================================
// The newsletter's issues by year, for /news, /news/<year> and Home.
//
// The titles are the issue loader's (apps/api src/load/issue.ts); issues.test.ts reads
// back every one it can make. A title is read for the months it names, to order and
// to group, and shown as the API gave it.
//
// What the pages say must be true for each reader, and must not tell the public that
// the site holds an issue it does not show them:
//   - Every year from FIRST_YEAR to this one has a page and a link, for everybody,
//     whatever is in it. The first also takes anything older, the last anything dated
//     later, so no issue is out of reach.
//   - A period with no known copy (MISSING) is named only to readers of the members
//     copies (members, and guests the API answers as members): they are given every
//     issue there is, so for them the list is true. The public is told NOT_ALL and
//     that members may find more, on every year alike.
//   - While issues are still being added, a year that has not all of them yet says so to
//     everybody (STILL_ADDING), in place of NOT_ALL: nobody is asked for a copy of an issue
//     that is on its way. A page tells it by the issues its reader is shown, News and the
//     search by the public's list, so it says nothing of an issue for members only.
// ============================================================================
import type { Issue } from './site-data';

/** The year of the oldest issue known (February 2006). */
export const FIRST_YEAR = 2006;

/** What the public is told on every page of the list, always: it is true whatever is loaded, and tells nothing. */
export const NOT_ALL = 'This list may not have every issue. If you have a copy of one that is not here, please tell the Editor.';
/** And, signed out, above the list of a year with no public copy (with one, PUBLIC_COPY says it too): true whatever the year holds, so it tells nothing of it. */
export const MORE_INSIDE = 'Members who sign in may find more here.';
/** What everybody is told instead while a year, or for News any of them, has not all of its issues (EXPECTED). */
export const STILL_ADDING = 'Older issues are still being added.';
/** What a reader of the members copies is told of a period in MISSING. */
export const NO_COPY = 'No copy known. If you have one, please tell the Editor.';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const pad = (n: number) => String(n).padStart(2, '0');
/** Months counted from year 0, so periods can be compared and added to. */
const monthNumber = (period: string) => Number(period.slice(0, 4)) * 12 + Number(period.slice(5, 7)) - 1;
const periodOf = (month: number) => `${String(Math.floor(month / 12)).padStart(4, '0')}-${pad((month % 12) + 1)}`;
export const monthName = (period: string) => `${MONTHS[Number(period.slice(5, 7)) - 1]} ${period.slice(0, 4)}`;

export interface TitleRead {
  /** The first month, YYYY-MM. */
  period: string;
  months: 1 | 2;
  /** The months in words, as the title has them: "March 2015". */
  when: string;
  /** What a title of an extra calls it: "Flyer 2". */
  extra?: string;
}

const TITLE = /^Pensa Mensa, (([A-Z][a-z]+)(?: ([0-9]{4}))?(?:-([A-Z][a-z]+))?(?: ([0-9]{4}))?)(?:: ((?:Calendar|Errata notice|Flyer|Party notice|Proposed bylaws|Special edition)(?: [2-9])?))?$/;

/** What a loader's title says; undefined for any other title. */
export function readTitle(title: string): TitleRead | undefined {
  const [, when = '', first = '', ownYear, second, lastYear, extra] = TITLE.exec(title) ?? [];
  const month = MONTHS.indexOf(first);
  const year = ownYear ?? lastYear;
  if (month < 0 || year === undefined) return undefined;
  const read: TitleRead = { period: `${year}-${pad(month + 1)}`, months: second === undefined ? 1 : 2, when, ...(extra === undefined ? {} : { extra }) };
  if (second === undefined) return lastYear === undefined ? read : undefined;
  if (second !== MONTHS[(month + 1) % 12]) return undefined;
  // Only December names both years, and the second is the next one.
  const right = month === 11 ? ownYear !== undefined && Number(ownYear) + 1 === Number(lastYear) : ownYear === undefined;
  return right ? read : undefined;
}

/** Every year the list has a page for, newest first. `today`: YYYY-MM-DD, in the chapter's time zone. */
export function issueYears(today: string): number[] {
  const last = Number(today.slice(0, 4));
  return Array.from({ length: last - FIRST_YEAR + 1 }, (_unused, n) => last - n);
}

/** The year an address names, or undefined: no page. */
export function readYear(raw: string | undefined, today: string): number | undefined {
  return issueYears(today).find((year) => String(year) === raw);
}

/** The first and last year of the issues on a year's page; an end left out is open. */
export function yearRange(year: number, today: string): { from?: number; to?: number } {
  return { ...(year === FIRST_YEAR ? {} : { from: year }), ...(String(year) === today.slice(0, 4) ? {} : { to: year }) };
}

/**
 * The current issue: the newest by its first month, never an extra, whenever it was loaded. An issue comes out at the
 * end of the month before its first one, so next month's may be the current one, and one dated later is not.
 */
export function currentIssue(issues: readonly Issue[], today: string): Issue | undefined {
  const latest = periodOf(monthNumber(today) + 1);
  return issues.filter((i) => !i.extra && i.period <= latest).reduce<Issue | undefined>((best, i) => (best === undefined || i.period > best.period ? i : best), undefined);
}

export interface MissingPeriod {
  /** The first month, YYYY-MM, and the last one an issue for it could start in. */
  period: string;
  until: string;
  label: string;
}

const months = (from: string, to = from): MissingPeriod[] =>
  Array.from({ length: monthNumber(to) - monthNumber(from) + 1 }, (_unused, n) => periodOf(monthNumber(from) + n)).map((period) => ({ period, until: period, label: monthName(period) }));

/**
 * The issues that were printed and that no copy is known of, proved by the numbers printed on the ones around them. One
 * leaves the list by itself once an issue for it is there (entriesOf).
 */
export const MISSING: readonly MissingPeriod[] = [
  ...months('2007-08', '2007-11'),
  ...months('2008-03'),
  ...months('2008-05', '2008-07'),
  ...months('2008-11', '2009-02'),
  { period: '2023-04', until: '2023-05', label: 'April-May 2023 (Volume 27, Number 3)' },
];

/** "Flyer 2" as "-flyer-2", in the id of the extra's own line. */
const extraSuffix = (extra: string) => `-${extra.toLowerCase().replaceAll(' ', '-')}`;

/** The id of an extra's own line, for a search result to open it by; none for one whose title is no longer the loader's. */
export function extraId(extra: Issue): string | undefined {
  const read = titleOf(extra);
  return read?.extra === undefined ? undefined : `issue-${read.period}${extraSuffix(read.extra)}`;
}

/** Where the list has an issue, or an extra, by its title: its line on the page of its year; undefined for any other title. */
export function issuePlace(title: string, today: string): string | undefined {
  const read = readTitle(title);
  if (read === undefined) return undefined;
  const years = issueYears(today);
  const year = Math.min(Math.max(Number(read.period.slice(0, 4)), FIRST_YEAR), years[0]!);
  return `/news/${year}#issue-${read.period}${read.extra === undefined ? '' : extraSuffix(read.extra)}`;
}

/** One line of the list: an issue, a month that has only extras, or a period with no known copy; each with its extras. */
export interface Entry {
  /** The line's id on its page, for a search result to open it by: issue-<first month>. */
  id: string;
  period: string;
  label: string;
  issue?: Issue;
  extras: Issue[];
  missing?: true;
}

/** What an issue's title says, if that is of the month the issue is of; undefined for a title an officer changed. */
function titleOf(issue: Issue): TitleRead | undefined {
  const read = readTitle(issue.label);
  return read?.period === issue.period ? read : undefined;
}

/** The last month an issue covers: its title alone says whether there are two. */
const lastMonth = (issue: Issue) => monthNumber(issue.period) + (titleOf(issue)?.months ?? 1) - 1;

/** Whether one of these issues is of a period in MISSING, which is then not missing. */
export const fills = (issues: readonly Issue[], gap: MissingPeriod): boolean =>
  issues.some((i) => !i.extra && monthNumber(i.period) <= monthNumber(gap.until) && lastMonth(i) >= monthNumber(gap.period));

/** An issue's lines, newest first, each extra under the issue of its month, or under the month where there is no issue. */
export function entriesOf(issues: readonly Issue[], { missing = [] }: { missing?: readonly MissingPeriod[] } = {}): Entry[] {
  const own = issues.filter((i) => !i.extra);
  const entries: Entry[] = own.map((issue) => ({ id: '', period: issue.period, label: issue.label, issue, extras: [] }));
  for (const gap of missing) {
    if (!fills(own, gap)) entries.push({ id: '', period: gap.period, label: gap.label, extras: [], missing: true });
  }
  const extras = issues.filter((i) => i.extra).sort((a, b) => a.period.localeCompare(b.period) || a.label.localeCompare(b.label));
  for (const extra of extras) {
    const month = monthNumber(extra.period);
    let entry = entries.find((e) => e.period === extra.period) ?? entries.find((e) => e.issue && monthNumber(e.period) <= month && lastMonth(e.issue) >= month);
    if (entry === undefined) {
      entry = { id: '', period: extra.period, label: titleOf(extra)?.when ?? monthName(extra.period), extras: [] };
      entries.push(entry);
    }
    entry.extras.push(extra);
  }
  const seen = new Map<string, number>();
  return entries
    .sort((a, b) => b.period.localeCompare(a.period))
    .map((entry) => {
      const n = (seen.get(entry.period) ?? 0) + 1;
      seen.set(entry.period, n);
      return { ...entry, id: n === 1 ? `issue-${entry.period}` : `issue-${entry.period}-${n}` };
    });
}

/** The lines before the current issue's, down to its `count`th issue; every line when there is no current one. */
export function recentEntries(entries: readonly Entry[], current: Issue | undefined, count: number): Entry[] {
  const before = current === undefined ? [...entries] : entries.filter((e) => e.period < current.period);
  const last = before.filter((e) => e.issue).at(count);
  return last === undefined ? before : before.slice(0, before.indexOf(last));
}

/** The lines by year, newest first. */
export function yearsOf(entries: readonly Entry[]): [string, Entry[]][] {
  return [...Map.groupBy(entries, (e) => e.period.slice(0, 4))];
}

/** The months in which an issue came out, by year. */
export const EXPECTED: Readonly<Record<number, string>> = {
  2006: '02 03 04 05 06 07 08 09 10 11 12',
  2007: '01 02 03 04 05 06 07 12',
  2008: '01 02 04 08 09 10',
  2009: '03 04 05 06 07 08 09 10 11 12',
  2010: '01 02 03 04 05 06 07 08 09 10 11 12',
  2011: '01 02 03 04 05 06 07 08 09 10 11 12',
  2012: '01 02 03 04 05 06 07 08 09 10 11 12',
  2013: '01 02 03 04 05 06 07 08 09 10 11 12',
  2014: '01 02 03 04 05 06 07 08 09 10 11 12',
  2015: '01 02 03 04 05 06 07 08 09 10 11 12',
  2016: '01 02 03 04 05 06 07 08 09 10 11 12',
  2017: '01 02 03 04 06 08 09 10 11 12',
  2018: '01 02 03 04 05 06 07 08 09 10 11 12',
  2019: '01 02 03 04 05 08 11',
  2020: '03 06 08 10 12',
  2021: '02 04 06 08 10 12',
  2022: '04 06 08 10 12',
  2023: '02 06 08 10 12',
  2024: '02 04 06 08 10 12',
  2025: '02 04 06 08 10 12',
  2026: '02 04 06',
};

/** Whether an expected issue of this year, or with no year of any, is not among these: told by its month alone, whatever its title says. */
export function stillAdding(issues: readonly Issue[], year?: number): boolean {
  const there = new Set(issues.filter((i) => !i.extra).map((i) => i.period));
  const years = year === undefined ? Object.entries(EXPECTED) : [[String(year), EXPECTED[year] ?? ''] as const];
  return years.some(([y, months]) => months !== '' && months.split(' ').some((month) => !there.has(`${y}-${month}`)));
}

const FILE = /^pensa-mensa-([a-z]+)(?:-([0-9]{4}))?(?:-[a-z]+)?(?:-([0-9]{4}))?(?:-[a-z]+(?:-[a-z]+)?(?:-[2-9])?)?\.pdf$/;
const FILE_BY_ID = /^[0-9a-f]{8}-[0-9a-f-]{27}\.pdf$/;

/**
 * Whether a PDF is an issue, or an extra, whose first month began a year ago or more: search engines are asked to leave
 * it out. Told by the name the API gives the file, which it makes from the title; where an issue's name no longer says,
 * or a file is named by its id alone, it is left out too. Any other document is not.
 */
export function oldIssueFile(filename: string, today: string): boolean {
  if (FILE_BY_ID.test(filename)) return true;
  if (!/^pensa-mensa\b/.test(filename)) return false;
  const [, first = '', ownYear, lastYear] = FILE.exec(filename) ?? [];
  const month = MONTHS.findIndex((name) => name.toLowerCase() === first);
  const year = ownYear ?? lastYear;
  if (month < 0 || year === undefined) return true;
  return monthNumber(today) - monthNumber(`${year}-${pad(month + 1)}`) >= 12;
}
