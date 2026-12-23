// ============================================================================
// The output gate sidecar's entrypoint (UNTRUSTED-PDF-GATE M2):
// `command: ["node", "--disable-sigusr1", "dist/pdf/gate-sidecar.js"]`, same
// image as the API and the worker, in a third container beside the worker
// (gate-service.ts), with node as PID 1 and no init (fix round 2). Argument,
// env and signal wiring only: gateSidecarMain is tested. SIGTERM and SIGINT
// close the listener and exit 0; a replaced socket or a namespace not clear
// before a reply exits 1, so the kubelet restarts the container.
// ============================================================================
import { runSidecarEntry } from './sidecar-entry.js';

// Nothing else is imported up here: sidecar-entry.ts listens for the stop signals before the rest loads.
await runSidecarEntry('gate', async () => {
  const [{ holdSignals, stderrLines }, { gateSidecarMain }] = await Promise.all([import('./sidecar.js'), import('./gate-service.js')]);
  return { holdSignals, log: stderrLines(), main: gateSidecarMain };
});
