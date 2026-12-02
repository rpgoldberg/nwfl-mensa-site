// ============================================================================
// The site's one text-control rule (NEWS-RENDER N3, A2): the save path
// refuses these characters in body text, titles and summaries (PR2a reuses
// refusedCharacter; links/urls.ts CONTROL is the URL rule), and the renderer
// removes them as its backstop for anything stored before (normaliseText).
//
//   Refused: every C0 and C1 control (Unicode Cc) but tab and newline; the
//   bidi embeddings and overrides U+202A-202E and the isolates U+2066-2069.
//
// Decided explicitly:
//   - the bidi marks U+200E, U+200F and U+061C are allowed: alone they
//     reorder nothing;
//   - the joiners U+200C and U+200D are allowed: emoji sequences and some
//     scripts need them;
//   - U+2028 and U+2029 are allowed: Typst sets them as line breaks;
//   - U+FEFF is allowed at save (a Word paste can carry it) and removed at
//     render: Typst refuses it in a PDF/UA document.
//   - the Unicode tag characters U+E0000-E007F (N8) are allowed at save and
//     removed at render: invisible on the page, they would sit in the PDF's
//     text layer. A subdivision flag (black flag and tags) prints as the
//     black flag.
// ============================================================================

const REFUSED = /(?![\t\n])\p{Cc}|[\u202a-\u202e\u2066-\u2069]/u;
const REMOVED = /(?![\t\n])\p{Cc}|[\u202a-\u202e\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/** The code point of the first character the save rule refuses in `text`, or null. */
export function refusedCharacter(text: string): number | null {
  const match = REFUSED.exec(text);
  return match === null ? null : (match[0].codePointAt(0) as number);
}

/** `text` as the renderer prints it: the refused characters and U+FEFF removed, everything else kept. */
export function normaliseText(text: string): string {
  return text.replace(REMOVED, '');
}
