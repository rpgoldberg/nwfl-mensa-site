// The two programs as they are deployed (src/main.ts and src/worker.ts, each a process of its own) while their
// database restarts under calls in flight: both stay up, a caught call says to try again, and both work afterwards.
// The server is this file's own (the shared one serves the suites beside it), with PostgreSQL as a child of the
// container's first process, so it can be stopped and started where it stands, on the same port.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import net, { type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Code, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { UNAVAILABLE } from '../../src/db/errors.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_ATTRIBUTES, WORKER_PW, dockerExec, live, migrate, withClient } from '../helpers/pg.js';

const API = fileURLToPath(new URL('../..', import.meta.url));
const SUPER_PW = 'restart-super-pw';

const run = (file: string, args: string[], env: Record<string, string> = {}): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { cwd: API, env: { ...process.env, ...env } }, (error, stdout, stderr) => (error === null ? resolve(stdout.trim()) : reject(new Error(`${file}: ${stderr}`))));
  });
const AS_POSTGRES = 'setpriv --reuid=postgres --regid=postgres --init-groups';
const DATA = '/var/lib/postgresql/data';
/** So that what waits for the lock below still waits when the restart comes, on a busy computer too. */
const PATIENT = { PG_LOCK_TIMEOUT_MS: '60000', PG_STATEMENT_TIMEOUT_MS: '60000', PG_QUERY_TIMEOUT_MS: '70000' };

/** The live image (scripts/live-pg.sh names it), its server started by pg_ctl under a process that only waits. */
async function ownServer(): Promise<{ id: string; port: string }> {
  const start = `set -eu; printf '%s' "$SUPER_PW" >/tmp/pw; chown postgres /tmp/pw
    ${AS_POSTGRES} initdb -D ${DATA} -U postgres --pwfile=/tmp/pw --auth=trust --encoding=UTF8 --lc-collate=C.UTF-8 --lc-ctype=C.UTF-8 >/dev/null
    echo 'host all all all scram-sha-256' >>${DATA}/pg_hba.conf
    ${AS_POSTGRES} pg_ctl start -w -D ${DATA} -l /tmp/server.log -o '-c listen_addresses=*'
    exec sleep infinity`;
  const id = await run('sh', ['-c', `. scripts/live-pg.sh; docker run -d --init --user 0:0 --memory=1g --memory-swap=1g --cpus=2 --pids-limit=256 -e SUPER_PW -e PATH="/usr/lib/postgresql/$LIVE_PG_MAJOR/bin:/usr/sbin:/usr/bin:/sbin:/bin" -p 127.0.0.1::5432 -v "$PWD:/repo:ro" "$LIVE_PG_IMAGE" sh -c "$START"`], { SUPER_PW, START: start });
  return { id, port: (await run('docker', ['port', id, '5432/tcp'])).split('\n')[0]!.split(':').at(-1) as string };
}

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

