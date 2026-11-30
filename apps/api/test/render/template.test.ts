// NEWS-RENDER item 2: no markup path in the template. It loads one file, its data, and never evaluates,
// imports or includes anything; an image path is only ever "/img/" + an id the drawable() guard passed.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TEMPLATE } from '../../src/render/render.js';

const lines = readFileSync(TEMPLATE, 'utf8').split('\n');

describe('item 2: the template (render/issue.typ)', () => {
  it('names no function or keyword that evaluates, loads or brings in code or files', () => {
    expect(lines.filter((line) => /\b(eval|read|include|import|plugin|yaml|toml|csv|xml|cbor)\b/.test(line))).toEqual([]);
    expect(lines.filter((line) => /sys\s*\.\s*inputs/.test(line))).toEqual([]);
  });

  it('loads exactly one data file, /issue.json', () => {
    expect(lines.filter((line) => /\bjson\s*\(/.test(line))).toEqual(['#let d = json("/issue.json")']);
  });

  it('names no loading function in its call form either (N2)', () => {
    const calls = lines.filter((line) => /(?<![\w-])(eval|read|include|import|plugin|yaml|toml|csv|xml|cbor|json|image|link)\s*\(/.test(line));
    expect(calls.map((line) => line.trim().slice(0, 32))).toEqual(['#let d = json("/issue.json")', '#let safe-link(url, body) = if t', 'else if b.type == "image" { if d', '#if drawable(ed.mastheadImage) {']);
  });

  it('makes every link through one safe-link(), which links https: and mailto: only (S3)', () => {
    const links = lines.filter((line) => /(?<![\w-])link\s*\(/.test(line));
    expect(links).toEqual(['#let safe-link(url, body) = if type(url) == str and (url.starts-with("https://") or url.starts-with("mailto:")) { link(url, text(fill: rgb(col.link), underline(body))) } else { body }']);
    expect(lines.filter((line) => line.includes('safe-link(')).length).toBe(3);
  });

  it('builds every image path itself, behind the drawable() guard, from an id on the data’s list', () => {
    const images = lines.filter((line) => /\bimage\s*\(/.test(line));
    expect(images.length).toBe(2);
    for (const line of images) expect(line).toMatch(/if drawable\(([\w.]+)\) \{.*\bimage\("\/img\/" \+ \1 \+ "\.png"/);
    expect(lines).toContain('#let drawable(id) = type(id) == str and id.match(FILE-ID) != none and id in d.images');
  });
});
