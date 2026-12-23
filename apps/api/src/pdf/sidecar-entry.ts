// ============================================================================
// What the three sidecar entrypoints share (engine-sidecar.ts, gate-sidecar.ts
// and render/render-sidecar.ts): when to stop. This module imports nothing at
// run time, and an entry imports only this, so SIGTERM and SIGINT have a
// listener before the sidecar's own code is read. The kernel drops a signal
// that PID 1 has no listener for: one that came while the code still loaded
// was lost, and the sidecar ran on until the kubelet killed it. Node's own
// start, before any script runs, is still outside this.
// ============================================================================
import type { MainOptions, Sidecar } from './sidecar.js';

/** What an entry loads once the stop signals are listened for. */
export interface EntryParts {
  /** sidecar.ts holdSignals: called before anything starts. */
  holdSignals: () => void;
  /** LG-N3: through the site redactor (sidecar.ts stderrLines). */
  log: (line: string) => void;
  main: (argv: readonly string[], env: NodeJS.ProcessEnv, log: (line: string) => void, options: MainOptions) => Promise<{ code: number } | { sidecar: Sidecar }>;
}

/**
 * Runs one sidecar until it is told to stop: SIGTERM and SIGINT close its listener and exit 0, and one that
 * comes before it starts exits 0 without starting. Exits with main's code when it refuses to start, and 1
 * when the sidecar stops for good (its socket replaced, its namespace not clear).
 */
export async function runSidecarEntry(what: string, load: () => Promise<EntryParts>, target: NodeJS.Process = process): Promise<void> {
  let stopped: NodeJS.Signals | undefined;
  /** Set once loaded, and once it listens. */
  const running: { log?: EntryParts['log']; sidecar?: Sidecar } = {};
  const close = (sidecar: Sidecar): void => void sidecar.close().then(() => target.exit(0));
  const say = (signal: NodeJS.Signals): void => running.log?.(`${what} sidecar stopping (${signal})`);
  const stop = (signal: NodeJS.Signals): void => {
    if (stopped !== undefined) return;
    stopped = signal;
    say(signal);
    if (running.sidecar !== undefined) close(running.sidecar);
  };
  /** The signal it was told to stop with, if any, read afresh after each await. */
  const told = (): NodeJS.Signals | undefined => stopped;
  target.on('SIGTERM', stop);
  target.on('SIGINT', stop);

  const { holdSignals, log, main } = await load();
  // As PID 1 it still gets SIGUSR1, and Node's own handler would open the inspector to a child; and a
  // signal that ends a process by default could end it (N2). No child exists yet.
  holdSignals();
  // One turn of the event loop: Node hands a signal over only there, and loading may not have taken one.
  await new Promise((resolve) => setImmediate(resolve));
  running.log = log;
  const early = told();
  if (early !== undefined) {
    say(early);
    target.exit(0);
  }
  const started = await main(target.argv.slice(2), target.env, log, {
    onFatal: (reason) => {
      log(`the ${what} sidecar stops: ${reason}`);
      target.exit(1);
    },
  });
  if ('code' in started) target.exit(started.code);
  running.sidecar = started.sidecar;
  if (told() !== undefined) close(started.sidecar);
}
