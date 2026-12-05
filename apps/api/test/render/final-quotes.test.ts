// ============================================================================
// NEWS-RENDER R5b-1 fix round 1 (S-1): the public final's quotes hold every
// text the members copy prints and the public copy does not: each text leaf
// (a link's words and its target among them), a picture's alt text, a
// members-only event's title, time, place and URL, and the Treasurer's and the
// membership tables as printed. Each class is proved the way the fault would
// show: the MEMBERS input rendered as the public final with the real Typst,
// then read by the gate's own whole-file check with those quotes: refused.
// Every name and figure here is made up.
// ============================================================================
import { describe, expect, it } from 'vitest';
import { textReply } from '../../src/pdf/gate-text.js';
import { finalQuotes } from '../../src/render/finals.js';
import type { IssueRenderInput } from '../../src/render/issue-input.js';
import { para, syntheticEdition, text, tree } from './fixture.js';
import { HAVE_TYPST, realRender, scratchDir } from './inspect.js';

type Json = Record<string, unknown>;
const heading = (...children: Json[]): Json => ({ type: 'heading', level: 2, children });

/** A members input and the public input it would print, which lacks only what `edit` adds to the members one. */
function pair(edit: (members: Json) => void): { members: IssueRenderInput; pub: IssueRenderInput } {
  const base = syntheticEdition();
  base['treasurer'] = null;
  base['membership'] = null;
  base['puzzle'] = null;
  base['ballot'] = null;
  const pub = JSON.parse(JSON.stringify(base)) as Json;
  pub['audience'] = 'public';
  const members = JSON.parse(JSON.stringify(base)) as Json;
  edit(members);
  return { members: members as unknown as IssueRenderInput, pub: pub as unknown as IssueRenderInput };
}

const piece = (title: string, ...blocks: unknown[]) => (m: Json) =>
  void (m['pieces'] as Json[]).push({ section: 'article', position: 9, size: 'normal', title, tree: tree(...(blocks as Json[])), pictures: [] });
const event = (fields: Json) => (m: Json) =>
  void (m['events'] as Json[]).push({ date: '2099-02-20', time: '', title: '', venue: '', location: '', phone: '', url: '', ...fields });

const CASES: Array<[string, (m: Json) => void, string]> = [
  ['a plain members-only paragraph (control)', piece('Members Bulletin Board', para(text('Ring the Fernhollow gate bell at the back door.'))), 'Fernhollow gate bell'],
  ['a link’s words, in a members-only piece with a short title', piece('Notes', para(text('Ring the bell, then '), { type: 'link', href: 'https://example.com/map', children: [text('follow the Fernhollow map')] }, text('.'))), 'follow the Fernhollow map'],
  ['a link’s target', piece('Notes', para({ type: 'link', href: 'https://example.com/fernhollow-members-map', children: [text('the map')] })), 'https://example.com/fernhollow-members-map'],
  ['a members-only event’s URL', event({ time: '7:00 PM', title: 'Gala', url: 'https://zoom.example/j/88417?pwd=Fernhollowsecret' }), 'https://zoom.example/j/88417?pwd=Fernhollowsecret'],
  ['a members-only event’s title and place', event({ time: '7:00 PM', title: 'Fernhollow Supper Club', venue: 'Larkspur Hall', location: 'Madeupville' }), 'Fernhollow Supper Club'],
  ['the Treasurer’s table', (m) => void (m['treasurer'] = { section: 'front', position: 2000, period: 'January 2099', beginningCents: 9876543, depositsCents: 5000, checksCents: 7550, endingCents: 9873993 }), '98,765.43'],
  ['the membership table', (m) => void (m['membership'] = { section: 'front', position: 2001, period: 'January 2099', entered: 4, exited: 2, total: 131 }), 'Membership Report'],
];

describe('the public final’s quotes, each class of members-only text', () => {
  it.each(CASES)('%s is quoted', (_what, edit, needle) => {
    const { members, pub } = pair(edit);
    expect(finalQuotes({ members, public: pub }, { members: [], public: [] }).public).toContainEqual(expect.stringContaining(needle));
  });
});

