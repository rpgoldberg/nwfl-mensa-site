// One saved series is read by every calendar page, so a whole calendar read stays quick with the slowest rule the API
// takes: the most days a rule may name, a first date long past, and the longest range a caller may ask for.
import { describe, expect, it } from 'vitest';
import type { Db } from '../db/pool.js';
import { createStructuredLogger } from '../platform/logger.js';
import { MAX_RANGE_DAYS, type SeriesRow, calendarSource } from './service.js';
import { addDays } from './zone.js';

const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const counted = [1, 2, 3, 4, 5, -1, -2, -3, -4, -5].flatMap((n) => DAYS.map((day) => `${n}${day}`));
const RULES = [
  `FREQ=MONTHLY;BYDAY=${[...DAYS, ...counted].slice(0, 35).join(',')}`,
  `FREQ=MONTHLY;BYDAY=${counted.slice(0, 35).join(',')}`,
  `FREQ=MONTHLY;BYDAY=${counted.slice(0, 35).join(',')};COUNT=10000`,
  `FREQ=MONTHLY;BYMONTHDAY=${Array.from({ length: 31 }, (_, i) => i + 1).join(',')}`,
  `FREQ=WEEKLY;BYDAY=${DAYS.join(',')}`,
];
const FROM = '2026-10-01';
const LIMIT_MS = 50;

describe('a calendar read with the slowest rule that is taken', () => {
  for (const [n, recurrence] of RULES.entries()) {
    it.each(['2026-01-01', '1980-01-01', '1850-01-01'])(`rule ${n + 1}, from %s, is under ${LIMIT_MS} ms`, async (startsOn) => {
      const series: SeriesRow = {
        id: '00000000-0000-4000-8000-000000000001', slug: 'made-up', title: 'Made-up series', category: 'other', recurrence, cadence_label: null, starts_on: startsOn,
        default_start: '18:00', default_duration_minutes: 90, default_venue_id: null, area: 'bay', host_office_id: null, description: null, visibility: 'public', active: true,
      };
      const db = { query: (sql: string) => Promise.resolve({ rows: sql.includes('FROM event_series') ? [series] : [] }) } as unknown as Pick<Db, 'query'>;
      const { calendar } = calendarSource(db, createStructuredLogger({ sink: () => {} }));
      // The quickest of a few reads: what the read costs, not what else the machine is doing.
      let quickest = Infinity;
      for (let read = 0; read < 8; read += 1) {
        const start = performance.now();
        const entries = await calendar(FROM, addDays(FROM, MAX_RANGE_DAYS));
        quickest = Math.min(quickest, performance.now() - start);
        if (startsOn === '2026-01-01') expect(entries.length).toBeGreaterThan(360);
      }
      expect(quickest).toBeLessThan(LIMIT_MS);
    });
  }
});
