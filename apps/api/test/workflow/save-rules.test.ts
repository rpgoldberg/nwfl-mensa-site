// PR2a SAVE RULES (NEWS-SITE-ISSUE A5-A7, NEWS-RENDER A2/N3): CreateItem and SaveDraft refuse, in the
// title, the summary, the byline (on_behalf_of) and the text, every C0 and C1 control but tab and
// newline, and the bidi embeddings, overrides and isolates (U+202A-202E, U+2066-2069), with a message an
// officer can act on; nothing is written. The joiners, the bidi marks and U+FEFF are kept. A carriage
// return is never refused: CRLF and a lone CR are saved as LF. One classifier (content/controls.ts).
import { type Client, Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentKind, ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';

const PUB = as('pub-token');

/** One of each refused class, as code points. */
const REFUSED: ReadonlyArray<readonly [string, number]> = [
  ['C0 (bell)', 0x07],
  ['C0 (escape)', 0x1b],
  ['C0 (vertical tab)', 0x0b],
  ['DEL', 0x7f],
  ['C1 (next line)', 0x85],
  ['C1 (CSI)', 0x9b],
  ['bidi embedding LRE', 0x202a],
  ['bidi embedding RLE', 0x202b],
  ['bidi pop PDF', 0x202c],
  ['bidi override LRO', 0x202d],
  ['bidi override RLO', 0x202e],
  ['bidi isolate LRI', 0x2066],
  ['bidi isolate RLI', 0x2067],
  ['bidi isolate FSI', 0x2068],
  ['bidi isolate PDI', 0x2069],
];
const KEPT: ReadonlyArray<readonly [string, string]> = [
  ['tab', '\t'],
  ['ZWJ', '\u200d'],
  ['ZWNJ', '\u200c'],
  ['LRM', '\u200e'],
  ['RLM', '\u200f'],
  ['ALM', '\u061c'],
];
const hex = (cp: number): string => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

describe.skipIf(!live)('the save rules for text (P10)', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let publications: string;
  let n = 0;

  beforeAll(async () => {
    api = await startApi('nwfl_saverules');
    content = api.client(ContentService);
    publications = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  });

  afterAll(async () => {
    await api?.close();
  });

  const create = async (title = 'A piece', onBehalfOf = ''): Promise<string> =>
    (await content.createItem({ kind: ContentKind.ARTICLE, officeId: publications, slug: `rule-${(n += 1)}`, title, onBehalfOf }, PUB)).item?.id as string;

  const stored = async (itemId: string) =>
    (
      await api.pool.query<{ title: string; summary: string | null; body_src: string; on_behalf_of: string | null }>(
        `SELECT v.title, v.summary, v.body_src, v.on_behalf_of FROM content_item i JOIN content_version v ON v.id = i.working_version_id WHERE i.id = $1`,
        [itemId],
      )
    ).rows[0];

  const items = async (): Promise<number> => (await api.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM content_item`)).rows[0]?.n as number;

  describe.each(REFUSED)('%s', (_label, cp) => {
    const bad = `Before${String.fromCodePoint(cp)}after`;

    it('is refused in a new title and a new byline, and no item is made', async () => {
      const before = await items();
      await expect(content.createItem({ kind: ContentKind.ARTICLE, officeId: publications, slug: `bad-${(n += 1)}`, title: bad }, PUB)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage: `The title has a hidden character in it (${hex(cp)}) that cannot be saved. Delete it, or type that part again by hand.`,
      });
      await expect(content.createItem({ kind: ContentKind.ARTICLE, officeId: publications, slug: `bad-${(n += 1)}`, title: 'Fine', onBehalfOf: bad }, PUB)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage: `The byline has a hidden character in it (${hex(cp)}) that cannot be saved. Delete it, or type that part again by hand.`,
      });
      expect(await items()).toBe(before);
    });

    it.each([
      ['title', 'The title'],
      ['summary', 'The summary'],
      ['bodyMarkup', 'The text'],
    ] as const)('is refused in a saved %s, and nothing is written', async (field, words) => {
      const itemId = await create();
      await content.saveDraft({ itemId, title: 'Kept', summary: 'Kept summary', bodyMarkup: 'Kept text.' }, PUB);
      const draft = { itemId, title: 'Title', summary: 'Summary', bodyMarkup: 'First line.\nSecond line.', [field]: field === 'bodyMarkup' ? `First line.\n${bad}` : bad };
      await expect(content.saveDraft(draft, PUB)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage:
          field === 'bodyMarkup'
            ? `${words} has a hidden character on line 2 (${hex(cp)}) that cannot be saved. Delete it, or type that part again by hand.`
            : `${words} has a hidden character in it (${hex(cp)}) that cannot be saved. Delete it, or type that part again by hand.`,
      });
      // An automatic save is refused the same way.
      await expect(content.saveDraft({ ...draft, auto: true }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect(await stored(itemId)).toEqual({ title: 'Kept', summary: 'Kept summary', body_src: 'Kept text.', on_behalf_of: null });
    });
  });

  it.each(KEPT)('keeps %s in the title, the summary, the byline and the text', async (_label, ch) => {
    const text = `Emoji${ch}joined`;
    const itemId = await create(text, `Pat${ch}Example`);
    await content.saveDraft({ itemId, title: text, summary: text, bodyMarkup: `Line ${text}.` }, PUB);
    expect(await stored(itemId)).toEqual({ title: text, summary: text, body_src: `Line ${text}.`, on_behalf_of: `Pat${ch}Example` });
  });

  it('keeps the Unicode tag characters of a subdivision flag (R0 N8: removed only when printed)', async () => {
    const flag = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
    const itemId = await create(`Flag ${flag}`, `Pat ${flag}`);
    await content.saveDraft({ itemId, title: `Flag ${flag}`, summary: flag, bodyMarkup: `Text ${flag}.` }, PUB);
    expect(await stored(itemId)).toEqual({ title: `Flag ${flag}`, summary: flag, body_src: `Text ${flag}.`, on_behalf_of: `Pat ${flag}` });
  });

  it('keeps a newline in the text, a family emoji, and U+FEFF (removed only when printed)', async () => {
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}';
    const itemId = await create();
    await content.saveDraft({ itemId, title: `Family ${family}`, summary: 'Word\ufeffpaste', bodyMarkup: `One.\n\nTwo ${family}.` }, PUB);
    expect(await stored(itemId)).toMatchObject({ title: `Family ${family}`, summary: 'Word\ufeffpaste', body_src: `One.\n\nTwo ${family}.` });
  });

  it('saves CRLF and a lone CR as LF in the title, the summary, the byline and the text, never refusing them', async () => {
    const itemId = await create('Created\r\nwith CRLF', 'Pat\rExample');
    expect(await stored(itemId)).toMatchObject({ title: 'Created\nwith CRLF', on_behalf_of: 'Pat\nExample' });
    const saved = await content.saveDraft({ itemId, title: 'Two\r\nlines', summary: 'Lone\rCR and\r\nCRLF', bodyMarkup: 'First.\r\n\r\nSecond.\rThird.\r\n' }, PUB);
    expect(saved.problems).toEqual([]);
    expect(await stored(itemId)).toMatchObject({ title: 'Two\nlines', summary: 'Lone\nCR and\nCRLF', body_src: 'First.\n\nSecond.\nThird.\n' });
    // The same text sent again with CRLF is the same save: no conflict against the LF it was stored as.
    const base = saved.item?.working?.updatedAt;
    await content.saveDraft({ itemId, title: 'Two\r\nlines', summary: 'Lone\rCR and\r\nCRLF', bodyMarkup: 'First.\r\n\r\nSecond.\rThird.\r\n' }, PUB);
    await expect(
      content.saveDraft({ itemId, title: 'Two\r\nlines', summary: 'Lone\rCR and\r\nCRLF', bodyMarkup: 'First.\r\n\r\nSecond.\rThird.\r\n', ...(base ? { baseUpdatedAt: base } : {}) }, PUB),
    ).resolves.toBeDefined();
  });

  // R0 refuses at render a piece title over 200 (content_version.title's cap): the save refuses it first,
  // counted in characters (code points) as the column counts them, so a title the save keeps always renders.
  it('refuses a title over 200 characters at create and at save, and keeps one of 200 (emoji counted as one)', async () => {
    const before = await items();
    await expect(content.createItem({ kind: ContentKind.ARTICLE, officeId: publications, slug: `long-${(n += 1)}`, title: 'x'.repeat(201) }, PUB)).rejects.toMatchObject({
      code: Code.InvalidArgument,
    });
    expect(await items()).toBe(before);
    const itemId = await create();
    await content.saveDraft({ itemId, title: 'Kept', bodyMarkup: 'Kept text.' }, PUB);
    await expect(content.saveDraft({ itemId, title: 'x'.repeat(201), bodyMarkup: 'Kept text.' }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect(await stored(itemId)).toMatchObject({ title: 'Kept' });
    const emoji = '\u{1F989}'.repeat(200);
    await content.saveDraft({ itemId, title: emoji, bodyMarkup: 'Kept text.' }, PUB);
    expect(await stored(itemId)).toMatchObject({ title: emoji });
  });

  it('names the first hidden character when there are several, and the line it is on', async () => {
    const itemId = await create();
    await expect(content.saveDraft({ itemId, title: 'T', bodyMarkup: 'one\r\ntwo\r\nthree \u202e and \u0007' }, PUB)).rejects.toMatchObject({
      rawMessage: 'The text has a hidden character on line 3 (U+202E) that cannot be saved. Delete it, or type that part again by hand.',
    });
  });
});
