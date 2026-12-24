// REDACT R3c: /documents/[id].pdf, a PDF streamed from the API as the public may have it.
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { writeResponse } from 'astro/app/node';
import { describe, expect, it, vi } from 'vitest';
import { createSiteServer } from '../../server/siteServer.mjs';
import type { FileRead, Reader } from './api/client';
import { ApiBusy, ApiUnavailable } from './api/client';
import { NOT_READY_TEXT, askerOf, forgetVisitors, serveFile } from './files';
import { sharedFiles } from './shared-files';

const FILE = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';
const body = (text: string) => new Blob([text]).stream() as ReadableStream<Uint8Array>;
/** The API as an older one answers, which names no copies (shared-files.test.ts has the one that does): each reader has their own. */
const live = (read: (id: string, as?: Reader) => Promise<FileRead>) => ({ file: read, fileHead: () => Promise.resolve({ kind: 'unnamed' as const }) });

describe('serveFile', () => {
  it('streams a PDF inline, under a safe name, with its length', async () => {
    const res = await serveFile(live(() => Promise.resolve({ kind: 'pdf', filename: 'picnic-with-withheld.pdf', size: 6, body: body('%PDF-1') })), FILE);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe('inline; filename="picnic-with-withheld.pdf"');
    expect(res.headers.get('content-length')).toBe('6');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe('%PDF-1');
  });

  // The older issues stay out of search engines; the newer ones, and any other document, as before.
  it('asks search engines to leave out an issue whose first month is a year ago or more, opened or downloaded', async () => {
    const robots = async (filename: string, options = {}) => (await serveFile(live(() => Promise.resolve({ kind: 'pdf', filename, size: 1, body: body('x') })), FILE, undefined, options)).headers.get('x-robots-tag');
    const [now, past] = [new Date().getFullYear(), new Date().getFullYear() - 2];
    for (const options of [{}, { download: true }]) {
      expect(await robots('pensa-mensa-march-2015.pdf', options)).toBe('noindex');
      expect(await robots(`pensa-mensa-december-${past}-january-${past + 1}-flyer.pdf`, options)).toBe('noindex');
      expect(await robots(`pensa-mensa-december-${now}-january-${now + 1}.pdf`, options)).toBeNull();
      expect(await robots('our-bylaws.pdf', options)).toBeNull();
    }
  });

  it('names the file by its id when the API gave a name that is not plain', async () => {
    for (const filename of ['', 'a"b.pdf', 'x.pdf\r\nSet-Cookie: a=b', 'Zoë.pdf', '../x.pdf', 'report.exe', `${'a'.repeat(81)}.pdf`]) {
      const res = await serveFile(live(() => Promise.resolve({ kind: 'pdf', filename, size: 1, body: body('x') })), FILE);
      expect(res.headers.get('content-disposition'), filename).toBe(`inline; filename="${FILE}.pdf"`);
    }
  });

  it('says, in plain words, that a file still being made is not ready yet: 503, try again in a minute', async () => {
    const res = await serveFile(live(() => Promise.resolve({ kind: 'not_ready' })), FILE);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await res.text();
    expect(NOT_READY_TEXT).toBe('This file is being prepared; try again in a minute.');
    expect(html).toContain(NOT_READY_TEXT);
    expect(html).toMatch(/<html lang="en">/);
    expect(html).toContain('<a href="/">');
  });

  it('is not found for a withheld or missing file, a site without the API, and a bad id', async () => {
    for (const [name, source, id] of [
      ['not found', live(() => Promise.resolve({ kind: 'not_found' })), FILE],
      ['no API', undefined, FILE],
      ['no id', live(() => Promise.reject(new Error('asked'))), undefined],
    ] as const) {
      const res = await serveFile(source, id);
      expect(res.status, name).toBe(404);
      expect(await res.text(), name).toContain('No such file');
    }
  });

  it('says the file is temporarily unavailable when the API cannot answer, and lets any other error fail', async () => {
    const res = await serveFile(live(() => Promise.reject(new ApiUnavailable('ReadFile'))), FILE);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('temporarily unavailable');
    await expect(serveFile(live(() => Promise.reject(new TypeError('bug'))), FILE)).rejects.toThrow('bug');
  });
});

