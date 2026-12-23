// Every form's texts, checked at their largest allowed size.
import { describe, expect, it } from 'vitest';
import { parseRuleForm } from '../src/lib/approval-rules';
import { DETAIL_MAX, parseEventForm, urlReview } from '../src/lib/editor/events';
import { parseCount, parseDollars } from '../src/lib/editor/figures';
import { EDIT_FORM_LIMIT, MEMBERS_MARKER, parseApprove, parseDraft, parseNewItem, parseSendBack, parseSubmit } from '../src/lib/editor/form';
import { parseNewIssue } from '../src/lib/editor/new-issue';
import { parseAnswers } from '../src/lib/editor/review';
import { parseSeriesForm } from '../src/lib/editor/series';
import { parseSignStep } from '../src/lib/editor/signoff';
import { keptText } from '../src/lib/editor/writer';
import { parseRecordForm } from '../src/lib/member-records';
import { readQuery } from '../src/lib/search';
import { parseDecisionForm, parseSignupForm } from '../src/lib/signup';

const RUNS = ['\n', '\r\n', ' ', '\t', '\u00a0', '\u200b', '\u2028', '\n ', ':', '\n:', '\n::', '](', '-', '.', '.,;:', '/', '0', '1,', 'a', 'a-', 'www.', 'a@', 'é'];
const ENDS = ['', 'x', '\u0001'];
const texts = (size: number) => RUNS.flatMap((run) => ENDS.map((end) => ({ name: JSON.stringify([run, end]), text: run.repeat(Math.floor(size / run.length)) + end })));

/** Processor time, in milliseconds. */
function time(work: () => unknown): number {
  const before = process.threadCpuUsage();
  work();
  const used = process.threadCpuUsage(before);
  return (used.user + used.system) / 1000;
}
/** The texts over the limit, on the second of two tries. */
const over = (read: (text: string) => unknown, size: number, limit = 150) =>
  texts(size).flatMap(({ name, text }) => {
    if (time(() => read(text)) <= limit) return [];
    const again = time(() => read(text));
    return again <= limit ? [] : [`${name}: ${Math.round(again)} ms`];
  });

const everywhere = (text: string) => () => text;
const events = { mode: 'new', offices: [], venues: [], today: '2026-12-22' };

describe('a form’s texts at their largest allowed size', () => {
  it.each<[string, (text: string) => unknown]>([
    ['the members-only mark', (text) => MEMBERS_MARKER.test(text)],
    ['a new item', (text) => parseNewItem(everywhere(text), [])],
    ['the edit form', (text) => parseDraft(everywhere(text))],
    ['a note to send back', (text) => parseSendBack(everywhere(text))],
    ['an approval', (text) => parseApprove(everywhere(text))],
    ['what is sent for approval', (text) => parseSubmit(everywhere(text))],
    ['the answers on the links', (text) => parseAnswers((name) => (name === 'rows' ? '1' : text))],
    ['an event', (text) => parseEventForm(everywhere(text), events as never)],
    ['a series', (text) => parseSeriesForm(everywhere(text), { ...events, keep: undefined } as never)],
    ['a new issue', (text) => parseNewIssue(everywhere(text))],
    ['a sign-off step', (text) => parseSignStep(everywhere(text))],
    ['an amount', (text) => [parseDollars(text, true), parseCount(text)]],
    ['the approval rule', (text) => parseRuleForm(everywhere(text))],
    ['a sign-up', (text) => parseSignupForm(everywhere(text))],
    ['a decision on a sign-up', (text) => parseDecisionForm(everywhere(text))],
    ['a member record', (text) => parseRecordForm(everywhere(text))],
    ['a search', (text) => readQuery(text)],
  ])('%s', (_name, read) => {
    expect(over(read, EDIT_FORM_LIMIT)).toEqual([]);
  });

  it('the addresses in an event’s details, at the most details may hold', () => {
    const review = (text: string) => urlReview({ url: '', detail: '' }, { url: '', detail: `www.a${text}`.slice(0, DETAIL_MAX) });
    expect(over(review, DETAIL_MAX)).toEqual([]);
  });

  it('a text kept after a sign-in that ran out', async () => {
    const form = new FormData();
    form.set('markup', '\n'.repeat(20_000));
    const kept = await keptText(new Request('http://localhost/', { method: 'POST', body: form }));
    expect(kept.ok).toBe(true);
  });
});

describe('the members-only mark', () => {
  it('is ":members[" anywhere, or ":::" at the start of a line after any white space', () => {
    const plain = /:members\[|^\s*:::/m;
    const parts = [' ', '\t', '\n', '\r', '\u2028', '\u00a0', ':', '::', ':::', ':members[', 'a', '['];
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 50_000; i++) {
      const text = Array.from({ length: 1 + next(8) }, () => parts[next(parts.length)]).join('');
      if (MEMBERS_MARKER.test(text) !== plain.test(text)) expect.fail(JSON.stringify(text));
    }
  });
});
