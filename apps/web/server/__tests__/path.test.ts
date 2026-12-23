// Answer each page at one address only: the request's path is decoded once, by readPath, before
// anything decides on it, and a page has one address, the one every other way of writing it is sent to.
import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { crawlSeeds } from '../../e2e/routes';
import { asker, counts, judge, main, runTable, spellings, TARGETS } from '../../scripts/path-table.mjs';
import { createMachineRoute } from '../machine-route.mjs';
import { readPath } from '../path.mjs';
import { compileRedirects, resolveOldUrl } from '../redirects.mjs';
import { createSiteServer } from '../siteServer.mjs';

const UUID = 'f1000000-0000-4000-8000-000000000010';

describe('readPath', () => {
  it('reads a clean address as itself, a slash at its end kept', () => {
    for (const path of ['/', '/about', '/about/', '/events.ics', `/read/${UUID}`, `/documents/${UUID}.pdf`, '/fonts/lexend-latin-400.woff2', '/_astro/Base.DvQfCHGV.css', "/a-b_c.d~e!$&'()*+,;=:@f"]) {
      expect(readPath(path), path).toEqual({ path, address: path });
    }
    expect(readPath('/news/caf%C3%A9')).toEqual({ path: '/news/café', address: '/news/caf%C3%A9' });
    expect(readPath('/news/two%20words')).toEqual({ path: '/news/two words', address: '/news/two%20words' });
  });

  it('decodes once, and names the clean address of any other way to write it', () => {
    for (const [raw, path, address] of [
      ['/%61bout', '/about', '/about'],
      ['/%61bout/', '/about/', '/about'],
      ['/news/caf%c3%a9', '/news/café', '/news/caf%C3%A9'],
      ['/about%2Ehtml', '/about.html', '/about'],
      ['/about.html', '/about.html', '/about'],
      ['/about.HTML', '/about.HTML', '/about'],
      ['/about.html/', '/about.html/', '/about'],
      ['/about.html.html', '/about.html.html', '/about'],
      ['/about/index.html', '/about/index.html', '/about'],
      ['/about/index', '/about/index', '/about'],
      ['/about/.html', '/about/.html', '/about'],
      ['/index.html', '/index.html', '/'],
      ['/index', '/index', '/'],
      ['/a%3Fb', '/a?b', '/a%3Fb'],
      ['/a%23b.html', '/a#b.html', '/a%23b'],
    ] as const) {
      expect(readPath(raw), raw).toEqual({ path, address });
    }
  });

  it('leaves a name that only looks like .html or index alone', () => {
    for (const path of ['/xhtml', '/reindex', '/index.htmlx', '/index/x', '/about.htm', '/indexes']) expect(readPath(path)?.address, path).toBe(path);
  });

  it('always names an address that reads as itself: one step, never a loop, never another host', () => {
    for (const target of ['/', '/about', '/news/x y', `/read/${UUID}`]) {
      for (const [how, path] of Object.entries(spellings(target.replaceAll(' ', '%20')))) {
        const read = readPath(path);
        if (read === undefined) continue;
        expect(read.address, how).toMatch(/^\/(?![/\\])/);
        expect(readPath(read.address)?.address, how).toBe(read.address);
      }
    }
  });

  it('takes the same characters as written at any place in a path: printable ASCII but # and ?', () => {
    for (let code = 0; code < 256; code += 1) {
      const c = String.fromCharCode(code);
      const allowed = code > 0x20 && code < 0x7f && c !== '#' && c !== '?';
      for (const written of [`/${c}`, `/a${c}b`, `/${c}b`, `/a/b${c}`]) {
        // A character that is allowed as written may still be refused for what it means there.
        const meaning = c === '%' || c === '\\' || (c === '/' && written !== '/a/b/' && written !== '/a/b') || (c === '.' && written === '/.');
        expect(readPath(written) !== undefined, JSON.stringify(written)).toBe(allowed && !meaning);
      }
    }
  });

  it('refuses a file ending on dots alone: no address is left', () => {
    for (const raw of ['/x/...html', '/...html', '/..html', '/x/..html/index', '/x/%2e%2e.html']) expect(readPath(raw), raw).toBeUndefined();
  });

  it('refuses what is left encoded, an encoded slash or backslash, a control character, a dot or empty segment, and broken encoding', () => {
    for (const raw of [
      '/%2561bout', '/100%25', '/%252561bout', '/_astro/..%2fabout', '/a%2Fb', '/a%5cb', '/a%5Cb', '/a\\b', '/a%00b', '/a%0D%0Ab', '/a%7F', '/a%C2%85b',
      '/.', '/..', '/./a', '/a/..', '/a/../b', '/%2e%2e/a', '/.%2E/a', '/a/%2e',
      '//', '//a', '/a//b', '/a//', '/%', '/%2', '/%zz', '/%E0%A4%A', '/%C0%AF', '/caf\u00e9', '/a b', '/a\tb', '/a#b', '/a?b', '', 'about', '*',
    ]) {
      expect(readPath(raw), raw).toBeUndefined();
    }
  });
});

