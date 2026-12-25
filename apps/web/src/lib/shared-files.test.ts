// One copy of a file in memory for everybody who is served that same copy, and never for anybody else: the API is
// asked about every request, and only the copy it names for that request is looked for in memory. The API here is a
// stand-in whose answers change under way, and which waits at any point a test names. Names and words are made up.
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiBusy, ApiUnavailable, type AudienceRead, type FileRead, type HeadRead, type Reader } from './api/client';
import { serveFile } from './files';
import { ALONE_MS, openFile, openOwn, sharedFiles } from './shared-files';

const FILE = '00000000-0000-4000-8000-000000000001';
const MEMBER: Reader = { bearer: 'member-token', enrolee: true };
const OTHER: Reader = { bearer: 'other-token', enrolee: true };
const COPY = { public: 'the public copy', members: 'the members copy', officers: 'the original', corrected: 'the amended copy' };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

type Answer = { audience: AudienceRead; text: string } | 'not_found' | 'not_ready' | 'busy' | 'down';

/** The API: what each bearer (or none) is served now; every call seen; and calls held at a gate. */
function api(rights: Record<string, Answer>) {
  const calls: string[] = [];
  const gates: { at: string; open: () => void }[] = [];
  const held = new Set<string>();
  let wrongBytes = 0;
  const gate = (at: string) => (held.has(at) ? new Promise<void>((resolve) => gates.push({ at, open: resolve })) : Promise.resolve());
  const now = (as?: Reader): Exclude<Answer, 'busy' | 'down'> => {
    const answer = rights[as?.bearer ?? 'nobody'] ?? 'not_found';
    if (answer === 'busy') throw new ApiBusy('GetFileHead');
    if (answer === 'down') throw new ApiUnavailable('GetFileHead');
    return answer;
  };
  const name = (as?: Reader) => as?.bearer ?? 'nobody';
  const live = {
    fileHead: async (_id: string, as?: Reader): Promise<HeadRead> => {
      calls.push(`head ${name(as)}`);
      const answer = now(as);
      await gate(`head ${name(as)}`);
      if (typeof answer === 'string') return { kind: answer };
      return { kind: 'pdf', filename: 'sample.pdf', size: answer.text.length, sha256: sha256(answer.text), audience: answer.audience, token: as !== undefined };
    },
    file: async (_id: string, as?: Reader): Promise<FileRead> => {
      calls.push(`read ${name(as)}`);
      const answer = now(as);
      if (typeof answer === 'string') return { kind: answer };
      const text = wrongBytes-- > 0 ? answer.text.toUpperCase() : answer.text;
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(c) {
            await gate(`bytes ${name(as)}`);
            c.enqueue(Buffer.from(text));
            c.close();
          },
          cancel: () => void calls.push(`let go ${name(as)}`),
        },
        { highWaterMark: 0 },
      );
      return { kind: 'pdf', filename: 'sample.pdf', size: text.length, sha256: sha256(answer.text), audience: answer.audience, body };
    },
  };
  return {
    live,
    calls,
    rights,
    reads: () => calls.filter((call) => call.startsWith('read')),
    hold: (at: string) => void held.add(at),
    release: async (at: string) => {
      held.delete(at);
      for (const g of gates.splice(0)) {
        if (g.at === at) g.open();
        else gates.push(g);
      }
      await settle();
    },
    corrupt: (times: number) => void (wrongBytes = times),
  };
}

const ALL = { nobody: { audience: 'public', text: COPY.public }, 'member-token': { audience: 'members', text: COPY.members }, 'other-token': { audience: 'members', text: COPY.members } } as const;
const open = (of: ReturnType<typeof api>, as?: Reader) => serveFile(of.live, FILE, as, as === undefined ? { visitor: '192.0.2.1' } : { person: as.bearer });
const text = async (answer: Response | Promise<Response>) => (await answer).text();

