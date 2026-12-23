// /officer-area/pictures/<set>/<picture>/<size>: a picture before it is published, for officers alone. All made up.
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const site = vi.hoisted(() => ({ copy: undefined as unknown, asked: [] as unknown[][], reader: { bearer: 'x' } as unknown }));
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({}) }));
vi.mock('../../src/lib/api/editor', async (actual) => ({ ...(await actual<object>()), editorReader: () => ({ reader: site.reader, lapsed: false }) }));
vi.mock('../../src/lib/api/officer-pictures', async (actual) => ({ ...(await actual<object>()), officerPicturesApi: () => ({ copy: (...args: unknown[]) => (site.asked.push(args), (args[3] as { room(n: number): boolean }).room(17), Promise.resolve(site.copy)) }) }));
import { GET, HEAD, prerender } from '../../src/pages/officer-area/pictures/[id]/[picture]/[size]';

const SET = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const PICTURE = 'a0000000-0000-4000-8000-000000000000';
const BYTES = Buffer.from('a made-up picture');
const person = (...groups: string[]) => ({ sid: 's', sub: 'u', name: 'Wren Example', groups, officer: groups.includes('nwfl-officers'), member: groups.includes('nwfl-members'), enrolee: true, iat: 0, exp: 9e9, sliding: false });
const get = (session: object | undefined, size = '512') => GET({ params: { id: SET, picture: PICTURE, size }, locals: { session }, request: new Request(`https://localhost/officer-area/pictures/${SET}/${PICTURE}/${size}`) } as unknown as Parameters<typeof GET>[0]) as Promise<Response>;

beforeEach(() => {
  Object.assign(site, { copy: { kind: 'picture', info: { type: 'image/webp', size: BYTES.length, sha256: createHash('sha256').update(BYTES).digest('hex'), membersOnly: true }, bytes: BYTES }, asked: [], reader: { bearer: 'x' } });
});

describe('a picture on the officers\' pages', () => {
  it('goes to an officer, with their own token, and is kept nowhere', async () => {
    expect([prerender, HEAD === GET]).toEqual([false, true]);
    const res = await get(person('nwfl-officers', 'nwfl-office-secretary'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(Buffer.from(await res.arrayBuffer()).equals(BYTES)).toBe(true);
    expect(site.asked).toHaveLength(1);
    expect(site.asked[0]!.slice(1, 3)).toEqual([PICTURE, '512']);
    expect(site.asked[0]![0]).toMatchObject({ bearer: 'x' });
  });
  it('is asked for by no one else: signed out goes to sign in, a member finds nothing', async () => {
    const out = await get(undefined);
    expect([out.status, out.headers.get('location')]).toEqual([303, '/sign-in?return=%2Fofficer-area%2Fpictures']);
    expect((await get(person('nwfl-members'))).status).toBe(404);
    site.reader = undefined;
    expect((await get(person('nwfl-officers'))).status).toBe(404);
    expect(site.asked).toEqual([]);
  });
  it('is not found when the API has none for this officer, or for a size that is none', async () => {
    expect((await get(person('nwfl-officers'), 'huge')).status).toBe(404);
    site.copy = { kind: 'not_found' };
    expect((await get(person('nwfl-officers'))).status).toBe(404);
  });
});
