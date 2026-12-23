// In production (NODE_ENV=production, as the image sets it) every program that opens the database asks for verified TLS:
// PGSSLMODE=verify-full with the CA's certificate file, and nothing in DATABASE_URL that would change it. The server, the
// PDF worker, the issue loader, the links command and the seed each refuse to start otherwise. Every value is made up.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_TLS_NEEDED, createPool, poolConfigFromEnv } from '../../src/db/pool.js';
import { createWorkerPool } from '../../src/pdf/worker.js';
import { runSeed } from '../../src/seed/seed.js';
import { APP, APP_PW, WORKER, WORKER_PW, dropDatabase, freshDatabase, live, migrate, url, urlFor } from '../helpers/pg.js';
import { CALLER_ENV } from '../helpers/callers.js';
import { type TlsPg, fileWith, tlsPg } from '../helpers/tls-pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PASSWORD = 'made-up-canary-word';
const DSN = `postgres://nwfl:${PASSWORD}@db.example.org:5432/nwfl`;
const MADE_UP_PEM = '-----BEGIN CERTIFICATE-----\nbWFkZSB1cA==\n-----END CERTIFICATE-----\n';

describe('a production program and its database connection', () => {
  let dir: string;
  let server: TlsPg;
  let good: Record<string, string>;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'nwfl-production-tls-'));
    server = await tlsPg(url ?? DSN);
    good = server.production(DSN);
  });

  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const refusals: [string, () => Record<string, string | undefined>][] = [
    ['no mode', () => ({ ...good, PGSSLMODE: undefined })],
    ['an empty mode', () => ({ ...good, PGSSLMODE: '' })],
    ['disable', () => ({ ...good, PGSSLMODE: 'disable' })],
    ['require', () => ({ ...good, PGSSLMODE: 'require' })],
    ['a mode the pool does not know', () => ({ ...good, PGSSLMODE: 'verify-ca' })],
    ['no CA file', () => ({ ...good, PGSSLROOTCERT: undefined })],
    ['an empty CA file name', () => ({ ...good, PGSSLROOTCERT: '' })],
    ['a CA file that is not there', () => ({ ...good, PGSSLROOTCERT: path.join(dir, 'none.crt') })],
    ['a folder for a CA file', () => ({ ...good, PGSSLROOTCERT: dir })],
    ['an empty CA file', () => ({ ...good, PGSSLROOTCERT: fileWith(dir, 'empty.crt', '') })],
    ['a CA file that holds no certificate', () => ({ ...good, PGSSLROOTCERT: fileWith(dir, 'words.crt', 'made-up words') })],
    ['a CA file that holds a broken certificate', () => ({ ...good, PGSSLROOTCERT: fileWith(dir, 'broken.crt', MADE_UP_PEM) })],
    ...['sslmode=disable', 'sslmode=require', 'sslmode=no-verify', 'ssl=false', 'sslrootcert=/x', 'application_name=x&sslmode=disable', 'uselibpqcompat=true', 'SSLMODE=disable'].map(
      (query): [string, () => Record<string, string>] => [`an address with ${query}`, () => ({ ...good, DATABASE_URL: `${DSN}?${query}` })],
    ),
    ['an address that is no URL', () => ({ ...good, DATABASE_URL: `nwfl ${PASSWORD}` })],
  ];

  it.each(refusals)('refuses %s, in fixed words', (_what, env) => {
    for (const open of [poolConfigFromEnv, createPool, createWorkerPool]) {
      expect(() => open(env())).toThrow(DATABASE_TLS_NEEDED);
    }
    expect(DATABASE_TLS_NEEDED).not.toContain(PASSWORD);
  });

  it('takes verify-full with the CA file, by an address or by the PG settings', () => {
    for (const env of [good, { ...good, DATABASE_URL: `${DSN}?application_name=made-up` }, { ...good, DATABASE_URL: undefined, PGHOST: 'db.example.org', PGPASSWORD: PASSWORD }]) {
      expect(poolConfigFromEnv(env).ssl).toEqual({ rejectUnauthorized: true, ca: expect.stringContaining('BEGIN CERTIFICATE') as unknown });
    }
  });

  it.each([undefined, 'test', 'development', ''])('leaves tests and local work as they are (NODE_ENV %j)', (mode) => {
    for (const PGSSLMODE of [undefined, 'disable']) expect(poolConfigFromEnv({ NODE_ENV: mode, PGSSLMODE, DATABASE_URL: DSN }).ssl).toBeUndefined();
    expect(poolConfigFromEnv({ NODE_ENV: mode, PGSSLMODE: 'require', DATABASE_URL: `${DSN}?sslmode=require` }).ssl).toEqual({ rejectUnauthorized: false });
  });

  describe('each program', () => {
    // A closed port, so a program that went on would not hang, nor reach anything.
    const plain = { NODE_ENV: 'production', DATABASE_URL: `postgres://nwfl:${PASSWORD}@127.0.0.1:1/nwfl`, PGSSLMODE: 'require' };

    it.each(['src/main.ts', 'src/worker.ts'])('%s stops at once and says what it needs', (program) => {
      const { PATH = '' } = process.env;
      const env = { ...plain, ...CALLER_ENV, PATH, HOST: '127.0.0.1', ...(program === 'src/worker.ts' ? { DATABASE_URL: plain.DATABASE_URL.replace('nwfl:', 'nwfl_worker:') } : {}) };
      const run = spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', './test/helpers/ts-resolve.mjs', program], { cwd: API, env, encoding: 'utf8', timeout: 25_000 });
      const said = `${run.stdout}${run.stderr}`;
      expect(run.signal, said).toBeNull();
      expect(run.status, said).toBe(1);
      expect(said).toContain(DATABASE_TLS_NEEDED);
      expect(said).not.toContain(PASSWORD);
    });

    // The names of the API's callers (src/auth/config.ts) are asked for first.
    it('src/main.ts stops at once without its callers\' names, and cannot be told to go without', () => {
      for (const [extra, need] of [[{}, 'WEB_CLIENT_IDS must name at least one caller'], [{ ...CALLER_ENV, CALLER_NAMES: 'off' }, 'CALLER_NAMES must not be off in production']] as const) {
        const env = { ...plain, ...extra, PATH: process.env['PATH'] ?? '', HOST: '127.0.0.1' };
        const run = spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', './test/helpers/ts-resolve.mjs', 'src/main.ts'], { cwd: API, env, encoding: 'utf8', timeout: 25_000 });
        const said = `${run.stdout}${run.stderr}`;
        expect(run.status, said).toBe(1);
        expect(said).toContain(need);
      }
    });

    // The issue loader and the links command: test/load/load-unit.test.ts and links-unit.test.ts.
    it('the seed exits 1 with the same words', async () => {
      const seed = fileWith(dir, 'seed.json', readFileSync(path.join(API, 'test/fixtures/seed.example.json'), 'utf8'));
      const lines: string[] = [];
      expect(await runSeed([seed], plain, (line) => lines.push(line))).toBe(1);
      expect(lines).toEqual([`seed failed, nothing applied: ${DATABASE_TLS_NEEDED}`]);
    });
  });

  describe.skipIf(!live)('against a database behind TLS', () => {
    let database: string;

    beforeAll(async () => {
      database = await freshDatabase('nwfl_production_tls');
      const run = await migrate(database);
      if (run.code !== 0) throw new Error(`migrate failed: ${run.stderr}`);
    });

    afterAll(async () => {
      if (database !== undefined) await dropDatabase(database);
    });

    it('connects when the CA signed the server\'s certificate, and not when another did', async () => {
      const env = server.production(urlFor(APP, APP_PW, database));
      const pool = createPool(env);
      const worker = createWorkerPool(server.production(urlFor(WORKER, WORKER_PW, database)));
      const wrong = createPool({ ...env, PGSSLROOTCERT: server.otherCa });
      try {
        expect((await pool.query(`SELECT current_user AS who`)).rows).toEqual([{ who: 'nwfl' }]);
        expect((await worker.query(`SELECT current_user AS who`)).rows).toEqual([{ who: 'nwfl_worker' }]);
        await expect(wrong.query('SELECT 1')).rejects.toThrow(/certificate/);
      } finally {
        await Promise.all([pool.end(), worker.end(), wrong.end()]);
      }
    });
  });
});