beforeEach(() => void vi.spyOn(console, 'log').mockImplementation(() => undefined));
beforeEach(() => sharedFiles.forget());
afterEach(() => {
  sharedFiles.forget();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a copy in memory and who may have it', () => {
  it('is read from the API once for everybody served that copy, and the right is asked for each', async () => {
    const of = api({ ...ALL });
    expect(await Promise.all(Array.from({ length: 30 }, () => text(open(of, MEMBER))))).toEqual(Array(30).fill(COPY.members));
    expect(await text(open(of, OTHER))).toBe(COPY.members);
    expect(of.reads()).toEqual(['read member-token']);
    expect(of.calls.filter((call) => call === 'head other-token').length).toBeGreaterThan(0);
  });

  it("never gives a visitor the members copy: a member's reading, at rest, or still on its way", async () => {
    const of = api({ ...ALL });
    expect(await text(open(of, MEMBER))).toBe(COPY.members);
    expect(await text(open(of))).toBe(COPY.public);
    expect(await text(open(of, MEMBER))).toBe(COPY.members);
    sharedFiles.forget();
    of.hold('bytes member-token');
    const member = open(of, MEMBER);
    await settle();
    expect(await text(open(of))).toBe(COPY.public);
    await of.release('bytes member-token');
    expect(await text(member)).toBe(COPY.members);
  });

  it('never gives a visitor a members file they may not have, however many members read it', async () => {
    const of = api({ ...ALL, nobody: 'not_found' });
    expect(await text(open(of, MEMBER))).toBe(COPY.members);
    expect((await open(of)).status).toBe(404);
  });

  it('gives a visitor nothing, and says so in the log, if the API ever named a copy for members to a call without a token', async () => {
    const of = api({ ...ALL, nobody: ALL['member-token'] });
    expect(await text(open(of, MEMBER))).toBe(COPY.members);
    const answer = await open(of);
    expect(answer.status).toBe(503);
    expect(await answer.text()).not.toContain(COPY.members);
    expect(vi.mocked(console.log).mock.calls.join()).toContain('a copy not for the public was named without a token');
  });

  it('keeps the copies of two audiences apart even when their bytes are the same', async () => {
    const same = COPY.public;
    const of = api({ nobody: { audience: 'public', text: same }, 'member-token': { audience: 'members', text: same } });
    await text(open(of, MEMBER));
    await text(open(of));
    expect(of.reads()).toEqual(['read member-token', 'read nobody']);
  });
});

describe('a change while people read', () => {
  /** What `as` gets when the API's answer changes at one point of their request. */
  const CHANGES: [string, Answer, number, string | undefined][] = [
    ['withdrawn', 'not_found', 404, undefined],
    ['being made again', 'not_ready', 503, undefined],
    ['corrected', { audience: 'members', text: COPY.corrected }, 200, COPY.corrected],
    ['a role taken away', { audience: 'public', text: COPY.public }, 200, COPY.public],
  ];

  it.each(CHANGES)('%s after the last reader left: the next one gets what the API says now', async (_what, now, status, words) => {
    const of = api({ ...ALL });
    await text(open(of, MEMBER));
    of.rights['member-token'] = now;
    const answer = await open(of, MEMBER);
    expect(answer.status).toBe(status);
    if (words !== undefined) expect(await answer.text()).toBe(words);
  });

  it.each(CHANGES)('%s between the head and the read of the first reader', async (_what, now, status, words) => {
    const of = api({ ...ALL });
    of.hold('head member-token');
    const reader = open(of, MEMBER);
    await settle();
    of.rights['member-token'] = now;
    await of.release('head member-token');
    const answer = await reader;
    expect(answer.status).toBe(status);
    if (words !== undefined) expect(await answer.text()).toBe(words);
  });

  it.each(CHANGES)("%s while a second reader waits for the first one's copy: the second gets what the API says now", async (_what, now, status, words) => {
    const of = api({ ...ALL });
    of.hold('bytes member-token');
    const first = open(of, MEMBER);
    await settle();
    const second = open(of, OTHER);
    await settle();
    of.rights['other-token'] = now;
    await of.release('bytes member-token');
    expect(await text(first)).toBe(COPY.members);
    const answer = await second;
    expect(answer.status).toBe(status);
    if (words !== undefined) expect(await answer.text()).toBe(words);
  });

  it.each(CHANGES)('%s while a reader waits for a place', async (_what, now, status, words) => {
    const of = api({ ...ALL });
    const full = sharedFiles.fill();
    const reader = open(of, MEMBER);
    await settle();
    expect(of.reads()).toEqual([]);
    of.rights['member-token'] = now;
    full.end();
    const answer = await reader;
    expect(answer.status).toBe(status);
    if (words !== undefined) expect(await answer.text()).toBe(words);
  });
});

