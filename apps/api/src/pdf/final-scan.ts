// ============================================================================
// NEWS-RENDER R5b-1 fix round 1 (B-1, A28, A29): the whole-file check of a
// final PDF, in the gate's capped child (gate-text.ts, a text job with
// `whole`). A final is our own Typst output, but a fault upstream (a members
// payload sent as the public copy, a quote that escaped the lens) could put
// members-only words anywhere in the file, not only on its pages. So, before
// its pages are read:
//
//   1. Active content is refused outright ("active"): an embedded file or
//      file specification, JavaScript, an AcroForm or XFA form, an
//      additional-actions or open action, a widget, file-attachment, sound,
//      movie, screen or rich-media annotation, and any action but a link's
//      URI or an in-document GoTo (Launch, SubmitForm, ImportData, JavaScript
//      and the rest). Typst writes link annotations with URI actions and
//      nothing else of these.
//   2. Every quote is looked for in the whole file by the output gate's own
//      reading (gate.ts checkCopy): the page text read two ways, then every
//      string and name in every object (the Info dictionary, outline titles,
//      /Alt, /ActualText, annotation contents, link URIs and destinations),
//      every stream decoded in full (XMP, content streams with their literal,
//      hex and UTF-16 strings), and the file as written. Any hit: "withheld".
//
//   0. (fix round 2, RN-1) A file of more than one revision, or with bytes
//      after its last %%EOF, is refused as "active" before it is read.
//
// It answers by code only, never by content. A file pdf-lib cannot load is
// not checked: "unfinished".
// ============================================================================
import { PDFArray, PDFDict, PDFDocument, PDFName, type PDFObject, PDFRef, PDFStream } from '@cantoo/pdf-lib';
import { checkCopy } from './gate.js';

export type FinalScanCode = 'withheld' | 'active' | 'unfinished';

const ACTIVE_KEYS = new Set(['JS', 'JavaScript', 'EmbeddedFile', 'EmbeddedFiles', 'EF', 'AcroForm', 'XFA', 'AA', 'OpenAction', 'RichMediaContent']);
const ACTIVE_TYPES = new Set(['Filespec', 'EmbeddedFile']);
const ACTIVE_ANNOTS = new Set(['Widget', 'FileAttachment', 'Sound', 'Movie', 'Screen', 'RichMedia', '3D']);
/** The only actions a final may hold: a link's URI, and a jump inside the document. */
const ALLOWED_ACTIONS = new Set(['URI', 'GoTo']);

const nameOf = (dict: PDFDict, key: string): string | undefined => {
  const value = dict.lookup(PDFName.of(key));
  return value instanceof PDFName ? value.decodeText() : undefined;
};

/**
 * Whether an action (and each it chains by /Next) is a link's URI or a jump inside the document; true for none. Each
 * action object is checked once (fix round 2, RN-2), so a /Next graph that names one action many times is linear.
 */
function actionAllowed(doc: PDFDocument, action: PDFObject | undefined, seen: Set<string>): boolean {
  let value = action;
  if (value instanceof PDFRef) {
    const key = value.toString();
    if (seen.has(key)) return true;
    seen.add(key);
    value = doc.context.lookup(value);
  }
  if (value === undefined) return true;
  if (!(value instanceof PDFDict) || !ALLOWED_ACTIONS.has(nameOf(value, 'S') ?? '')) return false;
  const next = value.get(PDFName.of('Next'));
  if (next instanceof PDFArray) return next.asArray().every((item) => actionAllowed(doc, item, seen));
  return actionAllowed(doc, next, seen);
}

/** Whether this object, or anything it holds directly, is active content. */
function isActive(doc: PDFDocument, object: PDFObject | undefined, seen: Set<string>): boolean {
  if (object instanceof PDFStream) return isActive(doc, object.dict, seen);
  if (object instanceof PDFArray) return object.asArray().some((value) => isActive(doc, value, seen));
  if (!(object instanceof PDFDict)) return false;
  for (const [key, value] of object.entries()) {
    if (ACTIVE_KEYS.has(key.decodeText())) return true;
    if (isActive(doc, value, seen)) return true;
  }
  const type = nameOf(object, 'Type');
  if (type !== undefined && ACTIVE_TYPES.has(type)) return true;
  const subtype = nameOf(object, 'Subtype');
  if (type === 'Annot' || object.has(PDFName.of('Rect'))) if (subtype !== undefined && ACTIVE_ANNOTS.has(subtype)) return true;
  // An action is a dictionary of type Action, or the /A of an annotation or an outline item, with the actions it chains
  // by /Next (/S alone also names a structure element's role, and an outline item's /Next is its sibling).
  // A structure element's /A is its attributes, not an action: only an annotation's or an outline item's /A is one.
  const acts = type === 'Annot' || object.has(PDFName.of('Rect')) || object.has(PDFName.of('Title'));
  return (type === 'Action' && !actionAllowed(doc, object, new Set())) || (acts && !actionAllowed(doc, object.get(PDFName.of('A')), seen));
}

/** Null when the final may be stored for these quotes; else why not, by code. */
/**
 * Fix round 2 (RN-1): a final is one revision as Typst writes it: one startxref, and nothing after the last %%EOF but
 * one end of line. An incremental update (a second revision, whose superseded objects pdf-lib never reads) or bytes
 * after the end are refused as active content, before anything is read.
 */
function oneRevision(copy: Uint8Array): boolean {
  const bytes = Buffer.from(copy.buffer, copy.byteOffset, copy.length);
  const eof = bytes.lastIndexOf('%%EOF');
  if (eof === -1) return false;
  const after = bytes.subarray(eof + 5).toString('latin1');
  if (!['', '\n', '\r', '\r\n'].includes(after)) return false;
  return bytes.indexOf('startxref') === bytes.lastIndexOf('startxref') && bytes.indexOf('%%EOF') === eof;
}

export async function finalScan(copy: Uint8Array, quotes: readonly string[]): Promise<FinalScanCode | null> {
  if (!oneRevision(copy)) return 'active';
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(copy, { updateMetadata: false, throwOnInvalidObject: true });
  } catch {
    return 'unfinished';
  }
  const objects = doc.context.enumerateIndirectObjects().map(([, object]) => object);
  const seen = new Set<string>();
  if ([doc.catalog, doc.context.trailerInfo.Info, ...objects].some((object) => isActive(doc, object, seen))) return 'active';
  return (await checkCopy(copy, quotes)) === null ? null : 'withheld';
}
