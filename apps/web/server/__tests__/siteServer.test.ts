import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SECURITY_HEADERS, SESSION_COOKIE } from '../policy.mjs';
import { SIZE_COOKIE, THEME_COOKIE, sizeSlider } from '../prefs.mjs';
import { compileRedirects } from '../redirects.mjs';
import { accountHtml } from '../account.mjs';
import { newSession, sessionSetCookie } from '../session.mjs';
import { sharedTokenStore } from '../token-store.mjs';
import { randomBytes } from 'node:crypto';
import { createSiteServer, originFormUrl, withSitePolicy } from '../siteServer.mjs';
import { currentTrace } from '../trace.mjs';
import { writeResponse } from 'astro/app/node';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => unknown;

let server: http.Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function serve(handler: Handler, pages?: Map<string, string>, redirects?: ReturnType<typeof compileRedirects>): Promise<string> {
  server = http.createServer(withSitePolicy(handler, { ...(pages ? { pages } : {}), ...(redirects ? { redirects } : {}) }));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A logged line without its LG-N3 stamp, which it must carry: an ISO time, the service and a trace id. */
function unstamped(line: unknown): Record<string, unknown> {
  const { time, service, trace_id, ...rest } = JSON.parse(String(line)) as Record<string, unknown>;
  expect(new Date(String(time)).toISOString()).toBe(time);
  expect(service).toBe('nwfl-web');
  expect(trace_id).toMatch(/^[0-9a-f]{32}$/);
  return rest;
}

function expectSecurityHeaders(res: Response): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(res.headers.get(name), name).toBe(value);
}