// A14 (S5a): a members copy, read with a signed-in reader's token.
describe('serveFile as a signed-in reader', () => {
  const member: Reader = { bearer: 'member.token' };
  const snapshot = async (res: Response) => ({ status: res.status, headers: [...res.headers], body: await res.text() });

  it("reads with the reader's token, and never lets a shared cache keep what it got", async () => {
    const asked: (string | undefined)[] = [];
    const res = await serveFile(
      live((_id, as) => {
        asked.push(as?.bearer);
        return Promise.resolve({ kind: 'pdf', filename: 'pensa-mensa-2026-10.pdf', size: 6, body: body('%PDF-1') });
      }),
      FILE,
      member,
    );
    expect(asked).toEqual(['member.token']);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.text()).toBe('%PDF-1');
  });

  it('leaves the public read as it was: no cache rule of its own, the site policy decides', async () => {
    const res = await serveFile(live(() => Promise.resolve({ kind: 'pdf', filename: 'x.pdf', size: 1, body: body('x') })), FILE);
    expect(res.headers.get('cache-control')).toBeNull();
  });

  it("answers a file the reader may not have exactly as a missing one: the same 404, byte for byte, as a random id's to the public", async () => {
    const random = await snapshot(await serveFile(live(() => Promise.resolve({ kind: 'not_found' })), '00000000-0000-4000-8000-0000000000aa'));
    for (const reader of [member, undefined]) {
      const withheld = await snapshot(await serveFile(live(() => Promise.resolve({ kind: 'not_found' })), FILE, reader));
      expect(withheld).toEqual(random);
    }
    expect(random.status).toBe(404);
  });

  it("keeps not ready and unavailable the same as the public's", async () => {
    for (const read of [() => Promise.resolve({ kind: 'not_ready' } as FileRead), () => Promise.reject(new ApiUnavailable('ReadFile'))]) {
      const anonymous = await snapshot(await serveFile(live(read), FILE));
      expect(await snapshot(await serveFile(live(read), FILE, member))).toEqual(anonymous);
    }
  });
});

// PDFVIEW: "Download" asks for ?download=1. The answer is the same file under the same name, as an
// attachment; nothing else changes: the copy read (the same id, the same reader), the length, and the
// cache rule (none of its own for the public, private and never stored for a signed-in reader).
describe('serveFile for a download', () => {
  const member: Reader = { bearer: 'member.token' };
  const pdf = (): Promise<FileRead> => Promise.resolve({ kind: 'pdf', filename: 'pensa-mensa-2026-10.pdf', size: 6, body: body('%PDF-1') });

  it('answers the same file as an attachment under the same name', async () => {
    const res = await serveFile(live(pdf), FILE, undefined, { download: true });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="pensa-mensa-2026-10.pdf"');
    expect(await res.text()).toBe('%PDF-1');
    const plain = await serveFile(live(() => Promise.resolve({ kind: 'pdf', filename: 'Zoë.pdf', size: 1, body: body('x') })), FILE, undefined, { download: true });
    expect(plain.headers.get('content-disposition')).toBe(`attachment; filename="${FILE}.pdf"`);
  });

  it('changes nothing but the disposition: the copy asked for, the headers and the cache rule', async () => {
    for (const reader of [undefined, member]) {
      const asked: [string, string | undefined][] = [];
      const read = (id: string, as?: Reader) => {
        asked.push([id, as?.bearer]);
        return pdf();
      };
      const inline = await serveFile(live(read), FILE, reader);
      const attached = await serveFile(live(read), FILE, reader, { download: true });
      expect(asked).toEqual([
        [FILE, reader?.bearer],
        [FILE, reader?.bearer],
      ]);
      const rest = (res: Response) => [...res.headers].filter(([name]) => name !== 'content-disposition');
      expect(rest(attached)).toEqual(rest(inline));
      expect(attached.headers.get('cache-control')).toBe(reader === undefined ? null : 'private, no-store');
      expect(await attached.text()).toBe(await inline.text());
    }
  });

  it('is inline unless download is asked for', async () => {
    for (const options of [undefined, {}, { download: false }]) {
      const res = await serveFile(live(pdf), FILE, undefined, options);
      expect(res.headers.get('content-disposition')).toBe('inline; filename="pensa-mensa-2026-10.pdf"');
    }
  });

  it('keeps every answer that is not the file as it was: a 404, not ready and unavailable', async () => {
    const snapshot = async (res: Response) => ({ status: res.status, headers: [...res.headers], body: await res.text() });
    for (const read of [() => Promise.resolve({ kind: 'not_found' } as FileRead), () => Promise.resolve({ kind: 'not_ready' } as FileRead), () => Promise.reject(new ApiUnavailable('ReadFile'))]) {
      expect(await snapshot(await serveFile(live(read), FILE, undefined, { download: true }))).toEqual(await snapshot(await serveFile(live(read), FILE)));
    }
  });
});

