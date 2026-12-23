// vitest.config.ts starts the slowest test files first. vitest itself goes by file size, so the small
// file that runs the whole render corpus, minutes long, would start last and hold up its shard alone.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { TestSpecification, Vitest } from 'vitest/node';
import config, { SLOWEST_FIRST, SlowestFirst } from '../../vitest.config.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Specs for these files, as vitest hands them over with no earlier results cached. */
async function order(files: string[]): Promise<string[]> {
  const project = { name: '', config: { isolate: true, sequence: { groupOrder: 0 } } };
  const ctx = { config: { root: API }, cache: { getTestSpecificationResult: () => undefined } } as unknown as Vitest;
  const sorted = await new SlowestFirst(ctx).sort(files.map((file) => ({ moduleId: path.join(API, file), project }) as unknown as TestSpecification));
  return sorted.map((spec) => path.relative(API, spec.moduleId));
}

describe('the order of the test files', () => {
  it('names files that exist, and is the order vitest uses', () => {
    expect(SLOWEST_FIRST.length).toBeGreaterThan(0);
    for (const file of SLOWEST_FIRST) expect(existsSync(path.join(API, file)), file).toBe(true);
    expect(config.test?.sequence?.sequencer).toBe(SlowestFirst);
  });

  it('starts the named files first, then the rest as vitest would: larger files first', async () => {
    const [small, large] = ['test/db/idle-drop.test.ts', 'test/pdf/gate-rerun.test.ts'];
    expect(await order([small, large, ...[...SLOWEST_FIRST].reverse()])).toEqual([...SLOWEST_FIRST, large, small]);
    expect(await order([small, large])).toEqual([large, small]);
  });
});
