// NEWS-RENDER R5b-2 (fix round 1, S-6): a sign-off copy's PDF endpoint, each answer, with the API and the sign-in stood in.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotAllowed } from '../../src/lib/api/editor';

const state = vi.hoisted(() => ({
  api: undefined as undefined | { readProof: ReturnType<typeof vi.fn> },
  reader: { bearer: 'tok' } as undefined | { bearer: string },
}));

vi.mock('../../src/lib/api/editor', async (actual) => ({
  ...(await actual<typeof import('../../src/lib/api/editor')>()),
  editorApi: () => state.api,
}));
vi.mock('../../src/lib/api/membership', async (actual) => ({
  ...(await actual<typeof import('../../src/lib/api/membership')>()),
  sessionReader: () => ({ reader: state.reader, lapsed: state.reader === undefined }),
}));
vi.mock('../../src/lib/auth/flow', () => ({ runtimeDeps: () => ({ now: () => 0 }) }));

const { GET } = await import('../../src/pages/officer-area/issues/[id]/sign/[job].pdf');

type Ctx = Parameters<typeof GET>[0];
const ID = 'e0e20000-0000-4000-8000-0000000000a1';
const JOB = 'f0e20000-0000-4000-8000-0000000000b2';
const MAL = { groups: ['nwfl-members', 'nwfl-office-member-at-large'] };
const PDF = new Uint8Array([37, 80, 68, 70, 45]);

function get(opts: { id?: string; job?: string; session?: unknown; query?: string } = {}) {
  const id = opts.id ?? ID;
  const job = opts.job ?? JOB;
  const url = new URL(`https://site.test/officer-area/issues/${id}/sign/${job}.pdf${opts.query ?? ''}`);
  return GET({ params: { id, job }, url, locals: { session: 'session' in opts ? opts.session : MAL } } as unknown as Ctx) as Promise<Response>;
}

beforeEach(() => {
  state.api = {
    readProof: vi.fn(async () => ({ kind: 'pdf', filename: 'proof-2031-02-members.pdf', size: PDF.length, body: new ReadableStream({ start: (c) => (c.enqueue(PDF), c.close()) }) })),
  };
  state.reader = { bearer: 'tok' };
});

describe('GET /officer-area/issues/[id]/sign/[job].pdf', () => {
  it('answers the sign-off copy inline to a signer, private and never stored; ?download=1 as an attachment', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe('inline; filename="proof-2031-02-members.pdf"');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF);
    expect(state.api?.readProof).toHaveBeenCalledWith(state.reader, ID, JOB);
    expect((await get({ query: '?download=1' })).headers.get('content-disposition')).toBe('attachment; filename="proof-2031-02-members.pdf"');
  });

  it('sends the signed-out to sign in (303, back to the copy, or the officer area for a bad id), and turns away a non-signer (403)', async () => {
    const out = await get({ session: undefined });
    expect(out.status).toBe(303);
    expect(out.headers.get('location')).toBe(`/sign-in?return=${encodeURIComponent(`/officer-area/issues/${ID}/sign/${JOB}`)}`);
    expect((await get({ session: undefined, job: 'nope' })).headers.get('location')).toBe(`/sign-in?return=${encodeURIComponent('/officer-area')}`);
    for (const groups of [['nwfl-members'], ['nwfl-members', 'nwfl-webmaster']]) {
      const res = await get({ session: { groups } });
      expect(res.status, groups.join(' ')).toBe(403);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(state.api?.readProof).not.toHaveBeenCalled();
  });

  it("answers 404 for an id that is not one, 503 with no API, and the API's refusal as its status", async () => {
    expect((await get({ id: 'nope' })).status).toBe(404);
    expect((await get({ job: '../x' })).status).toBe(404);
    expect(state.api?.readProof).not.toHaveBeenCalled();
    state.reader = undefined;
    expect((await get()).status).toBe(401);
    state.reader = { bearer: 'tok' };
    state.api = { readProof: vi.fn(async () => Promise.reject(new NotAllowed('ReadProof', 'no'))) };
    expect((await get()).status).toBe(403);
    state.api = undefined;
    const down = await get();
    expect(down.status).toBe(503);
    expect(down.headers.get('cache-control')).toBe('private, no-store');
  });

  it('reads a route param that is missing as no id', async () => {
    const url = new URL('https://site.test/officer-area/issues/x/sign/y.pdf');
    const res = (await GET({ params: {}, url, locals: { session: MAL } } as unknown as Ctx)) as Response;
    expect(res.status).toBe(404);
  });
});