describe.skipIf(!live)('a restart of the database under the API and the worker', () => {
  let id: string | undefined;
  let port: string;
  const programs: Array<{ process: ChildProcess; output: string }> = [];
  const dsn = (user: string, password: string, database = 'nwfl'): string => `postgres://${user}:${password}@127.0.0.1:${port}/${database}`;
  const asOwner = <T>(fn: Parameters<typeof withClient<T>>[1]): Promise<T> => withClient(dsn('postgres', SUPER_PW), fn);
  const start = (program: string, env: Record<string, string>) => {
    const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', './test/helpers/ts-resolve.mjs', program], {
      cwd: API,
      env: { PATH: process.env['PATH'] ?? '', HOST: '127.0.0.1', PGSSLMODE: 'disable', ...PATIENT, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const started = { process: child, output: '' };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk: string) => void (started.output += chunk));
    programs.push(started);
    return started;
  };

  beforeAll(async () => {
    ({ id, port } = await ownServer());
    const server = id;
    await vi.waitFor(() => withClient(dsn('postgres', SUPER_PW, 'postgres'), (client) => client.query('SELECT 1')), { timeout: 60_000, interval: 300 });
    await withClient(dsn('postgres', SUPER_PW, 'postgres'), async (client) => {
      for (const [role, password, attributes] of [[MIGRATOR, MIGRATOR_PW, 'LOGIN'], [APP, APP_PW, 'LOGIN'], [WORKER, WORKER_PW, WORKER_ATTRIBUTES]] as const) await client.query(`CREATE ROLE ${role} ${attributes} PASSWORD '${password}'`);
      await client.query(`CREATE DATABASE nwfl OWNER ${MIGRATOR}`);
    });
    const migrated = await migrate('nwfl', undefined, {}, server);
    if (migrated.code !== 0) throw new Error(migrated.stderr);
  }, 180_000);
  afterAll(async () => {
    for (const { process: child } of programs) child.kill('SIGKILL');
    if (id !== undefined) await run('docker', ['rm', '-f', '-v', id]);
  }, 60_000);

  it.each(['fast', 'immediate'])('stopped with "%s", under a call and a run of the worker in flight', async (mode) => {
    const [grpc, health] = [await freePort(), await freePort()];
    const api = start('src/main.ts', { DATABASE_URL: dsn(APP, APP_PW), GRPC_PORT: String(grpc), HEALTH_PORT: String(health) });
    const worker = start('src/worker.ts', { DATABASE_URL: dsn(WORKER, WORKER_PW), PDF_ENGINE_SOCKET: '/run/pdf-engine/none.sock', PDF_GATE_SOCKET: '/run/pdf-gate/none.sock' });
    const up = (): string => `API: ${api.process.exitCode} ${api.output.slice(-1500)}\nworker: ${worker.process.exitCode} ${worker.output.slice(-1500)}`;
    const ready = async (): Promise<void> => expect((await fetch(`http://127.0.0.1:${health}/readyz`)).status, up()).toBe(200);
    await vi.waitFor(ready, { timeout: 60_000, interval: 300 });
    await vi.waitFor(() => expect(worker.output).toContain('tenant verified'), { timeout: 60_000, interval: 300 });
    // A read in a transaction of its own, so on a connection checked out for it. It finds no such link: an answer.
    const content = createClient(ContentService, createGrpcTransport({ baseUrl: `http://127.0.0.1:${grpc}` }));
    const call = (): Promise<unknown> => content.getLinkTarget({ linkId: 'a'.repeat(26) }).then(() => 'a link', (error: unknown) => error);
    expect(await call(), up()).toMatchObject({ code: Code.NotFound });

    // Both held in a statement, on a connection each has checked out; the restart ends the holder's as well.
    const waiting = (role: string) => vi.waitFor(async () => expect(await asOwner((c) => c.query(`SELECT 1 FROM pg_stat_activity WHERE usename = $1 AND wait_event_type = 'Lock'`, [role])).then((r) => r.rowCount), up()).toBeGreaterThan(0), { timeout: 20_000, interval: 100 });
    const caught = await asOwner(async (holder) => {
      holder.on('error', () => {});
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE pdf_link, pdf_regen IN ACCESS EXCLUSIVE MODE');
      const held = call();
      await Promise.all([waiting(APP), waiting(WORKER)]);
      const restarted = await dockerExec(['sh', '-c', `${AS_POSTGRES} pg_ctl restart -w -m ${mode} -D ${DATA} -l /tmp/server.log`], {}, id);
      expect(restarted.code, restarted.stderr).toBe(0);
      return held;
    });
    expect(caught, up()).toMatchObject({ code: Code.Unavailable, rawMessage: UNAVAILABLE });

    await vi.waitFor(ready, { timeout: 30_000, interval: 300 });
    expect(await call(), up()).toMatchObject({ code: Code.NotFound });
    // The worker asks for its queue again, on a connection opened since.
    await vi.waitFor(async () => expect(await asOwner((c) => c.query(`SELECT 1 FROM pg_stat_activity WHERE usename = $1`, [WORKER])).then((r) => r.rowCount), up()).toBeGreaterThan(0), { timeout: 30_000, interval: 200 });
    expect([api.process.exitCode, worker.process.exitCode, api.process.signalCode, worker.process.signalCode], up()).toEqual([null, null, null, null]);
    for (const { output } of [api, worker]) expect(output).toContain('a database connection was lost while in use');
    for (const { process: child } of [api, worker]) child.kill('SIGKILL');
  }, 180_000);
});
