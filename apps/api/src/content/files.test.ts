// REDACT R3c: the file read's name and cap, without a database.
import { createHash } from 'node:crypto';
import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { ContentService, FileAudience } from '../gen/nwfl/mensa/v1/content_pb.js';
import { rejectAllTokens } from '../auth/caller.js';
import { apiInterceptors } from '../grpc/interceptors.js';
import { createStructuredLogger } from '../platform/logger.js';
import type { HeadResult, ReadResult } from '../pdf/store.js';
import { forget } from '../pdf/copy-hash.js';
import { CHUNK_BYTES, type Hosted, type HostedHead, MAX_SERVED_BYTES, fileHandlers, fileName } from './files.js';

/** R5b-2: the store stand-in holds no final. */
const noFinal = (): Promise<Hosted> => Promise.resolve({ kind: 'none' });

const ID = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';

describe('fileName', () => {
  it('is the title in ASCII letters, digits and hyphens, lower case, ending in .pdf', () => {
    expect(fileName('Report by Zoë Núñez: Q3 (draft)', ID)).toBe('report-by-zoe-nunez-q3-draft.pdf');
    expect(fileName('Picnic with [withheld]', ID)).toBe('picnic-with-withheld.pdf');
    expect(fileName('a/../b\\"c\r\nd', ID)).toBe('a-b-c-d.pdf');
  });

  it('falls back to the id when the title leaves nothing, and keeps at most 80 characters', () => {
    expect(fileName('', ID)).toBe(`${ID}.pdf`);
    expect(fileName('日本語 — ✓', ID)).toBe(`${ID}.pdf`);
    expect(fileName(null, ID)).toBe(`${ID}.pdf`);
    const long = fileName('word '.repeat(40), ID);
    expect(long.length).toBeLessThanOrEqual(84);
    expect(long).toMatch(/^word(-word)*\.pdf$/);
  });
});

describe('fileHandlers', () => {
  const client = (result: ReadResult, found: { title: string | null } | null = { title: 'T' }) => {
    const calls: string[] = [];
    const transport = createRouterTransport((router) =>
      router.service(
        ContentService,
        fileHandlers({
          db: {} as never,
          hosted: noFinal,
          find: (_db, id) => {
            calls.push(`find ${id}`);
            return Promise.resolve(found);
          },
          read: (_db, id, audience) => {
            calls.push(`read ${id} ${audience}`);
            return Promise.resolve(result);
          },
        }),
      ),
      { router: { interceptors: apiInterceptors({ logger: createStructuredLogger({ level: 'silent' }), verifier: rejectAllTokens }) } },
    );
    return { calls, files: createClient(ContentService, transport) };
  };
  const collect = async (c: ReturnType<typeof client>, fileId = ID) => {
    const parts: string[] = [];
    for await (const m of c.files.readFile({ fileId })) parts.push(m.part.case === 'chunk' ? `chunk ${m.part.value.length}` : String(m.part.case));
    return parts;
  };

  it('streams the head, then chunks of at most CHUNK_BYTES', async () => {
    const pdf = new Uint8Array(CHUNK_BYTES * 2 + 5);
    expect(await collect(client({ kind: 'pdf', pdf, original: false }))).toEqual(['head', `chunk ${CHUNK_BYTES}`, `chunk ${CHUNK_BYTES}`, 'chunk 5']);
  });

  it('refuses a file over 10 MiB as not found', async () => {
    expect(MAX_SERVED_BYTES).toBe(10 * 1024 * 1024);
    const c = client({ kind: 'pdf', pdf: new Uint8Array(MAX_SERVED_BYTES + 1), original: false });
    await expect(collect(c)).rejects.toMatchObject({ code: Code.NotFound, rawMessage: 'file not found' });
  });

  it('answers hidden, refused and not found alike, and reads nothing for a file it cannot find or an id that is not one', async () => {
    for (const result of [{ kind: 'hidden' }, { kind: 'refused', reason: 'scan' }, { kind: 'not_found' }] as const) {
      await expect(collect(client(result))).rejects.toMatchObject({ code: Code.NotFound, rawMessage: 'file not found' });
    }
    const unseen = client({ kind: 'pdf', pdf: new Uint8Array(1), original: true }, null);
    await expect(collect(unseen)).rejects.toMatchObject({ code: Code.NotFound, rawMessage: 'file not found' });
    expect(unseen.calls).toEqual([`find ${ID}`]);
    const bad = client({ kind: 'pdf', pdf: new Uint8Array(1), original: true });
    await expect(collect(bad, 'nope')).rejects.toMatchObject({ code: Code.NotFound, rawMessage: 'file not found' });
    expect(bad.calls).toEqual([]);
  });

  it('says not ready, alone', async () => {
    expect(await collect(client({ kind: 'not_ready' }))).toEqual(['notReady']);
  });
});

