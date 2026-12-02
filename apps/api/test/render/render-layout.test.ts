// ============================================================================
// NEWS-RENDER R3a against the real Typst binary: LAYOUT-RENDER and the figures.
//
//   - pieces print by section (cover, front, column, article, flyer, notes,
//     end, filler) and then by position, never by kind or by the order the
//     input lists them; a table takes a section and a position like any piece;
//   - a standing box prints on the cover or the back, by its position;
//   - size: a large piece starts a new page, a small one is half the width;
//   - the members copy prints the Treasurer's report and the membership
//     figures as tables with header cells; the template itself prints neither
//     in a public copy, even if a table reaches it.
// Every name and figure here is made up.
// ============================================================================
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FONTS_DIR, loadCoverage } from '../../src/render/fonts.js';
import { prepareIssue } from '../../src/render/prepare.js';
import { TEMPLATE } from '../../src/render/render.js';
import { DEFAULT_LIMITS, runTypst, typstArgs } from '../../src/render/typst.js';
import { images, para, syntheticEdition, text, tree } from './fixture.js';
import { CREATED, HAVE_TYPST, TYPST, inspect, nodes, realRender, scratchDir, squeeze } from './inspect.js';

type Json = Record<string, unknown>;
const scratch = scratchDir();
afterAll(() => scratch.remove());
const pdfOf = async (input: unknown): Promise<Buffer> => {
  const outcome = await realRender(input, images(), scratch.dir);
  if (outcome.kind !== 'pdf') throw new Error(`refused: ${outcome.code} ${outcome.detail ?? ''}`);
  return outcome.pdf;
};
const piece = (section: string, position: number, title: string, size = 'normal'): Json => ({ section, position, size, title, tree: tree(para(text(`Body of ${title}.`))) });
/** Where each marker first appears in the text, in reading order; -1 where it does not. */
const order = (all: string, markers: readonly string[]): string[] => [...markers].filter((m) => all.includes(m)).sort((a, b) => all.indexOf(a) - all.indexOf(b));
/** The page each marker's first glyph run is on (1-based). */
const pageOf = (seen: Awaited<ReturnType<typeof inspect>>, marker: string): number => seen.items.find((g) => g.str.includes(marker))?.page ?? -1;

