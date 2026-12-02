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

/** At most this many subsections in a table (Typst writes one), and this many bytes of whitespace or a header line. */
const MAX_SECTIONS = 1024;
const MAX_GAP = 64;
/** An entry: 10 digits, a space, 5 digits, a space, n or f, then a two-byte line end (PDF 1.7, 7.5.4). */
const ENTRY = /^(\d{10}) (\d{5}) ([nf])(?: \r| \n|\r\n)$/;

const isSpace = (byte: number | undefined): boolean => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/**
 * The classic cross-reference table at `at`: where each subsection's entries start, and the trailer after it. Read with a
 * cursor and fixed-size entries (FIX-R5a-1 S-9): whitespace and a header line are at most MAX_GAP bytes, a subsection's
 * entries are stepped over by their size and read only when an object is looked up, and no more than MAX_SECTIONS
 * subsections are taken, so the memory used is a few small strings whatever the file holds.
 */
function xrefTable(pdf: Buffer, at: number): { offset: (num: number) => number | undefined; trailer: string } | null {
  if (!Number.isSafeInteger(at) || at < 0 || pdf.toString('latin1', at, at + 4) !== 'xref') return null;
  let cursor = at + 4;
  const skipSpace = (): boolean => {
    const start = cursor;
    while (cursor < pdf.length && isSpace(pdf[cursor])) if (++cursor - start > MAX_GAP) return false;
    return cursor < pdf.length;
  };
  const sections: Array<{ first: number; count: number; start: number }> = [];
  for (;;) {
    if (!skipSpace()) return null;
    if (pdf.toString('latin1', cursor, cursor + 7) === 'trailer') {
      const trailer = pdf.toString('latin1', cursor, Math.min(pdf.length, cursor + MAX_OBJECT));
      const offset = (num: number): number | undefined => {
        const section = sections.find((s) => num >= s.first && num < s.first + s.count);
        if (section === undefined) return undefined;
        const from = section.start + (num - section.first) * 20;
        const entry = ENTRY.exec(pdf.toString('latin1', from, from + 20));
        return entry === null || entry[3] !== 'n' ? undefined : Number(entry[1]);
      };
      return { offset, trailer };
    }
    if (sections.length === MAX_SECTIONS) return null;
    const line = pdf.toString('latin1', cursor, Math.min(pdf.length, cursor + MAX_GAP));
    const header = /^(\d{1,10}) (\d{1,7})(?:\r\n|\r|\n| \r\n| \n| \r)/.exec(line);
    if (header === null) return null;
    const [first, count] = [Number(header[1]), Number(header[2])];
    const start = cursor + header[0].length;
    if (start + count * 20 > pdf.length) return null;
    sections.push({ first, count, start });
    cursor = start + count * 20;
  }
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
  const catalog = objectAt(pdf, table.offset(rootNum) ?? -1, rootNum);
  const pagesRef = catalog === null || !/\/Type\s*\/Catalog\b/.test(catalog) ? null : /\/Pages\s+(\d+)\s+\d+\s+R/.exec(catalog);
  if (pagesRef === null) return null;
  const pagesNum = Number(pagesRef[1]);
  const tree = objectAt(pdf, table.offset(pagesNum) ?? -1, pagesNum);
  if (tree === null || !/\/Type\s*\/Pages\b/.test(tree)) return null;
  const count = /\/Count\s+(\d+)/.exec(tree);
  const pages = count === null ? 0 : Number(count[1]);
  return pages >= 1 && pages <= MAX_PAGES ? pages : null;
}
