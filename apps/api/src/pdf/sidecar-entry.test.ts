// The entries' common start (sidecar-entry.ts), with a made-up process: when it takes a stop signal, and
// what it does with one that comes while it loads, while it starts, and once it listens.
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { runSidecarEntry } from './sidecar-entry.js';
import type { MainOptions, Sidecar } from './sidecar.js';

class Exit extends Error {}

/** A process that records its exits; `exit` throws, since the real one does not return. */
function made(): { target: NodeJS.Process; exits: unknown[]; signal: (name: string) => void } {
  const emitter = new EventEmitter();
  const exits: unknown[] = [];
  const exit = (code: unknown): never => {
    exits.push(code);
    throw new Exit();
  };
  return { target: Object.assign(emitter, { exit, argv: ['node', 'entry', '--socket', '/x'], env: { A: '1' } }) as unknown as NodeJS.Process, exits, signal: (name) => void emitter.emit(name, name) };
}

/** What an entry loads, with a log to read; `main` listens unless a test gives another. */
function loaded(main?: (options: MainOptions) => Promise<{ code: number } | { sidecar: Sidecar }>) {
  const lines: string[] = [];
  const close = vi.fn<() => Promise<void>>(() => new Promise(() => {}));
  const sidecar: Sidecar = { path: '/x', close };
  const holdSignals = vi.fn<() => void>();
  const run = vi.fn((_argv: readonly string[], _env: NodeJS.ProcessEnv, _log: (line: string) => void, options: MainOptions) => main?.(options) ?? Promise.resolve({ sidecar }));
  return { lines, close, sidecar, holdSignals, run, load: () => Promise.resolve({ holdSignals, log: (line: string) => void lines.push(line), main: run }) };
}

describe('runSidecarEntry', () => {
  it('listens for SIGTERM and SIGINT before it loads anything, holds the other signals, and starts with its arguments', async () => {
    const { target } = made();
    const parts = loaded();
    await runSidecarEntry('gate', () => {
      expect(target.listenerCount('SIGTERM')).toBe(1);
      expect(target.listenerCount('SIGINT')).toBe(1);
      expect(parts.run).not.toHaveBeenCalled();
      return parts.load();
    }, target);
    expect(parts.holdSignals).toHaveBeenCalledOnce();
    expect(parts.holdSignals.mock.invocationCallOrder[0]).toBeLessThan(parts.run.mock.invocationCallOrder[0]!);
    expect(parts.run.mock.calls[0]!.slice(0, 2)).toEqual([['--socket', '/x'], { A: '1' }]);
    expect(parts.close).not.toHaveBeenCalled();
  });

  it('told to stop while it loads: says so once, exits 0 and never starts', async () => {
    const { target, exits, signal } = made();
    const parts = loaded();
    await expect(runSidecarEntry('gate', () => {
      signal('SIGTERM');
      signal('SIGINT');
      return parts.load();
    }, target)).rejects.toBeInstanceOf(Exit);
    expect(exits).toEqual([0]);
    expect(parts.lines).toEqual(['gate sidecar stopping (SIGTERM)']);
    expect(parts.run).not.toHaveBeenCalled();
  });

  it('told to stop while it loads, by a signal Node has yet to hand over: the same', async () => {
    const { target, exits, signal } = made();
    const parts = loaded();
    await expect(runSidecarEntry('gate', () => {
      setImmediate(() => signal('SIGTERM'));
      return parts.load();
    }, target)).rejects.toBeInstanceOf(Exit);
    expect(exits).toEqual([0]);
    expect(parts.lines).toEqual(['gate sidecar stopping (SIGTERM)']);
    expect(parts.run).not.toHaveBeenCalled();
  });

  it('told to stop while it starts, or once it listens: closes the sidecar once', async () => {
    for (const when of ['starting', 'listening'] as const) {
      const { target, exits, signal } = made();
      const parts = loaded(async () => {
        if (when === 'starting') signal('SIGINT');
        return Promise.resolve({ sidecar: parts.sidecar });
      });
      await runSidecarEntry('render', parts.load, target);
      signal('SIGINT');
      signal('SIGTERM');
      expect(parts.lines, when).toEqual(['render sidecar stopping (SIGINT)']);
      expect(parts.close, when).toHaveBeenCalledOnce();
      expect(exits, when).toEqual([]);
    }
  });

  it('exits 0 once the sidecar has closed', async () => {
    const { target, signal } = made();
    const exit = vi.fn();
    Object.assign(target, { exit });
    const parts = loaded();
    parts.close.mockResolvedValue(undefined);
    await runSidecarEntry('gate', parts.load, target);
    signal('SIGTERM');
    await vi.waitFor(() => expect(exit.mock.calls).toEqual([[0]]));
  });

  it('exits with the code of a refused start, and 1 when the sidecar stops for good', async () => {
    const refused = made();
    await expect(runSidecarEntry('engine', loaded(() => Promise.resolve({ code: 2 })).load, refused.target)).rejects.toBeInstanceOf(Exit);
    expect(refused.exits).toEqual([2]);

    const { target, exits } = made();
    let fatal: MainOptions['onFatal'];
    const parts = loaded((options) => {
      fatal = options.onFatal;
      return Promise.resolve({ sidecar: parts.sidecar });
    });
    await runSidecarEntry('engine', parts.load, target);
    expect(() => fatal?.('its socket was replaced')).toThrow(Exit);
    expect(exits).toEqual([1]);
    expect(parts.lines).toEqual(['the engine sidecar stops: its socket was replaced']);
  });
});