describe.skipIf(!HAVE_TYPST)('LAYOUT-RENDER: the renderer places each piece by its section, position and size', () => {
  it('prints by section then position, never by kind or input order; a table takes its place among the pieces', async () => {
    const e = syntheticEdition();
    e['pieces'] = [
      piece('notes', 1, 'Mu Notes'),
      piece('article', 3, 'Zeta Article'),
      piece('front', 5, 'Alpha Front'),
      piece('article', 1, 'Beta Article'),
      piece('column', 1, 'Kappa Column'),
      piece('front', 2, 'Gamma Front'),
      piece('end', 1, 'Omega End'),
      piece('filler', 1, 'Psi Filler'),
    ];
    e['treasurer'] = { ...(e['treasurer'] as Json), section: 'article', position: 2 };
    e['membership'] = { ...(e['membership'] as Json), section: 'front', position: 1 };
    const seen = await inspect(await pdfOf(e));
    const all = squeeze(seen.text).replace(/['’]/g, '');
    expect(order(all, ['MembershipReport', 'GammaFront', 'AlphaFront', 'KappaColumn', 'BetaArticle', 'TreasurersReport', 'ZetaArticle', 'MuNotes', 'EventSummaryList', 'PsiFiller', 'OmegaEnd'])).toEqual([
      'MembershipReport',
      'GammaFront',
      'AlphaFront',
      'KappaColumn',
      'BetaArticle',
      'TreasurersReport',
      'ZetaArticle',
      'MuNotes',
      'EventSummaryList',
      'PsiFiller',
      'OmegaEnd',
    ]);
  });

  it('prints standing boxes on the cover and the back by their positions, with no title', async () => {
    const e = syntheticEdition();
    const box = (section: string, position: number, words: string): Json => ({ section, position, size: 'normal', tree: tree(para(text(words))) });
    e['standing'] = [box('back', 2, 'Back two words.'), box('cover', 2, 'Cover two words.'), box('back', 1, 'Back one words.'), box('cover', 1, 'Cover one words.')];
    const seen = await inspect(await pdfOf(e));
    const all = squeeze(seen.text);
    expect(order(all, ['Coveronewords', 'Covertwowords', 'ExecutiveCommittee', 'BylawsExcerpt', 'Backonewords', 'Backtwowords'])).toEqual([
      'Coveronewords',
      'Covertwowords',
      'ExecutiveCommittee',
      'BylawsExcerpt',
      'Backonewords',
      'Backtwowords',
    ]);
    expect([pageOf(seen, 'Cover one'), pageOf(seen, 'Cover two')]).toEqual([1, 1]);
    expect(pageOf(seen, 'Back one')).toBe(seen.pages);
    expect(pageOf(seen, 'Bylaws Excerpt')).toBeLessThan(seen.pages);
  });

  it('starts a large piece on a new page, and sets a small one in half the width', async () => {
    const e = syntheticEdition();
    e['pieces'] = [piece('front', 1, 'First Normal'), piece('front', 2, 'Second Large', 'large'), piece('front', 3, 'Third Small', 'small'), piece('front', 4, 'Fourth Normal')];
    const seen = await inspect(await pdfOf(e));
    expect(pageOf(seen, 'Second Large')).toBe(pageOf(seen, 'First Normal') + 1);
    // The title's own run (the body says "Body of <title>.", set from the left).
    const right = (marker: string): number => Math.max(...seen.items.filter((g) => g.str.trim() === marker).map((g) => g.x + g.width));
    // The text area's left edge: the page's 0.75 in margin.
    const left = 0.75 * 72;
    // The small box's title is centred in half the text width; the normal one's in the whole width.
    const middle = (marker: string): number => {
      const runs = seen.items.filter((g) => g.str.trim() === marker);
      return (Math.min(...runs.map((g) => g.x)) + right(marker)) / 2;
    };
    const textWidth = seen.size.width - 2 * 0.75 * 72;
    expect(middle('Third Small') - left).toBeLessThan(textWidth * 0.3);
    expect(middle('Fourth Normal') - left).toBeGreaterThan(textWidth * 0.4);
  });
});

describe.skipIf(!HAVE_TYPST)('R3a: the figures print in the members copy, as tables', () => {
  it('prints the Treasurer\'s report and the membership figures with their header cells and amounts in dollars', async () => {
    const seen = await inspect(await pdfOf(syntheticEdition()));
    const all = squeeze(seen.text);
    for (const words of ["Treasurer'sReport", 'January2099', 'Beginningbalance1,234.56', 'Deposits50.00', 'Checksanddeductions75.50', 'Endingbalance1,209.06']) {
      expect(all.replace(/’/g, "'")).toContain(words);
    }
    for (const words of ['MembershipReport', 'Newmembers4', 'Memberswholeft2', 'Totalmembers131']) expect(all).toContain(words);
    const tables = nodes(seen.structure, 'Table');
    expect(tables.length).toBeGreaterThanOrEqual(3);
    // Each table has a header row: Item / Amount, Item / Count.
    expect(all).toContain('ItemAmount');
    expect(all).toContain('ItemCount');
  });

  it('prints a balance below zero in parentheses (S-3), and groups counts as money is grouped (N-5)', async () => {
    const e = syntheticEdition();
    const t = e['treasurer'] as Record<string, unknown>;
    e['treasurer'] = { ...t, beginningCents: -100000, depositsCents: 7, checksCents: 0, endingCents: -99993 };
    e['membership'] = { ...(e['membership'] as Record<string, unknown>), entered: 1234, exited: 0, total: 999999 };
    const all = squeeze((await inspect(await pdfOf(e))).text);
    for (const words of ['Beginningbalance(1,000.00)', 'Deposits0.07', 'Checksanddeductions0.00', 'Endingbalance(999.93)']) expect(all).toContain(words);
    for (const words of ['Newmembers1,234', 'Memberswholeft0', 'Totalmembers999,999']) expect(all).toContain(words);
  });

  it('prints neither table in a public copy, even if the data handed to the template carries them (D5, the template\'s own guard)', async () => {
    const prepared = prepareIssue({ ...syntheticEdition(), treasurer: null, membership: null }, { coverage: loadCoverage(), images: images() });
    const leaked: Json = {
      ...prepared.data,
      audience: 'public',
      treasurer: { section: 'front', position: 2000, period: 'Leaked period', beginningCents: 731911, depositsCents: 4417, checksCents: 919, endingCents: 735409 },
      membership: { section: 'front', position: 2001, period: 'Leaked period', entered: 4413, exited: 2917, total: 6271 },
    };
    const job = mkdtempSync(path.join(scratch.dir, 'raw-'));
    const root = path.join(job, 'root');
    mkdirSync(path.join(root, 'img'), { recursive: true });
    mkdirSync(path.join(job, 'packages'), { mode: 0o555 });
    writeFileSync(path.join(root, 'issue.json'), JSON.stringify(leaked));
    copyFileSync(TEMPLATE, path.join(root, 'issue.typ'));
    for (const [id, bytes] of prepared.images) writeFileSync(path.join(root, 'img', `${id}.png`), bytes);
    const run = await runTypst({ typst: TYPST as string, args: typstArgs({ root, fonts: FONTS_DIR, packages: path.join(job, 'packages'), creationSeconds: CREATED }), cwd: job, limits: DEFAULT_LIMITS });
    rmSync(job, { recursive: true, force: true });
    expect(run.code).toBe(0);
    const all = squeeze((await inspect(run.stdout as Buffer)).text);
    for (const words of ['Leaked', '7,319.11', '7,354.09', '4413', '2917', '6271', 'MembershipReport', "Treasurer'sReport", 'Treasurer’sReport']) expect(all).not.toContain(words);
  });
});
