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
// It answers by code only, never by content. A file pdf-lib cannot load is
// not checked: "unfinished".
// ============================================================================
import { PDFArray, PDFDict, PDFDocument, PDFName, type PDFObject, PDFStream } from '@cantoo/pdf-lib';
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

/** Whether an action (and each it chains by /Next, at most 64) is a link's URI or a jump inside the document; true for none. */
function actionAllowed(action: PDFObject | undefined, depth: number): boolean {
  if (action === undefined) return true;
  if (!(action instanceof PDFDict) || depth > 64 || !ALLOWED_ACTIONS.has(nameOf(action, 'S') ?? '')) return false;
  const next = action.lookup(PDFName.of('Next'));
  if (next instanceof PDFArray) return next.asArray().every((item) => actionAllowed(action.context.lookup(item), depth + 1));
  return actionAllowed(next, depth + 1);
}

/** Whether this object, or anything it holds directly, is active content. */
function isActive(object: PDFObject | undefined): boolean {
  if (object instanceof PDFStream) return isActive(object.dict);
  if (object instanceof PDFArray) return object.asArray().some((value) => isActive(value));
  if (!(object instanceof PDFDict)) return false;
  for (const [key, value] of object.entries()) {
    if (ACTIVE_KEYS.has(key.decodeText())) return true;
    if (isActive(value)) return true;
  }
  const type = nameOf(object, 'Type');
  if (type !== undefined && ACTIVE_TYPES.has(type)) return true;
  const subtype = nameOf(object, 'Subtype');
  if (type === 'Annot' || object.has(PDFName.of('Rect'))) if (subtype !== undefined && ACTIVE_ANNOTS.has(subtype)) return true;
  // An action is a dictionary of type Action, or the /A of an annotation or an outline item, with the actions it chains
  // by /Next (/S alone also names a structure element's role, and an outline item's /Next is its sibling).
  // A structure element's /A is its attributes, not an action: only an annotation's or an outline item's /A is one.
  const acts = type === 'Annot' || object.has(PDFName.of('Rect')) || object.has(PDFName.of('Title'));
  return (type === 'Action' && !actionAllowed(object, 0)) || (acts && !actionAllowed(object.lookup(PDFName.of('A')), 0));
}

/** Null when the final may be stored for these quotes; else why not, by code. */
export async function finalScan(copy: Uint8Array, quotes: readonly string[]): Promise<FinalScanCode | null> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(copy, { updateMetadata: false, throwOnInvalidObject: true });
  } catch {
    return 'unfinished';
  }
  const objects = doc.context.enumerateIndirectObjects().map(([, object]) => object);
  if ([doc.catalog, doc.context.trailerInfo.Info, ...objects].some((object) => isActive(object as PDFObject | undefined))) return 'active';
  return (await checkCopy(copy, quotes)) === null ? null : 'withheld';
}
