// NEWS-RENDER R0: the render tests' eyes, independent of Typst. pdf.js reads the text with its positions,
// the images painted, the link targets and the structure tree; pdf-lib reads the catalogue (language,
// PDF/UA marker) and the font descriptors. Also: the real Typst binary for these tests, and a render
// with it into a temp scratch folder.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFString, decodePDFRawStream } from '@cantoo/pdf-lib';
import { type RenderConfig, type RenderOutcome, renderIssue } from '../../src/render/render.js';
import type { RenderImage } from '../../src/render/prepare.js';

/**
 * The Typst binary the render tests run: NWFL_TYPST (CI installs the 0.15.1 release by checksum). Without
 * it the render tests skip, except in CI, where a missing binary fails them.
 */
export const TYPST = process.env['NWFL_TYPST'];
if (TYPST === undefined && process.env['CI'] === 'true') throw new Error('NWFL_TYPST is not set: CI must install Typst for the render tests');
export const HAVE_TYPST = TYPST !== undefined;

/** A fixed creation time: 2099-01-01T00:00:00Z. */
export const CREATED = 4070908800;

export function scratchDir(): { dir: string; remove(): void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'nwfl-rt-'));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export function realRender(input: unknown, images: readonly RenderImage[], scratch: string, extra: Partial<RenderConfig> = {}, creationSeconds = CREATED): Promise<RenderOutcome> {
  return renderIssue(input, { images, creationSeconds, config: { typst: TYPST as string, scratch, ...extra } });
}

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let pdfjs: Promise<PdfJs> | undefined;
const load = (): Promise<PdfJs> => (pdfjs ??= import('pdfjs-dist/legacy/build/pdf.mjs'));

export interface Glyphs {
  str: string;
  /** Points: the text's vertical scale (its font size). */
  size: number;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StructNode {
  role: string;
  alt?: string;
  children: StructNode[];
}

export interface Seen {
  pages: number;
  /**
   * The document's text in reading order: the structure tree walked from its root, each marked-content
   * reference in turn (as a screen reader takes it), so a table cell split over two pages reads whole.
   * Artifacts (the running header and footer) are not in the tree.
   */
  text: string;
  items: Glyphs[];
  /** Page size, points. */
  size: { width: number; height: number };
  images: number;
  links: string[];
  structure: StructNode[];
  info: Record<string, unknown>;
}

interface RawNode {
  role?: string;
  alt?: string;
  children?: RawNode[];
}
const tidy = (node: RawNode): StructNode[] => {
  const children = (node.children ?? []).flatMap(tidy);
  if (node.role === undefined) return children;
  return [{ role: node.role, ...(node.alt === undefined ? {} : { alt: node.alt }), children }];
};

const ACTUAL_TEXT = /\/ActualText\s*<([0-9A-Fa-f\s]*)>/g;
const fromHex = (hex: string): string => {
  const clean = hex.replace(/\s/g, '');
  return Buffer.from(Buffer.from(/^feff/i.test(clean) ? clean.slice(4) : clean, 'hex')).swap16().toString('utf16le');
};

/** Each page's /ActualText strings, in the order its content stream gives them. */
async function actualTextsByPage(bytes: Uint8Array): Promise<string[][]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  return doc.getPages().map((page) => {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => doc.context.lookup(ref)) : [contents];
    const text = streams.map((stream) => (stream instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1') : '')).join('\n');
    return [...text.matchAll(ACTUAL_TEXT)].map((m) => fromHex(m[1] as string));
  });
}

/** Every /ActualText string in the PDF's content streams, decoded (Typst writes them as UTF-16BE hex). */
export async function actualTexts(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const out: string[] = [];
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    let content: string;
    try {
      content = Buffer.from(decodePDFRawStream(object).decode()).toString('latin1');
    } catch {
      continue;
    }
    for (const m of content.matchAll(ACTUAL_TEXT)) out.push(fromHex(m[1] as string));
  }
  return out;
}

