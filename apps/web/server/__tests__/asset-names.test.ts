import { describe, expect, it } from 'vitest';
import { assetFileNames } from '../asset-names.mjs';

describe('assetFileNames', () => {
  it('ends a script taken by its address in .js', () => {
    expect(assetFileNames({ names: ['pdf.worker.min.mjs'] })).toBe('_astro/[name].[hash].js');
    expect(assetFileNames({ names: ['pdf.min.mjs'] })).toBe('_astro/[name].[hash].js');
  });

  it("names every other asset as Astro does, a page's own without its mark", () => {
    for (const names of [['Base.css'], ['lexend-latin-500-normal.woff2'], ['a.mjs.map'], [], undefined]) expect(assetFileNames(names ? { names } : {})).toBe('_astro/[name].[hash][extname]');
    const mark = ['@', '@'].join('_');
    expect(assetFileNames({ names: [`news${mark}astro.css`] })).toBe('_astro/news.[hash][extname]');
  });
});
