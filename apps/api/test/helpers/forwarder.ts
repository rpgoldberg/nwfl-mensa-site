// Between a program under test and its database: passes bytes both ways, and can lose the answer to a COMMIT.
import net, { type AddressInfo } from 'node:net';
import { url } from './pg.js';

export interface Forwarder {
  port: number;
  /** While true, a COMMIT is passed on and the connection is cut when its answer comes. */
  cutCommit: boolean;
  close(): Promise<void>;
}

/** A forwarder to the test database, on a port of its own on loopback. */
export async function forwarder(): Promise<Forwarder> {
  const target = new URL(url as string);
  const open = new Set<net.Socket>();
  const state = { port: 0, cutCommit: false, close: () => new Promise<void>((resolve) => { open.forEach((socket) => socket.destroy()); server.close(() => resolve()); }) };
  const server = net.createServer((near) => {
    const far = net.connect(Number(target.port), target.hostname);
    let committing = false;
    for (const [from, to] of [[near, far], [far, near]] as const) {
      open.add(from);
      from.on('error', () => to.destroy());
      from.on('close', () => { open.delete(from); to.destroy(); });
    }
    near.on('data', (chunk) => {
      if (state.cutCommit && chunk.includes('COMMIT\0')) committing = true;
      far.write(chunk);
    });
    far.on('data', (chunk) => void (committing ? near.destroy() : near.write(chunk)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.port = (server.address() as AddressInfo).port;
  return state;
}

/** A database address, by way of the forwarder. */
export function by(through: Forwarder, address: string): string {
  const target = new URL(address);
  target.host = `127.0.0.1:${through.port}`;
  return target.toString();
}
