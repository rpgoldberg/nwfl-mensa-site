// /pictures/[id]/[size], with no API: no picture, on request, the same for everyone.
import { describe, expect, it } from 'vitest';
import { GET, HEAD, prerender } from '../../src/pages/pictures/[id]/[size]';

type Ctx = Parameters<typeof GET>[0];
const ID = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const at = (locals: object, size = '1024') => GET({ params: { id: ID, size }, locals, request: new Request(`https://localhost/pictures/${ID}/${size}`) } as unknown as Ctx) as Promise<Response>;

describe('/pictures/[id]/[size], with no API', () => {
  it('is not found, on request, signed in or not', async () => {
    expect(prerender).toBe(false);
    expect(HEAD).toBe(GET);
    const session = { sid: 's', sub: 'u', name: 'n', groups: ['nwfl-members'], member: true, enrolee: true, officer: false, iat: 0, exp: 4_000_000_000, sliding: true };
    const [anonymous, signedIn] = [await at({}), await at({ session })];
    expect(anonymous.status).toBe(404);
    expect([signedIn.status, [...signedIn.headers], await signedIn.text()]).toEqual([404, [...anonymous.headers], await anonymous.text()]);
  });
});
