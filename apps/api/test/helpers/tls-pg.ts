// The test database behind TLS, as the site's cluster serves it: a small server that takes PostgreSQL's own request for
// TLS (SSLRequest), answers with a throwaway certificate, and passes the rest on. A client that does not ask for TLS is
// turned away, so a query that comes back came back over TLS. The certificate is made at start and never committed.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

/** The 8 bytes a client sends first to ask for TLS (protocol 80877103). */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);

export interface TlsPg {
  /** The settings of a production program for the database `url` names, through this server. */
  production(url: string): Record<string, string>;
  /** A certificate file that did not sign this server's certificate. */
  otherCa: string;
  close(): Promise<void>;
}

function selfSigned(dir: string, label: string): { cert: string; key: string } {
  const [cert, key] = [path.join(dir, `${label}.crt`), path.join(dir, `${label}.key`)];
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert],
    { stdio: 'ignore' },
  );
  return { cert, key };
}

export async function tlsPg(upstream: string): Promise<TlsPg> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nwfl-tls-pg-'));
  const own = selfSigned(dir, 'own');
  const other = selfSigned(dir, 'other');
  const [key, cert] = [readFileSync(own.key), readFileSync(own.cert)];
  const target = new URL(upstream);
  const open = new Set<net.Socket>();
  const server = net.createServer((raw) => {
    open.add(raw);
    raw.on('close', () => open.delete(raw)).on('error', () => raw.destroy());
    raw.once('data', (first) => {
      if (!first.equals(SSL_REQUEST)) return void raw.destroy();
      raw.write('S');
      const secure = new tls.TLSSocket(raw, { isServer: true, key, cert });
      const database = net.connect(Number(target.port), target.hostname);
      open.add(database);
      database.on('close', () => open.delete(database));
      for (const [from, to] of [[secure, database], [database, secure]] as const) from.on('error', () => to.destroy()).on('close', () => to.destroy()).pipe(to);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    production: (url) => {
      const through = new URL(url);
      through.hostname = 'localhost';
      through.port = String(port);
      return { NODE_ENV: 'production', PGSSLMODE: 'verify-full', PGSSLROOTCERT: own.cert, DATABASE_URL: through.toString() };
    },
    otherCa: other.cert,
    close: async () => {
      for (const socket of open) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A file in `dir` with this text, for a certificate file that is none. */
export function fileWith(dir: string, name: string, text: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, text);
  return file;
}
