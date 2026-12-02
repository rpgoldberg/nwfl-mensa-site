// NEWS-RENDER R0: the wire between the worker and the render sidecar.
import { describe, expect, it } from 'vitest';
import { FrameError, encodeFrame } from '../pdf/engine-protocol.js';
import { MAX_RENDER_BODY_BYTES, MAX_RENDER_HEADER_BYTES, REFUSAL_CODES, RENDER_REPLY_MAGIC, RENDER_REQUEST_MAGIC, decodeRenderReply, decodeRenderRequest, encodeRenderReply, encodeRenderRequest } from './protocol.js';

const frameOf = (bytes: Buffer) => {
  const headerLength = bytes.readUInt32BE(4);
  return { header: JSON.parse(bytes.subarray(12, 12 + headerLength).toString('utf8')) as unknown, body: bytes.subarray(12 + headerLength) };
};
const ID_A = '0b9c6f1e-2a44-4c1d-9e0f-5a1b2c3d4e5f';
const ID_B = '7d3e2f10-8b6a-4f5c-a1e2-0c9d8b7a6f54';

describe('render request', () => {
  it('carries the input, the creation time and the images, each image back as sent', () => {
    const bytes = encodeRenderRequest({ issue: { schema: 'issue-render/1' }, creationSeconds: 42, images: [{ id: ID_A, bytes: Buffer.from('aa') }, { id: ID_B, bytes: Buffer.from('bbb') }] });
    expect(bytes.subarray(0, 4)).toEqual(RENDER_REQUEST_MAGIC);
    const back = decodeRenderRequest(frameOf(bytes));
    expect(back.issue).toEqual({ schema: 'issue-render/1' });
    expect(back.creationSeconds).toBe(42);
    expect(back.images.map((i) => [i.id, Buffer.from(i.bytes).toString()])).toEqual([[ID_A, 'aa'], [ID_B, 'bbb']]);
  });

  it.each([
    ['another version', { v: 2, issue: {}, creationSeconds: 0, images: [] }, Buffer.alloc(0)],
    ['an extra field', { v: 1, issue: {}, creationSeconds: 0, images: [], env: 'x' }, Buffer.alloc(0)],
    ['a missing field', { v: 1, issue: {}, images: [] }, Buffer.alloc(0)],
    ['a negative creation time', { v: 1, issue: {}, creationSeconds: -1, images: [] }, Buffer.alloc(0)],
    ['an image entry with an extra field', { v: 1, issue: {}, creationSeconds: 0, images: [{ id: ID_A, bytes: 1, path: '/etc' }] }, Buffer.alloc(1)],
    ['an image id that is not a string', { v: 1, issue: {}, creationSeconds: 0, images: [{ id: 3, bytes: 1 }] }, Buffer.alloc(1)],
    ['image sizes that do not add up to the body', { v: 1, issue: {}, creationSeconds: 0, images: [{ id: ID_A, bytes: 2 }] }, Buffer.alloc(1)],
    ['images that are not a list', { v: 1, issue: {}, creationSeconds: 0, images: {} }, Buffer.alloc(0)],
    ['a header that is not an object', [], Buffer.alloc(0)],
  ])('refuses %s', (_name, header, body) => {
    expect(() => decodeRenderRequest({ header, body })).toThrow(FrameError);
  });

  it('caps the input at 4 MiB of JSON (S1: a 16 MiB one could exhaust the sidecar\u2019s heap before Typst started), and refuses to encode more', () => {
    expect(MAX_RENDER_HEADER_BYTES).toBe(4 * 1024 * 1024);
    const filler = (n: number) => ({ issue: 'x'.repeat(n), creationSeconds: 0, images: [] });
    const overhead = JSON.stringify({ v: 1, ...filler(0) }).length;
    expect(() => encodeRenderRequest(filler(MAX_RENDER_HEADER_BYTES - overhead))).not.toThrow();
    expect(() => encodeRenderRequest(filler(MAX_RENDER_HEADER_BYTES - overhead + 1))).toThrow(new FrameError('the input is over the header cap'));
  });

  it('refuses to encode more image bytes than the body cap', () => {
    expect(() => encodeRenderRequest({ issue: {}, creationSeconds: 0, images: [{ id: ID_A, bytes: Buffer.alloc(MAX_RENDER_BODY_BYTES + 1) }] })).toThrow(FrameError);
  });
});

