// A sidecar told to stop while it is still loading stops (S1). The kernel drops a signal that PID 1 has no
// listener for, so a SIGTERM before the entry listened for it was lost: the sidecar went on to listen, and
// ended only when the kubelet killed it. The real entries, each as PID 1 of a capped container.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureImage, removeLeftovers, signalledWhileLoading } from '../helpers/contained.js';

describe('a sidecar signalled while it loads, as PID 1', () => {
  beforeAll(() => ensureImage(), 300_000);
  afterAll(() => removeLeftovers());

  for (const entry of ['engine', 'gate', 'render'] as const) {
    it(`the ${entry} sidecar exits 0 and never listens`, async () => {
      for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        const { code, stderr } = await signalledWhileLoading(entry, signal);
        expect(code, `${signal}: ${stderr}`).toBe(0);
        expect(stderr).toContain(`${entry} sidecar stopping (${signal})`);
        expect(stderr).not.toContain('listening');
      }
    }, 120_000);
  }
});
