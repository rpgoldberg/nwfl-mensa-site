// ============================================================================
// The RRULE subset the group's calendar needs (RFC 5545, section 3.3.10):
//
//   FREQ=WEEKLY   [INTERVAL] [BYDAY=MO,TH]                  weekly lunch
//   FREQ=MONTHLY  [INTERVAL] [BYDAY=2FR | -1MO | TU] or [BYMONTHDAY=1,-1]
//   plus at most one of COUNT and UNTIL (a date, or a UTC date-time whose
//   date part is used).
//
// Periods are counted from the series' first date (its DTSTART), weeks
// starting on Monday. Every other part (BYSETPOS, BYMONTH, WKST, DAILY,
// YEARLY, ...) is refused with RecurrenceError rather than approximated: a
// calendar that silently shows the wrong Friday is worse than one that says
// the rule is not supported. A rule is at most MAX_RULE_LENGTH characters and
// names each day once (at most 35 weekdays or 31 month days), so every read of
// the calendar stays quick (calendar-time.test.ts). Written here instead of pulled in as a
// dependency: the subset is small, and its tests pin every case the five
// known series use.
// ============================================================================
import { fromDays, toDays } from './zone.js';

export class RecurrenceError extends Error {
  override name = 'RecurrenceError';
}

export interface DayRule {
  /** 1..5 or -1..-5 within the month; null means every such weekday. */
  ordinal: number | null;
  /** 0 = Sunday ... 6 = Saturday. */
  weekday: number;
}

export interface Rule {
  freq: 'WEEKLY' | 'MONTHLY';
  interval: number;
  byDay: DayRule[];
  byMonthDay: number[];
  until: string | null;
  count: number | null;
}

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const SUPPORTED = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'BYMONTHDAY', 'COUNT', 'UNTIL']);
// Weeks and months are bounded so a bad rule cannot spin.
const MAX_PERIODS = 2_600;
/** Room for the longest rule within the limits below, with an INTERVAL and an UNTIL. */
export const MAX_RULE_LENGTH = 300;
const MAX_BYDAY = 35;
const MAX_BYMONTHDAY = 31;

function fail(message: string): never {
  throw new RecurrenceError(message);
}

function integer(text: string, min: number, max: number, part: string): number {
  if (!/^-?\d+$/.test(text)) fail(`${part} must be a whole number`);
  const value = Number(text);
  if (value < min || value > max) fail(`${part} out of range`);
  return value;
}

/** Refuses a list with more than `max` entries, or with the same day twice. */
function eachOnce(keys: readonly (string | number)[], max: number, part: string): void {
  if (keys.length > max) fail(`${part} has more than ${max} days`);
  if (new Set(keys).size < keys.length) fail(`${part} has the same day twice`);
}

export function parseRule(text: string): Rule {
  if (text.length > MAX_RULE_LENGTH) fail(`the rule is longer than ${MAX_RULE_LENGTH} characters`);
  const parts = new Map<string, string>();
  for (const piece of text.split(';')) {
    const match = /^([A-Z]+)=(.+)$/.exec(piece);
    if (!match) fail(`malformed part '${piece}'`);
    const [, name, value] = match as unknown as [string, string, string];
    if (!SUPPORTED.has(name)) fail(`unsupported part ${name}`);
    if (parts.has(name)) fail(`${name} given twice`);
    parts.set(name, value);
  }
  const freq = parts.get('FREQ');
  if (freq !== 'WEEKLY' && freq !== 'MONTHLY') fail(`unsupported FREQ ${freq ?? '(none)'}`);

  const byDay = (parts.get('BYDAY')?.split(',') ?? []).map((token): DayRule => {
    const match = /^(-?\d)?([A-Z]{2})$/.exec(token);
    const weekday = WEEKDAYS.indexOf(match?.[2] ?? '');
    if (!match || weekday === -1) fail(`malformed BYDAY '${token}'`);
    if (match[1] === undefined) return { ordinal: null, weekday };
    if (freq === 'WEEKLY') fail('BYDAY ordinals need FREQ=MONTHLY');
    const ordinal = integer(match[1], -5, 5, 'BYDAY ordinal');
    if (ordinal === 0) fail('BYDAY ordinal cannot be 0');
    return { ordinal, weekday };
  });
  eachOnce(byDay.map(({ ordinal, weekday }) => `${ordinal ?? ''}${WEEKDAYS[weekday]}`), MAX_BYDAY, 'BYDAY');
  const byMonthDay = (parts.get('BYMONTHDAY')?.split(',') ?? []).map((token) => {
    const day = integer(token, -31, 31, 'BYMONTHDAY');
    if (day === 0) fail('BYMONTHDAY cannot be 0');
    return day;
  });
  eachOnce(byMonthDay, MAX_BYMONTHDAY, 'BYMONTHDAY');
  if (byMonthDay.length > 0 && freq === 'WEEKLY') fail('BYMONTHDAY needs FREQ=MONTHLY');
  if (byMonthDay.length > 0 && byDay.length > 0) fail('BYDAY with BYMONTHDAY is not supported');

  const untilText = parts.get('UNTIL');
  const until = untilText === undefined ? null : /^(\d{4})(\d{2})(\d{2})(T\d{6}Z)?$/.exec(untilText);
  if (until === null && untilText !== undefined) fail('UNTIL must be YYYYMMDD or YYYYMMDDTHHMMSSZ');
  const countText = parts.get('COUNT');
  if (countText !== undefined && untilText !== undefined) fail('COUNT and UNTIL cannot both be set');

  return {
    freq,
    interval: integer(parts.get('INTERVAL') ?? '1', 1, 52, 'INTERVAL'),
    byDay,
    byMonthDay,
    until: until ? `${until[1]}-${until[2]}-${until[3]}` : null,
    count: countText === undefined ? null : integer(countText, 1, 10_000, 'COUNT'),
  };
}

