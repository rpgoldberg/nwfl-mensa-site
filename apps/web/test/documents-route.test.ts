// /documents/<id>.pdf tells the memory for files whom a request counts for: the person signed in, or the visitor's
// address, which only the site's own tunnel can name.
import type { APIRoute } from 'astro';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Serve } from '../src/lib/files';

const seen: Serve[] = [];
vi.mock('../src/lib/files', () => ({ serveFile: (_live: unknown, _id: unknown, _as: unknown, options: Serve) => (seen.push(options), Promise.resolve(new Response('ok'))) }));
const { GET } = await import('../src/pages/documents/[id].pdf');

const TUNNEL = 'cloudflared.nwfl-edge.serviceaccount.identity.linkerd.cluster.local';
const ask = async (headers: Record<string, string>, sub?: string, query = '') => {
  const url = `https://localhost/documents/3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7.pdf${query}`;
  const session = sub === undefined ? undefined : { sid: 's', sub, name: 'Pat Example', groups: [] };
  await GET({ params: { id: 'x' }, locals: { session }, url: new URL(url), request: new Request(url, { headers }) } as unknown as Parameters<APIRoute>[0]);
  return seen.at(-1);
};
beforeEach(() => void seen.splice(0));

describe('whom a request for a file counts for', () => {
  it("is the visitor's address when the tunnel names it, an IPv6 one by its network", async () => {
    expect(await ask({ 'l5d-client-id': TUNNEL, 'cf-connecting-ip': '192.0.2.7' })).toEqual({ download: false, person: undefined, visitor: '192.0.2.7' });
    expect(await ask({ 'l5d-client-id': TUNNEL, 'cf-connecting-ip': '2001:db8:1:2:3:4:5:6' })).toMatchObject({ visitor: '2001:db8:1:2' });
  });

  it.each([
    ['no name for the caller', { 'cf-connecting-ip': '192.0.2.7' }],
    ['another caller', { 'l5d-client-id': 'other.nwfl-edge.serviceaccount.identity.linkerd.cluster.local', 'cf-connecting-ip': '192.0.2.7' }],
    ['no address', { 'l5d-client-id': TUNNEL }],
    ['two addresses', { 'l5d-client-id': TUNNEL, 'cf-connecting-ip': '192.0.2.7, 192.0.2.8' }],
    ['another header', { 'l5d-client-id': TUNNEL, 'x-forwarded-for': '192.0.2.7' }],
  ])('is nobody named, with %s', async (_what, headers) => {
    expect(await ask(headers as Record<string, string>)).toMatchObject({ person: undefined, visitor: 'unnamed' });
  });

  it('is the person of the session, whose request may still show that addresses are named', async () => {
    expect(await ask({ 'l5d-client-id': TUNNEL, 'cf-connecting-ip': '192.0.2.7' }, 'sample-subject', '?download=1')).toEqual({ download: true, person: 'sample-subject', visitor: '192.0.2.7' });
  });
});
