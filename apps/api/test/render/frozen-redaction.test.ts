// ============================================================================
// NEWS-RENDER R5a, fix round 2 (FIX-R5a-2, A21), on a live Postgres: a frozen
// copy always obeys TODAY's redaction, per copy (members, public):
//   21.1  each kept box is rebuilt from its pinned version through the lens as
//         it is now, never the snapshot's words and never marks put again on
//         words already withheld (a new mark that overlaps an old one);
//   21.2  an event keeps the snapshot's words, or is dropped: its visibility,
//         its venue's, or a mark not applied at the freeze; one merely changed,
//         cancelled or stopped stays; a phone no longer shown leaves alone;
//   21.4  the notes are codes and counts;
//   21.5  a finished proof of a frozen edition that would now differ is not
//         given: it says to build it again.
// Every name, place and number here is made up.
// ============================================================================
import { randomUUID } from 'node:crypto';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFRawStream, PDFStream, PDFString, decodePDFRawStream } from '@cantoo/pdf-lib';
import { Code } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { calendarSource } from '../../src/events/service.js';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentService, ProofStatus } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { proofOf } from '../../src/render/proof.js';
import { drainRenderJobs, localRender } from '../../src/render/render-job.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, paragraph, publishItem, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';
import { HAVE_TYPST, TYPST, actualTexts, inspect, realRender, scratchDir } from './inspect.js';
import { png } from './png.js';
import { tinyPdf } from './tiny-pdf.js';

const EDITOR = as('editor-token');
const COPIES = ['members', 'public'] as const;
type Copy = (typeof COPIES)[number];
const AUDIENCE = { members: Audience.MEMBERS, public: Audience.PUBLIC } as const;
const words = (value: string) => ({ blocks: [paragraph(text(value))] });
type Blocks = Parameters<typeof publishItem>[1]['body'];

/** Every string a PDF holds, whatever object it is in, and every stream's bytes, decompressed. */
async function allStrings(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (value instanceof PDFString || value instanceof PDFHexString) out.push(value.decodeText());
    else if (value instanceof PDFArray) value.asArray().forEach(walk);
    else if (value instanceof PDFDict) value.entries().forEach(([, v]) => walk(v));
    else if (value instanceof PDFStream) {
      walk(value.dict);
      if (value instanceof PDFRawStream) {
        try {
          out.push(Buffer.from(decodePDFRawStream(value).decode()).toString('utf8'));
        } catch {
          // A picture's or a font's own encoding: no text.
        }
      }
    }
  };
  doc.context.enumerateIndirectObjects().forEach(([, object]) => walk(object));
  return out.join('\n');
}