const weekdayOf = (days: number): number => (((days + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday
const mondayOf = (days: number): number => days - ((weekdayOf(days) + 6) % 7);

function monthDays(year: number, month: number): { first: number; length: number } {
  const first = Date.UTC(year, month, 1) / 86_400_000;
  return { first, length: Date.UTC(year, month + 1, 1) / 86_400_000 - first };
}

const ascending = (days: Iterable<number>): number[] => [...new Set(days)].sort((a, b) => a - b);

/** The rule's days in a month of `length` days whose first is a `firstWeekday`: 0 for the first, each once, ascending. */
function daysInMonth(rule: Rule, firstWeekday: number, length: number, anchorDay: number): number[] {
  if (rule.byMonthDay.length > 0) {
    return ascending(rule.byMonthDay.map((day) => (day > 0 ? day - 1 : length + day)).filter((index) => index >= 0 && index < length));
  }
  if (rule.byDay.length === 0) return anchorDay <= length ? [anchorDay - 1] : [];
  return ascending(
    rule.byDay.flatMap(({ ordinal, weekday }) => {
      const matching: number[] = [];
      for (let d = (weekday - firstWeekday + 7) % 7; d < length; d += 7) matching.push(d);
      if (ordinal === null) return matching;
      const pick = ordinal > 0 ? matching[ordinal - 1] : matching[matching.length + ordinal];
      return pick === undefined ? [] : [pick];
    }),
  );
}

/** The dates of a rule anchored on `startsOn`, within [from, to], ascending. */
export function expand(rule: Rule, startsOn: string, from: string, to: string): string[] {
  const anchor = toDays(startsOn);
  const lo = Math.max(toDays(from), anchor);
  const hi = Math.min(toDays(to), rule.until === null ? Infinity : toDays(rule.until));
  if (hi < lo) return [];
  const out: string[] = [];
  let produced = 0;
  const anchorDate = new Date(anchor * 86_400_000);
  // Worked out once: a week's days, and a month's for each of the 28 shapes a month can have (its first weekday, its length).
  const inWeek = ascending((rule.byDay.length > 0 ? rule.byDay.map((d) => d.weekday) : [weekdayOf(anchor)]).map((weekday) => (weekday + 6) % 7));
  const inMonth = new Map<number, number[]>();
  for (let period = 0; period < MAX_PERIODS; period += rule.interval) {
    let start: number;
    let days = inWeek;
    if (rule.freq === 'WEEKLY') {
      start = mondayOf(anchor) + period * 7;
      if (start > hi) break;
    } else {
      const month = anchorDate.getUTCMonth() + period;
      const { first, length } = monthDays(anchorDate.getUTCFullYear() + Math.floor(month / 12), month % 12);
      if (first > hi) break;
      start = first;
      const shape = length * 7 + weekdayOf(first);
      days = inMonth.get(shape) ?? daysInMonth(rule, weekdayOf(first), length, anchorDate.getUTCDate());
      inMonth.set(shape, days);
    }
    for (const offset of days) {
      const day = start + offset;
      if (day < anchor) continue;
      produced += 1;
      if (rule.count !== null && produced > rule.count) return out;
      if (day >= lo && day <= hi) out.push(fromDays(day));
    }
  }
  return out;
}
