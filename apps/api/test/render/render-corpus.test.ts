// ============================================================================
// NEWS-RENDER item 1: the adversarial corpus through the real renderer, exact.
// The committed corpus (corpus/cases.json): the 55 text cases of the S1
// challenge, 10 cases in Typst's own syntax (#image, #read, #eval, $..$,
// *..*, = heading, #set, #import @preview, a file: link, #sys.inputs), and
// bidi, C0/C1 controls, emoji, CJK, combining marks, RTL and a lone
// surrogate; with a 5,000-character word and a 100k-character paragraph made
// here (that one 100,000 characters with its markers). Each case goes into each of 10 fields, one case and field per render,
// between markers. Pass, every render:
//   - it compiles (a PDF, under --pdf-standard ua-1);
//   - each occurrence of the field between the markers equals the stored
//     text after the defined normalisation (prepare.ts forPrint: controls and
//     bidi controls removed, a [U+XXXX] marker for a character no font
//     draws), whitespace and default-ignorable characters ignored (a joiner
//     or variation selector has no glyph, so no PDF text holds it), both
//     sides in Unicode NFC (a shaper may compose e + U+0301 into one glyph);
//   - the images painted are the masthead only, and every link is one the
//     data holds.
// Every name and value here is made up.
// ============================================================================
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { loadCoverage } from '../../src/render/fonts.js';
import { forPrint } from '../../src/render/prepare.js';
import { MASTHEAD_ID, images, para, text, tree } from './fixture.js';
import { HAVE_TYPST, between, catalogue, inspect, realRender, scratchDir, squeeze } from './inspect.js';

const A = 'QQA';
const Z = 'QQZ';
const EVENT_URL = 'https://e.example/?a=1&b=2';
const coverage = loadCoverage();
const cases: Array<[string, string]> = [
  ...(JSON.parse(readFileSync(new URL('./corpus/cases.json', import.meta.url), 'utf8')) as Array<[string, string]>),
  ['n_word5000', `L${'x'.repeat(5000)}`],
  // 100,000 characters with its markers: the most one stored string holds (prepare.ts MAX_STRING, tree.ts MAX_TEXT).
  ['n_para100k', Array.from({ length: 12_500 }, (_, i) => `word${String(i % 1000).padStart(3, '0')}`).join(' ').slice(0, 100_000 - `${A}  ${Z}`.length)],
];

type Json = Record<string, unknown>;
type Field = 'paragraph' | 'heading' | 'listItem' | 'eventTitle' | 'venue' | 'location' | 'holder' | 'treasurerPeriod' | 'candidate' | 'puzzle';
/** How often each field prints: an event's title, venue and location appear in the summary and the calendar. */
const OCCURRENCES: Record<Field, number> = { paragraph: 1, heading: 1, listItem: 1, eventTitle: 2, venue: 2, location: 2, holder: 1, treasurerPeriod: 1, candidate: 1, puzzle: 1 };
const FIELDS = Object.keys(OCCURRENCES) as Field[];

function edition(field: Field, value: string): Json {
  const marked = `${A} ${value} ${Z}`;
  const at = (f: Field, plain: string): string => (f === field ? marked : plain);
  return {
    schema: 'issue-render/1',
    audience: 'members',
    edition: { masthead: 'Pensa Mensa', title: 'Corpus 2099', volume: 1, issueNumber: 1, calendarMonths: [{ year: 2099, month: 2 }], mastheadImage: MASTHEAD_ID },
    standing: [],
    offices: [{ title: 'President', holders: [at('holder', 'Quill Ambersmith')] }],
    pieces: [
      {
        slot: 'general',
        title: 'Corpus piece',
        tree: tree(
          { type: 'heading', level: 2, children: [text(at('heading', 'A heading'))] },
          para(text(at('paragraph', 'A paragraph.'))),
          { type: 'list', ordered: false, items: [[para(text(at('listItem', 'An item')))]] },
        ),
      },
    ],
    treasurer: { period: at('treasurerPeriod', 'January 2099'), beginningCents: 100, depositsCents: 0, checksCents: 0, endingCents: 100 },
    events: [{ date: '2099-02-03', time: '6:00 PM', title: at('eventTitle', 'Games Night'), venue: at('venue', 'The Copper Kettle'), location: at('location', 'Niceville'), phone: '', url: EVENT_URL }],
    puzzle: { tree: tree(para(text(at('puzzle', 'A riddle.')))) },
    ballot: { title: 'Ballot', rows: [{ position: 'President', name: at('candidate', 'Quill Ambersmith') }] },
  };
}

const scratch = scratchDir();
afterAll(() => scratch.remove());
const nfc = (s: string): string => squeeze(s.normalize('NFC'));

describe.skipIf(!HAVE_TYPST)('item 1: the corpus, in every field, exact', () => {
  it('has the cases the plan names', () => {
    expect(cases.length).toBeGreaterThanOrEqual(65 + 8);
  });

  describe.each(cases)('%s', (_name, value) => {
    it.each(FIELDS)('in %s', async (field) => {
      const outcome = await realRender(edition(field, value), images(), scratch.dir);
      if (outcome.kind !== 'pdf') throw new Error(`refused: ${outcome.code} ${outcome.detail ?? ''}`);
      const seen = await inspect(outcome.pdf);
      const got = between(seen.text, A, Z);
      expect(got, 'occurrences').toHaveLength(OCCURRENCES[field]);
      const want = nfc(forPrint(coverage, value));
      for (const occurrence of got) expect(nfc(occurrence)).toBe(want);
      expect(seen.images, 'images: the masthead only').toBe(1);
      for (const link of seen.links) expect([EVENT_URL]).toContain(link);
      // S8: every font in the PDF is a vendored one.
      for (const font of (await catalogue(outcome.pdf)).fonts) expect(font.name.replace(/^[A-Z]{6}\+/, ''), 'font').toMatch(/^(AtkinsonHyperlegible|Lexend|DejaVuSans|NotoEmoji)/);
    });
  });
});
