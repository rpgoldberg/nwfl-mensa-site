// ============================================================================
// The render sidecar's entrypoint (NEWS-RENDER R0, D6):
// `command: ["node", "--disable-sigusr1", "dist/render/render-sidecar.js"]`,
// same image as the API and the worker, in a container of its own beside the
// worker (service.ts), with node as PID 1 and no init. Argument, env and
// signal wiring only: renderSidecarMain is tested. SIGTERM and SIGINT close
// the listener and exit 0; a replaced socket or a namespace not clear before
// a reply exits 1, so the kubelet restarts the container.
// ============================================================================
import { type Sidecar, holdSignals, stderrLines } from '../pdf/sidecar.js';
import { renderSidecarMain } from './service.js';

// First: as PID 1 it still gets SIGUSR1, and Node's own handler would open the inspector to a child;
// and a signal that ends a process by default could end it (pdf/sidecar.ts holdSignals).
holdSignals();
// Through the site redactor (pdf/sidecar.ts stderrLines).
const log = stderrLines();
/** Set once it listens. */
const running: { sidecar?: Sidecar } = {};
let stopping = false;
const close = (sidecar: Sidecar): void => void sidecar.close().then(() => process.exit(0));

// Before it starts, so a SIGTERM that comes as soon as it says it listens still drains.
const stop = (signal: NodeJS.Signals): void => {
  if (stopping) return;
  stopping = true;
  log(`render sidecar stopping (${signal})`);
  if (running.sidecar !== undefined) close(running.sidecar);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

const started = await renderSidecarMain(process.argv.slice(2), process.env, log, {
  onFatal: (reason) => {
    log(`the render sidecar stops: ${reason}`);
    process.exit(1);
  },
});
if ('code' in started) process.exit(started.code);
running.sidecar = started.sidecar;
if (stopping) close(started.sidecar);
