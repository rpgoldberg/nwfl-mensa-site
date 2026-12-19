// COMPOSE C2: "From now on" on the layout page, the page that shows what a choice does before it is saved, and the list
// of saved choices. Every name is made up.
import { describe, expect, it, vi } from 'vitest';
import { ApiNotFound, ApiUnavailable } from '../api/client';
import { type ChoicePreview, type EditorApi, type EditorItem, EditorRefused, type IssueOrderView, NotAllowed, type PlacedPiece, type PrintedView, type SavedChoiceView, SignInAgain, VersionChanged } from '../api/editor';
import { KEEP_LINKS, REMOVE_NOTE, choiceLine, effectOf, keepRequest, keptPieces, keptSaved, lookKeep, parseKeep, removedLine, replacesLine, runKeep, runRemove, splitPost, spotValue, spotWords, whoseWords } from './choices';
import { planLayout } from './layout';

const id = (n: number) => `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const E = 'e0000000-0000-4000-8000-00000000000a';
const item = (n: number, extra: Partial<EditorItem> = {}): EditorItem => ({ id: id(n), slug: `piece-${n}`, kind: 'announcement', officeId: id(90), state: 'published', live: { title: `Piece ${n}` } as NonNullable<EditorItem['live']>, ...extra });
const placed = (n: number, section: 'front' | 'end', position: number): PlacedPiece => ({ item: item(n), place: { itemId: id(n), section, position, size: 'normal' }, prints: { section, turn: position } });
const loose = (n: number): PlacedPiece => ({ item: item(n), prints: { section: 'front', turn: 9 } });
const fields = (values: Record<string, string>) => (name: string) => values[name];
const READER = { bearer: 'b' } as never;

describe('splitPost: what is for this issue only and what is from now on (C2-1)', () => {
  const pieces = [placed(1, 'front', 1), placed(2, 'front', 2), loose(3)];

  it('with nothing marked, the post is the layout\'s own, untouched', () => {
    const field = fields({ [`section-${id(3)}`]: 'end', [`scope-${id(3)}`]: 'issue', move: 'save' });
    const split = splitPost(pieces, field);
    expect(split).toMatchObject({ ok: true, keep: [], here: true });
    expect(planLayout(pieces, (split as { field: typeof field }).field)).toEqual(planLayout(pieces, field));
  });

  it('takes a marked piece out of the layout\'s save, with the section and size chosen', () => {
    const split = splitPost(pieces, fields({ [`scope-${id(3)}`]: 'keep', [`section-${id(3)}`]: 'end', [`size-${id(3)}`]: 'large', move: 'save' }));
    expect(split).toMatchObject({ ok: true, keep: [{ id: id(3), section: 'end', size: 'large' }], here: false });
    expect(planLayout(pieces, (split as { field: (name: string) => string | undefined }).field)).toEqual(planLayout(pieces, fields({ move: 'save' })));
  });

  it('saves this issue\'s own changes too, when the same post holds both', () => {
    for (const other of [{ [`size-${id(1)}`]: 'small' }, { [`section-${id(2)}`]: 'end' }, { move: `down:${id(1)}` }]) {
      expect(splitPost(pieces, fields({ move: 'save', [`scope-${id(3)}`]: 'keep', ...other })), JSON.stringify(other)).toMatchObject({ ok: true, here: true });
    }
  });

  it('never moves a marked piece in this issue: the next page asks where it goes', () => {
    const split = splitPost(pieces, fields({ [`scope-${id(2)}`]: 'keep', move: `up:${id(2)}` }));
    expect(split).toMatchObject({ ok: true, keep: [{ id: id(2), section: 'front', size: 'normal' }], here: false });
    expect((split as { field: (name: string) => string | undefined }).field('move')).toBe('save');
  });

  it('takes the section a piece prints in when none is chosen, and refuses one that has neither, or a made-up value', () => {
    expect(splitPost(pieces, fields({ [`scope-${id(3)}`]: 'keep', [`section-${id(3)}`]: 'none', [`size-${id(3)}`]: 'small' }))).toMatchObject({ keep: [{ section: 'front', size: 'small' }] });
    const unprinted = [{ item: item(4) }];
    expect(splitPost(unprinted, fields({ [`scope-${id(4)}`]: 'keep' }))).toEqual({ ok: false, error: 'Choose a section for "Piece 4" first.' });
    expect(splitPost(pieces, fields({ [`scope-${id(3)}`]: 'keep', [`section-${id(3)}`]: 'back' }))).toMatchObject({ ok: false });
    expect(splitPost(pieces, fields({ [`scope-${id(3)}`]: 'keep', [`size-${id(3)}`]: 'huge' }))).toMatchObject({ ok: false });
    expect(splitPost(pieces, fields({ [`scope-${id(3)}`]: 'always' }))).toMatchObject({ ok: false });
  });
});

describe('the preview page\'s address and form', () => {
  const asked = [{ id: id(3), section: 'end', size: 'large' }, { id: id(1), section: 'front', size: 'normal' }] as const;

  it('carries every marked piece, the first one first, and reads back what it wrote', () => {
    const url = new URL(KEEP_LINKS.keep(E, asked), 'https://example.org');
    expect(url.pathname).toBe(`/officer-area/issues/${E}/keep`);
    expect(keptPieces(url.searchParams.getAll('piece'))).toEqual(asked);
    const chosen = new URL(KEEP_LINKS.keep(E, asked, { chosen: { whose: 'kind', at: 'kind:minutes' }, saved: true, last: id(7) }), 'https://example.org').searchParams;
    expect([chosen.get('for'), chosen.get('at'), chosen.get('saved'), chosen.get('last')]).toEqual(['kind', 'kind:minutes', '1', id(7)]);
  });

  it('refuses an address with no piece, or one it cannot read', () => {
    for (const bad of [[], ['x'], [`${id(1)}.back.normal`], [`${id(1)}.end.huge`], [`${id(1)}.end`], Array.from({ length: 41 }, () => `${id(1)}.end.normal`)]) expect(keptPieces(bad), JSON.stringify(bad)).toBeUndefined();
  });

  it('asks for the one office unless every office is chosen, and passes the place in the section on', () => {
    const piece = { id: id(3), section: 'end', size: 'large' } as const;
    expect(keepRequest(item(3), piece, parseKeep(fields({})))).toEqual({ kind: 'announcement', officeId: id(90), section: 'end', size: 'large' });
    expect(keepRequest(item(3), piece, parseKeep(fields({ for: 'kind', at: 'first' })))).toEqual({ kind: 'announcement', officeId: '', section: 'end', size: 'large', spot: { at: 'first' } });
    expect(keepRequest(item(3), piece, parseKeep(fields({ at: 'usual' }))).spot).toEqual({ at: 'usual' });
    expect(keepRequest(item(3), piece, parseKeep(fields({ at: 'kind:minutes' }))).spot).toEqual({ at: 'kind', kind: 'minutes' });
    expect(keepRequest(item(3), piece, parseKeep(fields({ at: `choice:${id(7)}` }))).spot).toEqual({ at: 'choice', id: id(7), kind: 'announcement', officeTitle: '' });
    // F9: a name every object carries is no kind either.
    for (const at of ['', 'kind:poem', 'choice:x', 'sideways', 'kind:__proto__', 'kind:constructor', 'kind:toString', 'kind:hasOwnProperty']) expect(keepRequest(item(3), piece, parseKeep(fields({ at }))).spot, at).toBeUndefined();
  });

  it('writes each spot as the value it reads', () => {
    expect([{ at: 'usual' }, { at: 'first' }, { at: 'kind', kind: 'minutes' }, { at: 'choice', id: id(7), kind: 'article', officeTitle: '' }].map((s) => spotValue(s as never))).toEqual(['usual', 'first', 'kind:minutes', `choice:${id(7)}`]);
  });
});

describe('the words (C2-6, C2-13)', () => {
  it('says whose pieces a choice is for, and where and how big they print', () => {
    expect(whoseWords('announcement', '')).toBe('Announcements');
    expect(whoseWords('announcement', 'Events Officer')).toBe('Announcements from the Events Officer');
    const choice: SavedChoiceView = { id: id(1), kind: 'announcement', officeId: id(90), officeTitle: 'Events Officer', section: 'front', size: 'small', spot: { at: 'kind', kind: 'minutes' } };
    expect(choiceLine(choice)).toBe('Announcements from the Events Officer: Front pages, after the minutes, small size.');
    expect(choiceLine({ ...choice, officeTitle: '', spot: { at: 'first' } })).toBe('Announcements: Front pages, first there, small size.');
    expect(spotWords({ at: 'usual' })).toBe('in the usual place');
    expect(spotWords({ at: 'choice', id: id(2), kind: 'article', officeTitle: 'Secretary' })).toBe('after the news articles from the Secretary');
    expect(spotWords({ at: 'choice', id: id(2), kind: 'president_report', officeTitle: '' })).toBe("after the President's report");
  });

  it('says what was done after a redirect', () => {
    expect(keptSaved(new URLSearchParams('saved=kept'))).toBe('Saved. The site uses this choice from now on, in every issue not frozen yet.');
    expect(keptSaved(new URLSearchParams('saved=layout'))).toBeUndefined();
    expect(removedLine(new URLSearchParams('removed=1'))).toBe('The choice is removed. Its pieces go back to where they printed without it. If a signed-off issue changes, it needs a new sign-off.');
    expect(REMOVE_NOTE).toBe('Removing one changes every issue not frozen yet. If a signed-off issue changes, it needs a new sign-off.');
    expect(keptSaved(new URLSearchParams('saved=already'))).toBe('This choice is already saved.');
    expect(removedLine(new URLSearchParams())).toBeUndefined();
  });
});

describe('effectOf: an issue before and after (C2-5)', () => {
  const piece = (title: string, section: PrintedView['section'], turn: number, size: PrintedView['size'] = 'normal'): PrintedView => ({ itemId: title, title, section, turn, size });
  const order = (before: PrintedView[], after: PrintedView[], extra: Partial<IssueOrderView> = {}): IssueOrderView => ({ edition: { id: E, slug: '2030-02', title: 'Made-up issue', volume: 0, issueNumber: 0, status: 'planning' }, before, after, keepOwnPlace: 0, notShown: 0, ...extra });

  it('shows each section that changes, whole, as it is and as it would be', () => {
    const effect = effectOf(order([piece('A', 'front', 1), piece('B', 'front', 2), piece('C', 'end', 1)], [piece('B', 'front', 1), piece('A', 'front', 2), piece('C', 'end', 1)]));
    expect(effect).toEqual({ changes: true, sections: [{ section: 'Front pages', before: ['A', 'B'], after: ['B', 'A'] }], notes: [] });
  });

  it('shows a section left empty, a change of size alone, and "Minutes to come"', () => {
    const effect = effectOf(order([piece('A', 'front', 1), { ...piece('Minutes', 'front', 2), itemId: '' }], [{ ...piece('Minutes', 'front', 1), itemId: '' }, piece('A', 'end', 1, 'large')]));
    expect(effect.sections).toEqual([
      { section: 'Front pages', before: ['A', 'Minutes to come'], after: ['Minutes to come'] },
      { section: 'End pages', before: [], after: ['A (large)'] },
    ]);
    expect(effectOf(order([piece('A', 'front', 1)], [piece('A', 'front', 1, 'small')])).sections).toEqual([{ section: 'Front pages', before: ['A'], after: ['A (small)'] }]);
  });

  it('says when nothing changes, and which pieces it leaves alone or cannot show', () => {
    const same = [piece('A', 'front', 1)];
    expect(effectOf(order(same, same))).toEqual({ changes: false, sections: [], notes: [] });
    expect(effectOf(order(same, same, { keepOwnPlace: 1, notShown: 1 })).notes).toEqual([
      '1 piece keeps the place you gave it in this issue. To move it here too, use "This issue only".',
      '1 piece of this issue is not in your copy, so it is not shown here.',
    ]);
    expect(effectOf(order(same, same, { keepOwnPlace: 2, notShown: 3 })).notes).toEqual([
      '2 pieces keep the place you gave them in this issue. To move them here too, use "This issue only".',
      '3 pieces of this issue are not in your copy, so they are not shown here.',
    ]);
  });
});

describe('lookKeep: the page never loses its form (F4)', () => {
  const piece = { id: id(3), section: 'front', size: 'normal' } as const;
  const seen = { token: 't' } as ChoicePreview;
  const looking = (...answers: (ChoicePreview | Error)[]) => {
    const preview = vi.fn(() => {
      const answer = answers.shift() as ChoicePreview | Error;
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    });
    return { api: { previewLayoutPreference: preview } as unknown as EditorApi, preview };
  };
  const chosen = { whose: 'kind', at: 'kind:announcement' } as const;

  it('shows the choice as asked', async () => {
    const { api, preview } = looking(seen);
    expect(await lookKeep(api, READER, E, item(3), piece, chosen)).toEqual({ preview: seen });
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it('when the place is no longer offered: the places there are now, for the same pieces, and why', async () => {
    const { api, preview } = looking(new EditorRefused('x', 'That place is gone.'), seen);
    expect(await lookKeep(api, READER, E, item(3), piece, chosen)).toEqual({ preview: seen, lost: 'That place is gone.' });
    expect(preview).toHaveBeenLastCalledWith(READER, E, { kind: 'announcement', officeId: '', section: 'front', size: 'normal' });
  });

  it('passes on a refusal that is not about the place, and any other failure', async () => {
    const frozen = new EditorRefused('x', 'This issue is frozen.');
    await expect(lookKeep(looking(frozen, frozen).api, READER, E, item(3), piece, chosen)).rejects.toBe(frozen);
    const plain = looking(frozen);
    await expect(lookKeep(plain.api, READER, E, item(3), piece, { whose: 'kind', at: '' })).rejects.toBe(frozen);
    expect(plain.preview).toHaveBeenCalledTimes(1);
    await expect(lookKeep(looking(new ApiUnavailable('x')).api, READER, E, item(3), piece, chosen)).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('saving and removing', () => {
  const change = { kind: 'announcement', officeId: '', section: 'end', size: 'normal' } as const;
  const api = (call: 'saveLayoutPreference' | 'removeLayoutPreference', answer: () => Promise<unknown>) => ({ [call]: vi.fn(answer) }) as unknown as EditorApi;
  const outcomes = [
    [new VersionChanged('x'), 409],
    [new EditorRefused('x', 'This issue is frozen for print'), 409],
    [new NotAllowed('x'), 403],
    [new ApiUnavailable('x'), 503],
  ] as const;

  it('sends the choice with the preview\'s token, then says it is saved, or shows the next one', async () => {
    const saving = api('saveLayoutPreference', () => Promise.resolve(id(7)));
    expect(await runKeep(saving, READER, E, change, 'tok', [])).toEqual({ redirect: `/officer-area/issues/${E}/layout?saved=kept` });
    expect(saving.saveLayoutPreference).toHaveBeenCalledWith(READER, E, change, 'tok');
    expect(await runKeep(saving, READER, E, change, 'tok', [{ id: id(1), section: 'front', size: 'normal' }])).toEqual({ redirect: `/officer-area/issues/${E}/keep?piece=${id(1)}.front.normal&saved=1&last=${id(7)}` });
  });

  it('the same choice sent twice: the second says it is already saved, only when the API lists exactly that choice (F7)', async () => {
    const sent = { ...change, spot: { at: 'kind', kind: 'minutes' } } as const;
    const stored: SavedChoiceView = { ...sent, id: id(7), officeTitle: '' };
    const twice = (choices: SavedChoiceView[] | Error) =>
      ({
        saveLayoutPreference: vi.fn(() => Promise.reject(new VersionChanged('x'))),
        listLayoutPreferences: vi.fn(() => (choices instanceof Error ? Promise.reject(choices) : Promise.resolve({ choices, token: 't' }))),
      }) as unknown as EditorApi;
    expect(await runKeep(twice([stored]), READER, E, sent, 'tok', [])).toEqual({ redirect: `/officer-area/issues/${E}/layout?saved=already` });
    expect(await runKeep(twice([stored]), READER, E, sent, 'tok', [{ id: id(1), section: 'front', size: 'normal' }])).toEqual({ redirect: `/officer-area/issues/${E}/keep?piece=${id(1)}.front.normal&saved=1&last=${id(7)}` });
    const others: (SavedChoiceView[] | Error)[] = [
      [], [{ ...stored, kind: 'article' }], [{ ...stored, officeId: id(90) }], [{ ...stored, section: 'front' }], [{ ...stored, size: 'small' }], [{ ...stored, spot: { at: 'first' } }], [{ ...stored, spot: { at: 'kind', kind: 'page' } }], new ApiUnavailable('x'),
    ];
    for (const other of others) expect(await runKeep(twice(other), READER, E, sent, 'tok', []), JSON.stringify(other)).toMatchObject({ status: 409, notice: expect.stringMatching(/^Nothing is saved yet\. Something changed/) as string });
    // With no place said, nothing can be told to be the same.
    expect(await runKeep(twice([stored]), READER, E, change, 'tok', [])).toMatchObject({ status: 409 });
  });

  it('says when a choice takes the place of the one saved just before it (F10)', () => {
    const now = { id: id(7), kind: 'announcement', officeTitle: 'Events Officer' } as SavedChoiceView;
    expect(replacesLine(now, id(7))).toBe('This replaces the choice you just saved for announcements from the Events Officer.');
    expect(replacesLine({ ...now, kind: 'president_report', officeTitle: '' }, id(7))).toBe("This replaces the choice you just saved for the President's report.");
    for (const last of [null, '', id(8)]) expect(replacesLine(now, last), String(last)).toBeUndefined();
    expect(replacesLine({ ...now, id: '' }, '')).toBeUndefined();
  });

  it('says plainly that nothing was saved, or removed, and why', async () => {
    for (const [error, status] of outcomes) {
      const kept = await runKeep(api('saveLayoutPreference', () => Promise.reject(error)), READER, E, change, 'tok', []);
      expect(kept, error.name).toMatchObject({ status });
      expect((kept as { notice: string }).notice, error.name).toMatch(/^Nothing (is|was) saved/);
      const removed = await runRemove(api('removeLayoutPreference', () => Promise.reject(error)), READER, id(1), 'tok');
      expect(removed, error.name).toMatchObject({ status });
      expect((removed as { notice: string }).notice, error.name).toMatch(/^Nothing was removed/);
    }
    expect(await runKeep(api('saveLayoutPreference', () => Promise.reject(new ApiNotFound('x'))), READER, E, change, 't', [])).toMatchObject({ status: 404, gone: true });
    expect(await runRemove(api('removeLayoutPreference', () => Promise.reject(new ApiNotFound('x'))), READER, id(1), 't')).toMatchObject({ status: 409, notice: 'Nothing was removed: that choice is already gone.' });
    for (const run of [runKeep(api('saveLayoutPreference', () => Promise.reject(new SignInAgain('x'))), READER, E, change, 't', []), runKeep(api('saveLayoutPreference', () => Promise.resolve()), undefined, E, change, 't', []), runRemove(api('removeLayoutPreference', () => Promise.reject(new SignInAgain('x'))), READER, id(1), 't'), runRemove(api('removeLayoutPreference', () => Promise.resolve()), undefined, id(1), 't')]) {
      expect(await run).toEqual({ status: 401, signIn: true });
    }
  });

  it('removes with the list\'s token, and goes back to the list', async () => {
    const removing = api('removeLayoutPreference', () => Promise.resolve());
    expect(await runRemove(removing, READER, id(1), 'tok')).toEqual({ redirect: '/officer-area/issues/choices?removed=1' });
    expect(removing.removeLayoutPreference).toHaveBeenCalledWith(READER, id(1), 'tok');
  });
});
