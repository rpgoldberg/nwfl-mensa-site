// PR2a: the issue file's download endpoint, each answer, with the editor's API and the sign-in stood in.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotAllowed } from '../../src/lib/api/editor';

const state = vi.hoisted(() => ({
  api: undefined as undefined | { getEditionIssue: ReturnType<typeof vi.fn> },
  reader: { bearer: 'tok' } as undefined | { bearer: string },
}));

vi.mock('../../src/lib/api/editor', async (actual) => ({
  ...(await actual<typeof import('../../src/lib/api/editor')>()),
  editorApi: () => state.api,
  editorReader: () => ({ reader: state.reader, lapsed: state.reader === undefined }),
}));
vi.mock('../../src/lib/auth/flow', () => ({ runtimeDeps: () => ({ now: () => 0 }) }));

const { GET, POST } = await import('../../src/pages/officer-area/issues/[id]/download');

type Ctx = Parameters<typeof POST>[0];
const ID = 'e0e20000-0000-4000-8000-0000000000a1';
const EDITOR = { groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'] };
const ISSUE = {
  edition: { id: ID, slug: '2031-02', title: 'Issue', volume: 41, issueNumber: 1, status: 'collecting' },
  items: [],
  pending: [],
  unplaced: [],
  pinCount: 0,
  contentJson: '{\n  "audience": "public"\n}',
  contractVersion: '1',
};

function post(fields: Record<string, string> = { copy: 'public' }, opts: { id?: string; session?: unknown; type?: string; length?: string } = {}) {
  const headers = new Headers({ 'content-type': opts.type ?? 'application/x-www-form-urlencoded' });
  if (opts.length) headers.set('content-length', opts.length);
  const request = new Request(`https://site.test/officer-area/issues/${opts.id ?? ID}/download`, { method: 'POST', headers, body: new URLSearchParams(fields).toString() });
  return POST({ request, params: { id: opts.id ?? ID }, locals: { session: 'session' in opts ? opts.session : EDITOR } } as unknown as Ctx) as Promise<Response>;
}

beforeEach(() => {
  state.api = { getEditionIssue: vi.fn(async () => ISSUE) };
  state.reader = { bearer: 'tok' };
});

describe('POST /officer-area/issues/[id]/download', () => {
  it('answers the issue JSON for the copy asked, as an attachment, never stored, read once', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="issue-2031-02-public.json"');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.text()).toBe(ISSUE.contentJson);
    expect(state.api?.getEditionIssue).toHaveBeenCalledTimes(1);
    expect(state.api?.getEditionIssue).toHaveBeenCalledWith(state.reader, ID, 'public');
  });

  it('sends the signed-out to sign in (303, back to the issue), and turns away anyone not the Editor or the Admin (403)', async () => {
    const out = await post({ copy: 'public' }, { session: undefined });
    expect(out.status).toBe(303);
    expect(out.headers.get('location')).toBe(`/sign-in?return=${encodeURIComponent(`/officer-area/issues/${ID}`)}`);
    expect((await post({ copy: 'public' }, { session: undefined, id: 'nope' })).headers.get('location')).toBe(`/sign-in?return=${encodeURIComponent('/officer-area/issues')}`);
    for (const groups of [['nwfl-members', 'nwfl-officers', 'nwfl-office-treasurer'], ['nwfl-members', 'nwfl-officers', 'nwfl-webmaster'], ['nwfl-members']]) {
      const res = await post({ copy: 'public' }, { session: { groups } });
      expect(res.status, groups.join(' ')).toBe(403);
      expect(res.headers.get('content-disposition')).toBeNull();
    }
    expect(state.api?.getEditionIssue).not.toHaveBeenCalled();
  });

  it('answers 404 for an id that is not one, 400 with no copy, and refuses what is not the form, reading nothing', async () => {
    expect((await post({ copy: 'public' }, { id: 'nope' })).status).toBe(404);
    expect((await post({})).status).toBe(400);
    expect((await post({ copy: 'officers' })).status).toBe(400);
    expect((await post({ copy: 'public' }, { type: 'application/json' })).status).toBe(415);
    const big = await post({ copy: 'x'.repeat(2048) });
    expect(big.status).toBe(413);
    expect(big.headers.get('connection')).toBe('close');
    expect(state.api?.getEditionIssue).not.toHaveBeenCalled();
  });

  it('answers 503 with no API, 401 with no sign-in to send, and 403 when the API refuses the read', async () => {
    state.reader = undefined;
    expect((await post()).status).toBe(401);
    state.reader = { bearer: 'tok' };
    state.api!.getEditionIssue.mockRejectedValueOnce(new NotAllowed('GetEditionIssue', 'not permitted'));
    expect((await post({ copy: 'members' })).status).toBe(403);
    state.api = undefined;
    expect((await post()).status).toBe(503);
  });
});

describe('GET /officer-area/issues/[id]/download', () => {
  it('finds nothing to download: 405, POST allowed, never stored', async () => {
    const res = await GET({} as Ctx);
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });
});