describe('a copy on its way', () => {
  it('goes on for the others when the reader who began it leaves', async () => {
    const of = api({ ...ALL });
    of.hold('bytes member-token');
    const leaving = new AbortController();
    const first = serveFile(of.live, FILE, MEMBER, { person: 'first', gone: leaving.signal });
    await settle();
    const second = open(of, OTHER);
    await settle();
    leaving.abort();
    await settle();
    expect(of.calls).not.toContain('let go member-token');
    await of.release('bytes member-token');
    expect(await text(second)).toBe(COPY.members);
    expect((await first).status).toBe(503);
    expect(of.reads()).toEqual(['read member-token']);
  });

  it('is let go when nobody waits for it any more, and nothing is held', async () => {
    const of = api({ ...ALL });
    of.hold('bytes member-token');
    const leaving = new AbortController();
    const first = serveFile(of.live, FILE, MEMBER, { person: 'first', gone: leaving.signal });
    await settle();
    leaving.abort();
    await settle();
    expect(of.calls).toContain('let go member-token');
    expect(sharedFiles.held()).toEqual({ bytes: 0, copies: 0, readers: 0, waiting: 0 });
    await first;
  });

  it('is never given out when its bytes are not the ones the API named: read again once, then unavailable', async () => {
    const once = api({ ...ALL });
    once.corrupt(1);
    expect(await text(open(once, MEMBER))).toBe(COPY.members);
    expect(once.reads()).toHaveLength(2);
    sharedFiles.forget();
    const always = api({ ...ALL });
    always.corrupt(9);
    const answer = await open(always, MEMBER);
    expect(answer.status).toBe(503);
    expect(await answer.text()).toContain('temporarily unavailable');
    expect(always.reads()).toHaveLength(2);
  });

  it('is read once more for everybody who waited for it when its bytes were wrong', async () => {
    const of = api({ ...ALL });
    of.corrupt(1);
    of.hold('bytes member-token');
    const all = Array.from({ length: 5 }, () => open(of, MEMBER));
    await settle();
    await of.release('bytes member-token');
    expect(await Promise.all(all.map(text))).toEqual(Array(5).fill(COPY.members));
    expect(of.reads()).toHaveLength(2);
  });

  it.each([
    ['another copy', { audience: 'members', text: COPY.corrected }, COPY.corrected],
    ['the same bytes, for another audience', { audience: 'public', text: COPY.members }, COPY.members],
  ] as [string, Answer, string][])('is let go unread when the API sends %s than it named', async (_what, now, words) => {
    const of = api({ ...ALL });
    of.hold('head member-token');
    const reader = open(of, MEMBER);
    await settle();
    of.rights['member-token'] = now;
    await of.release('head member-token');
    expect(await text(reader)).toBe(words);
    expect(of.calls).toEqual(['head member-token', 'read member-token', 'let go member-token', 'head member-token', 'read member-token']);
  });

  it('is not given to a reader who is served the same bytes for another audience by the time it is there', async () => {
    const of = api({ ...ALL });
    of.hold('bytes member-token');
    const first = open(of, MEMBER);
    await settle();
    const second = open(of, OTHER);
    await settle();
    of.rights['other-token'] = { audience: 'public', text: COPY.members };
    await of.release('bytes member-token');
    expect(await text(first)).toBe(COPY.members);
    expect(await text(second)).toBe(COPY.members);
    expect(of.reads()).toEqual(['read member-token', 'read other-token']);
  });
});

