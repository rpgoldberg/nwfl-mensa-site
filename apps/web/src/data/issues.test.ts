// The newsletter's issues by year: what a loader's title says, what stands where in a year's list,
// the current issue, and the periods no copy is known of. Made-up issues only.
import { describe, expect, it } from 'vitest';
import { EXTRAS, issueContract } from '../../../api/src/load/issue';
import { EXPECTED, FIRST_YEAR, MISSING, currentIssue, entriesOf, issueYears, oldIssueFile, readTitle, recentEntries, readYear, stillAdding, yearRange, yearsOf } from './issues';
import type { Issue } from './site-data';

const issue = (period: string, months: 1 | 2 = 1, over: Partial<Issue> = {}): Issue => ({ period, label: issueContract({ period, months }).title, pdf: `/documents/${period}.pdf`, source: 'pipeline', ...over });
const extra = (period: string, kind: keyof typeof EXTRAS = 'flyer', n?: number, months: 1 | 2 = 1): Issue => {
  const { title } = issueContract({ period, months, extra: { kind, ...(n === undefined ? {} : { n }) } });
  return { period, label: title, extra: title.split(': ')[1]!, pdf: `/documents/${period}-${kind}.pdf`, source: 'pipeline' };
};
const TODAY = '2026-12-23';

describe('readTitle', () => {
  it('reads back every title the issue loader makes: one month, two, December over the year, each with every extra', () => {
    for (const period of ['2015-01', '2015-03', '2015-11', '2015-12', '2006-02']) {
      for (const months of [1, 2] as const) {
        const { title } = issueContract({ period, months });
        expect(readTitle(title), title).toEqual({ period, months, when: title.replace('Pensa Mensa, ', '') });
        for (const kind of Object.keys(EXTRAS) as (keyof typeof EXTRAS)[]) {
          for (const n of [undefined, 2, 9]) {
            const named = issueContract({ period, months, extra: { kind, ...(n === undefined ? {} : { n }) } }).title;
            expect(readTitle(named), named).toEqual({ period, months, when: title.replace('Pensa Mensa, ', ''), extra: `${EXTRAS[kind]}${n === undefined ? '' : ` ${n}`}` });
          }
        }
      }
    }
  });

  it.each(['Our bylaws', 'Pensa Mensa', 'Pensa Mensa, 2015', 'Pensa Mensa, Marsh 2015', 'Pensa Mensa, March-May 2015', 'Pensa Mensa, March 2015: Pat at home', 'Pensa Mensa, March 2015: Flyer 1', 'Pensa Mensa, December 2015-January 2015', 'Pensa Mensa, December-January 2016', 'Pensa Mensa, March 2015 ', 'pensa mensa, march 2015'])(
    'takes %j for no issue',
    (title) => expect(readTitle(title)).toBeUndefined(),
  );
});

describe('the years', () => {
  it('are every year from the first issue to this one, newest first, for every reader alike', () => {
    expect(issueYears(TODAY)[0]).toBe(2026);
    expect(issueYears(TODAY).at(-1)).toBe(FIRST_YEAR);
    expect(issueYears(TODAY)).toHaveLength(21);
  });

  it('are read from an address only as four plain digits of one of them', () => {
    expect(readYear('2015', TODAY)).toBe(2015);
    for (const other of [undefined, '', '2005', '2027', '02015', '2015.0', ' 2015', '20 15', '２０１５', '2015-03', 'constructor']) expect(readYear(other, TODAY), String(other)).toBeUndefined();
  });

  it('leave no issue out: the first also takes anything older, and the last anything dated later', () => {
    expect(yearRange(2015, TODAY)).toEqual({ from: 2015, to: 2015 });
    expect(yearRange(2006, TODAY)).toEqual({ to: 2006 });
    expect(yearRange(2026, TODAY)).toEqual({ from: 2026 });
  });
});

describe('currentIssue', () => {
  it('is the newest issue by its months, whatever the order they were loaded in', () => {
    const old = Array.from({ length: 200 }, (_unused, n) => issue(`${2006 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`));
    expect(currentIssue([...old, issue('2026-10', 2), ...old], TODAY)?.period).toBe('2026-10');
  });

  it('is never an extra, though it is newer than the issue', () => {
    expect(currentIssue([extra('2026-12'), issue('2026-10', 2)], TODAY)?.period).toBe('2026-10');
  });

  it('is not an issue dated in the future, except next month\'s, which comes out at the end of this one', () => {
    expect(currentIssue([issue('2031-02'), issue('2027-02', 2), issue('2026-10', 2)], TODAY)?.period).toBe('2026-10');
    expect(currentIssue([issue('2027-02', 2), issue('2026-12', 2)], '2027-01-28')?.period).toBe('2027-02');
    expect(currentIssue([issue('2027-01', 2), issue('2026-10', 2)], TODAY)?.period).toBe('2027-01');
  });

  it('is none when there is no issue, or none dated yet', () => {
    expect(currentIssue([], TODAY)).toBeUndefined();
    expect(currentIssue([issue('2031-02'), extra('2026-10')], TODAY)).toBeUndefined();
  });
});