/** Stands in for Astro behind the server. */
const seen: string[] = [];
const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
  seen.push(`${req.method} ${req.url}`);
  const path = String(req.url).replace(/\?.*$/, '');
  if (path.length > 1 && path.endsWith('/')) res.writeHead(301, { Location: `${path.slice(0, -1)}${String(req.url).slice(path.length)}` });
  else if (path === '/404' || !TARGETS.some((t) => t.path === path)) res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(path === '/404' ? 'Page not found' : 'a page');
};
const HTML = '<!doctype html><html lang="en" data-size="100"><body>About us</body></html>';
const redirects = compileRedirects(JSON.parse(readFileSync(new URL('../old-site.json', import.meta.url), 'utf8')));

const servers: http.Server[] = [];
afterEach(async () => {
  seen.length = 0;
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
});
async function site(): Promise<string> {
  const server = createSiteServer(handler, { pages: new Map([['/about', HTML]]), redirects, machine: createMachineRoute({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 1000 }) });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('one address for each page', () => {
  it('every way to write an address, by GET, HEAD, POST and OPTIONS, is a 404 or a 301 to the clean one', async () => {
    const base = await site();
    const rows = await runTable(asker(base));
    expect(rows.filter((row) => row.verdict === 'WRONG')).toEqual([]);
    expect(rows.length).toBe(TARGETS.length * Object.keys(spellings('/x')).length * 4);
    expect(counts(rows)['clean address']).toBeGreaterThan(TARGETS.length * 10);
    // What answers a page sees clean addresses only, a slash at the end at most, and the 404 page.
    for (const line of seen) expect(line.replace(/\?.*$/, '')).toMatch(/^[A-Z]+ \/(?:[\w./;=-]|%20|%3F|%23)*$/);
  }, 60_000);

  it('keeps the query on the way to the clean address, under the site policy', async () => {
    const ask = asker(await site());
    expect(await ask('GET', '/about.html?from=%2Fnews&x=1')).toEqual({ status: 301, location: '/about?from=%2Fnews&x=1' });
    expect(await ask('HEAD', '/%73earch/index.html?q=a%25b')).toEqual({ status: 301, location: '/search?q=a%25b' });
    // One of the old site's own names for a page that kept it: straight there, its query kept too.
    expect(await ask('GET', '/officers.html?x=1')).toEqual({ status: 301, location: '/officers?x=1' });
    expect(await ask('GET', '/index.html?x=1')).toEqual({ status: 301, location: '/?x=1' });
    expect(seen).toEqual([]);
  });

  it('answers the same whether or not a page is there', async () => {
    const ask = asker(await site());
    for (const [path, clean] of [[`/read/${UUID}.html`, `/read/${UUID}`], ['/read/nothing-here.html', '/read/nothing-here'], ['/officer-area/nothing/index.html', '/officer-area/nothing']] as const) {
      expect(await ask('GET', path)).toEqual({ status: 301, location: clean });
    }
  });

  it('shows the site\u2019s own 404 page for a refused address, never stored, and a plain 404 to anything but GET and HEAD', async () => {
    const base = await site();
    const { hostname, port } = new URL(base);
    const get = (method: string) =>
      new Promise<{ status?: number; headers: http.IncomingHttpHeaders; body: string }>((resolve) => {
        http.request({ hostname, port, method, path: '/x/../about', headers: { Origin: base } }, (res) => {
          let body = '';
          res.on('data', (d) => (body += d)).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
        }).end();
      });
    const page = await get('GET');
    expect([page.status, page.body, page.headers['cache-control']]).toEqual([404, 'Page not found', 'no-store']);
    expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    expect(seen).toEqual(['GET /404']);
    const post = await get('POST');
    expect([post.status, post.body, post.headers['cache-control']]).toEqual([404, 'Not found', 'no-store']);
    expect(seen).toEqual(['GET /404']);
  });

  it('answers a renamed page and an old one straight from their .html and encoded names', async () => {
    const ask = asker(await site());
    for (const [path, location] of [
      ['/newsletter/index.html?page=2', '/news?page=2'],
      ['/%63alendar?month=2026-12', '/events?month=2026-12'],
      ['/join-mensa.html', '/join'],
      ['/%6Aoin-mensa.html', '/join'],
      ['/mobile/join-mensa.html', '/join'],
    ] as const) {
      expect(await ask('GET', path), path).toEqual({ status: 301, location });
    }
  });
});

describe('the table as a script (scripts/path-table.mjs)', () => {
  const target = { name: 'a page', path: '/about', query: '?x=1' };
  const answers = (...list: { status: number; location?: string }[]) => async () => ({ location: undefined, ...list.shift()! });

  it('counts anything but a 404, a refusal to post, or a 301 to the clean address as wrong', async () => {
    const on = { status: 301, location: '/%61bout?x=1' };
    for (const [method, list, verdict] of [
      ['GET', [{ status: 404 }], 'not found'],
      ['GET', [{ status: 301, location: '/about?x=1' }], 'clean address'],
      ['HEAD', [on, { status: 301, location: '/about?x=1' }], 'clean address'],
      ['POST', [{ status: 403 }], 'refused'],
      ['GET', [{ status: 403 }], 'WRONG'],
      ['GET', [{ status: 200 }], 'WRONG'],
      ['GET', [{ status: 400 }], 'WRONG'],
      ['GET', [{ status: 302, location: '/about?x=1' }], 'WRONG'],
      ['GET', [{ status: 301 }], 'WRONG'],
      ['GET', [{ status: 301, location: '//elsewhere.example/' }], 'WRONG'],
      ['GET', [{ status: 301, location: 'https://elsewhere.example/about' }], 'WRONG'],
      ['POST', [{ status: 301, location: '/about?x=1' }], 'WRONG'],
      ['GET', [on, on, on, on], 'WRONG'],
    ] as const) {
      expect((await judge(answers(...list), target, method, '/%61bout?x=1')).verdict, `${method} ${JSON.stringify(list)}`).toBe(verdict);
    }
  });

  it('runs against a base URL, says what was wrong and how many, and never prints the cookie', async () => {
    const lines: string[] = [];
    const log = (line: string) => void lines.push(line);
    expect(await main([await site(), '--wait=0'], { env: {}, log })).toBe(0);
    expect(JSON.parse(lines[0]!)).toMatchObject({ WRONG: 0 });
    const cookies = new Set<string | undefined>();
    const open = http.createServer((req, res) => {
      cookies.add(req.headers.cookie);
      res.end('a page');
    });
    servers.push(open);
    await new Promise<void>((resolve) => open.listen(0, '127.0.0.1', resolve));
    lines.length = 0;
    expect(await main(['--wait=0', `http://127.0.0.1:${(open.address() as AddressInfo).port}`], { env: { PATH_TABLE_COOKIE: 'made-up=1' }, log })).toBe(1);
    expect(lines[0]).toMatch(/^WRONG GET \/%78 \(home: a letter encoded\): 200$/);
    expect([...cookies]).toEqual(['made-up=1']);
    expect(lines.join('\n')).not.toContain('made-up');
  }, 60_000);

  it('says how to call it when it cannot run', async () => {
    const log = vi.fn();
    for (const args of [['not a url'], ['--wait=soon'], ['--wait=-1']]) expect(await main(args, { env: {}, log })).toBe(2);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^usage: /));
  });

  it('waits between requests, and reports a server that does not answer', async () => {
    const started = performance.now();
    await runTable(async () => ({ status: 404, location: undefined }), { targets: [target], methods: ['GET'], wait: 1 });
    expect(performance.now() - started).toBeGreaterThan(Object.keys(spellings('/about')).length * 0.9);
    await expect(asker('http://127.0.0.1:9')('GET', '/')).rejects.toThrow();
  });
});

