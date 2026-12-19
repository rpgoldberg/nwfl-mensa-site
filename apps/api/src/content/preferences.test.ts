// COMPOSE C2: the Editor's saved choices as pure rules. A choice is for a kind of piece, or a kind from one office (the
// office one wins); it holds a section, an order there and a size. Its order is kept as a rank on one scale with the
// site's usual kinds, so a choice moves only its own pieces, and taking it away leaves every other piece in the order it
// had. With no choice, nothing is sorted: the positions are today's. Every value is made up.
import { describe, expect, it } from 'vitest';
import { type ChoiceRow, type SavedChoice, type Section, choiceFor, placeFor, unplacedOrder, usualRank } from '../render/issue-input.js';
import { type Change, type Where, spotsOf, whereOf, withChoice } from './preferences.js';

const SECRETARY = '00000000-0000-4000-8000-0000000000a1';
const EVENTS = '00000000-0000-4000-8000-0000000000a2';
const KINDS = ['president_report', 'announcement', 'article', 'treasurer_summary', 'document', 'page', 'minutes'];
const SECTIONS: Section[] = ['cover', 'front', 'column', 'article', 'flyer', 'notes', 'end', 'filler'];

let n = 0;
const nextId = (): string => `10000000-0000-4000-8000-${String((n += 1)).padStart(12, '0')}`;
const change = (kind: string, office_id: string | null, section: Section, where: Where, size: 'small' | 'normal' | 'large' = 'normal'): Change => ({ kind, office_id, section, size, where });
const save = (rows: readonly ChoiceRow[], c: Change): ChoiceRow[] => {
  const done = withChoice(rows, c, nextId());
  if (!done.ok) throw new Error(done.why);
  return done.rows;
};

/** A removal: the one row gone, every other as it is. */
const withoutChoice = (rows: readonly ChoiceRow[], id: string): ChoiceRow[] => rows.filter((row) => row.id !== id);

interface Item {
  name: string;
  kind: string;
  office: string;
}
/** The unplaced pieces of each section in print order, by the rule the proof uses. */
function printed(items: readonly Item[], choices: readonly SavedChoice[]): Record<string, string[]> {
  const chosen = items.map((item) => choiceFor(choices, item.kind, item.office));
  const order = unplacedOrder(items.map((item, i) => ({ kind: item.kind, choice: chosen[i] })));
  const at = items.map((item, i) => ({ item, ...placeFor(item.kind, order[i] as number, undefined, chosen[i]) }));
  const out: Record<string, string[]> = {};
  for (const entry of at.sort((a, b) => a.position - b.position)) (out[entry.section] ??= []).push(entry.item.name);
  return out;
}
const ISSUE: Item[] = [
  { name: 'president', kind: 'president_report', office: 'p' },
  { name: 'notice-events', kind: 'announcement', office: EVENTS },
  { name: 'notice-secretary', kind: 'announcement', office: SECRETARY },
  { name: 'story', kind: 'article', office: 'p' },
  { name: 'summary', kind: 'treasurer_summary', office: 't' },
  { name: 'paper', kind: 'document', office: 'p' },
  { name: 'minutes', kind: 'minutes', office: SECRETARY },
];

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('which choice a piece follows (C2-2, C2-3)', () => {
  const all = save([], change('announcement', null, 'end', { at: 'first' }));
  const both = save(all, change('announcement', SECRETARY, 'column', { at: 'first' }, 'small'));

  it('the office one before the one for the kind, and none for another kind', () => {
    expect(choiceFor(both, 'announcement', SECRETARY)).toMatchObject({ section: 'column', size: 'small' });
    expect(choiceFor(both, 'announcement', EVENTS)).toMatchObject({ section: 'end' });
    expect(choiceFor(both, 'minutes', SECRETARY)).toBeUndefined();
  });

  it('this issue\'s own place comes before any choice, and the choice before the fixed rule', () => {
    const choice = choiceFor(both, 'announcement', SECRETARY);
    expect(placeFor('announcement', 4, { section: 'flyer', position: 3, size: 'large' }, choice)).toEqual({ box: false, section: 'flyer', position: 3, size: 'large' });
    expect(placeFor('announcement', 4, undefined, choice)).toEqual({ box: false, section: 'column', position: 1004, size: 'small' });
    expect(placeFor('announcement', 4, undefined)).toEqual({ box: false, section: 'front', position: 1004, size: 'normal' });
  });

  it('a page chosen for the cover is a box there, after every place the Editor or a standing page can hold', () => {
    const [choice] = save([], change('page', null, 'cover', { at: 'first' }));
    expect(placeFor('page', 0, undefined, choice)).toEqual({ box: true, section: 'cover', position: 1000, size: 'normal' });
  });

  it('for "Minutes to come", which has no office: the choice for all minutes, else the only office one, else none', () => {
    const office = save([], change('minutes', SECRETARY, 'end', { at: 'first' }));
    expect(choiceFor(office, 'minutes', undefined)).toMatchObject({ section: 'end' });
    const two = save(office, change('minutes', EVENTS, 'notes', { at: 'first' }));
    expect(choiceFor(two, 'minutes', undefined)).toBeUndefined();
    expect(choiceFor(save(two, change('minutes', null, 'filler', { at: 'first' })), 'minutes', undefined)).toMatchObject({ section: 'filler' });
  });
});