describe('render reply', () => {
  it('has a busy refusal, for a request the sidecar would not hold', () => {
    expect(REFUSAL_CODES).toContain('busy');
    expect(decodeRenderReply({ header: { v: 1, kind: 'refused', code: 'busy', warnings: [] }, body: Buffer.alloc(0) })).toEqual({ kind: 'refused', code: 'busy', warnings: [] });
  });

  it('carries a PDF with its warnings', () => {
    const bytes = encodeRenderReply({ kind: 'pdf', pdf: Buffer.from('%PDF-x'), warnings: [{ code: 'glyph-missing', count: 1, detail: 'U+1F989' }] });
    expect(bytes.subarray(0, 4)).toEqual(RENDER_REPLY_MAGIC);
    expect(decodeRenderReply(frameOf(bytes))).toEqual({ kind: 'pdf', pdf: Buffer.from('%PDF-x'), warnings: [{ code: 'glyph-missing', count: 1, detail: 'U+1F989' }] });
  });

  it('carries a refusal with its code, warnings and detail, and no body', () => {
    const bytes = encodeRenderReply({ kind: 'refused', code: 'timeout', warnings: [{ code: 'long-word', count: 2 }], detail: 'issue.typ:3:1 error' });
    expect(frameOf(bytes).body.length).toBe(0);
    expect(decodeRenderReply(frameOf(bytes))).toEqual({ kind: 'refused', code: 'timeout', warnings: [{ code: 'long-word', count: 2 }], detail: 'issue.typ:3:1 error' });
    expect(decodeRenderReply(frameOf(encodeRenderReply({ kind: 'refused', code: 'input', warnings: [] })))).toEqual({ kind: 'refused', code: 'input', warnings: [] });
  });

  it.each([
    ['another version', { v: 2, kind: 'pdf', warnings: [] }, Buffer.from('%PDF')],
    ['a pdf with no body', { v: 1, kind: 'pdf', warnings: [] }, Buffer.alloc(0)],
    ['a refusal with a body', { v: 1, kind: 'refused', code: 'input', warnings: [] }, Buffer.from('x')],
    ['an unknown code', { v: 1, kind: 'refused', code: 'nope', warnings: [] }, Buffer.alloc(0)],
    ['an unknown kind', { v: 1, kind: 'maybe', warnings: [] }, Buffer.alloc(0)],
    ['an unknown warning', { v: 1, kind: 'pdf', warnings: [{ code: 'x', count: 1 }] }, Buffer.from('%PDF')],
    ['a warning with a fractional count', { v: 1, kind: 'pdf', warnings: [{ code: 'long-word', count: 0.5 }] }, Buffer.from('%PDF')],
    ['a warning with an extra field', { v: 1, kind: 'pdf', warnings: [{ code: 'long-word', count: 1, text: 'x' }] }, Buffer.from('%PDF')],
    ['a detail over its cap', { v: 1, kind: 'refused', code: 'typst', warnings: [], detail: 'x'.repeat(2001) }, Buffer.alloc(0)],
    ['warnings that are not a list', { v: 1, kind: 'pdf', warnings: 'none' }, Buffer.from('%PDF')],
  ])('refuses %s', (_name, header, body) => {
    expect(() => decodeRenderReply({ header, body })).toThrow(FrameError);
  });

  it('round-trips through encodeFrame like every other frame', () => {
    const raw = encodeFrame(RENDER_REPLY_MAGIC, { v: 1, kind: 'refused', code: 'limit', warnings: [] });
    expect(decodeRenderReply(frameOf(raw))).toEqual({ kind: 'refused', code: 'limit', warnings: [] });
  });
});