describe('no address in use changes', () => {
  const same = (path: string) => expect(readPath(path), path).toEqual({ path, address: path });

  it('every route the site serves, and every file in public/, is its own clean address', () => {
    const seeds = crawlSeeds({ eventIds: ['3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7'], months: ['2026-12'], fileIds: [UUID], linkIds: ['outwebaaaaaaaaaaaaaaaaaaaa'] });
    expect(seeds.length).toBeGreaterThan(50);
    for (const seed of seeds) same(seed.replace(/\?.*$/, ''));
    const files = readdirSync(new URL('../../public/', import.meta.url), { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const path = `${file.parentPath}/${file.name}`.replace(/\/+/g, '/');
      const address = path.slice(path.indexOf('/public/') + '/public'.length);
      same(address);
      // A real .html file here could not be reached: the site has none, and a new one is decided on.
      expect(address).not.toMatch(/\.html$/i);
    }
  });

  it('every old address of the table still goes where it went, in each of its three forms', async () => {
    const ask = asker(await site());
    const data = JSON.parse(readFileSync(new URL('../old-site.json', import.meta.url), 'utf8'));
    const slugs = [...Object.keys(data.moved), ...Object.keys(data.interim), ...data.gone];
    const files = [...Object.keys(data.uploads), ...data.goneUploads, ...data.goneDirs.map((d: string) => `${d}x.html`)];
    for (const path of [...slugs.flatMap((s: string) => [s, `${s}.html`, `/mobile${s}.html`]), ...files]) {
      // None: the old name is the new page's own address.
      const want = resolveOldUrl(path, redirects) ?? { status: 404 };
      const got = await ask('HEAD', path);
      expect([path, got.status, got.location]).toEqual([path, want.status, 'location' in want ? want.location : undefined]);
    }
  });
});
