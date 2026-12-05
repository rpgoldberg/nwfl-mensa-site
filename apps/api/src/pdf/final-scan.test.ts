// NEWS-RENDER R5b-1 fix round 2 (RN-1, RN-2): the whole-file check's structure rules, on hand-made PDFs. A final is one
// revision of our own Typst output: one xref section, nothing after its last %%EOF but an end of line. And a chain of
// actions is checked once per object, so a /Next graph that fans out answers at once. Every name is made up.
import { describe, expect, it } from 'vitest';
import { GATE_CHILD_SOURCE, NODE_FLAGS } from '../../test/helpers/sidecar.js';
import { sha256Hex } from './engine-protocol.js';
import { finalScan } from './final-scan.js';
import { isolatedText } from './gate-isolated.js';

/** A PDF from its objects (1-based: 1 the catalog, 2 the pages, 3 the page), with one xref section. */
function pdf(objects: string[]): Buffer {
  let body = '%PDF-1.7\n';
  const offsets = objects.map((obj, i) => {
    const at = Buffer.byteLength(body, 'latin1');
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
const content = (words: string): string => {
  const stream = `BT /F1 12 Tf 72 720 Td (${words}) Tj ET\n`;
  return `<</Length ${stream.length}>>\nstream\n${stream}endstream`;
};
const page = (extra = ''): string[] => [
  '<</Type/Catalog/Pages 2 0 R>>',
  '<</Type/Pages/Count 1/Kids[3 0 R]>>',
  `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R${extra}>>`,
  content('A plain public page.'),
  '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
];

describe('the whole-file check’s structure rules', () => {
  it('passes one revision, ending at %%EOF or one end of line after it', async () => {
    const one = pdf(page());
    expect(await finalScan(one, ['Zephyrquill'])).toBeNull();
    expect(await finalScan(Buffer.concat([one.subarray(0, one.length - 1), Buffer.from('\r\n')]), [])).toBeNull();
    expect(await finalScan(one.subarray(0, one.length - 1), [])).toBeNull();
  });

  it('refuses an incremental update: a second xref section over a dead object holding the canary', async () => {
    const first = pdf([...page(), content('Zephyrquill Members Canary')]);
    const at = first.length;
    const update = `4 0 obj\n${content('A plain public page.')}\nendobj\n`;
    const xref = at + Buffer.byteLength(update, 'latin1');
    const tail = `xref\n0 1\n0000000000 65535 f \n4 1\n${String(at).padStart(10, '0')} 00000 n \ntrailer\n<</Size 7/Root 1 0 R/Prev ${first.lastIndexOf('xref\n')}>>\nstartxref\n${xref}\n%%EOF\n`;
    expect(await finalScan(Buffer.concat([first, Buffer.from(update + tail, 'latin1')]), ['Nothing here'])).toBe('active');
  });

  it('refuses a second xref section even with one %%EOF (the first revision\u2019s end cut away)', async () => {
    const first = pdf([...page(), content('Zephyrquill Members Canary')]);
    const cut = first.subarray(0, first.lastIndexOf('%%EOF'));
    const at = cut.length;
    const update = `4 0 obj\n${content('A plain public page.')}\nendobj\n`;
    const xref = at + Buffer.byteLength(update, 'latin1');
    const tail = `xref\n0 1\n0000000000 65535 f \n4 1\n${String(at).padStart(10, '0')} 00000 n \ntrailer\n<</Size 7/Root 1 0 R/Prev ${first.lastIndexOf('xref\n')}>>\nstartxref\n${xref}\n%%EOF\n`;
    const copy = Buffer.concat([cut, Buffer.from(update + tail, 'latin1')]);
    expect(copy.toString('latin1').split('%%EOF')).toHaveLength(2);
    expect(await finalScan(copy, ['Nothing here'])).toBe('active');
  });

  it('refuses bytes after the last %%EOF', async () => {
    const one = pdf(page());
    expect(await finalScan(Buffer.concat([one, Buffer.from('x\u0001\u0002 compressed tail', 'latin1')]), [])).toBe('active');
    expect(await finalScan(Buffer.concat([one, Buffer.from('\n\n')]), [])).toBe('active');
  });

  // Run in the gate's real capped child with a short deadline: an unbounded walk would block this process.
  it('checks each action once: a 40-level /Next graph, each level naming the next twice, is answered at once', async () => {
    const graph = (last: string): string[] => {
      const objects = page('/Annots[6 0 R]');
      objects.push('<</Type/Annot/Subtype/Link/Rect[10 10 30 30]/A 7 0 R>>');
      for (let level = 0; level < 40; level++) objects.push(`<</S/URI/URI(https://example.com/${level})/Next[${8 + level} 0 R ${8 + level} 0 R]>>`);
      objects.push(last);
      return objects;
    };
    const child = isolatedText({ module: GATE_CHILD_SOURCE, nodeFlags: NODE_FLAGS, timeoutMs: 15_000 });
    const sound = pdf(graph('<</S/URI/URI(https://example.com/end)>>'));
    expect(await child({ copy: sound, quotes: ['Zephyrquill'], whole: true })).toMatchObject({ sha256: sha256Hex(sound), pages: [{ text: 'A plain public page.' }] });
    const launch = pdf(graph('<</S/Launch/F(run.exe)>>'));
    expect(await child({ copy: launch, quotes: [], whole: true })).toEqual({ sha256: sha256Hex(launch), code: 'active' });
  }, 30_000);

  it('checks an action reached by reference, and one named twice by /Next, once each', async () => {
    const chain = (target: string): Buffer => {
      const objects = page('/Annots[6 0 R]');
      objects.push('<</Type/Annot/Subtype/Link/Rect[10 10 30 30]/A 7 0 R>>');
      objects.push('<</S/URI/URI(https://example.com/quillzap)/Next[8 0 R 8 0 R]>>');
      objects.push(target);
      return pdf(objects);
    };
    expect(await finalScan(chain('<</S/GoTo/D[3 0 R/Fit]>>'), ['Zephyrquill'])).toBeNull();
    expect(await finalScan(chain('<</S/Launch/F(run.exe)>>'), [])).toBe('active');
  });

  it('answers unfinished for a one-revision file pdf-lib cannot load', async () => {
    const objects = page();
    objects[0] = '[1 2 oops';
    expect(await finalScan(pdf(objects), [])).toBe('unfinished');
  });
});