describe('getFileHead', () => {
  const SHA = Buffer.alloc(32, 5);
  const client = (result: HeadResult, found: { title: string | null } | null = { title: 'T' }, hostedHead: () => Promise<HostedHead> = () => Promise.resolve({ kind: 'none' })) => {
    const calls: string[] = [];
    const never = () => Promise.reject(new Error('a head reads no file'));
    const transport = createRouterTransport((router) =>
      router.service(
        ContentService,
        fileHandlers({
          db: {} as never,
          hosted: never,
          read: never,
          hostedHead,
          find: (_db, id) => (calls.push(`find ${id}`), Promise.resolve(found)),
          headOf: (_db, id, audience) => (calls.push(`head ${id} ${audience}`), Promise.resolve(result)),
        }),
      ),
      { router: { interceptors: apiInterceptors({ logger: createStructuredLogger({ level: 'silent' }), verifier: rejectAllTokens }) } },
    );
    return { calls, ask: (fileId = ID) => createClient(ContentService, transport).getFileHead({ fileId }) };
  };

  it('names the copy and reads no file', async () => {
    const c = client({ kind: 'pdf', size: 12, sha256: SHA });
    expect((await c.ask()).answer).toMatchObject({ case: 'head', value: { filename: 't.pdf', mimeType: 'application/pdf', sizeBytes: 12n, sha256: Uint8Array.from(SHA), audience: FileAudience.PUBLIC } });
    expect(c.calls).toEqual([`find ${ID}`, `head ${ID} public`]);
  });

  it('names a published final, and asks no further', async () => {
    const c = client({ kind: 'not_found' }, null, () => Promise.resolve({ kind: 'pdf', jobId: 'j', size: 9, sha256: SHA, title: 'November 2026' }));
    expect((await c.ask()).answer).toMatchObject({ case: 'head', value: { filename: 'november-2026.pdf', sizeBytes: 9n } });
    expect(c.calls).toEqual([]);
  });

  it('says not ready, and of every file it may not name what it says of none', async () => {
    expect((await client({ kind: 'not_ready' }).ask()).answer.case).toBe('notReady');
    expect((await client({ kind: 'not_found' }, null, () => Promise.resolve({ kind: 'not_ready' })).ask()).answer.case).toBe('notReady');
    const refused = { code: Code.NotFound, rawMessage: 'file not found' };
    for (const result of [{ kind: 'hidden' }, { kind: 'refused', reason: 'scan' }, { kind: 'not_found' }] as const) await expect(client(result).ask()).rejects.toMatchObject(refused);
    const head = { kind: 'pdf', size: 1, sha256: SHA } as const;
    const unseen = client(head, null);
    await expect(unseen.ask()).rejects.toMatchObject(refused);
    expect(unseen.calls).toEqual([`find ${ID}`]);
    await expect(client(head, { title: 'T' }, () => Promise.resolve({ kind: 'withheld' })).ask()).rejects.toMatchObject(refused);
    await expect(client(head).ask('nope')).rejects.toMatchObject(refused);
  });
});

describe('fileHandlers when the call is cancelled', () => {
  it('stops between chunks', async () => {
    const pdf = new Uint8Array(CHUNK_BYTES * 3);
    const handlers = fileHandlers({ db: {} as never, hosted: noFinal, find: () => Promise.resolve({ title: 'T' }), read: () => Promise.resolve({ kind: 'pdf', pdf, original: false }) });
    const controller = new AbortController();
    const ctx = { signal: controller.signal, values: { get: () => ({ audience: 'public' }) } } as never;
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const m of handlers.readFile({ fileId: ID }, ctx)) {
          seen.push(String(m.part?.case));
          if (m.part?.case === 'chunk') controller.abort();
        }
      })(),
    ).rejects.toThrow();
    expect(seen).toEqual(['head', 'chunk']);
  });
});

describe('a recorded hash that is not that of the bytes', () => {
  const pdf = Buffer.from('%PDF-1.7 sample');
  const right = createHash('sha256').update(pdf).digest();
  const wrong = Buffer.alloc(32, 7);
  const setUp = (kind: 'original' | 'final', recorded: Buffer) => {
    forget();
    const lines: Record<string, unknown>[] = [];
    const logger = createStructuredLogger({ sink: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) });
    const none = () => Promise.resolve({ kind: 'none' as const });
    const handlers = fileHandlers({
      db: {} as never,
      logger,
      find: () => Promise.resolve({ title: 'T' }),
      hosted: kind === 'final' ? () => Promise.resolve({ kind: 'pdf', pdf, title: 'T', recorded }) : none,
      hostedHead: kind === 'final' ? () => Promise.resolve({ kind: 'pdf', jobId: 'j', size: pdf.length, sha256: recorded, title: 'T' }) : none,
      read: () => Promise.resolve({ kind: 'pdf', pdf, original: true, recorded }),
      headOf: () => Promise.resolve({ kind: 'pdf', size: pdf.length, sha256: recorded }),
    });
    const files = createClient(ContentService, createRouterTransport((router) => router.service(ContentService, handlers), { router: { interceptors: apiInterceptors({ logger: createStructuredLogger({ level: 'silent' }), verifier: rejectAllTokens }) } }));
    const head = async (fileId = ID) => {
      const { answer } = await files.getFileHead({ fileId });
      return answer.case === 'head' ? Buffer.from(answer.value.sha256) : undefined;
    };
    const read = async () => {
      for await (const { part } of files.readFile({ fileId: ID })) if (part.case === 'head') return Buffer.from(part.value.sha256);
      return undefined;
    };
    return { lines, head, read };
  };

  it.each(['original', 'final'] as const)('is put right by the first reading of an %s, and said once', async (kind) => {
    const { lines, head, read } = setUp(kind, wrong);
    expect(await head()).toEqual(wrong);
    expect(await read()).toEqual(right);
    expect(await head()).toEqual(right);
    await read();
    expect(lines).toEqual([expect.objectContaining({ level: 'warn', msg: 'the hash recorded for a file is not that of its bytes', fileId: ID })]);
    // Another file with the same record keeps its own.
    expect(await head('3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b8')).toEqual(wrong);
  });

  it.each(['original', 'final'] as const)('is not looked for in an %s whose record is right', async (kind) => {
    const { lines, head, read } = setUp(kind, right);
    await read();
    expect(await head()).toEqual(right);
    expect(lines).toEqual([]);
  });
});
