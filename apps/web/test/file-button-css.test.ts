// The browser's own button in a file field is small and grey; the site's is as large and plain as its other buttons.
// e2e/officer-pictures.spec.ts looks at it in the browsers; this keeps the rule from being dropped.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const site = readFileSync('src/styles/site.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

it('every file field has a button of the site: a full target, the text of the page, the colors of the theme', () => {
  const rule = /(?:^|\})\s*input\[type="file"\]::file-selector-button\s*\{([^}]*)\}/.exec(site)?.[1] ?? '';
  for (const one of ['min-height: var(--target)', 'font: inherit', 'color: var(--accent)', 'background: var(--surface)', 'border: var(--border) solid var(--accent)']) expect(rule).toContain(one);
});
