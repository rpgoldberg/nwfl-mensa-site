// COMPOSE C2-9: the next issue as it would follow on from the last one, for the new-issue form to show. Only dates and
// numbers: the period right after the last one's and as long, the calendar ranges and the deadline moved as far, and
// the next number; the first issue of a year starts the next volume at 1. The Editor can change all of it.
import { addDays } from '../events/zone.js';

export interface DayRange {
  start: string;
  end: string;
}
export interface LastEdition {
  volume: number | null;
  issue_number: number | null;
  /** YYYY-MM-DD, as every date here. */
  period_start: string;
  period_end: string;
  submission_deadline: string | null;
  ranges: readonly DayRange[];
}
export interface NextEdition extends LastEdition {
  slug: string;
  title: string;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const yearOf = (day: string): number => Number(day.slice(0, 4));
/** Months since year 0. */
const monthOf = (day: string): number => yearOf(day) * 12 + Number(day.slice(5, 7)) - 1;
const monthText = (month: number): string => `${Math.floor(month / 12)}-${String((month % 12) + 1).padStart(2, '0')}`;
const firstDay = (month: number): string => `${monthText(month)}-01`;
const lastDay = (month: number): string => addDays(firstDay(month + 1), -1);
const isLast = (day: string): boolean => day === lastDay(monthOf(day));

/** A day some months on, kept inside its month. */
const inMonths = (day: string, months: number): string => {
  const month = monthOf(day) + months;
  const same = `${monthText(month)}-${day.slice(8, 10)}`;
  return same > lastDay(month) ? lastDay(month) : same;
};
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** "February-March 2027", "December 2026-January 2027", "January 2028": by the months the period starts and ends in. */
function titleOf(start: string, end: string): string {
  const name = (day: string): string => MONTHS[monthOf(day) % 12] as string;
  // An issue that runs a few days into a month is named by the month it starts in.
  if (monthOf(start) === monthOf(end) || Number(end.slice(8, 10)) < 8) return `${name(start)} ${yearOf(start)}`;
  return yearOf(start) === yearOf(end) ? `${name(start)}-${name(end)} ${yearOf(end)}` : `${name(start)} ${yearOf(start)}-${name(end)} ${yearOf(end)}`;
}

export function nextEdition(last: LastEdition): NextEdition {
  const start = addDays(last.period_end, 1);
  // Whole months move by months, so each ends on its month's last day; anything else moves by days.
  const whole = last.period_start.endsWith('-01') && isLast(last.period_end);
  const months = monthOf(last.period_end) - monthOf(last.period_start) + 1;
  const days = daysBetween(last.period_start, start);
  const move = (day: string): string => (whole ? inMonths(day, months) : addDays(day, days));
  const moveEnd = (day: string): string => (whole && isLast(day) ? lastDay(monthOf(day) + months) : move(day));
  const end = moveEnd(last.period_end);
  const newYear = yearOf(start) > yearOf(last.period_start);
  return {
    slug: start.slice(0, 7),
    title: titleOf(start, end),
    volume: last.volume === null ? null : last.volume + (newYear ? 1 : 0),
    issue_number: last.issue_number === null ? null : newYear ? 1 : last.issue_number + 1,
    period_start: start,
    period_end: end,
    submission_deadline: last.submission_deadline === null ? null : move(last.submission_deadline),
    ranges: last.ranges.map((range) => ({ start: move(range.start), end: moveEnd(range.end) })),
  };
}
