// ============================================================================
// The PDF engine sidecar's entrypoint (UNTRUSTED-PDF-GATE):
// `command: ["node", "--disable-sigusr1", "dist/pdf/engine-sidecar.js"]`,
// same image as the API and the worker, in a container of its own beside the
// worker (sidecar.ts), with node as PID 1 and no init (fix round 2: it must
// be PID 1, exit 2 otherwise). Argument, env and signal wiring only:
// sidecarMain is tested. SIGTERM and SIGINT close the listener and exit 0; a
// replaced socket or a namespace not clear before a reply exits 1, so the
// kubelet restarts the container.
// ============================================================================
import { runSidecarEntry } from './sidecar-entry.js';

// Nothing else is imported up here: sidecar-entry.ts listens for the stop signals before the rest loads.
await runSidecarEntry('engine', async () => {
  const { holdSignals, sidecarMain, stderrLines } = await import('./sidecar.js');
  return { holdSignals, log: stderrLines(), main: sidecarMain };
});