describe('withSitePolicy', () => {
  it('puts the security headers on a response written with writeHead and its own headers', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'" });
      res.end('<p>hi</p>');
    });
    const res = await fetch(`${base}/about`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html');
    expectSecurityHeaders(res);
    expect(res.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=60');
    expect(res.headers.get('vary')).toBe('Cookie');
  });

  it('puts them on a response whose headers are written implicitly', async () => {
    const base = await serve((_req, res) => {
      res.statusCode = 404;
      res.setHeader('Content-Security-Policy', "default-src 'none'");
      res.end('missing');
    });
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    expectSecurityHeaders(res);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps a reason phrase and a flat header array passed to writeHead', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(201, 'Made', ['X-One', '1', 'X-Two', '2']);
      res.end();
    });
    const res = await fetch(base);
    expect(res.status).toBe(201);
    expect(res.statusText).toBe('Made');
    expect(res.headers.get('x-one')).toBe('1');
    expect(res.headers.get('x-two')).toBe('2');
    expectSecurityHeaders(res);
  });

  it('skips a header the handler left undefined', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'X-Set': 'yes', 'X-Unset': undefined });
      res.end();
    });
    const res = await fetch(base);
    expect(res.headers.get('x-set')).toBe('yes');
    expect(res.headers.has('x-unset')).toBe(false);
  });

  it('keeps a reason phrase passed without headers', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(202, 'Queued');
      res.end();
    });
    const res = await fetch(base);
    expect(res.statusText).toBe('Queued');
    expectSecurityHeaders(res);
  });

  it('makes a response private and unstored when the request carries the session cookie', async () => {
    const base = await serve((_req, res) => res.end('page'));
    const res = await fetch(`${base}/`, { headers: { cookie: `${SESSION_COOKIE}=abc` } });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  // A14 (D6): Cloudflare ignores Vary: Cookie, and a zone rule may override Cache-Control; CDN-Cache-Control says no too.
  it('tells a CDN not to store a private response, a page with no cookie too, and says nothing extra on a shared one', async () => {
    const base = await serve((_req, res) => res.end('page'));
    const signedIn = await fetch(`${base}/news`, { headers: { cookie: `${SESSION_COOKIE}=abc` } });
    expect(signedIn.headers.get('cdn-cache-control')).toBe('no-store');
    expect(signedIn.headers.get('vary')).toBe('Cookie');
    // CACHEPREF: a page is private with or without a cookie.
    expect((await fetch(`${base}/news`)).headers.get('cdn-cache-control')).toBe('no-store');
    const feed = await fetch(`${base}/calendar.ics`);
    expect(feed.headers.get('cdn-cache-control')).toBeNull();
    const other = await fetch(`${base}/calendar.ics`, { headers: { cookie: 'other=1' } });
    expect(other.headers.get('cdn-cache-control')).toBeNull();
  });

  it("keeps a handler's private response private, with no cookie at all (a members copy)", async () => {
    const base = await serve((_req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.end('%PDF-1');
    });
    const res = await fetch(`${base}/documents/f1000000-0000-4000-8000-000000000010.pdf`);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('cdn-cache-control')).toBe('no-store');
    expect(res.headers.get('vary')).toBe('Cookie');
  });

  it('makes a response that sets a cookie private and unstored, and keeps every cookie', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(303, { Location: '/', 'Set-Cookie': ['__Host-a=1; Path=/; Secure', '__Host-b=2; Path=/; Secure'] });
      res.end();
    });
    const res = await fetch(base, { redirect: 'manual' });
    expect(res.status).toBe(303);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.getSetCookie()).toEqual(['__Host-a=1; Path=/; Secure', '__Host-b=2; Path=/; Secure']);
  });

  it('never lets a cookie out that is not host-only, and says which (MT-30)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = await serve((_req, res) => {
      res.setHeader('Set-Cookie', [
        '__Host-ok=1; Path=/; Secure; HttpOnly; SameSite=Lax',
        'plain=secret-value; Path=/',
        '__Host-wide=2; Path=/; Secure; Domain=example.com',
      ]);
      res.end('page');
    });
    const res = await fetch(`${base}/`);
    expect(res.headers.getSetCookie()).toEqual(['__Host-ok=1; Path=/; Secure; HttpOnly; SameSite=Lax']);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const logged = error.mock.calls.map((c) => String(c[0]));
    expect(logged.map(unstamped)).toEqual([
      { level: 'error', msg: 'dropped a cookie that is not host-only', path: '/', cookie: 'plain' },
      { level: 'error', msg: 'dropped a cookie that is not host-only', path: '/', cookie: '__Host-wide' },
    ]);
    expect(logged.join()).not.toContain('secret-value');
    error.mockRestore();
  });

  it('never lets Clear-Site-Data clear cookies: they belong to the whole registered domain, the sign-in provider’s too', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [sent, kept] of [
      ['"cookies", "storage"', '"storage"'],
      ['"cache","cookies"', '"cache"'],
      ['"*"', null],
      ['"cookies"', null],
      ['"cache", "storage"', '"cache", "storage"'],
    ] as const) {
      const base = await serve((_req, res) => {
        res.setHeader('Clear-Site-Data', sent);
        res.end('page');
      });
      expect((await fetch(base)).headers.get('clear-site-data'), sent).toBe(kept);
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    expect(error.mock.calls.map((c) => unstamped(c[0]))).toContainEqual({ level: 'error', msg: 'dropped Clear-Site-Data directives that clear cookies', path: '/' });
    error.mockRestore();
  });

  it('asks search engines to list the site at its own address only: every other host answers noindex (HOST-NOINDEX)', async () => {
    const base = await serve(
      (req, res) => {
        if (req.url === '/search') res.setHeader('X-Robots-Tag', 'noindex');
        if (req.url === '/broken') throw new Error('no');
        res.writeHead(req.url === '/missing' ? 404 : 200, { 'Content-Type': 'text/html' });
        res.end('<p>hi</p>');
      },
      new Map([['/privacy', '<p>built</p>']]),
    );
    const { port } = new URL(base);
    /** What a reader asking `host` for `path` is told about search engines. */
    const robots = (host: string, path: string, more: Record<string, string> = {}) =>
      new Promise<string | undefined>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path, headers: { Host: host, ...more } }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.headers['x-robots-tag'] as string | undefined));
          })
          .on('error', reject);
      });
    const paths = ['/', '/about', '/privacy', '/missing', '/robots.txt'];
    for (const path of paths) expect(await robots('nwflmensa.us', path), path).toBeUndefined();
    // A page that asks to stay out keeps asking, at the site's own address too.
    expect(await robots('NWFLmensa.us', '/search')).toBe('noindex');
    for (const host of ['canary.nwflmensa.us', 'www.nwflmensa.us', 'nwflorida.us', 'localhost:8080', 'nwflmensa.us.evil.example', 'xnwflmensa.us']) {
      for (const path of [...paths, '/search']) expect(await robots(host, path), `${host}${path}`).toBe('noindex');
    }
    // A forwarded host never makes a copy of the site listable.
    expect(await robots('canary.nwflmensa.us', '/', { 'X-Forwarded-Host': 'nwflmensa.us' })).toBe('noindex');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await robots('canary.nwflmensa.us', '/broken')).toBe('noindex');
    errors.mockRestore();
  });

  it('hands the site the Host the reader asked for: never a forwarded host or port', async () => {
    let seen: { headers: http.IncomingHttpHeaders; raw: string[] } | undefined;
    const base = await serve((req, res) => {
      seen = { headers: { ...req.headers }, raw: [...req.rawHeaders] };
      res.end('page');
    });
    await new Promise<void>((resolve, reject) => {
      const req = http.request(`${base}/robots.txt`, {
        headers: { Host: 'nwfl-canary.example.org', 'X-Forwarded-Host': 'nwflorida.us', 'X-Forwarded-Port': '443', 'X-Forwarded-Proto': 'https' },
      });
      req.on('response', (res) => res.resume().on('end', resolve));
      req.on('error', reject);
      req.end();
    });
    expect(seen!.headers['host']).toBe('nwfl-canary.example.org');
    expect(seen!.headers['x-forwarded-proto']).toBe('https');
    expect(seen!.headers).not.toHaveProperty('x-forwarded-host');
    expect(seen!.headers).not.toHaveProperty('x-forwarded-port');
    expect(seen!.raw.map((h) => h.toLowerCase())).not.toContain('x-forwarded-host');
    expect(seen!.raw.map((h) => h.toLowerCase())).not.toContain('x-forwarded-port');
  });

  it('removes the header when no cookie in it is host-only', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'Set-Cookie': 'a=1; Domain=example.org' });
      res.end();
    });
    const res = await fetch(base);
    expect(res.headers.has('set-cookie')).toBe(false);
    error.mockRestore();
  });

  it('sends no referrer from the leaving page /out/<id> (LINKS L4), whatever the handler set, on its 303 and its 404, by raw or decoded path', async () => {
    const base = await serve((req, res) => {
      res.writeHead(req.url?.endsWith('go') ? 303 : 404, { 'Referrer-Policy': 'unsafe-url', ...(req.url?.endsWith('go') ? { Location: 'https://club.example/' } : {}) });
      res.end();
    });
    for (const path of ['/out/abcdefghijklmnopqrstuvwxyz', '/out/go', '/%6Fut/go', '/OUT/x']) {
      const res = await fetch(`${base}${path}`, { redirect: 'manual' });
      expect(res.headers.get('referrer-policy'), path).toBe('no-referrer');
    }
    const other = await fetch(`${base}/about`);
    expect(other.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  it("never loosens a handler's no-referrer, whatever the path (LINKS L4: //out/<id> is served as the leaving page)", async () => {
    const base = await serve((req, res) => {
      res.writeHead(req.url?.endsWith('go') ? 303 : 200, { 'Referrer-Policy': 'no-referrer', ...(req.url?.endsWith('go') ? { Location: 'https://club.example/' } : {}) });
      res.end();
    });
    for (const path of ['//out/go', '//out/abcdefghijklmnopqrstuvwxyz', '/about', '/x//out/go']) {
      const res = await fetch(`${base}${path}`, { redirect: 'manual' });
      expect(res.headers.get('referrer-policy'), path).toBe('no-referrer');
    }
  });

  it('never stores an answer on the leaving page, the 301 of its trailing slash included, by raw or decoded path', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(301, { Location: '/out/abcdefghijklmnopqrstuvwxyz' });
      res.end();
    });
    for (const path of ['/out/abcdefghijklmnopqrstuvwxyz/', '/%6Fut/abcdefghijklmnopqrstuvwxyz/', '/out/abcdefghijklmnopqrstuvwxyz.html']) {
      const res = await fetch(`${base}${path}`, { redirect: 'manual' });
      expect(res.status, path).toBe(301);
      expect(res.headers.get('cache-control'), path).toBe('private, no-store');
      expect(res.headers.get('cdn-cache-control'), path).toBe('no-store');
    }
  });

  it('overrides a Cache-Control the handler set', async () => {
    const base = await serve((_req, res) => {
      res.setHeader('Cache-Control', 'public, max-age=99999');
      res.end('page');
    });
    const res = await fetch(base, { headers: { cookie: `${SESSION_COOKIE}=abc` } });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('caches hashed build assets for a year, without Vary', async () => {
    const base = await serve((_req, res) => res.end('body{}'));
    const res = await fetch(`${base}/_astro/site.abc123.css?v=1`);
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('vary')).toBeNull();
    expectSecurityHeaders(res);
  });

  it('never stores a server error the handler writes with writeHead (challenger)', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('boom');
    });
    const res = await fetch(`${base}/calendar`);
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers a handler that throws with a 500 that is never stored', async () => {
    const base = await serve(() => {
      throw new Error('boom');
    });
    const res = await fetch(base);
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expectSecurityHeaders(res);
  });

  it('logs a failed /auth/callback by pathname and error class only, never the code or state', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const base = await serve(() => {
        throw new TypeError('bad code SECRETCODE state STATEVAL');
      });
      const res = await fetch(`${base}/auth/callback?code=SECRETCODE&state=STATEVAL`);
      expect(res.status).toBe(500);
      expect(error).toHaveBeenCalledTimes(1);
      const line = String(error.mock.calls[0]?.[0]);
      expect(line).not.toContain('SECRETCODE');
      expect(line).not.toContain('STATEVAL');
      expect(line).not.toContain('?');
      expect(unstamped(line)).toEqual({ level: 'error', msg: 'request failed', path: '/auth/callback', err: 'TypeError' });
    } finally {
      error.mockRestore();
    }
  });

  it('ARCHIVE-SEARCH S4: a search is logged by its path alone, answered or failed, never the words', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const access = () => log.mock.calls.map((c) => { const { ms, ...rest } = unstamped(c[0]); expect(typeof ms).toBe('number'); return rest; });
    try {
      const base = await serve((req, res) => {
        if (req.url?.includes('boom')) throw new RangeError(`could not search ${req.url}`);
        res.end('results');
      });
      expect((await fetch(`${base}/search?q=quokka+picnic&page=2`)).status).toBe(200);
      // The one access line every request has (logAccess): the path and the status, never the query.
      await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
      expect(access()).toEqual([{ level: 'info', msg: 'request', method: 'GET', path: '/search', status: 200 }]);
      expect(error).not.toHaveBeenCalled();
      expect((await fetch(`${base}/search?q=quokka+boom`)).status).toBe(500);
      await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));
      expect(access()[1]).toEqual({ level: 'info', msg: 'request', method: 'GET', path: '/search', status: 500 });
      expect(error.mock.calls.map((c) => unstamped(c[0]))).toEqual([{ level: 'error', msg: 'request failed', path: '/search', err: 'RangeError' }]);
      for (const line of [...log.mock.calls, ...error.mock.calls]) expect(String(line[0])).not.toMatch(/quokka|picnic|boom|page=|\?/);
    } finally {
      error.mockRestore();
      log.mockRestore();
    }
  });

  it('answers 500 for a fault in code a request runs before the handler, and logs it by class only', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const pages = new Map<string, string>();
      pages.get = () => {
        throw new TypeError('made-up fault');
      };
      const base = await serve(() => undefined, pages);
      const res = await fetch(`${base}/about`);
      expect(res.status).toBe(500);
      expect(await res.text()).toBe('Internal Server Error');
      expectSecurityHeaders(res);
      expect(error).toHaveBeenCalledTimes(1);
      expect(unstamped(error.mock.calls[0]?.[0])).toEqual({ level: 'error', msg: 'request failed', path: '/about', err: 'TypeError' });
    } finally {
      error.mockRestore();
    }
  });

  it('logs a thrown non-Error as a fixed name, not its text', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const base = await serve(async () => {
        throw 'leak SECRETCODE';
      });
      const res = await fetch(`${base}/x?code=SECRETCODE`);
      expect(res.status).toBe(500);
      const line = String(error.mock.calls[0]?.[0]);
      expect(line).not.toContain('SECRETCODE');
      expect(JSON.parse(line)).toMatchObject({ path: '/*', err: 'NonError' });
    } finally {
      error.mockRestore();
    }
  });

  it('logs an error whose name is free text as plain Error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const base = await serve(() => {
        throw Object.assign(new Error('x'), { name: 'code=SECRETCODE' });
      });
      await fetch(`${base}/x`);
      const line = String(error.mock.calls[0]?.[0]);
      expect(line).not.toContain('SECRETCODE');
      expect(JSON.parse(line)).toMatchObject({ err: 'Error' });
    } finally {
      error.mockRestore();
    }
  });

  // LAUNCH-FIX-1: the site's own error page (src/pages/500.astro, prerendered), never bare text.
  const ERROR_PAGE = '<!doctype html><html lang="en" data-size="100" data-theme="auto" data-links="ask"><body><h1>Something went wrong on our side</h1><a href="/officers">tell an officer</a></body></html>';

  for (const [how, handler] of [
    ['throws', () => { throw new RangeError('boom SECRETTEXT at /srv/app/secret.mjs:12'); }],
    ['rejects', async () => { throw new RangeError('boom SECRETTEXT at /srv/app/secret.mjs:12'); }],
  ] as const) {
    it(`shows the error page, status 500 and never stored, when the handler ${how}: no error text, no stack`, async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const base = await serve(handler, new Map([['/500', ERROR_PAGE]]));
        const res = await fetch(`${base}/officer-area?x=1`, { headers: { cookie: `${SIZE_COOKIE}=175; ${THEME_COOKIE}=dark` } });
        expect(res.status).toBe(500);
        expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
        expect(res.headers.get('cache-control')).toBe('no-store');
        expectSecurityHeaders(res);
        const body = await res.text();
        expect(body).toContain('<h1>Something went wrong on our side</h1>');
        expect(body).toContain('<a href="/officers">tell an officer</a>');
        // In the reader's own text size and theme, as every prerendered page is.
        expect(body).toContain('<html lang="en" data-size="175" data-theme="dark"');
        expect(body).not.toMatch(/SECRETTEXT|boom|RangeError|secret\.mjs|\bat \/|Internal Server Error/);
        expect(Number(res.headers.get('content-length'))).toBe(Buffer.byteLength(body));
        // The log line stays as it was: the path and the error's class.
        expect(error).toHaveBeenCalledTimes(1);
        expect(unstamped(error.mock.calls[0]?.[0])).toEqual({ level: 'error', msg: 'request failed', path: '/officer-area', err: 'RangeError' });
      } finally {
        error.mockRestore();
      }
    });
  }

  it('answers a failed HEAD with the error page\'s headers and no body', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const base = await serve(() => { throw new Error('boom'); }, new Map([['/500', ERROR_PAGE]]));
      const res = await fetch(`${base}/x`, { method: 'HEAD' });
      expect(res.status).toBe(500);
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(await res.text()).toBe('');
    } finally {
      error.mockRestore();
    }
  });

  it('answers the error page\'s own address with 500, never 200, and never asks the handler', async () => {
    const base = await serve(() => { throw new Error('the handler must not see the error page'); }, new Map([['/500', ERROR_PAGE]]));
    for (const path of ['/500', '/500.html']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(500);
      expect(res.headers.get('cache-control'), path).toBe('no-store');
      expect(await res.text(), path).toContain('Something went wrong on our side');
    }
  });

  it('keeps the plain 500 when no error page was built, still with no error text', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const base = await serve(() => { throw new Error('boom SECRETTEXT'); });
      const res = await fetch(`${base}/x`);
      expect(res.status).toBe(500);
      expect(await res.text()).toBe('Internal Server Error');
    } finally {
      error.mockRestore();
    }
  });

  it('answers a handler that rejects with a 500', async () => {
    const base = await serve(async () => {
      throw new Error('boom');
    });
    const res = await fetch(base);
    expect(res.status).toBe(500);
  });

  it('ends the response when a handler fails after the headers went out', async () => {
    const base = await serve(async (_req, res) => {
      res.writeHead(200);
      res.write('partial');
      throw new Error('late');
    });
    await expect(fetch(base).then((r) => r.text())).rejects.toThrow();
  });

  it('answers /healthz itself, without the handler', async () => {
    let called = false;
    const base = await serve(() => {
      called = true;
    });
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expectSecurityHeaders(res);
    expect(called).toBe(false);
  });
});

