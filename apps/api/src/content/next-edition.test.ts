// COMPOSE C2-9: the next issue, worked out from the last one. Every issue is made up.
import { describe, expect, it } from 'vitest';
import { type LastEdition, nextEdition } from './next-edition.js';

const last = (extra: Partial<LastEdition> = {}): LastEdition => ({
  volume: 30,
  issue_number: 5,
  period_start: '2026-10-01',
  period_end: '2026-11-30',
  submission_deadline: '2026-09-10',
  ranges: [
    { start: '2026-10-01', end: '2026-10-31' },
    { start: '2026-11-01', end: '2026-11-30' },
  ],
  ...extra,
});

describe('nextEdition', () => {
  it('follows on: the same number of months, the next number, the calendar and the deadline moved as far', () => {
    expect(nextEdition(last())).toEqual({
      slug: '2026-12',
      title: 'December 2026-January 2027',
      volume: 30,
      issue_number: 6,
      period_start: '2026-12-01',
      period_end: '2027-01-31',
      submission_deadline: '2026-11-10',
      ranges: [
        { start: '2026-12-01', end: '2026-12-31' },
        { start: '2027-01-01', end: '2027-01-31' },
      ],
    });
  });

  it('starts a new volume at issue 1 with the first issue of a year', () => {
    const next = nextEdition(last({ issue_number: 6, period_start: '2026-12-01', period_end: '2027-01-31', submission_deadline: '2026-11-30', ranges: [{ start: '2026-12-01', end: '2027-01-31' }] }));
    expect(next).toMatchObject({ slug: '2027-02', title: 'February-March 2027', volume: 31, issue_number: 1, period_start: '2027-02-01', period_end: '2027-03-31', submission_deadline: '2027-01-30', ranges: [{ start: '2027-02-01', end: '2027-03-31' }] });
  });

  it('ends a month on its last day, in a leap year too, and keeps a deadline inside its month', () => {
    const next = nextEdition(last({ period_start: '2027-12-01', period_end: '2027-12-31', submission_deadline: '2028-01-31', ranges: [{ start: '2027-12-01', end: '2028-01-31' }] }));
    expect(next).toMatchObject({ slug: '2028-01', title: 'January 2028', period_end: '2028-01-31', submission_deadline: '2028-02-29', ranges: [{ start: '2028-01-01', end: '2028-02-29' }] });
  });

  it('moves by days an issue that is not whole months', () => {
    const next = nextEdition(last({ period_start: '2026-10-05', period_end: '2026-10-18', submission_deadline: '2026-10-01', ranges: [{ start: '2026-10-05', end: '2026-10-18' }] }));
    expect(next).toMatchObject({ slug: '2026-10', title: 'October 2026', period_start: '2026-10-19', period_end: '2026-11-01', submission_deadline: '2026-10-15', ranges: [{ start: '2026-10-19', end: '2026-11-01' }] });
  });

  it('leaves out what the last issue did not have', () => {
    expect(nextEdition(last({ volume: null, issue_number: null, submission_deadline: null, ranges: [] }))).toMatchObject({ volume: null, issue_number: null, submission_deadline: null, ranges: [] });
    expect(nextEdition(last({ issue_number: null }))).toMatchObject({ volume: 30, issue_number: null });
  });
});
