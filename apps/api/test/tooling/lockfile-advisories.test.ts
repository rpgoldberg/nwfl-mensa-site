// ============================================================================
// Lockfile floors for advisories that a range alone would let back in. Each app's package-lock.json
// (api, web, linkcheck) must lock every copy of the package at or above the first patched version.
//   cross-spawn >= 7.1.0: GHSA-ghv9-86vm-4v8m (critical, 12-01), reached through eslint's ^7.0.6.
// ============================================================================
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const APPS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const LOCKFILES = ['api', 'web', 'linkcheck'].map((app) => path.join(APPS, app, 'package-lock.json'));
const FLOORS: Record<string, readonly [number, number, number]> = { 'cross-spawn': [7, 1, 0] };

type Lock = { packages?: Record<string, { version?: string }> };

/** Every locked copy of `name` below `floor`, as "<lockfile> <path>@<version>"; a copy with no readable version counts as below. */
export function belowFloor(lock: Lock, file: string, name: string, floor: readonly [number, number, number]): string[] {
  return Object.entries(lock.packages ?? {})
    .filter(([at]) => at === `node_modules/${name}` || at.endsWith(`/node_modules/${name}`))
    .filter(([, entry]) => {
      const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(entry.version ?? '')?.slice(1).map(Number);
      if (parts === undefined) return true;
      for (let i = 0; i < 3; i++) if (parts[i] !== floor[i]) return parts[i]! < floor[i]!;
      return false;
    })
    .map(([at, entry]) => `${file} ${at}@${entry.version ?? '?'}`);
}

describe('lockfile floors (advisories)', () => {
  it('locks cross-spawn at 7.1.0 or later in all three apps (GHSA-ghv9-86vm-4v8m)', () => {
    const found = LOCKFILES.flatMap((file) => {
      const lock = JSON.parse(readFileSync(file, 'utf8')) as Lock;
      // The lockfile is read for real: each app locks cross-spawn somewhere.
      expect(Object.keys(lock.packages ?? {}).some((at) => at.endsWith('node_modules/cross-spawn')), file).toBe(true);
      return Object.entries(FLOORS).flatMap(([name, floor]) => belowFloor(lock, path.relative(APPS, file), name, floor));
    });
    expect(found).toEqual([]);
  });

  it('finds a copy below the floor, nested or not, and only that', () => {
    const lock: Lock = {
      packages: {
        'node_modules/cross-spawn': { version: '7.0.6' },
        'node_modules/x/node_modules/cross-spawn': { version: '6.0.5' },
        'node_modules/y/node_modules/cross-spawn': { version: '7.1.0' },
        'node_modules/z/node_modules/cross-spawn': { version: '8.0.0' },
        'node_modules/w/node_modules/cross-spawn': {},
        'node_modules/not-cross-spawn': { version: '1.0.0' },
      },
    };
    expect(belowFloor(lock, 'l', 'cross-spawn', [7, 1, 0])).toEqual(['l node_modules/cross-spawn@7.0.6', 'l node_modules/x/node_modules/cross-spawn@6.0.5', 'l node_modules/w/node_modules/cross-spawn@?']);
    expect(belowFloor({}, 'l', 'cross-spawn', [7, 1, 0])).toEqual([]);
  });
});
