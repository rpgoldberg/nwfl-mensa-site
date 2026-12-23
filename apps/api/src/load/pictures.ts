// ============================================================================
// Every picture STORED in the two PDFs of a bundle, wherever it hides, for the
// issue loader (files.ts compares what the pages show).
//
// THE RULE: each picture stored anywhere in the public PDF is stored in the
// members PDF too, by its content, or is the new one of a picture claimed as
// painted over, or of a scan nobody can read (noWords). And no picture that was
// taken out or painted, nor anything it brings along, is stored anywhere in the
// public PDF, unless the members PDF draws it in a place that nobody claimed.
//
//   - Stored: every picture among the file's objects, also one that nothing
//     refers to, and every inline picture in the content of a page, a form, a
//     pattern, an annotation or a glyph. What a page refers to makes no difference.
//   - What a picture brings along: its soft mask, its mask when that is a picture,
//     its alternates, and the pictures in the soft-mask group of the graphics
//     state it is drawn under. That the members PDF has the same mask is no
//     excuse: it is there because the picture is.
//   - Which stored picture a claim means is read from the order the page draws
//     them in, the order PDFium numbers them in. Where the two orders disagree,
//     every picture of that size drawn on the page is meant, and none of them
//     counts as rightly there.
//   - By content: the size, and the data unpacked (a JPEG and the like as they are).
//
// It cannot see writing drawn as lines and shapes, or as a shading: that is no picture.
// ============================================================================
import { createHash } from 'node:crypto';
import { PDFArray, type PDFContext, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObjectParser, type PDFObject, PDFRawStream, PDFStream, decodePDFRawStream } from '@cantoo/pdf-lib';
import { drawingSteps } from '../pdf/content.js';
import { unpredict } from '../pdf/predictor.js';
import { LoadError } from './input.js';

const name = (key: string): PDFName => PDFName.of(key);
/** Filters whose output is the picture's own format: they are left as they are. */
const OWN_FORMAT = new Set(['/DCTDecode', '/JPXDecode', '/CCITTFaxDecode', '/JBIG2Decode']);
/** An inline picture's short names (PDF 32000-1, table 93 and 94). */
const LONG: Readonly<Record<string, string>> = { W: 'Width', H: 'Height', F: 'Filter', DP: 'DecodeParms', BPC: 'BitsPerComponent', CS: 'ColorSpace', IM: 'ImageMask', D: 'Decode', I: 'Interpolate' };
const LONG_FILTER: Readonly<Record<string, string>> = { AHx: 'ASCIIHexDecode', A85: 'ASCII85Decode', LZW: 'LZWDecode', Fl: 'FlateDecode', RL: 'RunLengthDecode', CCF: 'CCITTFaxDecode', DCT: 'DCTDecode' };
/** Forms inside forms, and pictures drawn on one page: past either the order is not read. */
const MAX_DEPTH = 20;
const MAX_DRAWN = 200_000;

/** A picture drawn on a page, and the soft-mask group it is drawn under. */
interface Drawn {
  picture: PDFRawStream;
  group: PDFStream | undefined;
}

const listOf = (value: PDFObject | undefined, context: PDFContext): Array<PDFObject | undefined> => (value instanceof PDFArray ? value.asArray().map((entry) => context.lookup(entry)) : value === undefined ? [] : [value]);

/** A stream's data with its packing undone, but for a picture's own format; the data as stored when it cannot be. */
function unpacked(stream: PDFRawStream): Uint8Array {
  const { dict } = stream;
  const filters = listOf(dict.lookup(name('Filter')), dict.context).map(String);
  const parms = listOf(dict.lookup(name('DecodeParms')), dict.context);
  if (OWN_FORMAT.has(filters.at(-1) ?? '')) filters.pop();
  if (filters.length === 0) return stream.contents;
  try {
    const plain = dict.clone();
    plain.set(name('Filter'), dict.context.obj(filters.map((filter) => name(filter.slice(1)))));
    plain.delete(name('DecodeParms'));
    const bytes = decodePDFRawStream(PDFRawStream.of(plain, stream.contents)).decode();
    const last = parms[filters.length - 1];
    const predictor = last instanceof PDFDict ? last.lookup(name('Predictor')) : undefined;
    return last instanceof PDFDict && predictor instanceof PDFNumber && predictor.asNumber() >= 10 ? unpredict(bytes, last) : bytes;
  } catch {
    return stream.contents;
  }
}

