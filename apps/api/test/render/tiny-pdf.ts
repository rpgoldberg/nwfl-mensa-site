// NEWS-RENDER R5a: a tiny PDF whose catalog names a page tree of `pages` pages, as a stand-in renderer's answer
// (pdf-pages.ts reads its count). `text` rides in a comment, so a test can tell which proof it is.
export function tinyPdf(pages: number, text = ''): Buffer {
  const objects = ['<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Count ${pages}/Kids[]>>`];
  let body = `%PDF-1.7\n%${text.replace(/[\r\n]/g, ' ')}\n`;
  const offsets = objects.map((obj, i) => {
    const at = Buffer.byteLength(body, 'latin1');
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 3\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size 3/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