describe.skipIf(!HAVE_TYPST)('the members input printed as the public final, read by the gate with those quotes', () => {
  it.each(CASES)('%s: refused', async (_what, edit) => {
    const { members, pub } = pair(edit);
    const quotes = finalQuotes({ members, public: pub }, { members: [], public: [] }).public;
    const scratch = scratchDir();
    try {
      const out = await realRender(members, [], scratch.dir);
      if (out.kind !== 'pdf') throw new Error(`render refused: ${out.code}`);
      const reading = await textReply({ kind: 'text', copy: out.pdf, quotes, whole: true });
      expect('code' in reading ? reading.code : 'passed').toBe('withheld');
      // And the public input printed as it should be passes the same check.
      const sound = await realRender(pub, [], scratch.dir);
      if (sound.kind !== 'pdf') throw new Error(`render refused: ${sound.code}`);
      expect('pages' in (await textReply({ kind: 'text', copy: sound.pdf, quotes, whole: true }))).toBe(true);
    } finally {
      scratch.remove();
    }
  }, 120_000);
});

// Fix round 2 (RB-1, A31): a quote is members-only only if the public copy does not legitimately carry its text: the
// public input's printed text, the template's own strings and the metadata the renderer writes. A SOUND public final
// (rendered from the public input) is stored; each member-only class above is still refused.
describe.skipIf(!HAVE_TYPST)('a sound public final, when members-only text is also text the public copy carries', () => {
  const run = (words: string) => piece('Holiday Party Plans', para(text('Join the '), text(words, { bold: true }), text(' party at the Larchmont clubhouse.')));
  const SOUND: Array<[string, (m: Json) => void]> = [
    ['a bold run that is the PDF’s author', run('Northwest Florida Mensa')],
    ['a bold run that is a box title the template prints', run('Executive Committee')],
    ['a bold run that is the masthead', run('Pensa Mensa')],
    ['a bold run that is a month the calendar prints', run('February')],
    ['a whole block that is the PDF’s author', piece('Members Corner', para(text('Northwest Florida Mensa')))],
    ['a piece title that is a box title the template prints', piece('Executive Committee', para(text('Zz.')))],
    ['a heading that is the masthead', piece('Members Corner', heading(text('Pensa Mensa')))],
    ['a block that is the volume line', piece('Members Corner', para(text('Volume 99, Issue 1')))],
  ];
  it.each(SOUND)('%s: the public final is stored', async (_what, edit) => {
    const { members, pub } = pair(edit);
    const quotes = finalQuotes({ members, public: pub }, { members: [], public: [] }).public;
    const scratch = scratchDir();
    try {
      const out = await realRender(pub, [], scratch.dir);
      if (out.kind !== 'pdf') throw new Error(`render refused: ${out.code}`);
      const reading = await textReply({ kind: 'text', copy: out.pdf, quotes, whole: true });
      expect('code' in reading ? reading.code : 'passed').toBe('passed');
    } finally {
      scratch.remove();
    }
  }, 120_000);

  it('still refuses the members input as the public final when the block around such a run is members-only', async () => {
    const { members, pub } = pair(run('Northwest Florida Mensa'));
    const quotes = finalQuotes({ members, public: pub }, { members: [], public: [] }).public;
    expect(quotes).toContainEqual(expect.stringContaining('Join the Northwest Florida Mensa party at the Larchmont clubhouse.'));
    expect(quotes).not.toContain('Northwest Florida Mensa');
    const scratch = scratchDir();
    try {
      const out = await realRender(members, [], scratch.dir);
      if (out.kind !== 'pdf') throw new Error(`render refused: ${out.code}`);
      const reading = await textReply({ kind: 'text', copy: out.pdf, quotes, whole: true });
      expect('code' in reading ? reading.code : 'passed').toBe('withheld');
    } finally {
      scratch.remove();
    }
  }, 120_000);
});