describe('entriesOf', () => {
  const shape = (issues: readonly Issue[], options = {}) => entriesOf(issues, options).map((e) => [e.id, e.label, e.issue?.period, e.extras.map((x) => x.extra), e.missing === true]);

  it('puts an extra under the issue of its month, a two-month issue\'s second month too, and never as an issue', () => {
    expect(shape([extra('2021-07', 'calendar'), issue('2021-06', 2), extra('2021-06', 'flyer', 2), extra('2021-06')])).toEqual([
      ['issue-2021-06', 'Pensa Mensa, June-July 2021', '2021-06', ['Flyer', 'Flyer 2', 'Calendar'], false],
    ]);
  });

  it('puts one with no issue under its month, in its place among the issues', () => {
    expect(shape([issue('2019-05'), extra('2019-06', 'calendar'), issue('2019-08'), extra('2019-06', 'party-notice')])).toEqual([
      ['issue-2019-08', 'Pensa Mensa, August 2019', '2019-08', [], false],
      ['issue-2019-06', 'June 2019', undefined, ['Calendar', 'Party notice'], false],
      ['issue-2019-05', 'Pensa Mensa, May 2019', '2019-05', [], false],
    ]);
  });

  it('gives an extra to the issue that starts in its month before one that ends in it', () => {
    expect(shape([issue('2022-12', 2), issue('2023-01', 2), extra('2023-01', 'special-edition')]).map((e) => e[3])).toEqual([['Special edition'], []]);
  });

  it('keeps two issues of one month apart, each with an id of its own', () => {
    expect(new Set(shape([issue('2015-03'), issue('2015-03', 2)]).map((e) => e[0])).size).toBe(2);
  });
});

describe('the periods no copy is known of', () => {
  const missing = (year: number, issues: readonly Issue[] = []) => entriesOf(issues, { missing: MISSING.filter((m) => m.period.startsWith(String(year))) }).filter((e) => e.missing).map((e) => e.label);

  it('are the thirteen periods with no known copy', () => {
    expect(MISSING).toHaveLength(13);
    expect(missing(2007)).toEqual(['November 2007', 'October 2007', 'September 2007', 'August 2007']);
    expect(missing(2008)).toEqual(['December 2008', 'November 2008', 'July 2008', 'June 2008', 'May 2008', 'March 2008']);
    expect(missing(2009)).toEqual(['February 2009', 'January 2009']);
    expect([2010, 2011, 2012, 2016, 2017].flatMap((year) => missing(year))).toEqual([]);
    expect(missing(2023)).toEqual(['April-May 2023 (Volume 27, Number 3)']);
  });

  it('leave the list by themselves once an issue for them is there, and not for an extra', () => {
    expect(missing(2009, [issue('2009-02')])).toEqual(['January 2009']);
    expect(missing(2009, [issue('2008-12', 2)])).toEqual(['February 2009']);
    expect(missing(2009, [extra('2009-02')])).toEqual(['February 2009', 'January 2009']);
    for (const [period, months] of [['2023-04', 1], ['2023-04', 2], ['2023-05', 1]] as const) expect(missing(2023, [issue(period, months)]), period).toEqual([]);
    expect(missing(2023, [issue('2023-02', 2), issue('2023-06', 2)])).toHaveLength(1);
  });

  it('hold an extra of theirs in the same place', () => {
    const [only] = entriesOf([extra('2008-03')], { missing: MISSING.filter((m) => m.period === '2008-03') });
    expect(only).toMatchObject({ label: 'March 2008', missing: true, extras: [{ extra: 'Flyer' }] });
  });

  it('are named to no reader unless asked for', () => {
    expect(entriesOf([]).length).toBe(0);
  });
});

