// NEWS-RENDER R5a: a rendered PDF's page count, for the render's audit row (item 21), read from the file's
// cross-reference table and never from text the file holds.
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pdfPageCount } from './pdf-pages.js';

/** A classic PDF: each object at the offset its xref entry gives, a trailer naming the catalog. */
function pdf(objects: string[], options: { root?: number; tail?: string } = {}): Buffer {
  let body = '%PDF-1.7\n';
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<</Size ${objects.length + 1}/Root ${options.root ?? 1} 0 R>>\nstartxref\n${xref}\n%%EOF${options.tail ?? '\n'}`;
  return Buffer.from(body, 'latin1');
}

describe('pdfPageCount', () => {
  it('reads the page tree root that the catalog names, as Typst writes them', () => {
    expect(pdfPageCount(pdf(['<</Type/Catalog/Pages 2 0 R/Lang(en-US)>>', '<</Type/Pages/Count 9/Kids[3 0 R]>>', '<</Type/Page/Parent 2 0 R>>']))).toBe(9);
    expect(pdfPageCount(pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [3 0 R] >>', '<</Type/Page>>'], { tail: '' }))).toBe(1);
  });

  it('is not fooled by text that looks like a page tree elsewhere in the file', () => {
    const decoy = '<</Type/Metadata/Length 60>>\nstream\n<x>/Type/Pages/Count 77 /Type/Catalog/Pages 3 0 R</x>\nendstream';
    expect(pdfPageCount(pdf(['<</Type/Catalog/Pages 2 0 R/Metadata 3 0 R>>', '<</Type/Pages/Count 4/Kids[]>>', decoy]))).toBe(4);
  });

  it.each([
    ['no startxref', Buffer.from('%PDF-1.7\n1 0 obj\n<</Type/Pages/Count 3>>\nendobj\n')],
    ['an empty file', Buffer.alloc(0)],
    ['a startxref past the end', Buffer.from('%PDF-1.7\nstartxref\n999999\n%%EOF\n')],
    ['an xref stream, not a table', Buffer.from('%PDF-1.7\n1 0 obj\n<</Type/XRef>>\nendobj\nstartxref\n9\n%%EOF\n')],
    ['a root with no entry', pdf(['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Count 2>>'], { root: 7 })],
    ['a catalog with no page tree', pdf(['<</Type/Catalog>>', '<</Type/Pages/Count 2>>'])],
    ['a page tree that is not one', pdf(['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Page/Count 2>>'])],
    ['a page tree with no count', pdf(['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[]>>'])],
    ['a count of 0', pdf(['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Count 0>>'])],
    ['an object at the wrong offset', Buffer.from(pdf(['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Count 2>>']).toString('latin1').replace('1 0 obj', '9 0 obj'), 'latin1')],
    ['a trailer with no root', Buffer.from(pdf(['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Count 2>>']).toString('latin1').replace('/Root 1 0 R', ''), 'latin1')],
  ])('gives null for %s', (_why, bytes) => {
    expect(pdfPageCount(bytes)).toBeNull();
  });

  // FIX-R5a-1 S-9: the table's entries are 20 bytes each (PDF 1.7, 7.5.4), with any of the three two-byte line ends;
  // several subsections; and hostile shapes of the table, each null (r5a/hostile/ measures the memory, capped).
  it('reads entries with each two-byte line end, and a table in several subsections', () => {
    const base = pdf(['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Count 6/Kids[]>>']).toString('latin1');
    for (const eol of [' \r', '\r\n']) expect(pdfPageCount(Buffer.from(base.replaceAll(' n \n', ` n${eol}`).replace(' f \n', ` f${eol}`), 'latin1')), JSON.stringify(eol)).toBe(6);
    const split = base.replace(/xref\n0 3\n(.{20})(.{20})(.{20})/s, 'xref\n0 1\n$1\n1 2\n$2$3');
    expect(split).not.toBe(base);
    expect(pdfPageCount(Buffer.from(split, 'latin1'))).toBe(6);
  });

  const hostile = (after: string, repeat: number): Buffer => {
    const head = Buffer.from('%PDF-1.7\nxref\n', 'latin1');
    const tail = Buffer.from(`trailer\n<</Root 1 0 R>>\nstartxref\n9\n%%EOF\n`, 'latin1');
    return Buffer.concat([head, Buffer.from(after.repeat(repeat), 'latin1'), tail]);
  };
  it.each([
    ['short lines after xref', hostile('ab\n', 1000)],
    ['blank lines after xref', hostile('\n', 1000)],
    ['a subsection that counts past the file', hostile('0 1000000000000000\n', 1)],
    ['more subsections than any table has', hostile('0 0\n', 5000)],
    ['an entry with a one-byte line end', hostile('0 1\n0000000009 00000 n\n', 1)],
    ['an entry that is not one', hostile('0 1\n000000000x 00000 n \n', 1)],
    ['a subsection header too long', hostile(`${'1'.repeat(100)} 1\n`, 1)],
  ])('gives null, reading little, for %s', (_why, bytes) => {
    expect(pdfPageCount(bytes)).toBeNull();
  });

  it('gives a count or null, never an error, for every cut of a good file', () => {
    const good = pdf(['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Count 2/Kids[]>>']);
    for (let n = 0; n <= good.length; n++) expect([null, 2]).toContain(pdfPageCount(good.subarray(0, n)));
  });
});

// A16 (a): the page count reads only the render sidecar's own output, in the worker's render job: no other module
// imports it, so it never meets stored_file, pdf_original or pdf_copy bytes (UNTRUSTED-PDF-GATE's).
describe('pdfPageCount: where it runs', () => {
  it('is imported by render/render-job.ts alone', async () => {
    const root = path.join(import.meta.dirname, '..');
    const files = (await readdir(root, { recursive: true })).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('gen/'));
    const users: string[] = [];
    for (const f of files) if (/from '[^']*pdf-pages(\.js)?'/.test(await readFile(path.join(root, f), 'utf8'))) users.push(f.replaceAll('\\', '/'));
    expect(users).toEqual(['render/render-job.ts']);
  });
});
