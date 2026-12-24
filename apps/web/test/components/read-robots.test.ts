// /read/<id> of an older issue asks search engines to leave it out, by header and by meta tag; a newer
// one's page is as before. Rendered by Astro's container over a stand-in read. Made-up issues only.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { describe, expect, it, vi } from 'vitest';
import type { FileRead } from '../../src/lib/api/client';
import Read from '../../src/pages/read/[id].astro';

const file = vi.hoisted(() => ({ name: '' }));
vi.mock('../../src/data', () => ({
  liveData: () => ({ fileHead: () => Promise.resolve({ kind: 'unnamed' }), file: (): Promise<FileRead> => Promise.resolve(file.name === '' ? { kind: 'not_found' } : { kind: 'pdf', filename: file.name, size: 1, body: new Blob(['x']).stream() as ReadableStream<Uint8Array> }) }),
}));

const ID = 'f0000000-0000-4000-8000-000000000010';
const get = async (name: string) => {
  file.name = name;
  const container = await AstroContainer.create();
  const res = await container.renderToResponse(Read, { request: new Request(`http://localhost/read/${ID}`), locals: {}, params: { id: ID } });
  return { status: res.status, header: res.headers.get('x-robots-tag'), meta: (await res.text()).includes('<meta name="robots" content="noindex">') };
};

describe('/read/<id> and search engines', () => {
  it('leaves out an issue whose first month is a year ago or more, and only that', async () => {
    const year = new Date().getFullYear();
    expect(await get('pensa-mensa-march-2015.pdf')).toEqual({ status: 200, header: 'noindex', meta: true });
    expect(await get('pensa-mensa-june-2015-calendar.pdf')).toEqual({ status: 200, header: 'noindex', meta: true });
    expect(await get(`pensa-mensa-december-${year}-january-${year + 1}.pdf`)).toEqual({ status: 200, header: null, meta: false });
    expect(await get('')).toEqual({ status: 404, header: null, meta: false });
  });
});