describe('large files on their way from the API', () => {
  const LARGE = 2 * 1024 * 1024;
  /** A file of its own; its bytes come when `come` is called. */
  const source = (name: string, log: string[], size = LARGE) => {
    const bytes = Buffer.alloc(size, name);
    const named = { filename: `${name}.pdf`, size, sha256: createHash('sha256').update(bytes).digest('hex'), audience: 'public' as const };
    let come = () => {};
    const there = new Promise<void>((resolve) => (come = resolve));
    const body = () =>
      new ReadableStream<Uint8Array>({
        async pull(c) {
          await there;
          c.enqueue(bytes);
          c.close();
        },
      }, { highWaterMark: 0 });
    return {
      id: name,
      come,
      head: () => Promise.resolve({ kind: 'pdf' as const, ...named, token: false }),
      read: () => (log.push(name), Promise.resolve({ kind: 'pdf' as const, ...named, body: body() })),
    };
  };
  const person = (n: string) => ({ who: `person ${n}`, signedIn: true });
  afterEach(() => void vi.useRealTimers());

  it('come one at a time, in the order they were asked for, and small ones do not wait for them', async () => {
    const log: string[] = [];
    const files = ['a', 'b', 'c'].map((name) => source(name, log));
    const all = files.map((file, n) => openFile(file, person(String(n))));
    await settle();
    // One that is on its way already, as a proof is, does not wait either.
    const own = await openOwn({ kind: 'pdf', filename: 'own.pdf', size: LARGE, body: new Blob([Buffer.alloc(LARGE)]).stream() }, person('own'));
    const small = source('small', log, 1000);
    small.come();
    const one = await openFile(small, person('small'));
    expect(one.kind).toBe('pdf');
    await settle();
    expect(log).toEqual(['a', 'small']);
    files[0]?.come();
    await all[0];
    await settle();
    expect(log).toEqual(['a', 'small', 'b']);
    for (const file of files) file.come();
    for (const opened of [own, one, ...(await Promise.all(all))]) if (opened.kind === 'pdf') opened.leave();
    expect(log).toEqual(['a', 'small', 'b', 'c']);
  });

  it('come in a row for each kind: a member does not wait behind the files of visitors, nor a visitor behind theirs', async () => {
    const log: string[] = [];
    const visitor = (n: number) => ({ who: `address ${n}`, signedIn: false });
    const files = ['v1', 'v2', 'm1', 'm2'].map((name) => source(name, log));
    const all = files.map((file, n) => openFile(file, n < 2 ? visitor(n) : person(String(n))));
    await settle();
    expect(log).toEqual(['v1', 'm1']);
    files[2]?.come();
    await all[2];
    await settle();
    expect(log).toEqual(['v1', 'm1', 'm2']);
    for (const file of files) file.come();
    for (const opened of await Promise.all(all)) if (opened.kind === 'pdf') opened.leave();
    expect(log).toEqual(['v1', 'm1', 'm2', 'v2']);
  });

  it('do not wait longer than a few seconds for one that does not come', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const log: string[] = [];
    const [stuck, next] = [source('stuck', log), source('next', log)];
    const first = openFile(stuck, person('1'));
    next.come();
    const second = openFile(next, person('2'));
    await settle();
    await vi.advanceTimersByTimeAsync(ALONE_MS - 1);
    await settle();
    expect(log).toEqual(['stuck']);
    await vi.advanceTimersByTimeAsync(1);
    const opened = await second;
    expect(opened.kind).toBe('pdf');
    stuck.come();
    for (const one of [opened, await first]) if (one.kind === 'pdf') one.leave();
    // Ten that do not come leave time for an eleventh within a reader's wait.
    expect(10 * ALONE_MS).toBeLessThan(45_000);
  });

  it('are not asked for when their reader left before their turn', async () => {
    const log: string[] = [];
    const [first, left, last] = [source('first', log), source('left', log), source('last', log)];
    const gone = new AbortController();
    const one = openFile(first, person('1'));
    const two = openFile(left, person('2'), gone.signal);
    const three = openFile(last, person('3'));
    await settle();
    gone.abort();
    expect(await two).toEqual({ kind: 'left' });
    first.come();
    last.come();
    for (const opened of await Promise.all([one, three])) if (opened.kind === 'pdf') opened.leave();
    expect(log).toEqual(['first', 'last']);
  });
});

