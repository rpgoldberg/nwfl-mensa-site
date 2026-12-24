// Loaded with --import into a real sidecar entry: says so, then holds up for 1.5 s, when the entry's own
// code is loaded, as a busy node does. A signal sent in that time comes before the sidecar listens.
import { writeSync } from 'node:fs';
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    if (/\/src\/pdf\/sidecar\.ts$/.test(url)) {
      writeSync(2, 'slow load\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
    }
    return nextLoad(url, context);
  },
});
