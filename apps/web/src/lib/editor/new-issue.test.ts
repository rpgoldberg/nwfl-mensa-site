// COMPOSE C2-9: the new-issue form. Every issue is made up.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ApiUnavailable } from '../api/client';
import { Duplicate, type EditorApi, EditorRefused, type NewIssue, NotAllowed, SignInAgain } from '../api/editor';
import { RANGES, formOf, leftOutLine, parseNewIssue, runNewIssue } from './new-issue';

const NEXT: NewIssue = {
  title: 'February-March 2042', kind: 'regular', slug: '2042-02', volume: 46, issueNumber: 1, periodStart: '2042-02-01', periodEnd: '2042-03-31',
  ranges: [{ start: '2042-02-01', end: '2042-02-28' }, { start: '2042-03-01', end: '2042-03-31' }], deadline: '2042-01-10',
};
const post = (values: Record<string, string>) => (name: string) => ({ ...(formOf(NEXT) as Record<string, string>), ...values })[name];
const E = 'e0000000-0000-4000-8000-00000000000a';
const READER = { bearer: 'b' } as never;

describe('the form', () => {
  it('is filled in from the suggested issue, with room for another calendar range, and posts back as it came', () => {
    expect(formOf(NEXT)).toEqual({
      title: 'February-March 2042', kind: 'regular', volume: '46', number: '1', start: '2042-02-01', end: '2042-03-31', deadline: '2042-01-10',
      'range-start-1': '2042-02-01', 'range-end-1': '2042-02-28', 'range-start-2': '2042-03-01', 'range-end-2': '2042-03-31', 'range-start-3': '', 'range-end-3': '',
    });
    expect(RANGES).toEqual([1, 2, 3]);
    expect(parseNewIssue(post({}))).toEqual({ ok: true, value: NEXT });
  });

  it('is empty with no last issue, for a regular one', () => {
    const empty = formOf(undefined);
    expect(empty.kind).toBe('regular');
    expect(Object.entries(empty).filter(([name]) => name !== 'kind').every(([, value]) => value === '')).toBe(true);
    expect(formOf({ ...NEXT, volume: 0, issueNumber: 0 })).toMatchObject({ volume: '', number: '' });
  });

  it('takes every field as changed; the address follows the first month, and an extra issue says so in it', () => {
    const changed = parseNewIssue(post({ title: '  A special  ', kind: 'xtra', volume: '', number: '', start: '2042-05-03', end: '2042-05-09', deadline: '', 'range-start-1': '', 'range-end-1': '', 'range-start-2': '', 'range-end-2': '' }));
    expect(changed).toEqual({ ok: true, value: { title: 'A special', kind: 'xtra', slug: '2042-05-xtra', volume: 0, issueNumber: 0, periodStart: '2042-05-03', periodEnd: '2042-05-09', ranges: [], deadline: '' } });
  });

  it('says beside each field what is wrong with it', () => {
    const errors = (values: Record<string, string>) => {
      const parsed = parseNewIssue(post(values));
      return parsed.ok ? {} : parsed.errors;
    };
    expect(Object.keys(errors({ title: ' ' }))).toEqual(['title']);
    expect(Object.keys(errors({ title: 'x'.repeat(121) }))).toEqual(['title']);
    expect(Object.keys(errors({ kind: 'weekly' }))).toEqual(['kind']);
    for (const bad of ['0', '-1', '1.5', 'six', '100000']) expect(Object.keys(errors({ volume: bad, number: bad })), bad).toEqual(['volume', 'number']);
    expect(Object.keys(errors({ volume: '', kind: 'xtra' }))).toEqual(['volume']);
    // F1: a regular issue cannot be frozen without both, and no page adds them later.
    expect(errors({ volume: '', number: '' })).toEqual({ volume: 'A regular issue needs a volume.', number: 'A regular issue needs an issue number.' });
    expect(Object.keys(errors({ volume: '' }))).toEqual(['volume']);
    expect(Object.keys(errors({ number: '' }))).toEqual(['number']);
    for (const bad of ['', '2042-02-30', 'soon', '2042-2-1']) expect(Object.keys(errors({ start: bad })), bad).toEqual(['start']);
    expect(errors({ end: '2042-01-31' })).toEqual({ end: 'The last day is before the first day.' });
    expect(Object.keys(errors({ deadline: '2042-13-01' }))).toEqual(['deadline']);
    expect(Object.keys(errors({ 'range-end-2': '' }))).toEqual(['range-2']);
    expect(errors({ 'range-end-1': '2042-01-01' })).toEqual({ 'range-1': 'The last day is before the first day.' });
    expect(errors({ 'range-start-2': '2042-02-01' })).toEqual({ 'range-2': 'These dates are already in another row.' });
  });
});

