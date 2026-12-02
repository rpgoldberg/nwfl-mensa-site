// ============================================================================
// NEWS-RENDER R5a: how many pages a rendered PDF has, for the render's audit
// row (item 21). Read the way a reader finds the page tree, by offsets only:
// startxref, the cross-reference table, the trailer's /Root, the catalog's
// /Pages, and that object's /Count. Text in the file (a title in the XMP, a
// passage in a stream) sits at no offset the table gives for these objects,
// so it cannot pose as the page tree. Typst writes a classic table and keeps
// these objects uncompressed; anything else (an xref stream, a missing or
// misplaced object, a count under 1) is null, and the worker refuses the
// render as unreadable. Nothing here parses content: the worker never parses a
// PDF's contents in its own process.
// ============================================================================

const TAIL = 1024;
const MAX_OBJECT = 64 * 1024;
const MAX_PAGES = 100_000;

/** The object `num` at `offset`, up to its endobj, or null when it is not there. */
function objectAt(pdf: Buffer, offset: number, num: number): string | null {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= pdf.length) return null;
  const text = pdf.toString('latin1', offset, Math.min(pdf.length, offset + MAX_OBJECT));
  const head = /^(\d+)\s+(\d+)\s+obj\b/.exec(text);
  if (head === null || Number(head[1]) !== num) return null;
  const end = text.indexOf('endobj');
  return end < 0 ? null : text.slice(head[0].length, end);
}

/** The offsets the classic cross-reference table at `at` gives, by object number, and the trailer after it. */
function xrefTable(pdf: Buffer, at: number): { offsets: Map<number, number>; trailer: string } | null {
  const text = pdf.toString('latin1', at, pdf.length);
  if (!text.startsWith('xref')) return null;
  const offsets = new Map<number, number>();
  const lines = text.slice(4).split(/\r\n|\r|\n/);
  let i = 0;
  while (i < lines.length) {
    const line = (lines[i] as string).trim();
    if (line === '') {
      i++;
      continue;
    }
    if (line.startsWith('trailer')) return { offsets, trailer: lines.slice(i).join('\n') };
    const section = /^(\d+)\s+(\d+)$/.exec(line);
    if (section === null) return null;
    const [first, count] = [Number(section[1]), Number(section[2])];
    for (let k = 0; k < count; k++) {
      const entry = /^(\d{10})\s+(\d{5})\s+([nf])/.exec((lines[i + 1 + k] ?? '').trim());
      if (entry === null) return null;
      if (entry[3] === 'n') offsets.set(first + k, Number(entry[1]));
    }
    i += 1 + count;
  }
  return null;
}

/** The PDF's page count, or null when its page tree cannot be found by its offsets. */
export function pdfPageCount(pdf: Buffer): number | null {
  const tail = pdf.toString('latin1', Math.max(0, pdf.length - TAIL));
  const start = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  if (start === null) return null;
  const table = xrefTable(pdf, Number(start[1]));
  if (table === null) return null;
  const root = /\/Root\s+(\d+)\s+\d+\s+R/.exec(table.trailer);
  if (root === null) return null;
  const rootNum = Number(root[1]);
  const catalog = objectAt(pdf, table.offsets.get(rootNum) ?? -1, rootNum);
  const pagesRef = catalog === null || !/\/Type\s*\/Catalog\b/.test(catalog) ? null : /\/Pages\s+(\d+)\s+\d+\s+R/.exec(catalog);
  if (pagesRef === null) return null;
  const pagesNum = Number(pagesRef[1]);
  const tree = objectAt(pdf, table.offsets.get(pagesNum) ?? -1, pagesNum);
  if (tree === null || !/\/Type\s*\/Pages\b/.test(tree)) return null;
  const count = /\/Count\s+(\d+)/.exec(tree);
  const pages = count === null ? 0 : Number(count[1]);
  return pages >= 1 && pages <= MAX_PAGES ? pages : null;
}
