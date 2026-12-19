// R27: the drawn Android steps name the address a reader should open. It is the canonical host
// (src/lib/seo.ts), in the picture and in its name for a screen reader, never the old site's.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, describe, expect, it } from 'vitest';
import AndroidStep from '../../src/components/AndroidStep.astro';
import { CANONICAL_HOST } from '../../src/lib/seo';

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

describe('the Android steps', () => {
  it('show the canonical address in every picture, and name it in the first', async () => {
    for (const step of [1, 2, 3] as const) {
      const html = await container.renderToString(AndroidStep, { props: { step } });
      expect(html, `step ${step}`).toContain(`>${CANONICAL_HOST}</text>`);
      expect(html, `step ${step}`).not.toContain('nwflorida.us');
      if (step === 1) expect(html).toContain(`aria-label="A phone showing ${CANONICAL_HOST} in Chrome`);
    }
  });
});