describe('a file and its name', () => {
  it.each([
    ['longer', 'the text of another file, and more of it'],
    ['as long', 'the members kopy'],
  ])('is found under its own name only, beside one in memory that is %s and has the hash the API named', async (_what, other) => {
    const text = 'the members copy';
    const OTHER_FILE = '00000000-0000-4000-8000-000000000002';
    const pdf = (words: string, named: string) => ({ kind: 'pdf' as const, filename: 'sample.pdf', size: words.length, sha256: named, audience: 'members' as const });
    let known = sha256(other);
    const live = {
      fileHead: (id: string): Promise<HeadRead> => Promise.resolve({ ...(id === FILE ? pdf(text, known) : pdf(other, sha256(other))), token: true }),
      file: (id: string): Promise<FileRead> => {
        if (id !== FILE) return Promise.resolve({ ...pdf(other, sha256(other)), body: new Blob([other]).stream() });
        // As the API does: it finds the right hash as it reads.
        known = sha256(text);
        return Promise.resolve({ ...pdf(text, known), body: new Blob([text]).stream() });
      },
    };
    const first = await serveFile(live, OTHER_FILE, MEMBER, { person: 'p1' });
    const second = await serveFile(live, FILE, MEMBER, { person: 'p2' });
    expect([second.status, second.headers.get('content-length'), await second.text()]).toEqual([200, String(text.length), text]);
    expect(await first.text()).toBe(other);
  });

  it('is not a copy in memory of another size', async () => {
    const text = 'the members copy';
    let size = text.length;
    const live = {
      fileHead: (): Promise<HeadRead> => Promise.resolve({ kind: 'pdf', filename: 'sample.pdf', size, sha256: sha256(text), audience: 'members', token: true }),
      file: (): Promise<FileRead> => Promise.resolve({ kind: 'pdf', filename: 'sample.pdf', size: text.length, sha256: sha256(text), audience: 'members', body: new Blob([text]).stream() }),
    };
    expect(await (await serveFile(live, FILE, MEMBER, { person: 'p1' })).text()).toBe(text);
    size = 5;
    expect((await serveFile(live, FILE, MEMBER, { person: 'p2' })).status).toBe(503);
  });
});

describe('an API that stays busy', () => {
  it('ends the wait of the reader whose time is up, and of nobody who joined them later', async () => {
    const bytes = Buffer.from('a sample');
    const from = Date.now();
    const named = { kind: 'pdf' as const, filename: 'sample.pdf', size: bytes.length, sha256: sha256('a sample'), audience: 'public' as const };
    const source = {
      id: FILE,
      head: () => Promise.resolve({ ...named, token: false }),
      read: () => (Date.now() - from < 1_500 ? Promise.reject(new ApiBusy('ReadFile')) : Promise.resolve({ ...named, body: new Blob([bytes]).stream() })),
    };
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const first = openFile(source, { who: 'person 1', signedIn: true }, undefined, 400);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const later = [2, 3, 4].map((n) => openFile(source, { who: `person ${n}`, signedIn: true }, undefined, 10_000));
    expect((await first).kind).toBe('busy');
    const opened = await Promise.all(later);
    expect(opened.map((one) => one.kind)).toEqual(['pdf', 'pdf', 'pdf']);
    for (const one of opened) if (one.kind === 'pdf') one.leave();
  }, 15_000);
});

describe('a hash the API puts right as it reads', () => {
  it('leads every reader to the file, and the API is asked once more', async () => {
    const text = 'the members copy';
    const size = text.length;
    let known = sha256('another copy');
    const calls: string[] = [];
    const live = {
      fileHead: (): Promise<HeadRead> => (calls.push('head'), Promise.resolve({ kind: 'pdf', filename: 'sample.pdf', size, sha256: known, audience: 'members', token: true })),
      file: (): Promise<FileRead> => {
        calls.push('read');
        known = sha256(text);
        return Promise.resolve({ kind: 'pdf', filename: 'sample.pdf', size, sha256: known, audience: 'members', body: new Blob([text]).stream() });
      },
    };
    const all = await Promise.all(Array.from({ length: 5 }, (_, n) => serveFile(live, FILE, MEMBER, { person: `p${n}` })));
    expect(all.map((res) => res.status)).toEqual(Array(5).fill(200));
    expect(await Promise.all(all.map((res) => res.text()))).toEqual(Array(5).fill(text));
    expect(calls.filter((call) => call === 'read')).toHaveLength(2);
  });
});
