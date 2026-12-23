// DARKPDF-IMAGES (A1, A6): the reader's picture sorting is behind the deploy's READER_PICTURES flag. Off (unset or
// anything but "sort"), the reader's markup is exactly as it was, with no data-pictures; on, the viewer carries
// data-pictures="sort", which public/scripts/viewer.js reads. Rendered by Astro's container.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import PdfReader from '../../src/components/PdfReader.astro';

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});
const before = process.env['READER_PICTURES'];
afterEach(() => {
  if (before === undefined) delete process.env['READER_PICTURES'];
  else process.env['READER_PICTURES'] = before;
});
const props = { pdf: '/documents/3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7.pdf', download: '/documents/3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7.pdf?download=1' };
const render = () => container.renderToString(PdfReader, { props });

describe('PdfReader and the READER_PICTURES flag', () => {
  it('off, the markup is the same whatever else the variable holds, and names no sorting', async () => {
    delete process.env['READER_PICTURES'];
    const off = await render();
    expect(off).not.toContain('data-pictures');
    process.env['READER_PICTURES'] = 'on';
    expect(await render()).toBe(off);
  });

  it('on, the viewer section alone gains data-pictures="sort"', async () => {
    delete process.env['READER_PICTURES'];
    const off = await render();
    process.env['READER_PICTURES'] = 'sort';
    const on = await render();
    expect(on).toContain('<section class="viewer" data-viewer');
    expect(on.replace(' data-pictures="sort"', '')).toBe(off);
    expect(on.match(/data-pictures="sort"/g)).toHaveLength(1);
  });
});