describe('the order of the pieces with no place (C2-3, C2-4)', () => {
  it('with no choice it is the view\'s order, whatever it is', () => {
    expect(unplacedOrder([{ kind: 'minutes' }, { kind: 'article' }, { kind: 'president_report' }])).toEqual([0, 1, 2]);
  });

  it('puts a kind first, after a usual kind, or after another choice', () => {
    expect(printed(ISSUE, save([], change('minutes', null, 'front', { at: 'first' }))).front).toEqual(['minutes', 'president', 'notice-events', 'notice-secretary', 'summary']);
    const after = save([], change('announcement', SECRETARY, 'front', { at: 'kind', kind: 'treasurer_summary' }));
    expect(printed(ISSUE, after).front).toEqual(['president', 'notice-events', 'summary', 'notice-secretary', 'minutes']);
    const then = save(after, change('article', null, 'front', { at: 'choice', id: after[0]!.id }));
    expect(printed(ISSUE, then).front).toEqual(['president', 'notice-events', 'summary', 'notice-secretary', 'story', 'minutes']);
  });

  it('a change of size alone keeps the usual place', () => {
    const rows = save([], change('announcement', EVENTS, 'front', { at: 'usual' }, 'large'));
    expect(printed(ISSUE, rows)).toEqual(printed(ISSUE, []));
    expect(rows[0]).toMatchObject({ rank: usualRank('announcement'), size: 'large' });
  });

  it('refuses a place that is not one: the usual place in another section, after itself, after something not there', () => {
    const rows = save([], change('document', null, 'column', { at: 'first' }));
    const bad: Change[] = [
      change('article', null, 'front', { at: 'usual' }),
      change('article', null, 'article', { at: 'kind', kind: 'article' }),
      change('article', null, 'front', { at: 'kind', kind: 'document' }),
      change('article', null, 'front', { at: 'choice', id: rows[0]!.id }),
      change('document', null, 'column', { at: 'choice', id: rows[0]!.id }),
      change('article', null, 'column', { at: 'choice', id: nextId() }),
    ];
    for (const c of bad) expect(withChoice(rows, c, nextId()), JSON.stringify(c)).toMatchObject({ ok: false });
  });
});

