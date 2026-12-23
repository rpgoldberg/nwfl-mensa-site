// ============================================================================
// NEWS-RENDER R5b-1 on a live Postgres: the stored final PDFs, through the
// real gRPC server, with the worker's job run by hand (a stand-in renderer
// that names the input it was given, and a gate that passes).
//
//   freeze   the freeze queues both finals, each built from the snapshot as
//            the redaction is now (A18, A21: never the snapshot raw), its
//            creation time the edition's frozen_at (item 13), with the gate's
//            quotes: what the copy must not print;
//   A21.5    a stored final that today's redaction would change is WITHHELD:
//            no read gives it, its bytes are let go, the keeper queues it again
//            ("being made again"), and the new one is given;
//   B2(2)    a takedown, a tightening (a mark, a policy cell), a loosening (a
//            lifted mark: A25), an event that lost its phone (A21 rulings) and
//            a venue whose kind changed (A23 N-1) each re-render the affected
//            finals, by the keeper's queue, not inline;
//   reads    the Editor and the Admin read both finals; an officer who reads
//            the members copy reads the members final; nobody else, and nobody
//            but the Editor and the Admin reads the public final before
//            Publish (R5b-2); ReadFile never serves a final's stored_file;
//   21       each read audited (final_read) before a byte is given;
//   N-3/N-4  BuildProof never hands back a queued proof a mark made stale, and
//            ReadProof lets go the bytes of a proof it refuses as out of date;
//   figures  a treasurer write after the freeze is refused (R3a B2(3)), so the
//            finals stay current.
// Every name, place and value here is made up.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { keepAllFinals, startFinalsKeeper } from '../../src/content/finals.js';
import { calendarSource } from '../../src/events/service.js';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentService, ProofStatus } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { probeFolded } from '../../src/redaction/render.js';
import { keepFinals, printedTexts } from '../../src/render/finals.js';
import { NOT_SIGNED } from '../../src/content/signoff.js';
import type { IssueRenderInput } from '../../src/render/issue-input.js';
import { proofOf } from '../../src/render/proof.js';
import { drainRenderJobs } from '../../src/render/render-job.js';
import type { Texter } from '../../src/search/pages.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, membersSpan, paragraph, publishItem, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';
import { tinyPdf } from './tiny-pdf.js';

const EDITOR = as('editor-token');
const ADMIN = as('admin-token');
const LONE_ADMIN = as('lone-admin-token');
const PUB = as('pub-token');
const OFFICER = as('officer-token');
const MEMBER = as('member-token');
const TREASURER = as('treasurer-token');
const ANONYMOUS = {};
type Copy = 'members' | 'public';
const words = (value: string) => ({ blocks: [paragraph(text(value))] });
const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const pass: Texter = (job) => Promise.resolve({ sha256: sha(Buffer.from(job.copy)), pages: [{ text: 'page', extra: '' }] });

