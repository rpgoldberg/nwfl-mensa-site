// ============================================================================
// NEWS-RENDER R0, items 5 and D6: the REAL render sidecar entry
// (src/render/render-sidecar.ts) as PID 1 of a capped container with no
// network (test/helpers/contained.ts: --memory=2g --pids-limit=512 --cpus=2
// --network none, a read-only root, no capabilities, this uid), its socket
// at /run/news-render/render.sock in a folder mounted from here, its scratch
// the container's memory-backed /tmp, and the real Typst binary (NWFL_TYPST)
// mounted read-only. This test is the worker.
// ============================================================================
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { socketRender } from '../../src/render/socket-render.js';
import { type ContainedSidecar, containedSidecar, ensureImage, removeLeftovers } from '../helpers/contained.js';
import { images, syntheticEdition } from './fixture.js';
import { CREATED, HAVE_TYPST, TYPST, inspect } from './inspect.js';

const mounts = (): string[] => [`${path.dirname(TYPST as string)}:/opt/typst:ro`];
const ARGS = ['--typst', `/opt/typst/${path.basename(TYPST ?? 'typst')}`, '--scratch', '/tmp'];

describe.skipIf(!HAVE_TYPST)('the render sidecar, contained', () => {
  let sidecar: ContainedSidecar;
  beforeAll(async () => {
    ensureImage();
    sidecar = await containedSidecar('render', ARGS, { mounts: mounts() });
  }, 300_000);
  afterAll(async () => {
    await sidecar?.remove();
    removeLeftovers();
  });

  it('renders the synthetic edition as PID 1, Typst its only child, and is alone again before it replies', async () => {
    const outcome = await socketRender({ path: sidecar.socket })({ issue: syntheticEdition(), creationSeconds: CREATED, images: images() });
    if (outcome.kind !== 'pdf') throw new Error(`${outcome.code} ${outcome.detail ?? ''} ${sidecar.stderr()}`);
    expect(outcome.warnings).toEqual([]);
    expect((await inspect(outcome.pdf)).images).toBe(2);
    expect(sidecar.processes()).toBe(1);
  });

  it('refuses a render over its memory cap, and serves the next one: only the child is stopped (item 5)', async () => {
    const heavy = syntheticEdition();
    heavy['events'] = Array.from({ length: 10_000 }, (_, i) => ({ date: `2099-02-${String((i % 28) + 1).padStart(2, '0')}`, time: '6:00 PM', title: `Event ${i}`, venue: 'Hall', location: 'Niceville', phone: '', url: '' }));
    expect(await socketRender({ path: sidecar.socket })({ issue: heavy, creationSeconds: CREATED, images: images() })).toMatchObject({ kind: 'refused', code: 'limit' });
    expect(await socketRender({ path: sidecar.socket })({ issue: syntheticEdition(), creationSeconds: CREATED, images: images() })).toMatchObject({ kind: 'pdf' });
    expect(sidecar.stderr()).toContain('a render was refused (limit)');
    expect(sidecar.processes()).toBe(1);
  }, 60_000);

  it('stops with exit 0 on SIGTERM', async () => {
    const other = await containedSidecar('render', ARGS, { mounts: mounts() });
    other.signal('SIGTERM');
    expect(await other.exited).toEqual({ code: 0 });
    await other.remove();
  }, 120_000);
});
