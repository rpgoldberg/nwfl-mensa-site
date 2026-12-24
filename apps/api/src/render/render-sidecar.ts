// ============================================================================
// The render sidecar's entrypoint (NEWS-RENDER R0, D6):
// `command: ["node", "--disable-sigusr1", "dist/render/render-sidecar.js"]`,
// same image as the API and the worker, in a container of its own beside the
// worker (service.ts), with node as PID 1 and no init. Argument, env and
// signal wiring only: renderSidecarMain is tested. SIGTERM and SIGINT close
// the listener and exit 0; a replaced socket or a namespace not clear before
// a reply exits 1, so the kubelet restarts the container.
// ============================================================================
import { runSidecarEntry } from '../pdf/sidecar-entry.js';

// Nothing else is imported up here: sidecar-entry.ts listens for the stop signals before the rest loads.
await runSidecarEntry('render', async () => {
  const [{ holdSignals, stderrLines }, { renderSidecarMain }] = await Promise.all([import('../pdf/sidecar.js'), import('./service.js')]);
  return { holdSignals, log: stderrLines(), main: renderSidecarMain };
});