describe.skipIf(!live)('the stored final PDFs (NEWS-RENDER R5b-1)', () => {
  let api: Api;
  let owner: pg.Client;
  let office: string;
  let year = 2050;
  const content = () => api.client(ContentService);
  const logged: string[] = [];
  const deps = () => ({ db: api.pool, calendar: calendarSource(api.pool, createStructuredLogger({ sink: (line: string) => void logged.push(line) })), readImage: () => Promise.resolve(undefined) });
  /** The keeper's pass over every frozen edition; how many finals it queued for `id`. */
  const keep = async (id?: string): Promise<number> => {
    const before = id === undefined ? 0 : (await finals(id)).length;
    const all = await keepAllFinals(deps());
    return id === undefined ? all : (await finals(id)).length - before;
  };
  /** The worker's job, by hand: a stand-in PDF naming the sha256 of the input it was given; every final gated (a pass). */
  const work = () => drainRenderJobs(api.worker, { render: (m) => Promise.resolve({ kind: 'pdf', pdf: tinyPdf(2, sha(JSON.stringify(m.issue))), warnings: [] }), gate: pass });

  const edition = async (): Promise<string> => {
    year += 1;
    return insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 70, 1, 'Made-up Issue', 'regular', $2, $3, 'collecting') RETURNING id`,
      [`${year}-02`, `${year}-02-01`, `${year}-03-31`],
    );
  };
  const row = async (id: string): Promise<EditionRow> => (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [id])).rows[0] as EditionRow;
  const piece = (editionId: string, title: string, body: unknown, extra: Partial<Parameters<typeof publishItem>[1]> = {}) =>
    publishItem(api.pool, { slug: `r5b1-${randomUUID().slice(0, 8)}`, officeId: office, title, body, editionId, ...extra });
  const mark = async (subject: 'content_item_id' | 'occurrence_id', id: string, field: string | null, quote: string | null, category = 'member_address'): Promise<string> =>
    (await owner.query<{ id: string }>(`INSERT INTO redaction_mark (${subject}, field, quote, category, created_by_sub) VALUES ($1, $2, $3, $4, 'sub-officer') RETURNING id`, [id, field, quote, category])).rows[0]
      ?.id as string;
  const lift = async (id: string): Promise<void> => {
    await owner.query(`INSERT INTO redaction_mark_removal (mark_id, status, proposed_by_sub) VALUES ($1, 'pending', 'sub-officer')`, [id]);
    await owner.query(`UPDATE redaction_mark_removal SET status = 'applied', approved_by_sub = 'sub-editor', approved_at = now() WHERE mark_id = $1`, [id]);
    await owner.query(`UPDATE redaction_mark SET status = 'removed', removed_at = now() WHERE id = $1`, [id]);
  };
  interface FinalRow {
    id: string;
    audience: Copy;
    status: string;
    refusal: string | null;
    input_sha256: Buffer;
    file_id: string | null;
    kept: boolean;
    creation_seconds: string;
    quotes: string[];
    input: Record<string, unknown>;
  }
  /** The edition's finals, oldest first, as the owner sees them. */
  const finals = async (id: string): Promise<FinalRow[]> =>
    (
      await owner.query<FinalRow>(
        `SELECT j.id, j.audience, j.status, j.refusal, j.input_sha256, j.file_id, p.pdf IS NOT NULL AS kept, p.creation_seconds, p.quotes, p.input
           FROM render_job j JOIN render_payload p ON p.job_id = j.id WHERE j.edition_id = $1 AND j.kind = 'final' ORDER BY j.created_at, j.audience`,
        [id],
      )
    ).rows;
  const listed = async (id: string, options = EDITOR, copy: Copy = 'members') =>
    (await content().getEditionIssue({ editionId: id, audience: copy === 'members' ? Audience.MEMBERS : Audience.PUBLIC }, options)).finals;
  const read = async (editionId: string, jobId: string, options: object = EDITOR): Promise<{ filename: string | undefined; bytes: Buffer }> => {
    let filename: string | undefined;
    const chunks: Buffer[] = [];
    for await (const m of content().readProof({ editionId, jobId }, options)) {
      if (m.part.case === 'head') filename = m.part.value.filename;
      else if (m.part.case === 'chunk') chunks.push(Buffer.from(m.part.value));
    }
    return { filename, bytes: Buffer.concat(chunks) };
  };
  const refusedWith = async (call: () => Promise<unknown>): Promise<Code | undefined> => {
    try {
      await call();
      return undefined;
    } catch (error) {
      return ConnectError.from(error).code;
    }
  };
  /** A frozen edition with one public piece (with a members passage), one members-only piece and one event; its finals made. */
  const frozenIssue = async (secret: string) => {
    const id = await edition();
    const shown = await piece(id, 'Harbor Notes', { blocks: [paragraph(text(`${secret} opens the harbor.`), membersSpan(` Members-only aside about the Wrenfield dock ${secret}.`))] });
    const members = await piece(id, 'Members Corner Bulletin', words(`The Larkspur hall booking for ${secret} is members only.`), { visibility: 'members' });
    await freezeChecked(content(), id, EDITOR);
    return { id, shown, members };
  };

  beforeAll(async () => {
    api = await startApi('nwfl_finals');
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

  describe('the freeze', () => {
    it('queues both finals, each built from the snapshot through today’s lens, created at frozen_at, with the gate’s quotes', async () => {
      const { id } = await frozenIssue('Ospreyvale');
      const made = await finals(id);
      expect(made.map((f) => [f.audience, f.status])).toEqual([
        ['members', 'queued'],
        ['public', 'queued'],
      ]);
      const frozen = await row(id);
      for (const f of made) {
        const proof = await proofOf(deps(), frozen, f.audience);
        // The very input a frozen proof renders: the snapshot as today's redaction reads it.
        expect(f.input).toEqual(JSON.parse(JSON.stringify(proof.input)));
        expect(f.input_sha256.equals(proof.sha256)).toBe(true);
        expect(Number(f.creation_seconds)).toBe(Math.floor((frozen.frozen_at as Date).getTime() / 1000));
      }
      const [members, pub] = made as [FinalRow, FinalRow];
      expect(JSON.stringify(members.input)).toContain('Wrenfield dock');
      expect(JSON.stringify(members.input)).toContain('Larkspur hall');
      expect(JSON.stringify(pub.input)).not.toContain('Wrenfield');
      expect(JSON.stringify(pub.input)).not.toContain('Larkspur');
      // The public final must not print what only the members copy holds; nothing the public copy prints is a quote.
      expect(pub.quotes.some((q) => q.includes('Wrenfield dock'))).toBe(true);
      expect(pub.quotes.some((q) => q.includes('Larkspur hall'))).toBe(true);
      // A members-only piece's title is a quote only where the public copy does not print it (a teaser would).
      expect(pub.quotes.some((q) => q.includes('Members Corner Bulletin'))).toBe(!JSON.stringify(pub.input).includes('Members Corner Bulletin'));
      // Nothing the public copy prints is a quote (folded as the gate folds), so a sound public final passes.
      const printed = probeFolded(printedTexts(pub.input as unknown as IssueRenderInput).map((t) => t.text).join(' '));
      expect(printed).toContain(probeFolded('Ospreyvale opens the harbor.'));
      expect(pub.quotes.filter((q) => printed.includes(probeFolded(q)))).toEqual([]);
      expect(members.quotes).toEqual([]);
    });

    it('stores them once rendered and gated: two stored_files of the edition, listed for the Editor, public_pdf_file_id untouched', async () => {
      const { id } = await frozenIssue('Pipitmoor');
      await work();
      const made = await finals(id);
      expect(made.map((f) => [f.audience, f.status, f.kept, f.file_id !== null])).toEqual([
        ['members', 'done', true, true],
        ['public', 'done', true, true],
      ]);
      const files = await owner.query(`SELECT audience, role FROM stored_file WHERE edition_id = $1 ORDER BY audience`, [id]);
      expect(files.rows).toEqual([
        { audience: 'members', role: 'primary' },
        { audience: 'public', role: 'primary' },
      ]);
      expect((await row(id)).public_pdf_file_id).toBeNull();
      const shown = await listed(id);
      expect(shown.map((f) => [f.audience, f.status, f.final, f.kept, f.outOfDate, f.again])).toEqual([
        [Audience.MEMBERS, ProofStatus.DONE, true, true, false, false],
        [Audience.PUBLIC, ProofStatus.DONE, true, true, false, false],
      ]);
      // The proofs list is the proofs': no final in it.
      expect((await content().getEditionIssue({ editionId: id, audience: Audience.MEMBERS }, EDITOR)).proofs).toEqual([]);
    });

    it('is not undone by a treasurer write after the freeze: it is refused, and the finals stay current', async () => {
      const { id } = await frozenIssue('Teal Narrows');
      await work();
      const before = await finals(id);
      const written = await refusedWith(() =>
        content().saveTreasurerReport({ editionId: id, report: { periodLabel: 'January', beginningCents: 100n, depositsCents: 0n, checksCents: 0n, endingCents: 100n } }, TREASURER),
      );
      expect(written).toBe(Code.FailedPrecondition);
      expect(await keep(id)).toBe(0);
      expect((await finals(id)).map((f) => [f.id, f.kept])).toEqual(before.map((f) => [f.id, true]));
    });
  });

  describe('what is not kept', () => {
    it('keeps no finals for an open edition, nor for a frozen one with no snapshot (frozen before 0040)', async () => {
      const open = await edition();
      await piece(open, 'Open Piece', words('Still open.'));
      expect(await keepFinals(deps(), await row(open))).toEqual({ queued: [], tooLarge: [], spent: [] });
      const old = await edition();
      await owner.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [old]);
      expect(await keepFinals(deps(), await row(old))).toEqual({ queued: [], tooLarge: [], spent: [] });
      expect(await finals(old)).toEqual([]);
    });

    it('refuses a freeze whose issue is too large to send to the renderer: nothing is frozen or queued', async () => {
      const id = await edition();
      // 50 paragraphs of 90,000 characters each: every one within the renderer's string cap, 4.5 MB in all.
      await piece(id, 'A Very Long Piece', { blocks: Array.from({ length: 50 }, (_, i) => paragraph(text(`${i} ${'z'.repeat(90_000)}`))) });
      const refused = await freezeChecked(content(), id, EDITOR).then(
        () => undefined,
        (error: unknown) => ConnectError.from(error),
      );
      // R5b-2 (A26 S1): an issue too large to render cannot be signed off (its sign-off proof is refused), so the freeze
      // is refused before it builds anything.
      const pair = await content().getFreezeCheck({ editionId: id }, EDITOR);
      const asked = await content().openSignoff({ editionId: id, membersInputSha256: pair.membersInputSha256, publicInputSha256: pair.publicInputSha256 }, EDITOR).then(
        () => undefined,
        (error: unknown) => ConnectError.from(error),
      );
      expect([asked?.code, asked?.rawMessage]).toEqual([Code.FailedPrecondition, 'the issue is too large to build a sign-off proof of']);
      expect([refused?.code, refused?.rawMessage]).toEqual([Code.FailedPrecondition, NOT_SIGNED]);
      expect((await owner.query(`SELECT 1 FROM edition_snapshot WHERE edition_id = $1`, [id])).rowCount).toBe(0);
      expect([(await row(id)).status, await finals(id)]).toEqual(['collecting', []]);
    }, 120_000);

    it('runs the keeper with neither a readiness check nor a listener', async () => {
      const { id } = await frozenIssue('Smew Reach');
      await owner.query(`UPDATE render_job SET status = 'refused', refusal = 'superseded', finished_at = now() WHERE edition_id = $1 AND kind = 'final'`, [id]);
      const keeper = startFinalsKeeper({ ...deps(), intervalMs: 10 });
      const deadline = Date.now() + 10_000;
      while ((await finals(id)).length < 4 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      await keeper.stop();
      expect((await finals(id)).length).toBe(4);
    });
  });

  describe('A26 S8: after the sign-off, a final never shows more than at it', () => {
    it('a lifted mark leaves both finals as they are: nothing withheld, nothing queued', async () => {
      const id = await edition();
      const p = await piece(id, 'Grebe Letter', words('Write to Plover Row for the tickets.'));
      const lifted = await mark('content_item_id', p.itemId, 'body', 'Plover Row');
      await freezeChecked(content(), id, EDITOR);
      await work();
      const before = await finals(id);
      await lift(lifted);
      expect(await keep(id)).toBe(0);
      expect((await finals(id)).map((f) => [f.id, f.status, f.kept])).toEqual(before.map((f) => [f.id, f.status, f.kept]));
      for (const f of before) expect((await content().getProof({ editionId: id, jobId: f.id }, EDITOR)).job?.outOfDate).toBe(false);
    });

    it('a mark made after the sign-off still withholds: the affected final is withheld and queued again', async () => {
      const id = await edition();
      const p = await piece(id, 'Shag Letter', words('Write to Murre Row for the tickets.'));
      await freezeChecked(content(), id, EDITOR);
      await work();
      await mark('content_item_id', p.itemId, 'body', 'Murre Row');
      expect(await keep(id)).toBe(2);
    });
  });

  describe('A21.5 and B2(2): a stored final that today’s redaction would change', () => {
    it('a takedown: withheld at once (not listed as ready, not read), re-rendered by the keeper’s queue; its bytes go only when the new one is stored', async () => {
      const { id, shown } = await frozenIssue('Bittern Quay');
      await work();
      const [oldMembers, oldPublic] = (await finals(id)) as [FinalRow, FinalRow];
      await content().withdraw({ itemId: shown.itemId }, PUB);
      // Withheld on every read, before the keeper runs.
      for (const old of [oldMembers, oldPublic]) {
        const got = (await content().getProof({ editionId: id, jobId: old.id }, EDITOR)).job;
        expect([got?.outOfDate, got?.kept, got?.final]).toEqual([true, false, true]);
        expect(await refusedWith(() => read(id, old.id))).toBe(Code.FailedPrecondition);
      }
      // Fix round 1 (B-2): no read lets a final go; its bytes stay, never given, until a newer final of its copy is stored.
      expect((await finals(id)).map((f) => f.kept)).toEqual([true, true]);
      expect((await listed(id)).map((f) => [f.outOfDate, f.kept, f.again])).toEqual([
        [true, false, true],
        [true, false, true],
      ]);
      // The keeper queues both again (not inline: nothing was queued by the takedown itself).
      expect((await finals(id)).length).toBe(2);
      expect(await keep(id)).toBe(2);
      const queued = (await finals(id)).slice(2);
      expect(queued.map((f) => [f.audience, f.status])).toEqual([
        ['members', 'queued'],
        ['public', 'queued'],
      ]);
      for (const f of queued) expect(JSON.stringify(f.input)).not.toContain('Bittern Quay opens');
      expect((await listed(id)).map((f) => [f.status, f.again])).toEqual([
        [ProofStatus.QUEUED, true],
        [ProofStatus.QUEUED, true],
      ]);
      // A second run of the keeper queues nothing more.
      expect(await keep(id)).toBe(0);
      expect((await finals(id)).slice(0, 2).map((f) => f.kept)).toEqual([true, true]);
      await work();
      // The worker's finish stored the new ones and let the old ones go.
      expect((await finals(id)).map((f) => f.kept)).toEqual([false, false, true, true]);
      for (const old of [oldMembers, oldPublic]) expect(await refusedWith(() => read(id, old.id))).toBe(Code.FailedPrecondition);
      const now = await listed(id);
      expect(now.map((f) => [f.status, f.kept, f.outOfDate])).toEqual([
        [ProofStatus.DONE, true, false],
        [ProofStatus.DONE, true, false],
      ]);
      const fresh = await read(id, now[1]?.id as string);
      expect(fresh.bytes.toString('latin1')).toContain(sha(JSON.stringify(queued[1]?.input)));
    });

    it.each([
      ['a new passage mark (a tightening)', 'tighten'],
      ['a lifted mark (a loosening, A25)', 'loosen'],
      ['a policy cell turned to hide', 'policy'],
    ] as const)('%s: the affected finals are withheld and queued again', async (_what, how) => {
      const id = await edition();
      const p = await piece(id, 'Cormorant Letter', words('Write to Avocet Row for the tickets.'));
      const lifted = how === 'loosen' ? await mark('content_item_id', p.itemId, 'body', 'Avocet Row') : undefined;
      await freezeChecked(content(), id, EDITOR);
      await work();
      const before = await finals(id);
      if (how === 'tighten') await mark('content_item_id', p.itemId, 'body', 'Avocet Row');
      // R5b-2: A25's loosening, for an issue frozen with no sign-off (before 0042); signed, see A26 S8 below.
      if (how === 'loosen') await owner.query(`UPDATE edition SET signoff_request_id = NULL WHERE id = $1`, [id]);
      if (how === 'loosen') await lift(lifted as string);
      if (how === 'policy') await owner.query(`UPDATE redaction_policy SET action = 'hide' WHERE audience = 'public' AND category = 'member_address'`);
      try {
        if (how === 'policy') await mark('content_item_id', p.itemId, 'body', 'Avocet Row');
        await keep();
        const after = await finals(id);
        const stale = after.slice(0, 2);
        const again = after.slice(2);
        // The public copy changes (the policy withholds a member's address from it); a copy that changed gets a new final
        // queued and its stored one is withheld (kept until the new one is stored, B-2); a copy that did not keeps its final.
        const queuedFor = new Set(again.map((g) => g.audience));
        expect(queuedFor.has('public')).toBe(true);
        expect(again.every((g) => g.status === 'queued')).toBe(true);
        for (const f of stale) {
          const got = (await content().getProof({ editionId: id, jobId: f.id }, EDITOR)).job;
          expect([f.audience, f.kept, got?.outOfDate]).toEqual([f.audience, true, queuedFor.has(f.audience)]);
        }
        for (const f of again) expect(f.input_sha256.equals(before.find((b) => b.audience === f.audience)?.input_sha256 as Buffer)).toBe(false);
        if (how === 'loosen') for (const f of again) expect(JSON.stringify(f.input)).toContain('Avocet Row');
        else for (const f of again.filter((g) => g.audience === 'public')) expect(JSON.stringify(f.input)).not.toContain('Avocet Row');
      } finally {
        if (how === 'policy') await owner.query(`UPDATE redaction_policy SET action = 'redact' WHERE audience = 'public' AND category = 'member_address'`);
      }
    });

    it('an event that lost only its phone (A21 rulings) withholds the members final', async () => {
      const id = await edition();
      await piece(id, 'Calendar Note', words('See the calendar.'));
      const venue = await insertId(api.pool, `INSERT INTO venue (kind, name, business_address, city, area, phone) VALUES ('business', 'Gannet Grill', '9 Gannet Road', 'Madeupville', 'okaloosa', '850-555-0199') RETURNING id`);
      await insertId(api.pool, `INSERT INTO event_occurrence (title, starts_at, venue_id, visibility) VALUES ('Shorebird Supper', $1, $2, 'members') RETURNING id`, [`${year}-02-10T23:00:00Z`, venue]);
      await freezeChecked(content(), id, EDITOR);
      expect(JSON.stringify((await finals(id))[0]?.input)).toContain('850-555-0199');
      await work();
      await owner.query(`UPDATE venue SET phone = NULL WHERE id = $1`, [venue]);
      const got = (await content().getProof({ editionId: id, jobId: (await finals(id))[0]?.id as string }, EDITOR)).job;
      expect(got?.outOfDate).toBe(true);
      await keep();
      const again = (await finals(id)).filter((f) => f.status === 'queued' && f.audience === 'members');
      expect(again).toHaveLength(1);
      expect(JSON.stringify(again[0]?.input)).toContain('Shorebird Supper');
      expect(JSON.stringify(again[0]?.input)).not.toContain('850-555-0199');
    });

    it('A23 N-1: a venue whose kind changed since the freeze drops its event from the frozen copy (no old street address)', async () => {
      const id = await edition();
      await piece(id, 'Calendar Note', words('See the calendar.'));
      const venue = await insertId(api.pool, `INSERT INTO venue (kind, name, business_address, city, area) VALUES ('business', 'Plover Pavilion', '12 Plover Street', 'Madeupville', 'okaloosa') RETURNING id`);
      await insertId(api.pool, `INSERT INTO event_occurrence (title, starts_at, venue_id, visibility) VALUES ('Sandpiper Social', $1, $2, 'members') RETURNING id`, [`${year}-02-11T23:00:00Z`, venue]);
      await freezeChecked(content(), id, EDITOR);
      expect(JSON.stringify((await proofOf(deps(), await row(id), 'members')).input)).toContain('12 Plover Street');
      await owner.query(`UPDATE venue SET kind = 'virtual', business_address = NULL, city = NULL WHERE id = $1`, [venue]);
      const after = JSON.stringify((await proofOf(deps(), await row(id), 'members')).input);
      expect(after).not.toContain('12 Plover Street');
      expect(after).not.toContain('Sandpiper Social');
    });

    it('does not queue again a final the gate refused for the same input, and queues again one the printer could not be reached for, after a while', async () => {
      const { id } = await frozenIssue('Grebe Point');
      await drainRenderJobs(api.worker, { render: () => Promise.resolve({ kind: 'pdf', pdf: tinyPdf(1), warnings: [] }), gate: (job) => Promise.resolve({ sha256: sha(Buffer.from(job.copy)), code: 'withheld' }) });
      expect((await finals(id)).map((f) => f.refusal)).toEqual(['gate', 'gate']);
      expect(await keep(id)).toBe(0);
      const shown = await listed(id);
      expect(shown.map((f) => [f.status, f.warnings.filter((w) => w.code === 'gate-refused').map((w) => [w.code, w.detail])])).toEqual([
        [ProofStatus.REFUSED, [['gate-refused', 'withheld']]],
        [ProofStatus.REFUSED, [['gate-refused', 'withheld']]],
      ]);
      // A refusal that says nothing about the file (the printer or the gate not reached) is queued again 15 minutes on.
      await owner.query(`UPDATE render_job SET refusal = 'gave_up', finished_at = now() - interval '16 minutes' WHERE edition_id = $1 AND kind = 'final' AND audience = 'public'`, [id]);
      await owner.query(`UPDATE render_job SET refusal = 'gave_up', finished_at = now() WHERE edition_id = $1 AND kind = 'final' AND audience = 'members'`, [id]);
      expect(await keep(id)).toBe(1);
      expect((await finals(id)).slice(2).map((f) => [f.audience, f.status])).toEqual([['public', 'queued']]);
    });

    // Fix round 1, B-3: bounded retries per copy and input; then a named warning until the input changes or someone asks.
    it('makes a final the printer could not make at most 3 times per input, says so on the issue page, and makes it again when the Editor asks', async () => {
      const { id } = await frozenIssue('Grebe Rock');
      const giveUp = () =>
        owner.query(`UPDATE render_job SET status = 'refused', refusal = 'gave_up', finished_at = now() - interval '16 minutes' WHERE edition_id = $1 AND kind = 'final' AND status = 'queued'`, [id]);
      await giveUp();
      expect(await keep(id)).toBe(2);
      await giveUp();
      expect(await keep(id)).toBe(2);
      await giveUp();
      expect(await keep(id)).toBe(0);
      expect((await finals(id)).length).toBe(6);
      const spent = (await listed(id)).map((f) => [f.status, f.warnings.filter((w) => w.code === 'final-tries-spent').map((w) => [w.count, w.detail])]);
      expect(spent).toEqual([
        [ProofStatus.REFUSED, [[3, '']]],
        [ProofStatus.REFUSED, [[3, '']]],
      ]);
      // Who may ask: the Editor or the Admin, for the copies they read; never a member; never an open edition.
      expect(await refusedWith(() => content().remakeFinals({ editionId: id }, MEMBER))).toBe(Code.PermissionDenied);
      const open = await edition();
      expect(await refusedWith(() => content().remakeFinals({ editionId: open }, EDITOR))).toBe(Code.FailedPrecondition);
      const asked = await content().remakeFinals({ editionId: id }, EDITOR);
      expect(asked.finals.map((f) => [f.audience, f.status])).toEqual([
        [Audience.MEMBERS, ProofStatus.QUEUED],
        [Audience.PUBLIC, ProofStatus.QUEUED],
      ]);
      const audit = await owner.query(`SELECT actor_sub, payload FROM audit_event WHERE action = 'finals_remake' AND subject_id = $1`, [id]);
      expect(audit.rows).toEqual([{ actor_sub: 'sub-editor', payload: { audiences: ['members', 'public'] } }]);
      // The count starts again from the job asked for: it and 2 more.
      await giveUp();
      expect(await keep(id)).toBe(2);
      await giveUp();
      expect(await keep(id)).toBe(2);
      await giveUp();
      expect(await keep(id)).toBe(0);
      // Asked again while a copy's final stands: nothing for it.
      await owner.query(`UPDATE render_job SET status = 'refused', refusal = 'superseded' WHERE edition_id = $1 AND kind = 'final' AND audience = 'members' AND id = (SELECT id FROM render_job WHERE edition_id = $1 AND kind = 'final' AND audience = 'members' ORDER BY created_at DESC LIMIT 1)`, [id]);
      const lone = await content().remakeFinals({ editionId: id }, LONE_ADMIN);
      expect(lone.finals.map((f) => [f.audience, f.status])).toEqual([[Audience.PUBLIC, ProofStatus.QUEUED]]);
    });

    it('asks for them again and answers in one step: nothing is read once it is saved, so a connection lost then loses no answer', async () => {
      const { id } = await frozenIssue('Osprey Flats');
      await owner.query(`UPDATE render_job SET status = 'refused', refusal = 'gave_up', finished_at = now() - interval '16 minutes' WHERE edition_id = $1 AND kind = 'final'`, [id]);
      const asked = async () => (await owner.query(`SELECT 1 FROM audit_event WHERE action = 'finals_remake' AND subject_id = $1`, [id])).rowCount;
      const query = api.pool.query.bind(api.pool) as (...args: unknown[]) => Promise<unknown>;
      let late = 0;
      const counting = async (...args: unknown[]): Promise<unknown> => {
        if ((await asked()) !== 0) late += 1;
        return query(...args);
      };
      Object.assign(api.pool, { query: counting });
      try {
        expect((await content().remakeFinals({ editionId: id }, EDITOR)).finals.map((f) => f.status)).toEqual([ProofStatus.QUEUED, ProofStatus.QUEUED]);
      } finally {
        Object.assign(api.pool, { query });
      }
      expect([await asked(), late]).toEqual([1, 0]);
    });

    // Fix round 1, S-3 (the challenger's X9): a current final whose bytes went (a newer one was stored) is made again.
    it('makes the first final again when a mark is added and then lifted (input A, B, then A)', async () => {
      const id = await edition();
      const p = await piece(id, 'Shag Bay Letter', words('Meet at Whimbrel Row for the tickets.'));
      await freezeChecked(content(), id, EDITOR);
      await work();
      const first = (await finals(id)).find((f) => f.audience === 'public') as FinalRow;
      const held = await mark('content_item_id', p.itemId, 'body', 'Whimbrel Row');
      await keep(id);
      await work();
      const pub = () => finals(id).then((all) => all.filter((f) => f.audience === 'public'));
      expect((await pub()).map((f) => [f.status, f.kept])).toEqual([
        ['done', false],
        ['done', true],
      ]);
      await lift(held);
      expect(await keep(id)).toBeGreaterThanOrEqual(1);
      await work();
      const again = (await pub()).at(-1) as FinalRow;
      expect([again.status, again.kept, again.input_sha256.equals(first.input_sha256)]).toEqual(['done', true, true]);
      expect((await content().getProof({ editionId: id, jobId: again.id }, EDITOR)).job?.outOfDate).toBe(false);
    });
  });

  describe('reads (item 20)', () => {
    let id: string;
    let members: string;
    let pub: string;
    let fileIds: string[];

    beforeAll(async () => {
      ({ id } = await frozenIssue('Kittiwake Cove'));
      await work();
      const made = await finals(id);
      members = made[0]?.id as string;
      pub = made[1]?.id as string;
      fileIds = made.map((f) => f.file_id as string);
    });

    it('the Editor and the Admin read both finals, each read audited as final_read with no text', async () => {
      for (const who of [EDITOR, ADMIN]) {
        const m = await read(id, members, who);
        const p = await read(id, pub, who);
        expect(m.filename).toMatch(/^final-\d{4}-02-members\.pdf$/);
        expect(p.filename).toMatch(/^final-\d{4}-02-public\.pdf$/);
        expect(m.bytes.subarray(0, 5).toString()).toBe('%PDF-');
      }
      const audits = await owner.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM audit_event WHERE action = 'final_read' AND subject_id = $1 ORDER BY id`, [id]);
      expect(audits.rows.map((r) => r.payload)).toEqual([
        { job: members, audience: 'members' },
        { job: pub, audience: 'public' },
        { job: members, audience: 'members' },
        { job: pub, audience: 'public' },
      ]);
    });

    it('an officer who reads the members copy reads the members final, never the public one before Publish', async () => {
      for (const who of [OFFICER, PUB]) {
        expect((await read(id, members, who)).bytes.subarray(0, 5).toString()).toBe('%PDF-');
        expect((await content().getProof({ editionId: id, jobId: members }, who)).job?.final).toBe(true);
        expect(await refusedWith(() => read(id, pub, who))).toBe(Code.PermissionDenied);
        expect(await refusedWith(() => content().getProof({ editionId: id, jobId: pub }, who))).toBe(Code.PermissionDenied);
      }
    });

    it('the Admin outside the members group reads only the public final', async () => {
      expect((await read(id, pub, LONE_ADMIN)).bytes.length).toBeGreaterThan(0);
      expect(await refusedWith(() => read(id, members, LONE_ADMIN))).toBe(Code.PermissionDenied);
    });

    it('a member or the public reads neither final, by either read', async () => {
      for (const who of [MEMBER, ANONYMOUS]) {
        for (const job of [members, pub]) {
          expect(await refusedWith(() => read(id, job, who))).toBeOneOf([Code.PermissionDenied, Code.Unauthenticated]);
          expect(await refusedWith(() => content().getProof({ editionId: id, jobId: job }, who))).toBeOneOf([Code.PermissionDenied, Code.Unauthenticated]);
        }
      }
    });

    it('ReadFile never serves a final’s stored_file, to anyone: nothing is hosted before Publish', async () => {
      for (const who of [ANONYMOUS, MEMBER, OFFICER, EDITOR, ADMIN]) {
        for (const fileId of fileIds) {
          const code = await refusedWith(async () => {
            for await (const _ of content().readFile({ fileId }, who)) void _;
          });
          expect(code, `${fileId}`).toBe(Code.NotFound);
        }
      }
    });

    it('gives no final whose read cannot be audited', async () => {
      await owner.query(`ALTER TABLE audit_event ADD CONSTRAINT r5b1_no_final_read CHECK (action <> 'final_read') NOT VALID`);
      try {
        expect(await refusedWith(() => read(id, members))).not.toBeUndefined();
      } finally {
        await owner.query(`ALTER TABLE audit_event DROP CONSTRAINT r5b1_no_final_read`);
      }
    });

    it('BuildProof never builds or returns a final', async () => {
      const job = (await content().buildProof({ editionId: id, audience: Audience.MEMBERS }, EDITOR)).job;
      expect(job?.final).toBe(false);
      expect(job?.id).not.toBe(members);
    });
  });

  describe('A23 N-3 and N-4: proofs', () => {
    it('BuildProof does not hand back a queued proof a mark has made stale: it queues a new one', async () => {
      const id = await edition();
      const p = await piece(id, 'Heron Bulletin', words('Meet at Curlew Lane on Friday.'));
      await freezeChecked(content(), id, EDITOR);
      await work();
      const first = (await content().buildProof({ editionId: id, audience: Audience.PUBLIC }, EDITOR)).job?.id as string;
      const same = (await content().buildProof({ editionId: id, audience: Audience.PUBLIC }, EDITOR)).job?.id as string;
      expect(same).toBe(first);
      await mark('content_item_id', p.itemId, 'body', 'Curlew Lane');
      const next = (await content().buildProof({ editionId: id, audience: Audience.PUBLIC }, EDITOR)).job?.id as string;
      expect(next).not.toBe(first);
      await work();
      expect((await owner.query(`SELECT id, status, refusal FROM render_job WHERE id = ANY($1) ORDER BY created_at`, [[first, next]])).rows).toEqual([
        { id: first, status: 'refused', refusal: 'superseded' },
        { id: next, status: 'done', refusal: null },
      ]);
    });

    it('ReadProof lets go the bytes of a proof of a frozen edition it refuses as out of date', async () => {
      const id = await edition();
      const p = await piece(id, 'Dunlin Digest', words('Gather at Sanderling Point.'));
      await freezeChecked(content(), id, EDITOR);
      const job = (await content().buildProof({ editionId: id, audience: Audience.MEMBERS }, EDITOR)).job?.id as string;
      await work();
      await mark('content_item_id', p.itemId, 'body', 'Sanderling Point');
      expect(await refusedWith(() => read(id, job))).toBe(Code.FailedPrecondition);
      expect((await owner.query(`SELECT pdf IS NULL AS gone FROM render_payload WHERE job_id = $1`, [job])).rows).toEqual([{ gone: true }]);
    });
  });
});