describe('taking a choice away (C2-6)', () => {
  it('gives back the order from before it was saved, with another choice in the same section', () => {
    const first = save([], change('announcement', SECRETARY, 'front', { at: 'kind', kind: 'treasurer_summary' }));
    const was = printed(ISSUE, first);
    const second = save(first, change('article', null, 'front', { at: 'kind', kind: 'treasurer_summary' }));
    expect(printed(ISSUE, second).front).toEqual(['president', 'notice-events', 'summary', 'story', 'notice-secretary', 'minutes']);
    const added = second.find((row) => row.kind === 'article') as ChoiceRow;
    expect(printed(ISSUE, withoutChoice(second, added.id))).toEqual(was);
    expect(printed(ISSUE, withoutChoice(first, first[0]!.id))).toEqual(printed(ISSUE, []));
  });

  it.each(Array.from({ length: 200 }, (_, i) => i + 1))('seed %i: saves move only their own pieces, and each removal restores the order exactly', (seed) => {
    const rnd = random(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    const offices = ['o1', 'o2', 'o3'];
    const items = Array.from({ length: 1 + Math.floor(rnd() * 14) }, (_, i) => ({ name: `piece-${i}`, kind: pick(KINDS), office: pick(offices) })).sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
    let rows: ChoiceRow[] = [];
    for (let step = 0; step < 12; step += 1) {
      const kind = pick(KINDS);
      const office = rnd() < 0.4 ? null : pick(offices);
      const section = rnd() < 0.5 ? 'front' : pick(SECTIONS);
      const key = { kind, office_id: office };
      const before = printed(items, rows);
      const spot = pick(spotsOf(rows, key, section));
      const replaced = rows.some((row) => row.kind === kind && row.office_id === office);
      const next = save(rows, { ...key, section, size: 'normal', where: spot });
      const saved = next.find((row) => row.kind === kind && row.office_id === office) as ChoiceRow;
      // What is saved is at the spot asked for.
      expect(whereOf(next, saved)).toEqual(spot);
      // Every other piece keeps its order among the others.
      const own = new Set(items.filter((item) => choiceFor(next, item.kind, item.office) === saved).map((item) => item.name));
      const others = (all: Record<string, string[]>): [string, string[]][] =>
        Object.entries(all).map(([s, names]): [string, string[]] => [s, names.filter((name) => !own.has(name))]).filter(([, names]) => names.length > 0).sort(([a], [b]) => (a < b ? -1 : 1));
      expect(others(printed(items, next))).toEqual(others(before));
      // Each rank is one the table takes, and only choices at their kind's usual place may share one.
      for (const row of next) expect(row.rank >= 1 && row.rank <= 7999, `rank ${row.rank}`).toBe(true);
      if (!replaced) expect(printed(items, withoutChoice(next, saved.id))).toEqual(before);
      rows = next;
    }
  });

  it('saving the same two choices past each other many times never runs out of room', () => {
    let rows = save(save([], change('article', null, 'front', { at: 'first' })), change('document', null, 'front', { at: 'first' }));
    for (let i = 0; i < 3000; i += 1) {
      const [mover, other] = i % 2 === 0 ? (['article', 'document'] as const) : (['document', 'article'] as const);
      rows = save(rows, change(mover, null, 'front', { at: 'choice', id: rows.find((row) => row.kind === other)!.id }));
    }
    expect(rows.map((row) => row.rank).sort()).toEqual([1, 2]);
  });
});

describe('the spots offered', () => {
  it('names first, the usual kinds of the section and the choices there, never the piece\'s own', () => {
    const rows = save([], change('announcement', SECRETARY, 'front', { at: 'kind', kind: 'treasurer_summary' }));
    expect(spotsOf(rows, { kind: 'article', office_id: null }, 'front')).toEqual([
      { at: 'first' },
      { at: 'kind', kind: 'president_report' },
      { at: 'kind', kind: 'announcement' },
      { at: 'kind', kind: 'treasurer_summary' },
      { at: 'choice', id: rows[0]!.id },
      { at: 'kind', kind: 'minutes' },
    ]);
    expect(spotsOf(rows, { kind: 'announcement', office_id: SECRETARY }, 'front')).toEqual([
      { at: 'usual' },
      { at: 'first' },
      { at: 'kind', kind: 'president_report' },
      { at: 'kind', kind: 'announcement' },
      { at: 'kind', kind: 'treasurer_summary' },
      { at: 'kind', kind: 'minutes' },
    ]);
    expect(spotsOf(rows, { kind: 'article', office_id: null }, 'column')).toEqual([{ at: 'first' }]);
  });
});
