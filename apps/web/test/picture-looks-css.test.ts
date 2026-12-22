// DARKPDF-IMAGES (A4, D-6): the picture looks apply in the dark tone alone, with Light pages off. Light and
// high contrast, and Light pages, show every picture as before; a badge's cut-out copy is never shown there.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const site = readFileSync('src/styles/site.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const DARK = '.viewer[data-tone="dark"]:not(.viewer--light-pages)';
/** Every rule naming one of the new classes: its selectors and its declarations. */
const rules = [...site.matchAll(/([^{}]+)\{([^}]*)\}/g)]
  .map(([, sel, body]) => ({ sel: sel!.trim(), body: body!.trim() }))
  .filter((r) => /viewer-photo--(ink|cut|has-cut)/.test(r.sel));

describe('the picture looks in site.css', () => {
  it('recolour ink, show the cut-out and hide the badge it stands in for only in the dark tone with Light pages off', () => {
    const scoped = rules.filter((r) => r.sel.split(',').every((s) => s.trim().startsWith(DARK)));
    expect(scoped.map((r) => [r.sel, r.body])).toEqual([
      [`${DARK} .viewer-layer canvas.viewer-photo--ink`, 'filter: invert(0.94) hue-rotate(180deg);'],
      [`${DARK} .viewer-layer canvas.viewer-photo--cut`, 'display: block;'],
      [`${DARK} .viewer-layer canvas.viewer-photo--has-cut`, 'visibility: hidden;'],
    ]);
  });

  it('everywhere else the cut-out is not shown, and nothing else changes', () => {
    const rest = rules.filter((r) => !r.sel.startsWith(DARK));
    expect(rest.map((r) => [r.sel, r.body])).toEqual([['.viewer-layer canvas.viewer-photo--cut', 'display: none;']]);
  });

  it("ink is recoloured exactly as the page's drawing is", () => {
    const page = /\.viewer\[data-tone="dark"\]:not\(\.viewer--light-pages\) \.viewer-sheet:not\(\.viewer-sheet--picture\) \{ ([^}]*) \}/.exec(site)?.[1];
    expect(page).toBe('filter: invert(0.94) hue-rotate(180deg);');
  });
});
