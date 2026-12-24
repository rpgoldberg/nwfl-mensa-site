// "This number appears nowhere" is asked of text that also holds random ids, hashes and the clock, whose
// digits can spell a short number by chance: '919' was found in an audit row's time. dumpSteady() leaves
// those out, and nothing else.
import { create } from '@bufbuild/protobuf';
import { TimestampSchema } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import { dump, dumpSteady } from './api.js';

const ID = '44170000-4417-4417-8417-000000004417';
const HASH = '4417'.repeat(16);

describe('dumpSteady', () => {
  it('leaves out ids, hashes, trace and span ids, and times, wherever they stand', () => {
    const value = {
      id: ID,
      links: [`/documents/${ID}.pdf`, `sha256:${HASH}`],
      publishedAt: create(TimestampSchema, { seconds: 1_794_417_000n, nanos: 441_700_000 }),
      at: new Date('2026-12-22T04:41:07.441Z'),
      line: { trace_id: '4417'.repeat(8), trace: `trace=${'4417'.repeat(8)} span=${'4417'.repeat(4)}`, time: '2026-12-22T04:41:07.441Z' },
    };
    expect(dump(value)).toContain('4417');
    expect(dumpSteady(value)).not.toContain('4417');
    expect(dumpSteady(value)).not.toContain('441');
  });

  it('keeps every other text and number, so a leak still shows', () => {
    const value = { title: 'Gate 4417', phone: '850-555-0177', cents: 4417n, count: 919, number: '123456789012', bytes: new TextEncoder().encode('Gate 4417'), at: 'on 2026-12-22' };
    expect(dumpSteady(value)).toBe(dump(value));
    expect(dumpSteady([{ seconds: 4417n }])).toContain('4417');
    expect(dumpSteady(`${ID} 4417`)).toContain('4417');
  });
});
