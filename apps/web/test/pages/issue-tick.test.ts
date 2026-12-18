// COMPOSE C1-2: the tick's endpoint, each answer, with the editor's API and the sign-in stood in. Every value is made up.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VersionChanged } from '../../src/lib/api/editor';

const state = vi.hoisted(() => ({
  api: undefined as undefined | { tickReportCompared: ReturnType<typeof vi.fn> },
  reader: { bearer: 'tok' } as undefined | { bearer: string },
}));

vi.mock('../../src/lib/api/editor', async (actual) => ({
  ...(await actual<typeof import('../../src/lib/api/editor')>()),
  editorApi: () => state.api,
  editorReader: () => ({ reader: state.reader, lapsed: state.reader === undefined }),
}));
vi.mock('../../src/lib/auth/flow', () => ({ runtimeDeps: () => ({ now: () => 0 }) }));

const { GET, POST } = await import('../../src/pages/officer-area/issues/[id]/tick');

type Ctx = Parameters<typeof POST>[0];
const ID = 'e0e20000-0000-4000-8000-0000000000c1';
const EDITOR = { groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'] };
const M = 'c1'.repeat(32);
const R = 'd2'.repeat(32);
const GOOD = { confirm: 'yes', minutes: M, report: R };

function post(fields: Record<string, string> = GOOD, opts: { id?: string; session?: unknown; length?: string } = {}) {
  const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
  if (opts.length) headers.set('content-length', opts.length);
  const request = new Request(`https://site.test/officer-area/issues/${opts.id ?? ID}/tick`, { method: 'POST', headers, body: new URLSearchParams(fields).toString() });
  return POST({ request, params: { id: opts.id ?? ID }, locals: { session: 'session' in opts ? opts.session : EDITOR } } as unknown as Ctx) as Promise<Response>;
}

beforeEach(() => {
  state.api = { tickReportCompared: vi.fn(async () => undefined) };
  state.reader = { bearer: 'tok' };
});

describe('POST /officer-area/issues/[id]/tick', () => {
  it('ticks exactly what the page compared, then goes back to the issue (303), never stored by a browser', async () => {
    const res = await post();
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/officer-area/issues/${ID}?tick=done#still-needed`);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(state.api?.tickReportCompared).toHaveBeenCalledWith(state.reader, ID, { minutesSha256: M, reportSha256: R });
  });

  it('says a changed issue on the issue page', async () => {
    state.api = { tickReportCompared: vi.fn(async () => Promise.reject(new VersionChanged('TickReportCompared'))) };
    expect((await post()).headers.get('location')).toBe(`/officer-area/issues/${ID}?tick=changed#still-needed`);
  });

  it('sends the signed-out and a lapsed sign-in to sign in, turns away anyone not the Editor or the Admin, and refuses a bad id or form', async () => {
    const out = await post(GOOD, { session: undefined });
    expect([out.status, out.headers.get('location')]).toEqual([303, `/sign-in?return=${encodeURIComponent(`/officer-area/issues/${ID}`)}`]);
    expect((await post(GOOD, { session: undefined, id: 'nope' })).headers.get('location')).toBe(`/sign-in?return=${encodeURIComponent('/officer-area/issues')}`);
    state.reader = undefined;
    const lapsed = await post();
    expect([lapsed.status, lapsed.headers.get('location')]).toEqual([303, `/sign-in?return=${encodeURIComponent(`/officer-area/issues/${ID}`)}&again=1`]);
    state.reader = { bearer: 'tok' };
    const member = await post(GOOD, { session: { groups: ['nwfl-members'] } });
    expect([member.status, await member.text()]).toEqual([403, 'Only the Newsletter Editor or the Admin can tick this.']);
    expect((await post(GOOD, { id: 'nope' })).status).toBe(404);
    expect((await post({ minutes: M, report: R })).status).toBe(400);
    expect((await post(GOOD, { length: '999999' })).status).toBe(413);
    state.api = undefined;
    expect((await post()).status).toBe(503);
  });

  it('answers a GET with 405', async () => {
    const res = await GET({} as Ctx);
    expect([res.status, res.headers.get('allow')]).toEqual([405, 'POST']);
  });
});