describe('prerendered pages', () => {
  const html = `<!DOCTYPE html><html lang="en" data-size="100"><body>About ✓ ${sizeSlider(100)}</body></html>`;
  const pages = new Map([['/about', html]]);
  const neverCalled: Handler = () => {
    throw new Error('the handler must not see a prerendered page');
  };

  it("serves a prerendered page with the reader's size and theme from the cookie", async () => {
    const base = await serve(neverCalled, pages);
    const res = await fetch(`${base}/about`, { headers: { cookie: `${SIZE_COOKIE}=4; ${THEME_COOKIE}=dark` } });
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    // An old size 4 is 175 % now, on the page and on its slider.
    expect(body).toBe(html.replace('data-size="100"', 'data-size="175" data-theme="dark"').replace(sizeSlider(100), sizeSlider(175)));
    expect(Number(res.headers.get('content-length'))).toBe(Buffer.byteLength(body));
    expectSecurityHeaders(res);
    expect(res.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=60');
    expect(res.headers.get('vary')).toBe('Cookie');
  });

  it('serves the built file unchanged to a reader with no settings, whatever the query', async () => {
    const base = await serve(neverCalled, pages);
    const res = await fetch(`${base}/about?from=newsletter`);
    expect(await res.text()).toBe(html);
  });

  it('answers HEAD with the headers and no body', async () => {
    const base = await serve(neverCalled, pages);
    const res = await fetch(`${base}/about`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(Number(res.headers.get('content-length'))).toBe(Buffer.byteLength(html));
    expect(await res.text()).toBe('');
  });

  it('leaves other paths and other methods to the handler', async () => {
    const seen: string[] = [];
    const base = await serve((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.end('from astro');
    }, pages);
    expect(await (await fetch(`${base}/officers`)).text()).toBe('from astro');
    expect(await (await fetch(`${base}/about`, { method: 'POST', body: 'x', headers: { origin: base } })).text()).toBe('from astro');
    expect(seen).toEqual(['GET /officers', 'POST /about']);
  });
});

describe('a path with no clean address, or another way to write one (path.mjs)', () => {
  it('is a 404 under the site policy, and the handler is asked for the 404 page alone', async () => {
    const seen: string[] = [];
    const base = await serve((req, res) => {
      seen.push(String(req.url));
      res.writeHead(404);
      res.end();
    });
    for (const path of ['/_astro/..%2fabout', '/x%5c..%5cabout', '/%E0%A4%A']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(404);
      expectSecurityHeaders(res);
      expect(res.headers.get('cache-control'), path).toBe('no-store');
    }
    expect(seen).toEqual(['/404', '/404', '/404']);
  });

  it('caches for a year only at the clean address: an encoded letter in an asset name is sent there', async () => {
    const base = await serve((_req, res) => res.end('body{}'));
    const res = await fetch(`${base}/_astro/%42ase.5t8Gl8HW.css`, { redirect: 'manual' });
    expect([res.status, res.headers.get('location')]).toEqual([301, '/_astro/Base.5t8Gl8HW.css']);
    expect(res.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=60');
  });

  it('sends a prerendered page\u2019s other spelling to it', async () => {
    const base = await serve(() => {
      throw new Error('a prerendered page is served from memory');
    }, new Map([['/about', '<!DOCTYPE html><html lang="en" data-size="100"><body>About</body></html>']]));
    const res = await fetch(`${base}/%61bout`, { redirect: 'manual' });
    expect([res.status, res.headers.get('location')]).toEqual([301, '/about']);
  });
});

describe('a state-changing request with no origin to check', () => {
  const seen: string[] = [];
  const handler: Handler = (req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.end('handled');
  };

  it('is refused with 403 when it has neither Origin nor Sec-Fetch-Site: same-origin', async () => {
    seen.length = 0;
    const base = await serve(handler);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await fetch(`${base}/prefs`, { method, body: 'size=larger', headers: { referer: 'https://evil.example/page' } });
      expect(res.status, method).toBe(403);
      expectSecurityHeaders(res);
    }
    const crossSite = await fetch(`${base}/prefs`, { method: 'POST', body: 'x', headers: { 'sec-fetch-site': 'cross-site' } });
    expect(crossSite.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('goes on to the handler, whose origin check decides, when it says where it comes from', async () => {
    seen.length = 0;
    const base = await serve(handler);
    await fetch(`${base}/prefs`, { method: 'POST', body: 'x', headers: { origin: 'https://evil.example' } });
    await fetch(`${base}/prefs`, { method: 'POST', body: 'x', headers: { 'sec-fetch-site': 'same-origin' } });
    await fetch(`${base}/about`);
    expect(seen).toEqual(['POST /prefs', 'POST /prefs', 'GET /about']);
  });
});

// Sign out acts only for a press on one of this site's own pages, whatever the kind of body. Any other gets the
// page that says it did not work, with the button again (src/pages/sign-out/again.astro).
describe('POST /sign-out: from this site’s own pages only', () => {
  const FORM = 'application/x-www-form-urlencoded';
  const JSON_TYPE = 'application/json';
  /** Sent raw: fetch would not send these headers as given. What the handler was asked for, and the status it was left. */
  async function press(headers: Record<string, string>, path = '/sign-out', method = 'POST'): Promise<string> {
    let seen = 'nothing';
    const base = await serve((req, res) => {
      seen = `${req.method} ${req.url}`;
      res.end('handled');
    });
    await new Promise<void>((resolve, reject) => {
      const req = http.request(`${base}${path}`, { method, headers }, (res) => res.resume().on('end', resolve));
      req.on('error', reject).end('x=1');
    });
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    return seen;
  }
  const AGAIN = 'GET /sign-out/again';

  it.each([
    ['the same site’s own page', { 'sec-fetch-site': 'same-origin', origin: 'https://nwflmensa.us', host: 'nwflmensa.us' }],
    ['the same, its Origin "null" (a page that sends no referrer)', { 'sec-fetch-site': 'same-origin', origin: 'null', host: 'nwflmensa.us' }],
    ['the same, with no Origin', { 'sec-fetch-site': 'same-origin', host: 'nwflmensa.us' }],
    ['an older browser: the site’s own address as Origin', { origin: 'https://nwflmensa.us', host: 'nwflmensa.us' }],
    ['a local run over http', { origin: 'http://localhost:8080', host: 'localhost:8080' }],
  ])('goes on for %s, with a form or any other body', async (_, headers) => {
    for (const type of [FORM, JSON_TYPE]) expect(await press({ ...headers, 'content-type': type } as Record<string, string>), type).toBe('POST /sign-out');
  });

  it.each([
    ['another address of the same site', { 'sec-fetch-site': 'same-site', origin: 'https://login.nwflmensa.us' }],
    ['another site', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }],
    ['another site that names our Origin', { 'sec-fetch-site': 'cross-site', origin: 'https://nwflmensa.us' }],
    ['no page at all', { 'sec-fetch-site': 'none', origin: 'https://nwflmensa.us' }],
    ['two answers at once', { 'sec-fetch-site': 'same-origin, cross-site' }],
    ['an older browser, another address', { origin: 'https://login.nwflmensa.us' }],
    ['an older browser, a longer name', { origin: 'https://nwflmensa.us.evil.example' }],
    ['an older browser, another port', { origin: 'https://nwflmensa.us:8443' }],
    ['an older browser, plain http', { origin: 'http://nwflmensa.us' }],
    ['an older browser, Origin "null"', { origin: 'null' }],
    ['neither header', {}],
  ])('is not done for %s: the page that says so, with a form or any other body', async (_, headers) => {
    for (const type of [FORM, 'text/plain', JSON_TYPE, 'text/csv', 'application/octet-stream']) {
      expect(await press({ host: 'nwflmensa.us', ...headers, 'content-type': type } as Record<string, string>), type).toBe(AGAIN);
    }
    expect(await press({ host: 'nwflmensa.us', ...headers } as Record<string, string>)).toBe(AGAIN);
  });

  it('however the address ends; and only a POST to it', async () => {
    const foreign = { host: 'nwflmensa.us', origin: 'https://login.nwflmensa.us', 'content-type': JSON_TYPE };
    expect(await press(foreign, '/sign-out/')).toBe(AGAIN);
    expect(await press(foreign, '/sign-out?x=1')).toBe(AGAIN);
    expect(await press({ host: 'nwflmensa.us' }, '/sign-out', 'GET')).toBe('GET /sign-out');
    expect(await press(foreign, '/prefs')).toBe('POST /prefs');
  });
});

describe('renamed pages (W-LOOK)', () => {
  it('answers /calendar and /newsletter with 301 to /events and /news, query kept, under the site policy', async () => {
    const base = await serve(() => {
      throw new Error('the handler must not see a renamed path');
    });
    for (const [from, to] of [
      ['/calendar', '/events'],
      ['/calendar?month=2026-11', '/events?month=2026-11'],
      ['/calendar/event/1b4e28ba-2fa1-11d2-883f-0016d3cca427.ics', '/events/1b4e28ba-2fa1-11d2-883f-0016d3cca427.ics'],
      ['/newsletter', '/news'],
    ]) {
      const res = await fetch(`${base}${from}`, { redirect: 'manual' });
      expect(res.status, from).toBe(301);
      expect(res.headers.get('location'), from).toBe(to);
      expectSecurityHeaders(res);
      expect(res.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=60');
    }
  });

  it('leaves /calendar.ics, the feed phones subscribe to, to the handler', async () => {
    const base = await serve((req, res) => res.end(`feed ${req.url}`));
    expect(await (await fetch(`${base}/calendar.ics`)).text()).toBe('feed /calendar.ics');
  });
});

describe('old URLs (R16)', () => {
  const redirects = compileRedirects({
    moved: { '/join-mensa': '/join' },
    interim: {},
    gone: ['/2015-mind-games'],
    uploads: {},
    goneUploads: [],
    goneDirs: ['/w_api/'],
  });

  it('redirects an old page under the site policy, and the handler never sees it', async () => {
    const base = await serve(() => {
      throw new Error('the handler must not see an old URL');
    }, undefined, redirects);
    const res = await fetch(`${base}/join-mensa.html`, { redirect: 'manual' });
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('/join');
    expectSecurityHeaders(res);
    expect(res.headers.get('cache-control')).toBe('private, max-age=60, stale-while-revalidate=60');
  });

  it("answers a retired URL with 410 and the site's own gone page", async () => {
    const seen: string[] = [];
    const base = await serve((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.statusCode = 200;
      res.end('<h1>This page is no longer here</h1>');
    }, undefined, redirects);
    const res = await fetch(`${base}/2015-mind-games.html?x=1`);
    expect(res.status).toBe(410);
    expect(await res.text()).toContain('no longer here');
    expect(seen).toEqual(['GET /gone']);
    expectSecurityHeaders(res);
  });

  it('answers any other method on a retired URL with a bare 410, without the handler', async () => {
    const base = await serve(() => {
      throw new Error('the handler must not see a POST to a retired URL');
    }, undefined, redirects);
    const res = await fetch(`${base}/w_api/APIHandler.php`, { method: 'POST', body: 'x' });
    expect(res.status).toBe(410);
    expectSecurityHeaders(res);
  });

  it('leaves new pages to the handler', async () => {
    const base = await serve((_req, res) => res.end('new'), undefined, redirects);
    expect(await (await fetch(`${base}/join`)).text()).toBe('new');
  });

  // LOGPATH-MASK (SHOULD 2): an exact table hit is logged by its key; a rule's answer (.php, a retired folder) stays masked.
  it('logs an old URL the table answered by its table key, and one a rule answered masked', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const upload = '/uploads/3/4/4/5/34456428/march_2023_minutes.pdf';
      const table = compileRedirects({ moved: { '/join-mensa': '/join' }, interim: {}, gone: ['/2015-mind-games'], uploads: { [upload]: '/minutes' }, goneUploads: [], goneDirs: ['/w_api/'] });
      const base = await serve((_req, res) => res.end('gone'), undefined, table);
      for (const target of ['/mobile/Join-Mensa.html', upload.toUpperCase(), '/2015-mind-games.html', '/robin-fakename.php', '/w_api/robin-fakename']) {
        await (await fetch(`${base}${target}`, { redirect: 'manual' })).text();
      }
      await new Promise((r) => setTimeout(r, 30));
      const lines = log.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l['msg'] === 'request');
      expect(lines.map((l) => [l['path'], l['path_len'], l['status']])).toEqual([
        ['/join-mensa', 23, 301],
        [upload, upload.length, 302],
        ['/2015-mind-games', 21, 410],
        ['/*', 19, 410],
        ['/*/*', 21, 410],
      ]);
    } finally {
      log.mockRestore();
    }
  });
});

describe('signed in, on a prerendered page (W4)', () => {
  const key = randomBytes(32);
  const now = Math.floor(Date.now() / 1000);
  const html = `<!DOCTYPE html><html lang="en" data-size="100"><body><header>${accountHtml(undefined, { back: '/about', signIn: true })}</header>About</body></html>`;
  const serveSigned = async () => {
    server = http.createServer(withSitePolicy(() => {}, { pages: new Map([['/about', html]]), sessionKey: key }));
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it('shows the reader’s own account area in place of Sign in, never cached', async () => {
    const base = await serveSigned();
    const session = newSession({ sub: 'u', name: 'Alex Sample', groups: ['nwfl-members', 'nwfl-officers'] }, now);
    sharedTokenStore().put(session.sid, {}, session.exp);
    const cookie = sessionSetCookie(session, key, now).split(';')[0]!;
    const res = await fetch(`${base}/about`, { headers: { cookie } });
    const body = await res.text();
    expect(body).toContain('Alex Sample');
    expect(body).toContain('href="/officer-area"');
    expect(body).not.toContain('Sign in <span class="hbtn__more">with a passkey');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('shows Sign in for a session signed out elsewhere: its record is gone', async () => {
    const base = await serveSigned();
    const session = newSession({ sub: 'u', name: 'Alex Sample', groups: ['nwfl-members'] }, now);
    const cookie = sessionSetCookie(session, key, now).split(';')[0]!;
    expect(await (await fetch(`${base}/about`, { headers: { cookie } })).text()).toBe(html);
  });

  it('shows Sign in to everyone else, a forged cookie included', async () => {
    const base = await serveSigned();
    const res = await fetch(`${base}/about`, { headers: { cookie: '__Host-nwfl-session=v1.forged' } });
    expect(await res.text()).toBe(html);
  });
});

describe('the sign-in provider in form-action (W4)', () => {
  it('is named only when the server is told it', async () => {
    server = http.createServer(withSitePolicy((_req, res) => res.end('x'), { formAction: ['https://login.nwflorida.us'] }));
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    expect(res.headers.get('content-security-policy')).toMatch(/form-action 'self' https:\/\/login\.nwflorida\.us$/);
  });
});

describe('createSiteServer', () => {
  it('listens on the given host and port', async () => {
    server = createSiteServer((_req, res) => res.end('hello'));
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(await res.text()).toBe('hello');
    expectSecurityHeaders(res);
  });
});

// fc CALFEED / EVENTS2: one line per fetch of the calendar feed, so Google's fetches can be seen at the
// origin: the path, the status, the bytes sent and the User-Agent. Never the address it came from.
describe('the calendar feed log', () => {
  const feed = (body: string) => (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
    res.write(body.slice(0, 5));
    res.end(Buffer.from(body.slice(5)));
  };
  // SIGNIN-SLOW: every other request has its access line on the same stream; the feed's own line is read here.
  const lines = (log: { mock: { calls: unknown[][] } }) => log.mock.calls.map((c) => unstamped(c[0])).filter((l) => l['msg'] === 'calendar feed');

  it('logs a fetch of /calendar.ics or /events.ics, with the query, as one JSON line: path, status, bytes and UA, and no address', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const base = await serve(feed('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'));
    const ua = 'Google-Calendar-Importer';
    await (await fetch(`${base}/calendar.ics?v=2`, { headers: { 'User-Agent': ua, 'X-Forwarded-For': '203.0.113.9', 'CF-Connecting-IP': '203.0.113.9' } })).text();
    await (await fetch(`${base}/events.ics`, { method: 'HEAD', headers: { 'User-Agent': ua } })).text();
    await new Promise((r) => setTimeout(r, 20));
    expect(lines(log)).toEqual([
      { level: 'info', msg: 'calendar feed', path: '/calendar.ics', status: 200, bytes: 32, ua },
      { level: 'info', msg: 'calendar feed', path: '/events.ics', status: 200, bytes: 0, ua },
    ]);
    const all = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(all).not.toMatch(/203\.0\.113|127\.0\.0\.1|v=2/);
    log.mockRestore();
  });

  it('counts the bytes however the body is written: a string in an encoding, then an end with only a callback, or none', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const base = await serve((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
      res.write('\u00e9\u00e9', 'latin1');
      res.write('\u00e9');
      if (req.url?.includes('bare')) res.end();
      else res.end(() => {});
    });
    await (await fetch(`${base}/calendar.ics`)).arrayBuffer();
    await (await fetch(`${base}/calendar.ics?bare`)).arrayBuffer();
    await new Promise((r) => setTimeout(r, 20));
    expect(lines(log).map((l) => l['bytes'])).toEqual([4, 4]);
    log.mockRestore();
  });

  it('logs nothing for any other path, an event file or a page', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const base = await serve(feed('x'.repeat(10)));
    for (const path of ['/events', '/events/abc.ics', '/calendar.ics/x', '/', '/calendar.icsx']) await (await fetch(`${base}${path}`)).text();
    await new Promise((r) => setTimeout(r, 20));
    expect(lines(log)).toEqual([]);
    log.mockRestore();
  });

  it('keeps a hostile User-Agent to one bounded line, and says so when there is none', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const base = await serve((_req, res) => {
      res.statusCode = 503;
      res.end('down');
    });
    await new Promise<void>((resolve, reject) => {
      const req = http.request(`${base}/calendar.ics`, { headers: { 'User-Agent': `evil\u00e9${'a'.repeat(400)}` } }, (res) => res.resume().on('end', resolve));
      req.on('error', reject);
      req.end();
    });
    await new Promise<void>((resolve, reject) => {
      const req = http.request(`${base}/calendar.ics`, (res) => res.resume().on('end', resolve));
      req.removeHeader('user-agent');
      req.on('error', reject);
      req.end();
    });
    await new Promise((r) => setTimeout(r, 20));
    const [hostile, none] = lines(log);
    expect(hostile).toMatchObject({ path: '/calendar.ics', status: 503, bytes: 4 });
    expect(String(hostile!['ua'])).toMatch(/^evil\?a+$/);
    expect(String(hostile!['ua']).length).toBe(200);
    expect(none).toMatchObject({ status: 503, ua: '' });
    for (const call of log.mock.calls) expect(String(call[0])).not.toMatch(/[\r\n]/);
    log.mockRestore();
  });
});

// CACHEPREF: a page's bytes differ by cookie (the reader's theme and size, their account area), and
// Cloudflare and many CDNs ignore Vary: Cookie. So no shared cache may keep any page, the one sent
// with no cookie included: kept, it would go to a reader whose cookie asks for another.
describe('no shared cache keeps a page (CACHEPREF)', () => {
  const PRIVATE = 'private, max-age=60, stale-while-revalidate=60';
  const PUBLIC = 'public, max-age=60, stale-while-revalidate=60';
  const html = `<!DOCTYPE html><html lang="en" data-size="100"><body>About ${sizeSlider(100)}</body></html>`;

  function expectPrivate(res: Response, what: string): void {
    expect(res.headers.get('cache-control'), what).toBe(PRIVATE);
    expect(res.headers.get('cdn-cache-control'), what).toBe('no-store');
    expect(res.headers.get('vary'), what).toBe('Cookie');
  }

  it('a prerendered page, dark or with no cookie at all: the bytes differ, and neither is shared', async () => {
    const base = await serve(() => {
      throw new Error('the handler must not see a prerendered page');
    }, new Map([['/about', html]]));
    const dark = await fetch(`${base}/about`, { headers: { cookie: `${THEME_COOKIE}=dark` } });
    const plain = await fetch(`${base}/about`);
    const [darkBody, plainBody] = [await dark.text(), await plain.text()];
    expect(darkBody).toContain('data-theme="dark"');
    expect(darkBody).not.toBe(plainBody);
    expectPrivate(dark, 'dark');
    expectPrivate(plain, 'no cookie');
  });

  it('a page rendered on request, as the layout reads the same cookies there', async () => {
    const base = await serve((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html data-theme="${/dark/.test(String(req.headers.cookie)) ? 'dark' : 'light'}"></html>`);
    });
    for (const cookie of [`${THEME_COOKIE}=dark`, undefined]) {
      for (const path of ['/', '/news', '/events', '/read/f1000000-0000-4000-8000-000000000010', '/documents/f1000000-0000-4000-8000-000000000010.pdf']) {
        expectPrivate(await fetch(`${base}${path}`, cookie ? { headers: { cookie } } : {}), `${path} ${cookie}`);
      }
    }
  });

  it('the calendar feed, which reads no cookie, stays shared, with or without one', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
      res.end('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
    });
    for (const cookie of [`${THEME_COOKIE}=dark`, undefined]) {
      for (const path of ['/calendar.ics', '/events.ics', '/events/f1000000-0000-4000-8000-000000000010.ics']) {
        const res = await fetch(`${base}${path}`, cookie ? { headers: { cookie } } : {});
        expect(res.headers.get('cache-control'), `${path} ${cookie}`).toBe(PUBLIC);
        expect(res.headers.get('cdn-cache-control'), path).toBeNull();
        expect(res.headers.get('vary'), path).toBe('Cookie');
      }
    }
  });
});

// LG-N3: a fresh W3C trace per request, the same trace id on every line it logs, and no query in a logged path.
describe('request trace and log hygiene (LG-N3)', () => {
  const parsed = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

  it('serves each request inside a trace of its own, minted here: a browser’s traceparent is not continued', async () => {
    const seen: (string | undefined)[] = [];
    const base = await serve((_req, res) => {
      seen.push(currentTrace()?.traceId);
      res.end('ok');
    });
    const sent = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
    await (await fetch(`${base}/a`, { headers: { traceparent: sent } })).text();
    await (await fetch(`${base}/b`)).text();
    expect(seen).toHaveLength(2);
    for (const id of seen) expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(seen[0]).not.toBe('1'.repeat(32));
    expect(seen[0]).not.toBe(seen[1]);
  });

  it('stamps a failed request’s line with time, service and the trace id the handler saw', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let id: string | undefined;
      const base = await serve(async () => {
        id = currentTrace()?.traceId;
        await new Promise((r) => setTimeout(r, 1));
        throw new TypeError('x');
      });
      await (await fetch(`${base}/x`)).text();
      const [line] = parsed(error);
      expect(line).toMatchObject({ level: 'error', msg: 'request failed', path: '/*', err: 'TypeError', service: 'nwfl-web', trace_id: id });
      expect(new Date(String(line!['time'])).toISOString()).toBe(line!['time']);
    } finally {
      error.mockRestore();
    }
  });

  it('stamps the calendar feed line, written once the response closes, with the request’s trace id', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      let id: string | undefined;
      const base = await serve((_req, res) => {
        id = currentTrace()?.traceId;
        res.end('BEGIN:VCALENDAR');
      });
      await (await fetch(`${base}/calendar.ics`)).text();
      await new Promise((r) => setTimeout(r, 20));
      expect(parsed(log)).toEqual([expect.objectContaining({ msg: 'calendar feed', service: 'nwfl-web', trace_id: id })]);
    } finally {
      log.mockRestore();
    }
  });

  it('logs no query, even one percent-encoded into the path, on a failed request or a dropped cookie', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const base = await serve(async (req, res) => {
        if (req.url?.startsWith('/cookie')) {
          res.setHeader('Set-Cookie', 'plain=1; Path=/');
          res.end('page');
          return;
        }
        throw new TypeError('x');
      });
      for (const target of ['/auth/callback?code=SECRETCODE', '/auth/callback%3Fcode=SECRETCODE', '/auth/callback%3fcode=SECRETCODE', '/auth/callback%23code=SECRETCODE', '/cookie%3Fstate=SECRETCODE']) {
        await (await fetch(`${base}${target}`)).text();
      }
      const lines = parsed(error);
      expect(lines.map((l) => l['path'])).toEqual(['/auth/callback', '/auth/callback', '/auth/callback', '/auth/callback', '/*']);
      expect(error.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/SECRETCODE|%3f|%23/i);
    } finally {
      error.mockRestore();
    }
  });
});

// SIGNIN-SLOW: one access line per request, so a slow page (the sign-in callback among them) can be
// measured at the origin: the method, the path without its query, the status and the time taken, with
// the request's trace id (LG-N3) as its request id. Never the query, a header, a cookie or the body.
// The health probe has none, and the calendar feed keeps its own line (CALFEED), so no request has two.
describe('the access line', () => {
  const access = (log: { mock: { calls: unknown[][] } }) =>
    log.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l['msg'] === 'request');
  const settle = () => new Promise((r) => setTimeout(r, 30));

  it('logs method, path, status and milliseconds, stamped with the request’s trace id, and nothing else', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      let id: string | undefined;
      const base = await serve((_req, res) => {
        id = currentTrace()?.traceId;
        setTimeout(() => res.end('page'), 120);
      });
      await (await fetch(`${base}/about`)).text();
      await settle();
      const [line, ...more] = access(log);
      expect(more).toEqual([]);
      expect(unstamped(JSON.stringify(line))).toEqual({ level: 'info', msg: 'request', method: 'GET', path: '/about', status: 200, ms: expect.any(Number) });
      expect(line!['trace_id']).toBe(id);
      expect(line!['ms']).toBeGreaterThanOrEqual(100);
      expect(Number.isInteger(line!['ms'])).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it('never logs the query (the callback’s code and state), a header, a cookie or the body', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const base = await serve(async (req, res) => {
        await new Promise((resolve) => req.resume().on('end', resolve));
        res.statusCode = 303;
        res.setHeader('Location', '/sign-in');
        res.end();
      });
      const headers = { Cookie: '__Host-nwfl-auth=SECRETCOOKIE', Authorization: 'Bearer SECRETBEARER', 'User-Agent': 'SECRETAGENT', Referer: 'https://example.org/?SECRETREF' };
      for (const target of ['/auth/callback?code=SECRET1&state=SECRET2', '/auth/callback%3Fcode=SECRET3', '/auth/callback?code=SECRET4#SECRET5']) {
        await (await fetch(`${base}${target}`, { headers, redirect: 'manual' })).text();
      }
      await (await fetch(`${base}/account`, { method: 'POST', headers: { ...headers, Origin: base }, body: 'code=SECRETBODY', redirect: 'manual' })).text();
      await settle();
      const lines = access(log);
      expect(lines.map((l) => [l['method'], l['path'], l['status']])).toEqual([
        ['GET', '/auth/callback', 303],
        ['GET', '/auth/callback', 303],
        ['GET', '/auth/callback', 303],
        ['POST', '/account', expect.any(Number)],
      ]);
      expect(log.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/SECRET|%3f|code=|state=/i);
    } finally {
      log.mockRestore();
    }
  });

  it('logs no health probe, and a refused or failed request with its status', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const base = await serve((req, res) => {
        if (req.url === '/about') throw new TypeError('x');
        res.writeHead(404);
        res.end();
      });
      for (let i = 0; i < 3; i++) await (await fetch(`${base}/healthz`)).text();
      await (await fetch(`${base}/about`)).text();
      await (await fetch(`${base}/a%2fb`)).text();
      await settle();
      expect(access(log).map((l) => [l['path'], l['status']])).toEqual([
        ['/about', 500],
        ['/*', 404],
      ]);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  // A reader who gives up on a slow page is not a 200.
  it('logs a request the client abandoned before the answer as 499, not the status it never got', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const ids: Record<string, string | undefined> = {};
      const base = await serve((req, res) => {
        ids[String(req.url)] = currentTrace()?.traceId;
        setTimeout(() => res.end('late'), 400);
      });
      const { port } = new URL(base);
      await new Promise<void>((resolve) => {
        const socket = net.connect(Number(port), '127.0.0.1', () => {
          socket.write('GET /news HTTP/1.1\r\nHost: localhost\r\n\r\n');
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 100);
        });
      });
      await new Promise((r) => setTimeout(r, 500));
      await (await fetch(`${base}/about`)).text();
      await settle();
      expect(access(log).map((l) => [l['path'], l['status']])).toEqual([
        ['/news', 499],
        ['/about', 200],
      ]);
      // The reader's socket closes outside the request's context: the line still carries its trace id.
      expect(access(log).map((l) => l['trace_id'])).toEqual([ids['/news'], ids['/about']]);
      expect(ids['/news']).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      log.mockRestore();
    }
  });

  it('cuts a long path to 512 characters, and says it did', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const base = await serve((_req, res) => res.end('x'));
      // LOGPATH-MASK: only the site's words and ids are kept, so a long path is made of them (empty segments pad it).
      const kept = `/news${`/${'3f2b6c1e-8d4a-4b7f-9c2e-5a1d0e7b9f64'}`.repeat(13)}`;
      const sent = [kept.padEnd(512, '/'), kept.padEnd(513, '/'), kept.padEnd(9001, '/')];
      for (const path of sent) await (await fetch(`${base}${path}`)).text();
      await settle();
      const lines = access(log);
      expect(lines.map((l) => [String(l['path']).length, l['path_cut']])).toEqual([
        [512, undefined],
        [512, true],
        [512, true],
      ]);
      expect(lines[1]!['path']).toBe(sent[1]!.slice(0, 512));
      expect(lines.map((l) => l['path_len'])).toEqual([undefined, 513, 9001]);
    } finally {
      log.mockRestore();
    }
  });

  it('adds the path as it was sent, masked the same, where the URL resolves it to another', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const base = await serve((req, res) => {
        req.url = '/changed-on-the-way';
        res.end('x');
      });
      const { port } = new URL(base);
      // Node's client sends the path as it is given; fetch would resolve it first.
      for (const path of ['/robin.fakename/../about?q=SECRET', '/about?q=SECRET']) {
        await new Promise<void>((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path }, (res) => res.resume().on('end', () => resolve())).on('error', reject);
        });
      }
      await settle();
      const lines = access(log);
      expect(lines.map((l) => l['sent'])).toEqual(['/*/../about', undefined]);
      expect(JSON.stringify(lines)).not.toMatch(/SECRET|fakename/);
    } finally {
      log.mockRestore();
    }
  });

  // LOGPATH-MASK: the same line shape, with only the site's words and ids in the path, and the original
  // length when a path was masked (and on every 404).
  it('masks what a caller typed into the path, keeping the line\u2019s method, status, ms and trace id', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const U = '3f2b6c1e-8d4a-4b7f-9c2e-5a1d0e7b9f64';
      const ids: string[] = [];
      const base = await serve((req, res) => {
        ids.push(String(currentTrace()?.traceId));
        if (req.url?.startsWith('/scripts/')) {
          res.setHeader('Set-Cookie', 'plain=1; Path=/');
          res.end('x');
          return;
        }
        if (req.url?.startsWith('/search/')) throw new TypeError('x');
        res.statusCode = req.url?.startsWith('/news/') ? 200 : 404;
        res.end('x');
      });
      for (const target of [`/news/${U}`, '/members/jane.fakename@example.com', '/news/jane.fakename%20example.com?q=1', '/000012345', '/Robin%20Fakename', '/scripts/robin.fakename', '/search/robin.fakename']) {
        await (await fetch(`${base}${target}`)).text();
      }
      await settle();
      const lines = access(log);
      expect(lines.map((l) => unstamped(JSON.stringify({ ...l, ms: 0 })))).toEqual([
        { level: 'info', msg: 'request', method: 'GET', path: `/news/${U}`, status: 200, ms: 0 },
        { level: 'info', msg: 'request', method: 'GET', path: '/*/*', path_len: 34, status: 404, ms: 0 },
        { level: 'info', msg: 'request', method: 'GET', path: '/news/*', path_len: 33, status: 200, ms: 0 },
        { level: 'info', msg: 'request', method: 'GET', path: '/*', path_len: 10, status: 404, ms: 0 },
        { level: 'info', msg: 'request', method: 'GET', path: '/*', path_len: 17, status: 404, ms: 0 },
        { level: 'info', msg: 'request', method: 'GET', path: '/scripts/*', path_len: 23, status: 200, ms: 0 },
        { level: 'info', msg: 'request', method: 'GET', path: '/search/*', path_len: 22, status: 500, ms: 0 },
      ]);
      expect(lines.map((l) => l['trace_id'])).toEqual(ids);
      for (const l of lines) expect(Number.isInteger(l['ms'])).toBe(true);
      // The fault and policy lines hold the same masked path.
      expect(error.mock.calls.map((c) => unstamped(c[0]))).toEqual([
        { level: 'error', msg: 'dropped a cookie that is not host-only', path: '/scripts/*', cookie: 'plain' },
        { level: 'error', msg: 'request failed', path: '/search/*', err: 'TypeError' },
      ]);
      const unstampedText = [...log.mock.calls, ...error.mock.calls].map((c) => JSON.stringify(unstamped(c[0]))).join('\n');
      expect(unstampedText).not.toMatch(/fakename|robin|%40|%20|@/i);
      expect(unstampedText.replaceAll(U, '')).not.toMatch(/\d{5}/);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  // LOGPATH-MASK (C11): the access line passes the status it logs, so a served file keeps its name and a
  // 404 its length; a dot segment, even percent-encoded, is resolved before the path is read.
  it('reads the path by the status it logs: a served file named, a 404 with its length, a dot segment resolved', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const U = '3f2b6c1e-8d4a-4b7f-9c2e-5a1d0e7b9f64';
      const base = await serve((req, res) => {
        res.statusCode = req.url?.startsWith('/_astro/') ? 200 : 404;
        res.end('x');
      });
      for (const target of ['/_astro/Base.DvQfCHGV.css', `/officer-area/news/${U}/autosave`, '/news']) await (await fetch(`${base}${target}`)).text();
      await new Promise<void>((resolve) => {
        const s = net.connect(Number(new URL(base).port), '127.0.0.1');
        s.on('data', () => undefined);
        s.on('close', () => resolve());
        s.write('GET /%2e%2e/etc HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      });
      await settle();
      expect(access(log).map((l) => [l['path'], l['path_len'], l['status']])).toEqual([
        ['/_astro/Base.DvQfCHGV.css', undefined, 200],
        [`/officer-area/news/${U}/autosave`, 64, 404],
        ['/news', 5, 404],
        ['/*', 4, 404],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('leaves the calendar feed to its own line: one line per request', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const base = await serve((_req, res) => res.end('BEGIN:VCALENDAR'));
      await (await fetch(`${base}/calendar.ics`)).text();
      await settle();
      expect(log.mock.calls.map((c) => (JSON.parse(String(c[0])) as Record<string, unknown>)['msg'])).toEqual(['calendar feed']);
    } finally {
      log.mockRestore();
    }
  });
});

// SIGNIN-SLOW round 3, on main's request-target reading (#77) and machine route (#79): which logger owns a
// request. The access line has every request but the health probe, the calendar feed (its own line), a target
// that is no path (its own fixed warning) and a machine call (machine-route.mjs logs each).
describe('the access line, after the request-target hotfix', () => {
  const access = (log: { mock: { calls: unknown[][] } }) =>
    log.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l['msg'] === 'request');
  const settle = () => new Promise((r) => setTimeout(r, 30));

  it('logs a refused path as it was written, // and all, cut at 512', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const base = await serve((_req, res) => res.end('x'));
      for (const target of ['//ok/news', '//ok/news?code=SECRET', `//${'d'.repeat(600)}`]) await (await fetch(`${base}${target}`)).text();
      await settle();
      // LOGPATH-MASK: a segment that is no word of ours is masked, so the 600 d's are one "*" with their length.
      expect(access(log).map((l) => [l['path'], l['path_cut'], l['path_len']])).toEqual([
        ['//*/news', undefined, 9],
        ['//*/news', undefined, 9],
        ['//*', undefined, 602],
      ]);
      expect(log.mock.calls.join('\n')).not.toContain('SECRET');
    } finally {
      log.mockRestore();
    }
  });

  it('skips only the health probe itself: /healthz?x and /healthzz are pages like any other', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const base = await serve((_req, res) => {
        res.statusCode = 404;
        res.end('nope');
      });
      for (const target of ['/healthz', '/healthz?x', '/healthzz', '/healthz/']) await (await fetch(`${base}${target}`)).text();
      await settle();
      expect(access(log).map((l) => [l['path'], l['status']])).toEqual([
        ['/healthz', 404],
        ['/*', 404],
        ['/healthz/', 404],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  // end() was called, so writableEnded is true; the body never reached the reader, so it is not a 200.
  it('logs 499 when the reader leaves while a body it was sent is still in flight', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      let ended: () => void = () => {};
      const sent = new Promise<void>((resolve) => (ended = resolve));
      const base = await serve((_req, res) => {
        res.end(Buffer.alloc(32 * 1024 * 1024, 'x'));
        ended();
      });
      const socket = net.connect(Number(new URL(base).port), '127.0.0.1');
      socket.on('error', () => undefined);
      socket.write('GET /big HTTP/1.1\r\nHost: localhost\r\n\r\n');
      socket.pause();
      await sent;
      await new Promise((r) => setTimeout(r, 50));
      socket.destroy();
      await new Promise((r) => setTimeout(r, 100));
      expect(access(log).map((l) => [l['path'], l['status']])).toEqual([['/*', 499]]);
    } finally {
      log.mockRestore();
    }
  });

  it('leaves a target that is no path to its one fixed warning, and logs a machine path with no route mounted', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const base = await serve(() => undefined);
      await new Promise<void>((resolve) => {
        const s = net.connect(Number(new URL(base).port), '127.0.0.1');
        s.on('data', () => undefined);
        s.on('close', () => resolve());
        s.write('GET http://example.org/news HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      });
      await (await fetch(`${base}/nwfl.mensa.v1.LinkCheckService/ListLinksAwaitingVerdict`, { method: 'POST', body: '' })).text();
      await settle();
      expect(log.mock.calls.map((c) => {
        const l = JSON.parse(String(c[0])) as Record<string, unknown>;
        return [l['msg'], l['path'], l['status']];
      })).toEqual([
        ['bad request target', undefined, undefined],
        ['request', '/nwfl.mensa.v1.LinkCheckService/*', 404],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  // 499 says only that the reader left before the answer ended. An answer a fault on the site's side cut short
  // after its headers went out (fail destroys it) is a fault: 500, or the 5xx it had already sent. An answer that
  // ended has the status the reader got, whether the fault came after it in step (a throw) or later (a rejection).
  it('logs a fault after the headers as 500 (or the 5xx sent), never 499; a reader who leaves is 499: each once', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ids: Record<string, string | undefined> = {};
      const base = await serve((req, res) => {
        const url = String(req.url);
        ids[url] = currentTrace()?.traceId;
        // LOGPATH-MASK: the site's own words, so each line stays told apart by its path.
        if (url === '/more') {
          setTimeout(() => res.end('late'), 400);
          return;
        }
        res.writeHead(url === '/help' ? 503 : 200, { 'Content-Type': 'text/plain' });
        if (url === '/news' || url === '/events') res.end('whole');
        else res.write('part');
        if (url === '/join' || url === '/events') return new Promise((_, reject) => setTimeout(() => reject(new RangeError('x')), 20));
        throw new RangeError('x');
      });
      const port = Number(new URL(base).port);
      const ask = (path: string, leaveAfter?: number) =>
        new Promise<void>((resolve) => {
          const s = net.connect(port, '127.0.0.1');
          s.on('error', () => undefined);
          s.on('data', () => undefined);
          s.on('close', () => resolve());
          s.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
          if (leaveAfter !== undefined) setTimeout(() => s.destroy(), leaveAfter);
        });
      // Thrown after headers, rejected after headers, 503 then thrown, ended then thrown, ended then rejected.
      const faults = ['/about', '/join', '/help', '/news', '/events'];
      for (const path of faults) await ask(path);
      await ask('/more', 100);
      await new Promise((r) => setTimeout(r, 500));
      const lines = access(log);
      expect(lines.map((l) => [l['path'], l['status']])).toEqual([
        ['/about', 500],
        ['/join', 500],
        ['/help', 503],
        ['/news', 200],
        ['/events', 200],
        ['/more', 499],
      ]);
      expect(lines.map((l) => l['trace_id'])).toEqual([...faults, '/more'].map((p) => ids[p]));
      expect(error.mock.calls.map((c) => (JSON.parse(String(c[0])) as Record<string, unknown>)['path'])).toEqual(faults);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  // Pages stream by default, and Astro's own writer (writeResponse) catches a fault partway through a page: it
  // destroys the answer with the error and never throws, so fail does not run. The answer's error is the mark:
  // set by that destroy, never by a reader leaving (a close or a reset), so the fault is 500 and the reader 499.
  it("logs a fault partway through a page Astro's writer streams as 500; a reader who leaves mid-stream is 499", async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ids: Record<string, string | undefined> = {};
      const base = await serve(async (req, res) => {
        const url = String(req.url);
        ids[url] = currentTrace()?.traceId;
        let n = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(c) {
            if (n++ === 0) return c.enqueue(new TextEncoder().encode('<html>head'));
            if (url === '/news') return c.error(new Error('render fault'));
            await new Promise((r) => setTimeout(r, 20));
            c.enqueue(new TextEncoder().encode('more'));
          },
        });
        await writeResponse(new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } }), res);
      });
      const port = Number(new URL(base).port);
      const ask = (path: string, leave?: (s: net.Socket) => void) =>
        new Promise<string>((resolve) => {
          let got = '';
          const s = net.connect(port, '127.0.0.1');
          s.on('error', () => undefined);
          s.on('data', (d: Buffer) => {
            got += d.toString();
            if (leave && got.includes('head')) leave(s);
          });
          s.on('close', () => resolve(got));
          s.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
        });
      // LOGPATH-MASK: the site's own words: /news faults mid-stream, the reader leaves /events and resets /about.
      expect(await ask('/news')).toMatch(/^HTTP\/1\.1 200 OK/);
      await ask('/events', (s) => s.destroy());
      await ask('/about', (s) => s.resetAndDestroy());
      await new Promise((r) => setTimeout(r, 200));
      const lines = access(log);
      expect(lines.map((l) => [l['path'], l['status']])).toEqual([
        ['/news', 500],
        ['/events', 499],
        ['/about', 499],
      ]);
      expect(lines.map((l) => l['trace_id'])).toEqual(['/news', '/events', '/about'].map((p) => ids[p]));
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('logs a fault before the handler with its status: one access line, beside the error line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const base = await serve(() => undefined);
      // A Host header read by dropForwardedHost that throws: the route never reaches the handler.
      server!.prependListener('request', (req: http.IncomingMessage) => {
        if (req.url === '/early') Object.defineProperty(req, 'headers', { get: () => { throw new TypeError('x'); } });
      });
      const res = await fetch(`${base}/early`);
      await res.text();
      await settle();
      expect(res.status).toBe(500);
      expect(access(log).map((l) => [l['path'], l['status']])).toEqual([['/*', 500]]);
      expect(error.mock.calls.map((c) => (JSON.parse(String(c[0])) as Record<string, unknown>)['msg'])).toEqual(['request failed']);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});

describe('originFormUrl', () => {
  it('reads an origin-form target after a fixed authority, // and all', () => {
    expect(originFormUrl('/news?page=2')?.href).toBe('http://site.invalid/news?page=2');
    expect(originFormUrl('//ok/news')?.pathname).toBe('//ok/news');
    expect(originFormUrl('//[::1')?.pathname).toBe('//[::1');
    expect(originFormUrl('//a:99999/')?.host).toBe('site.invalid');
  });

  it('keeps a backslash in the path as %5C, and leaves the query as sent', () => {
    expect(originFormUrl('/\\[::1')?.pathname).toBe('/%5C[::1');
    expect(originFormUrl('/\\\\[::1')?.pathname).toBe('/%5C%5C[::1');
    expect(originFormUrl('/a?b=\\')?.search).toBe('?b=\\');
  });

  it.each([undefined, '', '*', 'news', 'http://[/news', 'https://evil.example/news', 'evil.example:443'])('reads %j as no path', (target) => {
    expect(originFormUrl(target)).toBeNull();
  });
});

describe('a target that is no path, in process', () => {
  it('answers 400 with fixed text and logs one fixed line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const base = await serve(() => undefined);
      const reply = await new Promise<string>((resolve) => {
        const s = net.connect(Number(new URL(base).port), '127.0.0.1');
        let out = '';
        s.on('data', (d) => (out += d.toString('latin1')));
        s.on('close', () => resolve(out));
        s.write('GET http://[zq7/news HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      });
      expect(reply.slice(0, 12)).toBe('HTTP/1.1 400');
      expect(reply.slice(reply.indexOf('\r\n\r\n') + 4)).toBe('Bad request');
      expect(log).toHaveBeenCalledTimes(1);
      expect(unstamped(log.mock.calls[0]?.[0])).toEqual({ level: 'warn', msg: 'bad request target', reason: 'not a path on this site' });
      expect(String(log.mock.calls[0]?.[0])).not.toContain('zq7');
    } finally {
      log.mockRestore();
    }
  });
});