export async function inspect(bytes: Uint8Array): Promise<Seen> {
  const actual = await actualTextsByPage(bytes);
  const js = await load();
  const task = js.getDocument({ data: new Uint8Array(bytes), verbosity: 0, disableFontFace: true });
  const doc = await task.promise;
  try {
    const items: Glyphs[] = [];
    let images = 0;
    const links: string[] = [];
    const structure: StructNode[] = [];
    let size = { width: 0, height: 0 };
    const byMcid = new Map<string, string>();
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const [, , width, height] = page.view as [number, number, number, number];
      size = { width, height };
      // Marked content: each text run is filed under the marked-content id it sits in (its MCID on this
      // page); text inside an Artifact (the running header and footer) is not the page's content.
      const content = await page.getTextContent({ includeMarkedContent: true });
      const marks: Array<{ tag: string; mcid: number | undefined; span?: string }> = [];
      const pageActual = actual[n - 1] ?? [];
      let spans = 0;
      const file = (mcid: number | undefined, str: string): void => {
        if (mcid !== undefined) byMcid.set(`${n - 1}/${mcid}`, (byMcid.get(`${n - 1}/${mcid}`) ?? '') + str);
      };
      for (const item of content.items) {
        if (!('str' in item)) {
          if (item.type === 'endMarkedContent') {
            // Typst wraps a cluster drawn with more than one glyph (a letter and its marks) in a span carrying
            // ActualText; pdf.js does not read ActualText and gives per-glyph text instead ("Z\u0335\u0336"
            // three times, or "q" then the cluster), so the span's text is its ActualText, as a reader gets it.
            const ended = marks.pop();
            if (ended?.span !== undefined) {
              const actual = pageActual[spans++];
              if (actual === undefined) throw new Error(`page ${n}: more ActualText spans than the content stream has`);
              if (!marks.some((m) => m.tag === 'Artifact')) file(marks.findLast((m) => m.mcid !== undefined)?.mcid, actual);
            }
          } else {
            // pdf.js names a marked content with an MCID "p<page ref>R_mc<mcid>"; one without (a span, an artifact) has no number.
            const mcid = /_mc(\d+)$/.exec(item.id ?? '')?.[1];
            const tag = (item as { tag?: string }).tag ?? '';
            marks.push({ tag, mcid: mcid === undefined ? undefined : Number(mcid), ...(tag === 'Span' && mcid === undefined ? { span: '' } : {}) });
          }
          continue;
        }
        if (marks.some((m) => m.tag === 'Artifact')) continue;
        const span = marks.findLast((m) => m.span !== undefined);
        if (span !== undefined) span.span += item.str;
        else file(marks.findLast((m) => m.mcid !== undefined)?.mcid, item.str);
        items.push({ str: item.str, size: Math.hypot(item.transform[2] as number, item.transform[3] as number), page: n, x: item.transform[4] as number, y: item.transform[5] as number, width: item.width, height: item.height });
      }
      const ops = await page.getOperatorList();
      images += ops.fnArray.filter((fn) => fn === js.OPS.paintImageXObject || fn === js.OPS.paintInlineImageXObject).length;
      for (const a of (await page.getAnnotations()) as Array<{ subtype: string; url?: string; unsafeUrl?: string }>) {
        if (a.subtype === 'Link') links.push(a.url ?? a.unsafeUrl ?? '(no target)');
      }
      const tree = (await page.getStructTree()) as RawNode | null;
      if (tree !== null) structure.push(...tidy(tree));
    }
    const meta = await doc.getMetadata();
    const text = (await readingOrder(bytes)).map((key) => byMcid.get(key) ?? '').join('');
    return { pages: doc.numPages, text, items, size, images, links, structure, info: meta.info as Record<string, unknown> };
  } finally {
    await task.destroy();
  }
}

/** Every node of a role, depth first. */
export function nodes(structure: readonly StructNode[], role: string): StructNode[] {
  return structure.flatMap((node) => [...(node.role === role ? [node] : []), ...nodes(node.children, role)]);
}

const str = (value: unknown): string | undefined => (value instanceof PDFString || value instanceof PDFHexString ? value.decodeText() : undefined);

/** The catalogue's language, the XMP's PDF/UA part, and each font descriptor's name and whether it holds the font. */
export async function catalogue(bytes: Uint8Array): Promise<{ lang: string | undefined; uaPart: string | undefined; fonts: Array<{ name: string; embedded: boolean }> }> {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const lang = str(pdf.catalog.get(PDFName.of('Lang')));
  const metadata = pdf.context.lookup(pdf.catalog.get(PDFName.of('Metadata')));
  const xmp = metadata instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(metadata).decode()).toString('utf8') : '';
  const uaPart = /pdfuaid:part(?:>|=")(\d)/.exec(xmp)?.[1];
  const fonts = pdf.context
    .enumerateIndirectObjects()
    .map(([, object]) => object)
    .filter((object): object is PDFDict => object instanceof PDFDict && object.get(PDFName.of('Type')) === PDFName.of('FontDescriptor'))
    .map((d) => ({ name: String(d.get(PDFName.of('FontName'))).replace(/^\//, ''), embedded: ['FontFile', 'FontFile2', 'FontFile3'].some((key) => d.get(PDFName.of(key)) !== undefined) }));
  return { lang, uaPart, fonts };
}

/** The text between each pair of markers, in order. */
export function between(text: string, a: string, z: string): string[] {
  return [...text.matchAll(new RegExp(`${a}([\\s\\S]*?)${z}`, 'g'))].map((m) => m[1] as string);
}

/**
 * How the corpus compares (item 1): whitespace removed, and default-ignorable characters (joiners,
 * variation selectors), which Typst sets without a glyph, so no PDF text can hold them.
 */
export const squeeze = (s: string): string => s.replace(/[\s\p{Default_Ignorable_Code_Point}]+/gu, '');

/** Every marked-content reference of the structure tree, in order, as "<page index>/<mcid>". */
async function readingOrder(bytes: Uint8Array): Promise<string[]> {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const pages = new Map(pdf.getPages().map((page, i) => [page.ref.toString(), i]));
  const out: string[] = [];
  const look = (value: unknown): unknown => (value instanceof PDFRef ? pdf.context.lookup(value) : value);
  const walk = (value: unknown, page: PDFRef | undefined): void => {
    const node = look(value);
    if (node instanceof PDFNumber) {
      if (page !== undefined) out.push(`${pages.get(page.toString())}/${node.asNumber()}`);
    } else if (node instanceof PDFArray) {
      for (const child of node.asArray()) walk(child, page);
    } else if (node instanceof PDFDict) {
      const pg = node.get(PDFName.of('Pg'));
      const here = pg instanceof PDFRef ? pg : page;
      if (node.get(PDFName.of('Type')) === PDFName.of('MCR')) walk(node.get(PDFName.of('MCID')), here);
      else if (node.get(PDFName.of('Type')) !== PDFName.of('OBJR')) walk(node.get(PDFName.of('K')), here);
    }
  };
  walk(pdf.catalog.get(PDFName.of('StructTreeRoot')), undefined);
  return out;
}
