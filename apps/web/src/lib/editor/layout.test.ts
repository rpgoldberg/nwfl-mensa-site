import { describe, expect, it, vi } from 'vitest';
import { ApiNotFound, ApiUnavailable } from '../api/client';
import { type EditorApi, type EditorItem, EditorRefused, NotAllowed, type PlacedPiece, type SectionName, SignInAgain, type SizeName, VersionChanged } from '../api/editor';
import { ISSUE_LINKS } from './issue';
import { EDITION_SECTIONS, SECTION_WORDS, SIZE_WORDS, STANDING_SECTIONS, layoutRows, planLayout, planStanding, printsLine, runLayoutSave, savedLine, turnWord } from './layout';

const id = (n: number) => `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const E = 'e0000000-0000-4000-8000-00000000000a';
const item = (n: number, extra: Partial<EditorItem> = {}): EditorItem => ({
  id: id(n),
  slug: `piece-${n}`,
  kind: 'article',
  officeId: 'o',
  state: 'published',
  live: { title: `Piece ${n}` } as NonNullable<EditorItem['live']>,
  ...extra,
});
const at = (n: number, section: SectionName, position: number, size: SizeName = 'normal'): PlacedPiece => ({
  item: item(n),
  place: { itemId: id(n), section, position, size },
});
const loose = (n: number): PlacedPiece => ({ item: item(n) });
const fields = (values: Record<string, string>) => (name: string) => values[name];

describe('the words', () => {
  it('names every section and size in plain words, the edition\'s sections in print order', () => {
    expect(EDITION_SECTIONS).toEqual(['cover', 'front', 'column', 'article', 'flyer', 'notes', 'end', 'filler']);
    expect(STANDING_SECTIONS).toEqual(['cover', 'back']);
    expect(SECTION_WORDS).toEqual({
      cover: 'Page 1 (the cover)',
      front: 'Front pages',
      column: 'Columns',
      article: 'Articles',
      flyer: 'Flyer',
      notes: 'Event notes',
      end: 'End pages',
      filler: 'Filler',
      back: 'Back pages',
    });
    expect(SIZE_WORDS).toEqual({ small: 'Small', normal: 'Normal', large: 'Large' });
  });
});

describe('layoutRows (the list the page shows)', () => {
  it('shows each piece with its section, size and title, and which may move up or down within its section', () => {
    const rows = layoutRows([at(1, 'front', 1), at(2, 'front', 2), at(3, 'article', 1), { item: { id: id(4), slug: 'piece-4', kind: 'article', officeId: 'o', state: 'ready', working: { title: 'Waiting piece' } as NonNullable<EditorItem['working']> } }]);
    expect(rows.map((r) => [r.id, r.title, r.section, r.size, r.up, r.down, r.waiting])).toEqual([
      [id(1), 'Piece 1', 'front', 'normal', false, true, false],
      [id(2), 'Piece 2', 'front', 'normal', true, false, false],
      [id(3), 'Piece 3', 'article', 'normal', false, false, false],
      [id(4), 'Waiting piece', 'none', 'normal', false, false, true],
    ]);
  });
});

describe('C1-7: where each piece prints', () => {
  it('says when a saved choice places it (C2)', () => {
    expect(printsLine({ ...loose(1), prints: { section: 'end', turn: 2 }, byChoice: true })).toBe('Placed by your saved choice: it prints in End pages, 2nd there.');
  });

  it('says the turn in plain words', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(turnWord)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th']);
  });

  it('says where a placed piece and a piece not placed yet print, and when the proof does not print one', () => {
    expect(printsLine({ ...at(1, 'front', 1), prints: { section: 'front', turn: 2 } })).toBe('Prints in Front pages, 2nd there.');
    expect(printsLine({ ...loose(2), prints: { section: 'article', turn: 5 } })).toBe('Not placed yet: the site prints it in Articles, 5th there.');
    expect(printsLine(loose(3))).toBe('Not printed in the proof of your copy as it stands.');
  });

  it('gives each row its line', () => {
    expect(layoutRows([{ ...loose(2), prints: { section: 'end', turn: 1 } }]).map((r) => r.prints)).toEqual(['Not placed yet: the site prints it in End pages, 1st there.']);
  });
});

describe('planLayout (the layout form\'s post)', () => {
  const pieces = [at(1, 'front', 1), at(2, 'front', 2), at(3, 'front', 3), at(4, 'article', 1, 'large'), loose(5)];

  it('keeps what was not changed, numbering each section from 1', () => {
    expect(planLayout(pieces, fields({ move: 'save' }))).toEqual({
      ok: true,
      places: [
        { itemId: id(1), section: 'front', position: 1, size: 'normal' },
        { itemId: id(2), section: 'front', position: 2, size: 'normal' },
        { itemId: id(3), section: 'front', position: 3, size: 'normal' },
        { itemId: id(4), section: 'article', position: 1, size: 'large' },
      ],
    });
  });

  it('moves a piece up or down within its section, with buttons (no dragging)', () => {
    const up = planLayout(pieces, fields({ move: `up:${id(3)}` }));
    expect(up.ok && up.places.filter((p) => p.section === 'front').map((p) => p.itemId)).toEqual([id(1), id(3), id(2)]);
    const down = planLayout(pieces, fields({ move: `down:${id(1)}` }));
    expect(down.ok && down.places.filter((p) => p.section === 'front').map((p) => [p.itemId, p.position])).toEqual([
      [id(2), 1],
      [id(1), 2],
      [id(3), 3],
    ]);
    // At either end of its section, it stays.
    const top = planLayout(pieces, fields({ move: `up:${id(1)}` }));
    expect(top.ok && top.places.filter((p) => p.section === 'front').map((p) => p.itemId)).toEqual([id(1), id(2), id(3)]);
    const bottom = planLayout(pieces, fields({ move: `down:${id(4)}` }));
    expect(bottom.ok && bottom.places.find((p) => p.itemId === id(4))?.position).toBe(1);
  });

  it('places a piece in a new section at its end, takes a size, and takes a piece out with "Not placed yet"', () => {
    const plan = planLayout(pieces, fields({ [`section-${id(5)}`]: 'front', [`size-${id(5)}`]: 'small', [`section-${id(2)}`]: 'none', [`section-${id(4)}`]: 'front' }));
    expect(plan).toEqual({
      ok: true,
      places: [
        { itemId: id(1), section: 'front', position: 1, size: 'normal' },
        { itemId: id(3), section: 'front', position: 2, size: 'normal' },
        { itemId: id(4), section: 'front', position: 3, size: 'large' },
        { itemId: id(5), section: 'front', position: 4, size: 'small' },
      ],
    });
  });

  it('applies the form\'s choices before a move', () => {
    const plan = planLayout(pieces, fields({ [`section-${id(5)}`]: 'front', move: `up:${id(5)}` }));
    expect(plan.ok && plan.places.filter((p) => p.section === 'front').map((p) => p.itemId)).toEqual([id(1), id(2), id(5), id(3)]);
  });

  it.each([
    ['a section not on the list', { [`section-${id(1)}`]: 'back' }, 'Choose a section from the list for each piece.'],
    ['a made-up section', { [`section-${id(1)}`]: 'sidebar' }, 'Choose a section from the list for each piece.'],
    ['a size not on the list', { [`size-${id(1)}`]: 'huge' }, 'Choose a size from the list for each piece.'],
    ['a move of a piece not on the page', { move: `up:${id(9)}` }, 'Use the buttons on this page.'],
    ['a move that is no move', { move: 'sideways' }, 'Use the buttons on this page.'],
  ])('refuses %s, saving nothing', (_why, values, error) => {
    expect(planLayout(pieces, fields(values))).toEqual({ ok: false, error });
  });

  it('cannot move an unplaced piece', () => {
    expect(planLayout(pieces, fields({ move: `up:${id(5)}` }))).toEqual({ ok: false, error: 'Choose a section for that piece first.' });
  });
});

describe('planStanding (the standing pieces\' form)', () => {
  const standing = [at(1, 'cover', 1), at(2, 'cover', 2), at(3, 'back', 1)];
  const pages = [item(7, { kind: 'page' }), item(8, { kind: 'page' })];

  it('keeps, moves, takes out and adds pages, each at the end of its section', () => {
    expect(planStanding(standing, pages, fields({ move: `down:${id(1)}`, [`section-${id(3)}`]: 'remove', add: id(8), 'add-section': 'cover' }))).toEqual({
      ok: true,
      places: [
        { itemId: id(2), section: 'cover', position: 1, size: 'normal' },
        { itemId: id(1), section: 'cover', position: 2, size: 'normal' },
        { itemId: id(8), section: 'cover', position: 3, size: 'normal' },
      ],
    });
    const back = planStanding(standing, pages, fields({ add: id(7) }));
    expect(back.ok && back.places.filter((p) => p.section === 'back').map((p) => [p.itemId, p.position])).toEqual([
      [id(3), 1],
      [id(7), 2],
    ]);
  });

  it.each([
    ['a page not offered', { add: id(9) }, 'Choose a page from the list.'],
    ['a section other than the cover or the back', { [`section-${id(1)}`]: 'front' }, 'Choose the cover or the back for each piece.'],
    ['an added page on another section', { add: id(7), 'add-section': 'front' }, 'Choose the cover or the back for each piece.'],
    ['a size not on the list', { [`size-${id(2)}`]: 'tiny' }, 'Choose a size from the list for each piece.'],
    ['a move that is no move', { move: `left:${id(1)}` }, 'Use the buttons on this page.'],
  ])('refuses %s, saving nothing', (_why, values, error) => {
    expect(planStanding(standing, pages, fields(values))).toEqual({ ok: false, error });
  });
});

describe('runLayoutSave (either form\'s save)', () => {
  const READER = { bearer: 'editor.tok-en' };
  const PLACES = [{ itemId: id(1), section: 'front' as const, position: 1, size: 'normal' as const }];
  const api = (saveEditionLayout: unknown, saveStandingPieces: unknown = vi.fn()) => ({ saveEditionLayout, saveStandingPieces }) as unknown as EditorApi;

  it('saves the layout or the standing pieces with the page\'s token, then shows the page again saying so', async () => {
    const layout = vi.fn().mockResolvedValue({});
    const standing = vi.fn().mockResolvedValue({});
    expect(await runLayoutSave(api(layout, standing), READER, E, 'layout', 'tok', PLACES)).toEqual({ redirect: `${ISSUE_LINKS.layout(E)}?saved=layout` });
    expect(layout).toHaveBeenCalledWith(READER, E, 'tok', PLACES);
    expect(await runLayoutSave(api(layout, standing), READER, E, 'standing', 'st', PLACES)).toEqual({ redirect: `${ISSUE_LINKS.layout(E)}?saved=standing` });
    expect(standing).toHaveBeenCalledWith(READER, 'st', PLACES);
  });

  it('says each refusal in words, saving nothing', async () => {
    const run = (error: Error) => runLayoutSave(api(vi.fn().mockRejectedValue(error)), READER, E, 'layout', 'tok', PLACES);
    expect(await runLayoutSave(api(vi.fn()), undefined, E, 'layout', 'tok', PLACES)).toEqual({ status: 401, signIn: true });
    expect(await run(new VersionChanged('SaveEditionLayout'))).toEqual({
      status: 409,
      notice: 'Nothing was saved: someone else changed it since you opened this page. It now shows the layout as it is; make your change again.',
    });
    expect(await run(new EditorRefused('SaveEditionLayout', 'This issue is frozen for print: its layout cannot be changed now'))).toEqual({
      status: 409,
      notice: 'Nothing was saved: This issue is frozen for print: its layout cannot be changed now.',
    });
    expect(await run(new NotAllowed('SaveEditionLayout', 'not permitted'))).toEqual({ status: 403, notice: 'Nothing was saved: only the Newsletter Editor or the Admin can set the layout.' });
    expect(await run(new ApiNotFound('SaveEditionLayout'))).toEqual({ status: 404, gone: true });
    expect(await run(new SignInAgain('SaveEditionLayout'))).toEqual({ status: 401, signIn: true });
    expect(await run(new ApiUnavailable('SaveEditionLayout'))).toEqual({
      status: 503,
      unavailable: true,
      notice: 'Nothing was saved: the site could not reach its records just now. Try again in a few minutes.',
    });
  });
});

describe('savedLine', () => {
  it('says what was saved, only after a save', () => {
    expect(savedLine(new URLSearchParams('saved=layout'))).toBe('The layout is saved.');
    expect(savedLine(new URLSearchParams('saved=standing'))).toBe('The pieces printed in every issue are saved.');
    expect(savedLine(new URLSearchParams('saved=other'))).toBeUndefined();
    expect(savedLine(new URLSearchParams(''))).toBeUndefined();
  });
});
