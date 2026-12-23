// e2e/http-signin.mjs trusts one certificate over https: the test TLS edge's own, handed to it.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signInCookie } from '../e2e/http-signin.mjs';

/** A throwaway certificate for localhost, as e2e/tls-proxy.mjs makes its own. */
function certificate() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nwfl-signin-test-'));
  try {
    const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key: readFileSync(key), cert: readFileSync(cert, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('signInCookie over https', () => {
  const own = certificate();
  const other = certificate();
  // Signs anyone in at once: the session's cookie, and on to the page.
  const server = https.createServer(own, (_req, res) => {
    res.writeHead(303, { Location: '/about', 'Set-Cookie': 'made-up=1; Path=/' });
    res.end();
  });
  let site = '';
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    site = `https://localhost:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  it('signs in at the edge whose certificate it was given', async () => {
    expect(await signInCookie(site, 'member', own.cert)).toBe('made-up=1');
  });

  it('fails with another certificate, or with none', async () => {
    await expect(signInCookie(site, 'member', other.cert)).rejects.toThrow(/certificate/i);
    await expect(signInCookie(site, 'member')).rejects.toThrow(/certificate/i);
  });
});
