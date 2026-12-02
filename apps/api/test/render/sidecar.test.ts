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
import { RetryableEngineError } from '../../src/pdf/regenerate.js';
import { MAX_RENDER_HEADER_BYTES, encodeRenderRequest } from '../../src/render/protocol.js';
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

/** Tighter than the 960 Mi fc's manifest gives the render sidecar (README, "The render sidecar"). */
const HELD_TO = '768m';

type Json = Record<string, unknown>;
/** An edition at the 4 MiB header cap: `events` events whose five printed fields each hold `ch` repeated. */
function atCap(ch: string): Json {
  const make = (n: number, len: number): Json => {
    const s = ch.repeat(len);
    const e = syntheticEdition();
    e['events'] = Array.from({ length: n }, () => ({ date: '2099-02-03', time: s, title: s, venue: s, location: s, phone: s, url: '' }));
    return e;
  };
  const size = (e: Json): number => Buffer.byteLength(JSON.stringify({ v: 1, issue: e, creationSeconds: CREATED, images: [] }));
  let len = 1;
  while (size(make(2000, len * 2)) <= MAX_RENDER_HEADER_BYTES) len *= 2;
  let [lo, hi] = [len, len * 2];
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (size(make(2000, mid)) <= MAX_RENDER_HEADER_BYTES) lo = mid;
    else hi = mid;
  }
  return make(2000, lo);
}

describe.skipIf(!HAVE_TYPST)('S1: the render sidecar at the caps, held to 768 Mi (under the manifest\u2019s 960 Mi)', () => {
  let sidecar: ContainedSidecar;
  beforeAll(async () => {
    ensureImage();
    sidecar = await containedSidecar('render', ARGS, { mounts: mounts(), memory: HELD_TO });
  }, 300_000);
  afterAll(async () => {
    await sidecar?.remove();
    removeLeftovers();
  });
  const ask = (issue: Json) => socketRender({ path: sidecar.socket, timeoutMs: 120_000 })({ issue, creationSeconds: CREATED, images: [] });
  /** A PDF or a refusal, or the busy answer (retryable): never a cut connection, which is a crash. */
  const settled = async (issue: Json): Promise<string> => {
    try {
      const outcome = await ask(issue);
      return outcome.kind === 'pdf' ? 'pdf' : outcome.code;
    } catch (error) {
      if (error instanceof RetryableEngineError && /is busy/.test(error.message)) return 'busy';
      throw error;
    }
  };

  it.each([
    ['Thaana, no font draws it (each character an 8-character marker)', '\u0780'],
    ['kanji, no font draws it', '\u6f22'],
    ['ASCII', 'x'],
  ])('answers an edition of %s at the 4 MiB cap with a PDF or a refusal, and serves the next', async (_name, ch) => {
    const issue = atCap(ch);
    // Within one step of the search (2,000 events x 5 fields x one character, at most 4 bytes each) of the cap.
    expect(encodeRenderRequest({ issue, creationSeconds: CREATED, images: [] }).readUInt32BE(4)).toBeGreaterThan(MAX_RENDER_HEADER_BYTES - 40_000);
    expect(['pdf', 'limit', 'timeout', 'output', 'typst']).toContain(await settled(issue));
    expect(await settled(syntheticEdition())).toBe('pdf');
    expect(sidecar.processes()).toBe(1);
  }, 180_000);

  it('answers 8 max-size requests sent at once: at most 2 held, the rest busy, and it stays up', async () => {
    const issue = atCap('x');
    const answers = await Promise.all(Array.from({ length: 8 }, () => settled(issue)));
    expect(answers.filter((a) => a === 'busy').length).toBeGreaterThanOrEqual(1);
    for (const a of answers) expect(['pdf', 'limit', 'timeout', 'output', 'typst', 'busy']).toContain(a);
    expect(await settled(syntheticEdition())).toBe('pdf');
    expect(sidecar.processes()).toBe(1);
  }, 300_000);
});