describe.skipIf(!live)('a frozen copy obeys today’s redaction (NEWS-RENDER R5a, A21)', () => {
  let api: Api;
  let owner: pg.Client;
  let office: string;
  let year = 2040;
  const content = () => api.client(ContentService);
  const logged: string[] = [];
  const deps = () => ({
    db: api.pool,
    calendar: calendarSource(api.pool, createStructuredLogger({ sink: (line: string) => void logged.push(line) })),
    readImage: () => Promise.resolve(undefined),
  });

  /** An edition of its own year, so no other test's events are in its grids. */
  const edition = async (): Promise<{ id: string; year: number }> => {
    year += 1;
    const id = await insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 60, 1, 'Made-up Issue', 'regular', $2, $3, 'collecting') RETURNING id`,
      [`${year}-02`, `${year}-02-01`, `${year}-03-31`],
    );
    return { id, year };
  };
  const row = async (id: string): Promise<EditionRow> => (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [id])).rows[0] as EditionRow;
  const proof = async (id: string, copy: Copy) => {
    const made = await proofOf(deps(), await row(id), copy);
    return { ...made, json: JSON.stringify(made.input), counts: Object.fromEntries(made.notes.map((n) => [n.code, n.count])) as Record<string, number> };
  };
  const piece = (editionId: string | undefined, title: string, body: Blocks, extra: Partial<Parameters<typeof publishItem>[1]> = {}) =>
    publishItem(api.pool, { slug: `a21-${randomUUID().slice(0, 8)}`, officeId: office, title, body, ...(editionId === undefined ? {} : { editionId }), ...extra });
  const mark = async (subject: 'content_item_id' | 'series_id' | 'occurrence_id', id: string, field: string | null, quote: string | null, category = 'member_address'): Promise<string> =>
    (
      await owner.query<{ id: string }>(`INSERT INTO redaction_mark (${subject}, field, quote, category, created_by_sub) VALUES ($1, $2, $3, $4, 'sub-officer') RETURNING id`, [id, field, quote, category])
    ).rows[0]?.id as string;
  /** A removal two officers agreed, as 0014 asks for it. */
  const lift = async (id: string): Promise<void> => {
    await owner.query(`INSERT INTO redaction_mark_removal (mark_id, status, proposed_by_sub) VALUES ($1, 'pending', 'sub-officer')`, [id]);
    await owner.query(`UPDATE redaction_mark_removal SET status = 'applied', approved_by_sub = 'sub-editor', approved_at = now() WHERE mark_id = $1`, [id]);
    await owner.query(`UPDATE redaction_mark SET status = 'removed', removed_at = now() WHERE id = $1`, [id]);
  };
  /** One policy cell changed while `run` runs. */
  const withCell = async (audience: string, category: string, action: string, run: () => Promise<void>): Promise<void> => {
    const was = (await owner.query<{ action: string }>(`SELECT action FROM redaction_policy WHERE audience = $1 AND category = $2`, [audience, category])).rows[0]?.action;
    const set = (to: unknown) => owner.query(`UPDATE redaction_policy SET action = $3 WHERE audience = $1 AND category = $2`, [audience, category, to]);
    expect(was).not.toBe(action);
    await set(action);
    try {
      await run();
    } finally {
      await set(was);
    }
  };
  const venue = (kind: string, name: string, phone: string | null = null): Promise<string> =>
    insertId(api.pool, `INSERT INTO venue (kind, name, business_address, city, area, host_office_id, phone) VALUES ($1, $2, $3, $4, 'okaloosa', $5, $6) RETURNING id`, [
      kind,
      name,
      kind === 'business' ? `1 ${name} Road` : null,
      kind === 'business' ? 'Madeupville' : null,
      kind === 'member_home' ? office : null,
      phone,
    ]);
  const event = (at: number, title: string, options: { day?: string; venue?: string; visibility?: string; detail?: string } = {}): Promise<string> =>
    insertId(api.pool, `INSERT INTO event_occurrence (title, starts_at, venue_id, visibility, detail) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
      title,
      `${at}-${options.day ?? '02-10'}T18:00:00Z`,
      options.venue ?? null,
      options.visibility ?? 'public',
      options.detail ?? null,
    ]);
  /** A series whose one date is 12 February. */
  const series = (at: number, title: string, visibility = 'public'): Promise<string> =>
    insertId(
      api.pool,
      `INSERT INTO event_series (slug, title, category, recurrence, starts_on, default_start, area, visibility) VALUES ($1, $2, 'lunch', 'FREQ=MONTHLY;BYMONTHDAY=12;COUNT=1', $3, '12:00', 'okaloosa', $4) RETURNING id`,
      [`a21-${randomUUID().slice(0, 8)}`, title, `${at}-02-12`, visibility],
    );
  const tiny = () => drainRenderJobs(api.worker, { render: () => Promise.resolve({ kind: 'pdf', pdf: tinyPdf(1, 'x'), warnings: [] }) });
  const build = async (id: string, copy: Copy): Promise<string> => (await content().buildProof({ editionId: id, audience: AUDIENCE[copy] }, EDITOR)).job?.id as string;
  const read = async (id: string, job: string): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const m of content().readProof({ editionId: id, jobId: job }, EDITOR)) if (m.part.case === 'chunk') chunks.push(Buffer.from(m.part.value));
    return Buffer.concat(chunks);
  };
  const job = async (id: string, jobId: string) => (await content().getProof({ editionId: id, jobId }, EDITOR)).job;

  beforeAll(async () => {
    api = await startApi('nwfl_frozen_redaction');
    const db = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  }, 180_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  describe('21.1: pieces and standing pages', () => {
    const S = {
      body: 'Quokka Lodge',
      title: 'Narwhal Cottage',
      behalf: 'Wombat Fernsby',
      list: 'Egret Hollow',
      quote: 'Marmot Grange',
      standing: 'Pelican Barn',
    } as const;

    it('withholds a mark added after the freeze wherever it is: a body, a title, an on-behalf name, a list, a quote, a standing page', async () => {
      const { id } = await edition();
      const at = {
        body: await piece(id, 'A Body', words(`Meet at ${S.body} tonight.`)),
        title: await piece(id, `News of ${S.title}`, words('The untouched body.')),
        behalf: await piece(id, 'On Behalf', words(`Written for ${S.behalf} by a friend.`), { onBehalfOf: S.behalf }),
        list: await piece(id, 'A List', { blocks: [{ type: 'list', ordered: false, items: [[paragraph(text(`Bring tea to ${S.list}.`))]] }] }),
        quote: await piece(id, 'A Quote', { blocks: [{ type: 'quote', children: [paragraph(text(`They said ${S.quote} was warm.`))] }] }),
        standing: await piece(undefined, 'Printed Every Time', words(`Write to ${S.standing} at any time.`), { kind: 'page' }),
      };
      await piece(id, 'Untouched', words('Nothing here is ever marked.'));
      await api.pool.query(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'back', 1)`, [at.standing.itemId]);
      await freezeChecked(content(), id, EDITOR);
      await owner.query(`DELETE FROM standing_piece`);
      const before = { members: await proof(id, 'members'), public: await proof(id, 'public') };
      for (const copy of COPIES) {
        for (const secret of Object.values(S)) expect(before[copy].json, `${copy} before: ${secret}`).toContain(secret);
        expect(before[copy].counts).not.toHaveProperty('redacted-since');
      }
      const hashes = async () => (await owner.query<Record<string, Buffer>>(`SELECT frozen_members_input_sha256, frozen_public_input_sha256 FROM edition WHERE id = $1`, [id])).rows[0];
      const stored = await hashes();
      const fields = { body: 'body', title: 'title', behalf: 'on_behalf_of', list: 'body', quote: 'body', standing: 'body' } as const;
      for (const key of Object.keys(S) as Array<keyof typeof S>) await mark('content_item_id', at[key].itemId, fields[key], S[key]);
      for (const copy of COPIES) {
        const after = await proof(id, copy);
        for (const secret of Object.values(S)) expect(after.json, `${copy}: ${secret}`).not.toContain(secret);
        expect(after.json.split('[withheld]'), copy).toHaveLength(7);
        for (const kept of ['Meet at ', 'News of ', 'Written for ', 'Bring tea to ', 'They said ', 'Write to ', 'Nothing here is ever marked.']) expect(after.json, `${copy}: ${kept}`).toContain(kept);
        expect(after.counts, copy).toMatchObject({ 'redacted-since': 6 });
        expect(after.counts, copy).not.toHaveProperty('dropped');
        // Codes and counts only.
        expect(after.notes.filter((n) => n.code === 'redacted-since')).toEqual([{ code: 'redacted-since', count: 6 }]);
        // Every box stays where the freeze put it.
        const place = (boxes: ReadonlyArray<{ section: string; position: number; size: string }>) => boxes.map((b) => [b.section, b.position, b.size]);
        expect(place(after.input.pieces)).toEqual(place(before[copy].input.pieces));
        expect(place(after.input.standing)).toEqual(place(before[copy].input.standing));
      }
      // S11: what the Editor checked stays stored.
      expect(await hashes()).toEqual(stored);
    }, 60_000);

    it('withholds all of a new mark that overlaps one applied at the freeze', async () => {
      const { id } = await edition();
      const { itemId } = await piece(id, 'Overlap', words('Call at Otter House Annex tonight.'));
      await mark('content_item_id', itemId, 'body', 'Otter House');
      await freezeChecked(content(), id, EDITOR);
      for (const copy of COPIES) expect((await proof(id, copy)).json, copy).toContain('Call at [withheld] Annex tonight.');
      await mark('content_item_id', itemId, 'body', 'House Annex');
      for (const copy of COPIES) {
        const after = await proof(id, copy);
        expect(after.json, copy).toContain('Call at [withheld] tonight.');
        expect(after.json, copy).not.toContain('Annex');
        expect(after.counts, copy).toMatchObject({ 'redacted-since': 1 });
      }
    }, 60_000);

    it('obeys a policy cell tightened since, with no new mark, in that copy only', async () => {
      const { id, year: at } = await edition();
      const { itemId } = await piece(id, 'A Number', words('Ring 850-555-0147 after six.'));
      const hidden = await piece(id, 'All Of It', words('The Lynx Society meets.'));
      const held = await event(at, 'Ring 850-555-0148 first');
      await mark('content_item_id', itemId, 'body', '850-555-0147', 'member_phone');
      await mark('content_item_id', hidden.itemId, null, null, 'officer_contact');
      await mark('occurrence_id', held, 'title', '850-555-0148', 'member_phone');
      await freezeChecked(content(), id, EDITOR);
      const shown = await proof(id, 'members');
      for (const text of ['850-555-0147', '850-555-0148', 'Lynx Society']) expect(shown.json).toContain(text);
      await withCell('members', 'member_phone', 'redact', async () => {
        const after = await proof(id, 'members');
        expect(after.json).toContain('Ring [withheld] after six.');
        expect(after.json).not.toContain('850-555');
        // The piece is withheld in part; the event, whose words are the snapshot's, is dropped.
        expect(after.counts).toMatchObject({ 'redacted-since': 1, dropped: 1 });
        expect(after.input.events).toEqual([]);
      });
      await withCell('members', 'officer_contact', 'redact', async () => {
        const after = await proof(id, 'members');
        expect(after.json).not.toContain('Lynx Society');
        expect(after.counts).toMatchObject({ dropped: 1 });
      });
      // The public copy withheld both at the freeze, so nothing changed in it; hidden now, the event goes too.
      const pub = await proof(id, 'public');
      expect(pub.input.events.map((e) => e.title)).toEqual(['Ring [withheld] first']);
      await withCell('public', 'member_phone', 'hide', async () => {
        const after = await proof(id, 'public');
        expect(after.input.events).toEqual([]);
        expect(after.input.pieces).toEqual([]);
        expect(after.counts).toMatchObject({ dropped: 2 });
      });
    }, 60_000);

    it('shows a passage again once its mark is lifted (two officers), in a piece; an event keeps the snapshot’s words', async () => {
      const { id, year: at } = await edition();
      const { itemId } = await piece(id, 'Lifted', words('Meet at Heron Mill tonight.'));
      const held = await event(at, 'Supper at Crane Mill');
      const marks = [await mark('content_item_id', itemId, 'body', 'Heron Mill'), await mark('occurrence_id', held, 'title', 'Crane Mill')];
      await freezeChecked(content(), id, EDITOR);
      for (const copy of COPIES) expect((await proof(id, copy)).json, copy).not.toContain('Mill');
      for (const m of marks) await lift(m);
      // R5b-2 (A26 S8): under its sign-off the frozen copy never shows more than at the sign-off: still withheld.
      for (const copy of COPIES) expect((await proof(id, copy)).json, `${copy} under its sign-off`).not.toContain('Heron Mill');
      // A21 as written, for an issue frozen with no sign-off (before 0042): it is unpinned here (as the superuser).
      await owner.query(`UPDATE edition SET signoff_request_id = NULL WHERE id = $1`, [id]);
      for (const copy of COPIES) {
        const after = await proof(id, copy);
        expect(after.json, copy).toContain('Meet at Heron Mill tonight.');
        expect(after.input.events.map((e) => e.title)).toEqual(['Supper at [withheld]']);
        expect(after.counts, copy).toMatchObject({ 'redacted-since': 1 });
        expect(after.counts, copy).not.toHaveProperty('dropped');
      }
    }, 60_000);

    it('keeps only the snapshot’s boxes, in its order, when a mark changes how they would sort', async () => {
      const { id } = await edition();
      const a = await piece(id, 'Aardvark Days', words('First body.'));
      await piece(id, 'Badger Days', words('Second body.'));
      await freezeChecked(content(), id, EDITOR);
      const titles = async () => (await proof(id, 'public')).input.pieces.map((p) => p.title);
      const before = await titles();
      await mark('content_item_id', a.itemId, 'title', 'Aardvark Days');
      expect(await titles()).toEqual(before.map((t) => (t === 'Aardvark Days' ? '[withheld]' : t)));
    }, 60_000);
  });

  describe('21.2: events', () => {
    it('keeps a pin beside each event, in the input’s order', async () => {
      const { id, year: at } = await edition();
      const inn = await venue('business', 'Pintail Inn', '850-555-0123');
      const rule = await series(at, 'Series Lunch');
      const one = await event(at, 'Dinner with Vole Ash', { venue: inn });
      const held = await mark('occurrence_id', one, 'title', 'Vole Ash');
      await freezeChecked(content(), id, EDITOR);
      for (const copy of COPIES) {
        const { pins, input } = (
          await owner.query<{ pins: { events: unknown[] }; input: { events: Array<{ date: string }> } }>(`SELECT pins, input FROM edition_snapshot WHERE edition_id = $1 AND audience = $2`, [id, copy])
        ).rows[0] as { pins: { events: unknown[] }; input: { events: Array<{ date: string }> } };
        expect(input.events.map((e) => e.date), copy).toEqual([`${at}-02-10`, `${at}-02-12`]);
        expect(pins.events, copy).toEqual([
          // R5b-1 (A23 N-1): each pin keeps its venue's kind too.
          { series: null, occurrence: one, date: `${at}-02-10`, venue: inn, kind: 'business', marks: [held], prints: 'venue' },
          { series: rule, occurrence: null, date: `${at}-02-12`, venue: null, kind: null, marks: [], prints: 'event' },
        ]);
      }
    }, 60_000);

    it('drops an event marked since: the event, its series, or the one date of a series stored since', async () => {
      const { id, year: at } = await edition();
      const own = await event(at, 'Supper at Quokka Lodge');
      const rule = await series(at, 'Lunch at Narwhal Cottage');
      const dated = await series(at, 'Tea at Marmot Grange');
      const whole = await event(at, 'A Whole Event Hidden', { day: '02-14' });
      const described = await event(at, 'Marked In Its Details', { day: '02-15', detail: 'Ask for Wombat Fernsby.' });
      await event(at, 'Never Marked', { day: '02-16' });
      await freezeChecked(content(), id, EDITOR);
      for (const copy of COPIES) expect((await proof(id, copy)).input.events).toHaveLength(6);
      const only = async (n: number, gone: string) => {
        for (const copy of COPIES) {
          const after = await proof(id, copy);
          expect(after.json, `${copy}: ${gone}`).not.toContain(gone);
          expect(after.input.events, `${copy}: ${gone}`).toHaveLength(6 - n);
          expect(after.counts, copy).toMatchObject({ dropped: n });
        }
      };
      await mark('occurrence_id', own, 'title', 'Quokka Lodge');
      await only(1, 'Quokka Lodge');
      await mark('series_id', rule, 'title', 'Narwhal Cottage');
      await only(2, 'Narwhal Cottage');
      const stored = await insertId(api.pool, `INSERT INTO event_occurrence (series_id, title, starts_at, visibility) VALUES ($1, 'Tea at Marmot Grange', $2, 'public') RETURNING id`, [dated, `${at}-02-12T18:00:00Z`]);
      await mark('occurrence_id', stored, 'title', 'Marmot Grange');
      await only(3, 'Marmot Grange');
      await mark('occurrence_id', whole, null, null);
      await only(4, 'A Whole Event Hidden');
      await mark('occurrence_id', described, 'detail', 'Wombat Fernsby');
      await only(5, 'Marked In Its Details');
      expect((await proof(id, 'public')).input.events.map((e) => e.title)).toEqual(['Never Marked']);
    }, 60_000);

    it('leaves an event in the copy whose policy shows the mark’s category', async () => {
      const { id, year: at } = await edition();
      const own = await event(at, 'Supper with Vole Ash');
      await freezeChecked(content(), id, EDITOR);
      await mark('occurrence_id', own, 'title', 'Vole Ash', 'member_phone');
      expect((await proof(id, 'members')).json).toContain('Supper with Vole Ash');
      const pub = await proof(id, 'public');
      expect(pub.json).not.toContain('Vole Ash');
      expect(pub.counts).toMatchObject({ dropped: 1 });
    }, 60_000);

    it('drops an event now for members from the public copy only: itself, its series, or a date stored since', async () => {
      const { id, year: at } = await edition();
      const own = await event(at, 'Own Event Tightened');
      const rule = await series(at, 'Series Tightened');
      const dated = await series(at, 'Date Tightened');
      await freezeChecked(content(), id, EDITOR);
      await owner.query(`UPDATE event_occurrence SET visibility = 'members' WHERE id = $1`, [own]);
      await owner.query(`UPDATE event_series SET visibility = 'members' WHERE id = $1`, [rule]);
      await api.pool.query(`INSERT INTO event_occurrence (series_id, starts_at, visibility) VALUES ($1, $2, 'members')`, [dated, `${at}-02-12T18:00:00Z`]);
      const members = await proof(id, 'members');
      expect(members.input.events.map((e) => e.title).sort()).toEqual(['Date Tightened', 'Own Event Tightened', 'Series Tightened']);
      expect(members.counts).not.toHaveProperty('dropped');
      const pub = await proof(id, 'public');
      expect(pub.input.events).toEqual([]);
      expect(pub.counts).toMatchObject({ dropped: 3 });
      expect(pub.notes).toContainEqual({ code: 'empty-section', count: 4, detail: 'front, article, end, calendar' });
    }, 60_000);

    it('matches a date of a series stored since by its local day, not its UTC day', async () => {
      const { id, year: at } = await edition();
      // 23:30 Central on 12 February is 13 February in UTC.
      const late = await insertId(
        api.pool,
        `INSERT INTO event_series (slug, title, category, recurrence, starts_on, default_start, area, visibility) VALUES ($1, 'Late Supper at Heron Quay', 'lunch', 'FREQ=MONTHLY;BYMONTHDAY=12;COUNT=1', $2, '23:30', 'okaloosa', 'public') RETURNING id`,
        [`a21-${randomUUID().slice(0, 8)}`, `${at}-02-12`],
      );
      await freezeChecked(content(), id, EDITOR);
      expect((await proof(id, 'public')).input.events.map((e) => e.title)).toEqual(['Late Supper at Heron Quay']);
      await api.pool.query(`INSERT INTO event_occurrence (series_id, title, starts_at, visibility) VALUES ($1, 'Late Supper at Heron Quay', $2, 'members')`, [late, `${at}-02-13T05:30:00Z`]);
      const pub = await proof(id, 'public');
      expect(pub.input.events).toEqual([]);
      expect(pub.counts).toMatchObject({ dropped: 1 });
      expect((await proof(id, 'members')).input.events.map((e) => e.title)).toEqual(['Late Supper at Heron Quay']);
    }, 60_000);

    it('keeps a members event in the public copy as its date and area, unless it is hidden whole', async () => {
      const { id, year: at } = await edition();
      const own = await event(at, 'Members Supper at Quokka Lodge', { visibility: 'members', venue: await venue('business', 'Kite Cafe') });
      await freezeChecked(content(), id, EDITOR);
      const before = await proof(id, 'public');
      expect(before.input.events).toHaveLength(1);
      expect(before.json).not.toContain('Quokka');
      await mark('occurrence_id', own, 'title', 'Quokka Lodge');
      // The public copy prints none of its words, so the mark withholds nothing from it.
      expect((await proof(id, 'public')).input.events).toEqual(before.input.events);
      expect((await proof(id, 'members')).input.events).toEqual([]);
      await mark('occurrence_id', own, null, null);
      expect((await proof(id, 'public')).input.events).toEqual([]);
    }, 60_000);

    it('drops an event whose venue the copy may no longer have', async () => {
      const { id, year: at } = await edition();
      const cafe = await venue('business', 'Plover Cafe');
      const home = await venue('business', 'Swift House');
      const room = await venue('virtual', 'Teal Video Room');
      const always = await venue('member_home', 'Fernsby Home');
      await event(at, 'At The Cafe', { venue: cafe });
      await event(at, 'At The House', { day: '02-11', venue: home });
      await event(at, 'In The Room', { day: '02-12', venue: room });
      await event(at, 'At A Home', { day: '02-13', venue: always });
      await freezeChecked(content(), id, EDITOR);
      const titles = async (copy: Copy) => (await proof(id, copy)).input.events.map((e) => e.title);
      for (const copy of COPIES) expect(await titles(copy)).toHaveLength(4);
      // A private venue's name was withheld from the public copy at the freeze, so a "redact" there changes nothing.
      await withCell('members', 'private_venue', 'redact', async () => expect(await titles('members')).toEqual(['At The Cafe', 'At The House', 'At A Home']));
      await withCell('public', 'private_venue', 'hide', async () => expect(await titles('public')).toEqual(['At The Cafe', 'At The House']));
      await withCell('public', 'business_venue', 'redact', async () => {
        const pub = await proof(id, 'public');
        for (const gone of ['Plover', 'Swift']) expect(pub.json).not.toContain(gone);
        expect(pub.counts).toMatchObject({ dropped: 2 });
      });
      // What was a business is now a member's home: its name and address leave both copies.
      await owner.query(`UPDATE venue SET kind = 'member_home', business_address = NULL, city = NULL, host_office_id = $2 WHERE id = $1`, [home, office]);
      for (const copy of COPIES) {
        const after = await proof(id, copy);
        expect(after.json, copy).not.toContain('Swift House');
        expect(after.counts, copy).toMatchObject({ dropped: 1 });
      }
    }, 60_000);

    it('prints a venue without its phone once the copy is no longer shown that number', async () => {
      const { id, year: at } = await edition();
      const cafe = await venue('business', 'Avocet Cafe', '850-555-0123');
      const other = await venue('business', 'Dunlin Cafe', '850-555-0124');
      await event(at, 'Phone Hidden', { venue: cafe });
      await event(at, 'Phone Kept', { day: '02-11', venue: other });
      await freezeChecked(content(), id, EDITOR);
      await owner.query(`UPDATE venue SET phone = NULL WHERE id = $1`, [cafe]);
      for (const copy of COPIES) {
        const after = await proof(id, copy);
        expect(after.input.events.map((e) => [e.title, e.venue, e.phone]), copy).toEqual([
          ['Phone Hidden', 'Avocet Cafe', ''],
          ['Phone Kept', 'Dunlin Cafe', '850-555-0124'],
        ]);
        expect(after.counts, copy).not.toHaveProperty('dropped');
      }
      await owner.query(`UPDATE venue SET phone = '850-555-0199' WHERE id = $1`, [cafe]);
      for (const copy of COPIES) expect((await proof(id, copy)).input.events[0]?.phone, copy).toBe('');
    }, 60_000);

    it('keeps as frozen an event that was only changed, cancelled or moved, and one whose series was stopped', async () => {
      const { id, year: at } = await edition();
      const cafe = await venue('business', 'Godwit Cafe');
      const changed = await event(at, 'Old Title', { venue: cafe });
      const cancelled = await event(at, 'Then Cancelled', { day: '02-11' });
      const moved = await event(at, 'Then Moved', { day: '02-13' });
      const stopped = await series(at, 'Then Stopped');
      const held = await event(at, 'With Vole Ash', { day: '02-14' });
      await mark('occurrence_id', held, 'title', 'Vole Ash');
      await freezeChecked(content(), id, EDITOR);
      const before = { members: await proof(id, 'members'), public: await proof(id, 'public') };
      await owner.query(`UPDATE event_occurrence SET title = 'New Title', detail = 'New words', venue_id = NULL WHERE id = $1`, [changed]);
      await owner.query(`UPDATE venue SET name = 'Renamed Cafe', active = false WHERE id = $1`, [cafe]);
      await owner.query(`UPDATE event_occurrence SET status = 'cancelled' WHERE id = $1`, [cancelled]);
      await owner.query(`UPDATE event_occurrence SET starts_at = starts_at + interval '90 days', status = 'moved' WHERE id = $1`, [moved]);
      await owner.query(`UPDATE event_series SET active = false WHERE id = $1`, [stopped]);
      // Changed so the mark applied at the freeze finds nothing now: the frozen words still have it applied.
      await owner.query(`UPDATE event_occurrence SET title = 'With someone else' WHERE id = $1`, [held]);
      for (const copy of COPIES) {
        const after = await proof(id, copy);
        expect(after.input, copy).toEqual(before[copy].input);
        expect(after.input.events, copy).toHaveLength(5);
        expect(after.counts, copy).not.toHaveProperty('dropped');
      }
    }, 60_000);

    it('drops an event whose record is gone', async () => {
      const { id, year: at } = await edition();
      const own = await event(at, 'Record Gone');
      const rule = await series(at, 'Series Gone');
      // A stored date of a series: without its record, the series' own visibility does not stand in for it.
      const dated = await insertId(api.pool, `INSERT INTO event_occurrence (series_id, starts_at, visibility) VALUES ($1, $2, 'public') RETURNING id`, [await series(at, 'Stored Date Gone'), `${at}-02-12T18:00:00Z`]);
      const cafe = await venue('business', 'Gone Cafe');
      const placed = await event(at, 'Venue Gone', { day: '02-11', venue: cafe });
      await freezeChecked(content(), id, EDITOR);
      await owner.query(`DELETE FROM event_series WHERE id = $1`, [rule]);
      await owner.query(`DELETE FROM event_occurrence WHERE id = ANY($1::uuid[])`, [[own, dated]]);
      await owner.query(`UPDATE event_occurrence SET venue_id = NULL WHERE id = $1`, [placed]);
      await owner.query(`DELETE FROM venue WHERE id = $1`, [cafe]);
      for (const copy of COPIES) {
        const after = await proof(id, copy);
        expect(after.input.events, copy).toEqual([]);
        expect(after.counts, copy).toMatchObject({ dropped: 4 });
      }
    }, 60_000);

    it('never reads the snapshot raw when its event pins do not match its events', async () => {
      for (const pins of [`pins - 'events'`, `jsonb_set(pins, '{events}', '[]')`, `'{}'::jsonb`]) {
        const { id, year: at } = await edition();
        const own = await event(at, 'Supper at Quokka Lodge');
        await freezeChecked(content(), id, EDITOR);
        await owner.query(`UPDATE edition_snapshot SET pins = ${pins} WHERE edition_id = $1`, [id]);
        await mark('occurrence_id', own, 'title', 'Quokka Lodge');
        for (const copy of COPIES) {
          const after = await proof(id, copy);
          expect(after.json, `${copy} ${pins}`).not.toContain('Quokka Lodge');
          expect(after.input.events.map((e) => e.title)).toEqual(['Supper at [withheld]']);
          expect(after.counts).toMatchObject({ 'no-snapshot': 1 });
        }
      }
    }, 60_000);
  });

  describe('21.5: a finished proof', () => {
    it('is not given once its boxes or events would differ: GetProof says to build it again, ReadProof refuses, the list agrees', async () => {
      const { id, year: at } = await edition();
      const { itemId } = await piece(id, 'Then Marked', words('Meet at Quokka Lodge tonight.'));
      const own = await event(at, 'Supper with Vole Ash');
      await freezeChecked(content(), id, EDITOR);
      const first = { members: await build(id, 'members'), public: await build(id, 'public') };
      await tiny();
      for (const copy of COPIES) {
        const done = await job(id, first[copy]);
        expect([done?.status, done?.kept, done?.outOfDate], copy).toEqual([ProofStatus.DONE, true, false]);
        expect((await read(id, first[copy])).length).toBeGreaterThan(0);
      }
      // A members copy, which shows member_phone, is not changed by this mark; the public one is.
      await mark('occurrence_id', own, 'title', 'Vole Ash', 'member_phone');
      expect((await job(id, first.members))?.outOfDate).toBe(false);
      expect((await job(id, first.public))?.outOfDate).toBe(true);
      await mark('content_item_id', itemId, 'body', 'Quokka Lodge');
      const reads = async () => (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_event WHERE action = 'proof_read' AND subject_id = $1`, [id])).rows[0]?.n;
      const audited = await reads();
      for (const copy of COPIES) {
        const old = await job(id, first[copy]);
        expect([old?.status, old?.kept, old?.outOfDate], copy).toEqual([ProofStatus.DONE, false, true]);
        const refused = await read(id, first[copy]).then(
          () => undefined,
          (error: unknown) => error as { code: Code; rawMessage: string },
        );
        expect([refused?.code, refused?.rawMessage], copy).toEqual([Code.FailedPrecondition, 'this proof is out of date: build it again']);
      }
      expect(await reads()).toBe(audited);
      const listed = (await content().getEditionIssue({ editionId: id, audience: Audience.MEMBERS }, EDITOR)).proofs;
      expect(listed.map((p) => [p.kept, p.outOfDate])).toEqual([
        [false, true],
        [false, true],
      ]);
      const again = await build(id, 'public');
      expect(again).not.toBe(first.public);
      await tiny();
      const done = await job(id, again);
      expect([done?.kept, done?.outOfDate]).toEqual([true, false]);
      expect(done?.warnings.map((w) => [w.code, w.count, w.detail])).toEqual(
        expect.arrayContaining([
          ['redacted-since', 1, ''],
          ['dropped', 1, ''],
        ]),
      );
    }, 60_000);

    it('is not given once its pictures would be printed otherwise; a proof with no picture is not touched by that policy', async () => {
      const file = randomUUID();
      const [pictured, plain] = [(await edition()).id, (await edition()).id];
      await piece(pictured, 'Pictured', { blocks: [paragraph(text('A picture.')), { type: 'image', fileId: file, alt: 'A blue square' }] }, {
        files: [{ id: file, objectKey: `${file}.png`, audience: 'public', mimeType: 'image/png', bytes: png([30, 30, 200]) }],
      });
      await piece(plain, 'Plain', words('No picture.'));
      const jobs: string[] = [];
      for (const id of [pictured, plain]) {
        await freezeChecked(content(), id, EDITOR);
        jobs.push(await build(id, 'public'));
      }
      await tiny();
      const old = async () => [(await job(pictured, jobs[0] as string))?.outOfDate, (await job(plain, jobs[1] as string))?.outOfDate];
      expect(await old()).toEqual([false, false]);
      await withCell('public', 'image', 'blur', async () => expect(await old()).toEqual([true, false]));
    }, 60_000);

    it('is not given when it was queued before the mark and finished after it', async () => {
      const { id } = await edition();
      const { itemId } = await piece(id, 'Queued', words('Meet at Quokka Lodge tonight.'));
      await freezeChecked(content(), id, EDITOR);
      const queued = await build(id, 'public');
      await mark('content_item_id', itemId, 'body', 'Quokka Lodge');
      expect((await job(id, queued))?.outOfDate).toBe(false);
      await tiny();
      expect((await job(id, queued))?.outOfDate).toBe(true);
      await expect(read(id, queued)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    }, 60_000);

    it('built while the issue was open is given after the freeze only while it is what the frozen copy prints', async () => {
      const { id } = await edition();
      const { itemId } = await piece(id, 'From Open', words('Meet at Quokka Lodge tonight.'));
      // COMPOSE C1-5: with its minutes, so the open proof prints no "Minutes to come" (which no frozen copy prints).
      await piece(id, 'Made-up minutes', words('The meeting opened.'), { kind: 'minutes' });
      const open = await build(id, 'public');
      await tiny();
      await freezeChecked(content(), id, EDITOR);
      expect((await job(id, open))?.outOfDate).toBe(false);
      await mark('content_item_id', itemId, 'body', 'Quokka Lodge');
      expect((await job(id, open))?.outOfDate).toBe(true);
    }, 60_000);
  });

  it.skipIf(!HAVE_TYPST)('prints no marked text anywhere in the PDF, a note, an error or a log (real Typst, as the worker)', async () => {
    const { id, year: at } = await edition();
    const file = randomUUID();
    const S = ['Quokka Lodge', 'Narwhal Cottage', 'Egret Hollow', 'Marmot Grange', 'Pelican Barn', 'Wombat Fernsby', 'Vole Ash', 'Plover'] as const;
    const marked = await piece(
      id,
      `News of ${S[1]}`,
      {
        blocks: [
          { type: 'heading', level: 2, children: [text(`Where ${S[0]} is`)] },
          paragraph(text(`Meet at ${S[0]} tonight, with ${S[5]}.`)),
          { type: 'list', ordered: false, items: [[paragraph(text(`Bring tea to ${S[2]}.`))]] },
          { type: 'quote', children: [paragraph(text(`They said ${S[3]} was warm.`))] },
          { type: 'image', fileId: file, alt: `The door of ${S[4]}` },
        ],
      },
      { onBehalfOf: S[5], files: [{ id: file, objectKey: `${file}.png`, audience: 'public', mimeType: 'image/png', bytes: png([30, 30, 200]) }] },
    );
    const own = await event(at, `Supper with ${S[6]}`);
    const cafe = await venue('business', 'Plover Cafe');
    const placed = await event(at, 'At The Cafe', { day: '02-11', venue: cafe });
    await event(at, 'Never Marked', { day: '02-12' });
    await freezeChecked(content(), id, EDITOR);
    const holds = (all: string) => S.filter((secret) => all.replace(/\s+/g, ' ').includes(secret));
    const everything = async (copy: Copy): Promise<{ all: string; text: string }> => {
      const scratch = scratchDir();
      try {
        const jobId = await build(id, copy);
        await drainRenderJobs(api.worker, { render: localRender({ typst: TYPST as string, scratch: scratch.dir }) });
        const bytes = await read(id, jobId);
        const seen = await inspect(bytes);
        const told = await job(id, jobId);
        return { text: seen.text, all: [seen.text, JSON.stringify([seen.items.map((i) => i.str).join(''), seen.links, seen.structure, seen.info]), ...(await actualTexts(bytes)), await allStrings(bytes), JSON.stringify(told?.warnings)].join('\n') };
      } finally {
        scratch.remove();
      }
    };
    /** The same proof with its picture drawn, for its alternative text (the site has no picture store yet, so the RPC draws none). */
    const pictured = async (copy: Copy): Promise<string> => {
      const scratch = scratchDir();
      try {
        const made = await proofOf({ ...deps(), readImage: () => Promise.resolve(png([30, 30, 200])) }, await row(id), copy);
        expect(made.images.map((i) => i.id), copy).toEqual([file]);
        const out = await realRender(made.input, made.images, scratch.dir, {}, made.creationSeconds);
        if (out.kind !== 'pdf') throw new Error(`${copy}: not rendered (${out.kind})`);
        return [JSON.stringify((await inspect(out.pdf)).structure), ...(await actualTexts(out.pdf)), await allStrings(out.pdf)].join('\n');
      } finally {
        scratch.remove();
      }
    };
    // The scans see each of them while nothing is marked: the picture's alternative text where it is drawn.
    for (const copy of COPIES) {
      expect(holds((await everything(copy)).all), copy).toEqual(S.filter((s) => s !== S[4]));
      expect(holds(await pictured(copy)), copy).toContain(S[4]);
    }
    const fields = { [S[1]]: 'title' } as Record<string, string>;
    for (const secret of S.slice(0, 6)) await mark('content_item_id', marked.itemId, fields[secret] ?? 'body', secret);
    await mark('occurrence_id', own, 'title', S[6]);
    await mark('occurrence_id', placed, null, null);
    for (const copy of COPIES) {
      const { all, text: shown } = await everything(copy);
      expect(holds(all), copy).toEqual([]);
      expect(holds(await pictured(copy)), `${copy}, with its picture`).toEqual([]);
      expect(shown, copy).toContain('[withheld]');
      expect(shown, copy).toContain('Never Marked');
    }
    expect(holds([...logged, ...api.logs.map((line) => JSON.stringify(line))].join('\n'))).toEqual([]);
  }, 180_000);
});