/** The stored pictures of one PDF. */
export class StoredPictures {
  private readonly digests = new Map<PDFObject, string>();
  private readonly inline = new Map<string, PDFRawStream>();
  private readonly drawnOn = new Map<number, Drawn[] | null>();

  private constructor(private readonly doc: PDFDocument) {}

  static async read(bytes: Uint8Array, audience: string): Promise<StoredPictures> {
    try {
      return new StoredPictures(await PDFDocument.load(bytes, { updateMetadata: false }));
    } catch {
      throw new LoadError(`the ${audience} PDF cannot be read for its stored pictures`);
    }
  }

  /** A picture's content as a SHA-256: its size and its data. */
  digest(picture: PDFRawStream): string {
    const known = this.digests.get(picture);
    if (known !== undefined) return known;
    const made = createHash('sha256').update(this.size(picture)).update('\n').update(unpacked(picture)).digest('hex');
    this.digests.set(picture, made);
    return made;
  }

  size(picture: PDFRawStream): string {
    return `${String(picture.dict.lookup(name('Width')))}x${String(picture.dict.lookup(name('Height')))}`;
  }

  /** Every picture stored in the file, by its content. */
  all(): Set<string> {
    const out = new Set<string>();
    for (const [, object] of this.doc.context.enumerateIndirectObjects()) {
      if (!(object instanceof PDFRawStream)) continue;
      if (isPicture(object)) out.add(this.digest(object));
      else if (mayDraw(object)) for (const step of drawingSteps(unpacked(object)) ?? []) if (step.op === 'BI') out.add(this.digest(this.inlinePicture(step)));
    }
    return out;
  }

  /** What a page (from 0) draws, in order, its annotations last; null when that cannot be read. */
  drawn(index: number): Drawn[] | null {
    const known = this.drawnOn.get(index);
    if (known !== undefined) return known;
    const { node } = this.doc.getPage(index);
    const out: Drawn[] = [];
    const contents = listOf(node.Contents(), this.doc.context).flatMap((part) => (part instanceof PDFRawStream ? [unpacked(part), Buffer.from('\n')] : []));
    let read = this.follow(Buffer.concat(contents), node.Resources(), undefined, out, 0);
    for (const entry of listOf(node.Annots(), this.doc.context)) {
      const look = entry instanceof PDFDict ? shownLook(entry) : undefined;
      if (look !== undefined) read &&= this.followForm(look, undefined, undefined, out, 0);
    }
    const drawn = read ? out : null;
    this.drawnOn.set(index, drawn);
    return drawn;
  }

  /** Adds what this content draws to `out`; false when it cannot be read to its end. */
  private follow(content: Uint8Array, resources: PDFDict | undefined, group: PDFStream | undefined, out: Drawn[], depth: number): boolean {
    const steps = depth > MAX_DEPTH ? null : drawingSteps(content);
    if (steps === null) return false;
    const named = (kind: string, key: string): PDFObject | undefined => {
      const names = resources?.lookup(name(kind));
      return names instanceof PDFDict ? names.lookup(name(key)) : undefined;
    };
    const kept: Array<PDFStream | undefined> = [];
    let mask = group;
    for (const step of steps) {
      if (out.length > MAX_DRAWN) return false;
      if (step.op === 'q') kept.push(mask);
      else if (step.op === 'Q') mask = kept.length > 0 ? kept.pop() : mask;
      else if (step.op === 'BI') out.push({ picture: this.inlinePicture(step), group: mask });
      else if (step.op === 'gs') {
        const state = named('ExtGState', step.name);
        const set = state instanceof PDFDict ? state.lookup(name('SMask')) : undefined;
        if (set instanceof PDFDict) {
          const drawnFrom = set.lookup(name('G'));
          mask = drawnFrom instanceof PDFStream ? drawnFrom : mask;
        } else if (set !== undefined) mask = undefined;
      } else if (step.op === 'Do') {
        const object = named('XObject', step.name);
        if (!(object instanceof PDFRawStream)) continue;
        if (isPicture(object)) out.push({ picture: object, group: mask });
        else if (!this.followForm(object, resources, mask, out, depth + 1)) return false;
      }
    }
    return true;
  }