describe('the calendar holds three months at most (F1)', () => {
  const none = { 'range-start-1': '', 'range-end-1': '', 'range-start-2': '', 'range-end-2': '' };
  const errorsOf = (values: Record<string, string>) => {
    const parsed = parseNewIssue(post(values));
    return parsed.ok ? {} : parsed.errors;
  };

  it('says so beside the last row that is filled in, or beside the last day when there is no row', () => {
    expect(errorsOf({ 'range-start-3': '2042-04-01', 'range-end-3': '2042-05-01' })).toEqual({ 'range-3': 'The calendar holds three months at most. From the first date to the last, these rows cover 4.' });
    expect(errorsOf({ 'range-end-2': '2042-05-01' })).toEqual({ 'range-2': 'The calendar holds three months at most. From the first date to the last, these rows cover 4.' });
    expect(errorsOf({ ...none, end: '2042-05-01' })).toEqual({ end: 'The calendar holds three months at most, and these days cover 4. Choose an earlier last day, or fill in the calendar rows below.' });
    // Rows that fit stand in for a longer period.
    expect(errorsOf({ end: '2042-06-30' })).toEqual({});
  });

  it('is the rule the layout, the proof and the freeze use: the same answer on 2,000 random issues', async () => {
    // The API's own code, loaded by path: it is no part of this app, and must never drift from it.
    const api = new URL('../../../../api/src/', import.meta.url);
    const { monthsBetween } = (await import(/* @vite-ignore */ new URL('newsletter/content-json.ts', api).pathname)) as { monthsBetween: (from: string, to: string) => unknown[] };
    const max = Number(/MAX_CALENDAR_MONTHS = (\d+);/.exec(readFileSync(new URL('render/issue-input.ts', api), 'utf8'))?.[1]);
    expect(max).toBe(3);
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const day = (n: number) => new Date(Date.UTC(2042, 0, 1 + n)).toISOString().slice(0, 10);
    let refused = 0;
    for (let i = 0; i < 2000; i += 1) {
      const first = rnd(400);
      const values: Record<string, string> = { start: day(first), end: day(first + rnd(150)) };
      const rows: { start: string; end: string }[] = [];
      let at = first;
      for (const n of RANGES) {
        const used = rnd(3) > 0;
        const row = used ? { start: day(at), end: day(at + rnd(45)) } : { start: '', end: '' };
        if (used) {
          rows.push(row);
          at = (Date.parse(row.end) - Date.UTC(2042, 0, 1)) / 86_400_000 + 1 + rnd(20);
        }
        values[`range-start-${n}`] = row.start;
        values[`range-end-${n}`] = row.end;
      }
      // export.ts gridRange: the first start to the last end of the rows, else the period.
      const grid = rows.length > 0 ? { from: rows[0]!.start, to: rows.at(-1)!.end } : { from: values['start'] as string, to: values['end'] as string };
      const tooLong = monthsBetween(grid.from, grid.to).length > max;
      expect(parseNewIssue(post(values)).ok, JSON.stringify(values)).toBe(!tooLong);
      refused += Number(tooLong);
    }
    expect(refused).toBeGreaterThan(200);
    expect(refused).toBeLessThan(1800);
  });
});

describe('calendar rows the form has no room for (F11)', () => {
  it('says how many were left out', () => {
    const rows = (n: number): NewIssue => ({ ...NEXT, ranges: Array.from({ length: n }, () => ({ start: '2042-02-01', end: '2042-02-02' })) });
    expect(leftOutLine(rows(4))).toBe('The last issue has 4 calendar rows and this form has 3, so 1 was left out.');
    expect(leftOutLine(rows(5))).toBe('The last issue has 5 calendar rows and this form has 3, so 2 were left out.');
    expect(leftOutLine(rows(3))).toBeUndefined();
    expect(leftOutLine(undefined)).toBeUndefined();
  });
});

describe('saving it', () => {
  const api = (answer: () => Promise<unknown>) => ({ createEdition: vi.fn(answer) }) as unknown as EditorApi;

  it('opens the new issue', async () => {
    const saving = api(() => Promise.resolve({ id: E }));
    expect(await runNewIssue(saving, READER, NEXT)).toEqual({ redirect: `/officer-area/issues/${E}` });
    expect(saving.createEdition).toHaveBeenCalledWith(READER, NEXT);
  });

  it('says plainly that nothing was saved, and why', async () => {
    const cases: [Error, number, RegExp][] = [
      [new Duplicate('x'), 409, /already an issue that starts in this month/],
      [new EditorRefused('x', 'a value is not allowed'), 409, /a value is not allowed\.$/],
      [new NotAllowed('x'), 403, /only the Newsletter Editor or the Admin/],
      [new ApiUnavailable('x'), 503, /Try again in a few minutes/],
    ];
    for (const [error, status, words] of cases) {
      const done = await runNewIssue(api(() => Promise.reject(error)), READER, NEXT);
      expect(done, error.name).toMatchObject({ status });
      expect((done as { notice: string }).notice, error.name).toMatch(/^Nothing was saved/);
      expect((done as { notice: string }).notice, error.name).toMatch(words);
    }
    expect(await runNewIssue(api(() => Promise.reject(new SignInAgain('x'))), READER, NEXT)).toEqual({ status: 401, signIn: true });
    expect(await runNewIssue(api(() => Promise.resolve()), undefined, NEXT)).toEqual({ status: 401, signIn: true });
  });
});