describe('recentEntries', () => {
  it('is the lines before the current issue, as far as the number of issues asked for, months with only extras among them', () => {
    const entries = entriesOf([issue('2027-06'), issue('2026-10', 2), issue('2026-08'), extra('2026-07'), issue('2026-06'), issue('2026-05'), issue('2026-04')]);
    const at = (count: number) => recentEntries(entries, entries.find((e) => e.period === '2026-10')?.issue, count).map((e) => e.period);
    expect(at(2)).toEqual(['2026-08', '2026-07', '2026-06']);
    expect(at(9)).toEqual(['2026-08', '2026-07', '2026-06', '2026-05', '2026-04']);
    expect(recentEntries(entries, undefined, 1).map((e) => e.period)).toEqual(['2027-06']);
  });
});

describe('yearsOf', () => {
  it('groups entries by year, newest first', () => {
    expect(yearsOf(entriesOf([issue('2025-12', 2), issue('2026-02', 2), issue('2024-01')])).map(([year, list]) => [year, list.length])).toEqual([['2026', 1], ['2025', 1], ['2024', 1]]);
  });
});

describe('oldIssueFile', () => {
  // The API names a file by its title (apps/api files.ts fileName).
  const named = (title: string) => `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.pdf`;

  it('is every issue and extra whose first month began a year ago or more', () => {
    for (const months of [1, 2] as const) {
      for (const [period, old] of [['2006-02', true], ['2025-11', true], ['2025-12', true], ['2026-01', false], ['2026-12', false]] as const) {
        expect(oldIssueFile(named(issueContract({ period, months }).title), TODAY), `${period} ${months}`).toBe(old);
        expect(oldIssueFile(named(issueContract({ period, months, extra: { kind: 'special-edition', n: 2 } }).title), TODAY), `${period} extra`).toBe(old);
      }
    }
  });

  it('is one whose name does not say: an issue with a changed title, or a file named by its id', () => {
    for (const name of ['pensa-mensa-withheld-2026.pdf', 'pensa-mensa.pdf', 'f0000000-0000-4000-8000-000000000010.pdf']) expect(oldIssueFile(name, TODAY), name).toBe(true);
  });

  it('is no other document', () => {
    for (const name of ['our-bylaws.pdf', 'minutes-march-2015.pdf']) expect(oldIssueFile(name, TODAY), name).toBe(false);
  });
});

describe('the issues still to be added', () => {
  const made = (period: string, more: Partial<Issue> = {}): Issue => ({ period, label: 'Pensa Mensa', summary: '', source: 'pipeline', ...more });
  const all = Object.entries(EXPECTED).flatMap(([year, months]) => months.split(' ').map((month) => made(`${year}-${month}`)));
  const of = (year: number) => all.filter((i) => i.period.startsWith(String(year)));

  it('are expected for every year from the first, each month once and in order, and none of a period with no known copy', () => {
    expect(Object.keys(EXPECTED).map(Number)).toEqual(Array.from({ length: 21 }, (_unused, n) => FIRST_YEAR + n));
    for (const [year, months] of Object.entries(EXPECTED)) {
      expect(months, year).toMatch(/^(0[1-9]|1[0-2])( (0[1-9]|1[0-2]))*$/);
      expect(months.split(' '), year).toEqual([...new Set(months.split(' '))].sort());
    }
    // How many of each year: changed together with the list alone.
    expect(Object.keys(EXPECTED).map((year) => of(Number(year)).length)).toEqual([11, 8, 6, 10, 12, 12, 12, 12, 12, 12, 12, 10, 12, 7, 5, 6, 5, 5, 6, 6, 3]);
    for (const { period, until } of MISSING) expect(all.filter((i) => i.period >= period && i.period <= until), period).toEqual([]);
  });

  it('are none once each expected issue is there, year by year and for all of them; one alone that is not there counts', () => {
    expect(stillAdding(all)).toBe(false);
    for (const gone of all) {
      const year = Number(gone.period.slice(0, 4));
      expect(stillAdding(of(year), year), gone.period).toBe(false);
      expect(stillAdding(of(year).filter((i) => i !== gone), year), gone.period).toBe(true);
      expect(stillAdding(all.filter((i) => i !== gone)), gone.period).toBe(true);
    }
  });

  it('are not made up for by an extra of the month, an issue of another month, or a second one', () => {
    const [first, ...rest] = of(2015) as [Issue, ...Issue[]];
    for (const other of [made(first.period, { extra: 'Flyer' }), made('2014-01'), rest[0]!]) expect(stillAdding([...rest, other], 2015), other.period).toBe(true);
    expect(stillAdding([...of(2015), made('2015-07')], 2015)).toBe(false);
  });

  it('are none of a year nothing is expected for', () => {
    expect(stillAdding([], 2027)).toBe(false);
    expect(stillAdding([], 2005)).toBe(false);
  });
});