  private followForm(form: PDFStream, outer: PDFDict | undefined, mask: PDFStream | undefined, out: Drawn[], depth: number): boolean {
    const own = form.dict.lookup(name('Resources'));
    return form instanceof PDFRawStream && this.follow(unpacked(form), own instanceof PDFDict ? own : outer, mask, out, depth);
  }

  /** An inline picture as the stream it would be, one for each content. */
  private inlinePicture({ dict, data }: { dict: string; data: Uint8Array }): PDFRawStream {
    const key = `${dict} ${createHash('sha256').update(data).digest('hex')}`;
    const known = this.inline.get(key);
    if (known !== undefined) return known;
    const { context } = this.doc;
    const long = context.obj({});
    try {
      const short = PDFObjectParser.forBytes(Buffer.from(`<<${dict}>>`, 'latin1'), context).parseObject();
      for (const [entry, value] of short instanceof PDFDict ? short.entries() : []) long.set(name(LONG[entry.asString().slice(1)] ?? entry.asString().slice(1)), value);
      const filters = listOf(long.lookup(name('Filter')), context).map((filter) => String(filter).slice(1));
      if (filters.length > 0) long.set(name('Filter'), context.obj(filters.map((filter) => name(LONG_FILTER[filter] ?? filter))));
    } catch {
      // Its size is not known then; its data still is.
    }
    const picture = PDFRawStream.of(long, data);
    this.inline.set(key, picture);
    return picture;
  }

  /** A drawn picture's content and that of everything it brings along. */
  family({ picture, group }: Drawn): Set<string> {
    const out = new Set<string>();
    const seen = new Set<PDFObject>();
    const add = (one: PDFObject | undefined): void => {
      if (!(one instanceof PDFRawStream) || seen.has(one)) return;
      seen.add(one);
      out.add(this.digest(one));
      for (const key of ['SMask', 'Mask']) add(one.dict.lookup(name(key)));
      for (const other of listOf(one.dict.lookup(name('Alternates')), this.doc.context)) if (other instanceof PDFDict) add(other.lookup(name('Image')));
    };
    add(picture);
    if (group !== undefined) for (const digest of this.inGroup(group, seen, add)) out.add(digest);
    return out;
  }

  /** The pictures of a soft-mask group: those its resources name, at any depth, and those in its content. */
  private inGroup(group: PDFStream, seen: Set<PDFObject>, add: (one: PDFObject | undefined) => void): string[] {
    if (seen.has(group)) return [];
    seen.add(group);
    const inline = group instanceof PDFRawStream ? (drawingSteps(unpacked(group)) ?? []).flatMap((step) => (step.op === 'BI' ? [this.digest(this.inlinePicture(step))] : [])) : [];
    const resources = group.dict.lookup(name('Resources'));
    const names = resources instanceof PDFDict ? resources.lookup(name('XObject')) : undefined;
    for (const key of names instanceof PDFDict ? names.keys() : []) {
      const object = (names as PDFDict).lookup(key);
      if (object instanceof PDFRawStream && isPicture(object)) add(object);
      else if (object instanceof PDFStream) inline.push(...this.inGroup(object, seen, add));
    }
    return inline;
  }
}

const isPicture = (stream: PDFStream): boolean => stream.dict.lookup(name('Subtype')) === name('Image');