// The API's call is over as soon as it can be, and a PDF is written at its reader's pace (pdf-answer.ts).
describe('serveFile and how busy the site is', () => {
  const BUSY = 'Many people are reading right now. Please try again in a minute.';
  /** `size` bytes from the API, and what became of them. */
  const from = (size: number) => {
    const seen = { sent: 0, letGo: false };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          const piece = new Uint8Array(Math.min(65_536, size - seen.sent));
          seen.sent += piece.length;
          c.enqueue(piece);
          if (seen.sent === size) c.close();
        },
        cancel: () => void (seen.letGo = true),
      },
      { highWaterMark: 0 },
    );
    return { seen, read: { kind: 'pdf', filename: 'x.pdf', size, body } as FileRead };
  };
  /** Asks the site's server for the file `make` gives, with `method`, reading nothing of the body; the server's own answer. */
  async function ask(make: () => FileRead, method: string): Promise<{ answer: http.ServerResponse; end: () => Promise<void> }> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let answer: http.ServerResponse | undefined;
    const server = createSiteServer(async (req, res) => {
      const given = await serveFile(live(async () => make()), FILE);
      await writeResponse(req.method === 'HEAD' ? new Response(null, given) : given, res);
    });
    server.prependListener('request', (_req, res: http.ServerResponse) => (answer = res));
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
    socket.pause();
    socket.on('error', () => undefined);
    socket.write(`${method} /documents/${FILE}.pdf HTTP/1.1\r\nHost: localhost\r\n\r\n`);
    await vi.waitFor(() => expect(answer?.headersSent).toBe(true));
    await new Promise((r) => setTimeout(r, 200));
    const end = async () => {
      socket.destroy();
      await new Promise((r) => server.close(r));
      log.mockRestore();
    };
    return { answer: answer!, end };
  }

  it('lets the file go unread for HEAD', async () => {
    const { seen, read } = from(1_000_000);
    const { answer, end } = await ask(() => read, 'HEAD');
    expect(answer.getHeader('content-length')).toBe('1000000');
    expect(seen).toEqual({ sent: 0, letGo: true });
    await end();
  });

  it('takes the whole file from the API, and writes to a reader who takes nothing only what the connection holds', async () => {
    const { seen, read } = from(9_000_000);
    const { answer, end } = await ask(() => read, 'GET');
    expect(seen.sent).toBe(9_000_000);
    expect(answer.writableLength).toBeLessThan(200_000);
    await end();
  });

  it('says to try again in a minute when the API or the site has no room for another file', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const held: Response[] = [];
    let full: Response | undefined;
    for (let n = 0; n < 20 && !full; n++) {
      const got = await serveFile(live(async () => from(10_000_000).read), FILE);
      if (got.status === 200) held.push(got);
      else full = got;
    }
    expect(held).toHaveLength(2);
    for (const res of [full, await serveFile(live(() => Promise.reject(new ApiBusy('ReadFile'))), FILE)]) {
      expect(res?.status).toBe(503);
      expect(res?.headers.get('retry-after')).toBe('30');
      expect(res?.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(await res?.text()).toContain(BUSY);
    }
    for (const res of held) await res.body!.cancel();
    expect((await serveFile(live(async () => from(10).read), FILE)).status).toBe(200);
  });

  it('counts someone signed in by who they are, their token sent or not, and a visitor by their address', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    forgetVisitors();
    expect(askerOf('sample-subject')).toEqual({ who: 'person sample-subject', signedIn: true });
    expect(askerOf('sample-subject', '192.0.2.1')).toEqual({ who: 'person sample-subject', signedIn: true });
    expect(askerOf(undefined, '192.0.2.1')).toEqual({ who: 'address 192.0.2.1', signedIn: false, shareless: false });
    const own = async (options: Parameters<typeof serveFile>[3], count: number) => {
      const answers = await Promise.all(Array.from({ length: count }, () => serveFile(live(async () => from(9_000_000).read), FILE, undefined, options)));
      const given = answers.filter((res) => res.status === 200).length;
      for (const res of answers) await res.body!.cancel();
      return given;
    };
    // Two each: here every reader's file is a copy of its own.
    expect(await own({ person: 'sample-subject' }, 5)).toBe(2);
    expect(await own({ visitor: '192.0.2.1' }, 6)).toBe(2);
    expect(await own({ person: 'other-subject' }, 1)).toBe(1);
  });

  it('gives visitors no share by address while no request has named one, and says so once', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    log.mockClear();
    forgetVisitors();
    for (let n = 0; n < 30; n++) expect(askerOf(undefined)).toEqual({ who: 'address unnamed', signedIn: false, shareless: true });
    expect(log.mock.calls.map(([line]) => (JSON.parse(String(line)) as { level: string; msg: string }).msg)).toEqual(['no request has named its visitor: files are shared out without a share for each address']);
    // One named visitor, or one named request of somebody signed in, is enough: from then on the unnamed share one share.
    askerOf('sample-subject', '192.0.2.1');
    expect(askerOf(undefined)).toEqual({ who: 'address unnamed', signedIn: false, shareless: false });
  });

  it('takes a reader who leaves out of the line at once', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { end } = sharedFiles.fill();
    const named = { kind: 'pdf', filename: 'x.pdf', size: 5, sha256: 'ab'.repeat(32), audience: 'public', token: false } as const;
    const server = createSiteServer(async (_req, res) => {
      const given = await serveFile({ file: () => Promise.reject(new Error('nothing is read')), fileHead: () => Promise.resolve(named) }, FILE);
      await writeResponse(given, res);
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
    socket.write(`GET /documents/${FILE}.pdf HTTP/1.1\r\nHost: localhost\r\n\r\n`);
    await vi.waitFor(() => expect(sharedFiles.held().waiting).toBe(1));
    socket.destroy();
    await vi.waitFor(() => expect(sharedFiles.held().waiting).toBe(0));
    end();
    await new Promise((r) => server.close(r));
  });

  it('is unavailable, with none of the file sent, when the API breaks off partway', async () => {
    const before = sharedFiles.held();
    const breaks = (error: Error) => live(async () => ({ kind: 'pdf', filename: 'x.pdf', size: 9, body: new ReadableStream({ pull: (c) => c.error(error) }) }));
    const res = await serveFile(breaks(new ApiUnavailable('ReadFile')), FILE);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('temporarily unavailable');
    await expect(serveFile(breaks(new TypeError('bug')), FILE)).rejects.toThrow('bug');
    expect(sharedFiles.held()).toEqual(before);
  });
});