/** Whether a stream may be content that draws: not a font's file, a colour profile, a function, a shading, or one of the file's own. */
function mayDraw({ dict }: PDFStream): boolean {
  const subtype = dict.lookup(name('Subtype'));
  if (subtype !== undefined) return subtype === name('Form');
  const kind = dict.lookup(name('Type'));
  if (kind !== undefined) return kind === name('XObject') || kind === name('Pattern');
  return !['Length1', 'N', 'FunctionType', 'ShadingType', 'CMapName'].some((key) => dict.has(name(key)));
}

/** The look of an annotation that a page shows, as PDFium takes it: the normal one, in the state it is in (Off when none is set); none for a hidden or invisible one, or a pop-up. */
function shownLook(note: PDFDict): PDFStream | undefined {
  const flags = note.lookup(name('F'));
  if (note.lookup(name('Subtype')) === name('Popup') || (flags instanceof PDFNumber && (flags.asNumber() & 3) !== 0)) return undefined;
  const looks = note.lookup(name('AP'));
  const normal = looks instanceof PDFDict ? looks.lookup(name('N')) : undefined;
  if (normal instanceof PDFStream) return normal;
  const state = note.lookup(name('AS')) ?? note.lookup(name('V'));
  const one = normal instanceof PDFDict ? normal.lookup(state instanceof PDFName ? state : name('Off')) : undefined;
  return one instanceof PDFStream ? one : undefined;
}

/** What files.ts found of the pages' pictures: how many each page draws, and what happened to the claimed ones. Pages and numbers from 0. */
export interface PageClaims {
  /** The size ("96x48") of each picture of the members page, in PDFium's order. */
  members: string[];
  public: string[];
  /** Numbers of the members page's pictures that were taken out, painted over, or given up for another scan. */
  claimed: Set<number>;
  /** Numbers of the public page's pictures that stand for one of those. */
  fresh: Set<number>;
}

/** Refuses a public PDF that stores a picture it should not (see the header). */
export async function checkStored(pdfs: { public: Uint8Array; members: Uint8Array }, pages: readonly PageClaims[]): Promise<void> {
  const members = await StoredPictures.read(pdfs.members, 'members');
  const shown = await StoredPictures.read(pdfs.public, 'public');
  const inMembers = members.all();
  const fresh = new Set<string>();
  /** Taken out or painted, with all they bring along, and the page that claims them; and what is drawn where nobody claims it. */
  const gone = new Map<string, number>();
  const kept = new Set<string>();
  for (const [index, page] of pages.entries()) {
    const drawn = members.drawn(index);
    if (page.members.length > 0) {
      const inOrder = drawn !== null && drawn.length === page.members.length && drawn.every(({ picture }, n) => members.size(picture) === page.members[n]);
      const claimedSizes = new Set([...page.claimed].map((n) => page.members[n]));
      for (const [n, one] of (drawn ?? []).entries()) {
        const claimed = inOrder ? page.claimed.has(n) : claimedSizes.has(members.size(one.picture));
        for (const digest of members.family(one)) {
          if (!claimed) kept.add(digest);
          else if (!gone.has(digest)) gone.set(digest, index + 1);
        }
      }
      if (page.claimed.size > 0 && drawn === null) throw new LoadError(`page ${index + 1} of the members PDF: the order it draws its pictures in cannot be read, and one is claimed there`);
    }
    if (page.fresh.size > 0) {
      const now = shown.drawn(index);
      if (now === null || now.length !== page.public.length || now.some(({ picture }, n) => shown.size(picture) !== page.public[n])) throw new LoadError(`page ${index + 1} of the public PDF: the order it draws its pictures in cannot be read, and one is painted there`);
      for (const n of page.fresh) fresh.add(shown.digest((now[n] as Drawn).picture));
    }
  }
  for (const digest of shown.all()) {
    if (fresh.has(digest)) continue;
    const page = gone.get(digest);
    if (page !== undefined && !kept.has(digest)) throw new LoadError(`the public PDF still stores a picture that was taken out of page ${page} or painted there, or its mask`);
    if (!inMembers.has(digest)) throw new LoadError('the public PDF stores a picture that the members PDF does not have');
  }
}
