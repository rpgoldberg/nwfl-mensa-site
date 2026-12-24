// ============================================================================
// NEWS-RENDER R5a on a live Postgres: the Editor's proof (ContentService
// BuildProof, GetProof, ReadProof) and the freeze's snapshot, through the
// real gRPC server, with the worker's job run by hand.
//
//   S5     a pending (unapproved) piece shows in the proof only: never in a
//          members or public read (GetEditionIssue's issue JSON, the
//          newsletter export); the proof is never a stored file, never an
//          edition's public_pdf_file_id, and ReadFile cannot reach it;
//   A15    a proof before the freeze shows the pages printed in every issue
//          at their live version (officers-only ones never), with a note;
//   A12    an edition with no volume or issue gets a proof with a note; the
//          freeze still refuses it;
//   B2(1)  the freeze snapshots the issue-render/1 input per copy; a frozen
//          edition's proof renders the snapshot, whatever changed since;
//   20     Build, Get and Read proof: the Editor and the Admin only, never a
//          copy wider than the caller's own;
//   21     proof_request and proof_read audited; a read that cannot be
//          audited is not given;
//   23     the warnings (pending, standing pages live, no volume, empty
//          sections, and the render's own) come back with the job;
//   13     the same frozen input renders the same bytes (real Typst).
// Every name, place and value here is made up.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentService, ProofStatus } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { NewsletterService } from '../../src/gen/nwfl/mensa/v1/newsletter_pb.js';
import { MAX_PROOF_BYTES } from '../../src/render/proof-jobs.js';
import { DEFAULT_LIMITS } from '../../src/render/typst.js';
import { drainRenderJobs, localRender } from '../../src/render/render-job.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, paragraph, publishItem, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';
import { HAVE_TYPST, TYPST, inspect, scratchDir } from './inspect.js';
import { tinyPdf } from './tiny-pdf.js';

const EDITOR = as('editor-token');
const ADMIN = as('admin-token');
const LONE_ADMIN = as('lone-admin-token');
const PUB = as('pub-token');
const MEMBER = as('member-token');
const AGENT = as('agent-token');

const C = {
  published: 'PublishedHarborLantern',
  pending: 'PendingProofCanaryWillow',
  standing: 'StandingCoverHeron',
  officers: 'OfficersOnlyStandingMoth',
  after: 'AfterFreezeRepublishOtter',
} as const;

const words = (value: string) => ({ blocks: [paragraph(text(value))] });

describe.skipIf(!live)('the Editor’s proof (NEWS-RENDER R5a)', () => {
  let api: Api;
  let owner: pg.Client;
  let office: string;
  let open: string;
  let bare: string;
  let empty: string;
  let pendingItem: string;
  const content = () => api.client(ContentService);
  /** Runs the worker's job with a stand-in renderer: a tiny PDF naming the job's input sha256. */
  const work = () => drainRenderJobs(api.worker, { render: (m) => Promise.resolve({ kind: 'pdf', pdf: tinyPdf(4, createHash('sha256').update(JSON.stringify(m.issue)).digest('hex')), warnings: [{ code: 'long-word', count: 1 }] }) });
  const payload = async (job: string): Promise<{ input: Record<string, unknown>; warnings: unknown }> =>
    (await owner.query(`SELECT input, warnings FROM render_payload WHERE job_id = $1`, [job])).rows[0] as { input: Record<string, unknown>; warnings: unknown };
  const proofText = (input: Record<string, unknown>): string => JSON.stringify(input);
  const read = async (editionId: string, jobId: string, options = EDITOR): Promise<{ head: { filename: string; sizeBytes: bigint } | undefined; bytes: Buffer }> => {
    let head: { filename: string; sizeBytes: bigint } | undefined;
    const chunks: Buffer[] = [];
    for await (const message of content().readProof({ editionId, jobId }, options)) {
      if (message.part.case === 'head') head = message.part.value;
      else if (message.part.case === 'chunk') chunks.push(Buffer.from(message.part.value));
    }
    return { head, bytes: Buffer.concat(chunks) };
  };
  const edition = async (slug: string, volume: number | null, issue: number | null): Promise<string> =>
    insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, $2, $3, 'February-March 2034', 'regular', '2034-02-01', '2034-03-31', 'collecting') RETURNING id`,
      [slug, volume, issue],
    );
  const audits = async (action: string, subject: string): Promise<Record<string, unknown>[]> =>
    (await owner.query<Record<string, unknown>>(`SELECT actor_sub, payload FROM audit_event WHERE action = $1 AND subject_id = $2 ORDER BY id`, [action, subject])).rows;

  beforeAll(async () => {
    api = await startApi('nwfl_proof');
    const db = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    open = await edition('2034-02', 42, 1);
    bare = await edition('2034-04', null, null);
    empty = await edition('2034-06', 42, 3);
    await publishItem(api.pool, { slug: 'proof-published', officeId: office, title: 'A Published Piece', editionId: open, body: words(`${C.published} opens the issue.`) });
    // A piece picked for the edition and sent for approval, not approved: its working version is ready.
    pendingItem = await insertId(api.pool, `INSERT INTO content_item (slug, kind, office_id) VALUES ('proof-pending', 'article', $1) RETURNING id`, [office]);
    const body = words(`${C.pending} waits for approval.`);
    const version = await insertId(
      api.pool,
      `INSERT INTO content_version (item_id, n, title, visibility, body_ast, created_by_sub, acting_office_id, target_newsletter, edition_id)
       VALUES ($1, 1, 'A Pending Piece', 'public', $2, 'sub-author', $3, true, $4) RETURNING id`,
      [pendingItem, JSON.stringify(body), office, open],
    );
    await api.pool.query(`UPDATE content_version SET status = 'ready', content_hash = $2, ready_at = now() WHERE id = $1`, [version, createHash('sha256').update(JSON.stringify(body)).digest()]);
    await api.pool.query(`UPDATE content_item SET state = 'ready', working_version_id = $2 WHERE id = $1`, [pendingItem, version]);
    // The pages printed in every issue: one public, one officers-only (never printed).
    const standing = await publishItem(api.pool, { slug: 'proof-standing', kind: 'page', officeId: office, title: 'About Us', body: words(`${C.standing} is on every cover.`) });
    const secret = await publishItem(api.pool, { slug: 'proof-officers', kind: 'page', officeId: office, title: 'Officers Page', visibility: 'officers', body: words(`${C.officers} never prints.`) });
    await api.pool.query(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'cover', 1), ($2, 'back', 1)`, [standing.itemId, secret.itemId]);
  }, 180_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  describe('S5, A15: an open edition’s proof', () => {
    let members: string;
    let pub: string;

    beforeAll(async () => {
      members = (await content().buildProof({ editionId: open, audience: Audience.MEMBERS }, EDITOR)).job?.id as string;
      pub = (await content().buildProof({ editionId: open, audience: Audience.PUBLIC }, EDITOR)).job?.id as string;
    });

    it('holds the published piece, the pending piece and the standing page at its live version, never the officers-only page', async () => {
      for (const job of [members, pub]) {
        const input = proofText((await payload(job)).input);
        for (const canary of [C.published, C.pending, C.standing]) expect(input, canary).toContain(canary);
        expect(input).not.toContain(C.officers);
      }
    });

    it('says so in its warnings: one piece waiting, one standing page at its live version', async () => {
      const job = (await content().getProof({ editionId: open, jobId: members }, EDITOR)).job;
      expect(job?.status).toBe(ProofStatus.QUEUED);
      expect(job?.audience).toBe(Audience.MEMBERS);
      expect(job?.warnings.map((w) => [w.code, w.count])).toEqual(
        expect.arrayContaining([
          ['pending', 1],
          ['standing-live', 1],
        ]),
      );
    });

    it('never shows the pending piece in a members or public read', async () => {
      for (const audience of [Audience.MEMBERS, Audience.PUBLIC]) {
        const issue = await content().getEditionIssue({ editionId: open, audience }, EDITOR);
        expect(issue.contentJson).toContain(C.published);
        expect(issue.contentJson).not.toContain(C.pending);
        expect(issue.items.map((i) => i.itemId)).not.toContain(pendingItem);
        const exported = await api.client(NewsletterService).exportEdition({ editionId: open, audience }, AGENT);
        expect(exported.contentJson).not.toContain(C.pending);
      }
    });

    it('gives back the job being built instead of a second, and audits each new job as proof_request', async () => {
      const again = await content().buildProof({ editionId: open, audience: Audience.MEMBERS }, EDITOR);
      expect(again.job?.id).toBe(members);
      const rows = await audits('proof_request', open);
      expect(rows.map((r) => [r['actor_sub'], (r['payload'] as Record<string, unknown>)['job'], (r['payload'] as Record<string, unknown>)['audience']])).toEqual([
        ['sub-editor', members, 'members'],
        ['sub-editor', pub, 'public'],
      ]);
    });

    it('is read only once done, to the Editor and the Admin, audited as proof_read; never a stored file or the public PDF', async () => {
      await expect(read(open, members)).rejects.toMatchObject({ code: Code.NotFound });
      const files = (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM stored_file`)).rows[0];
      expect(await work()).toBe(2);
      const job = (await content().getProof({ editionId: open, jobId: members }, EDITOR)).job;
      expect([job?.status, job?.pages, job?.kept]).toEqual([ProofStatus.DONE, 4, true]);
      expect(job?.warnings.map((w) => w.code)).toContain('long-word');
      const { head, bytes } = await read(open, members);
      expect(head?.filename).toBe('proof-2034-02-members.pdf');
      expect(Number(head?.sizeBytes)).toBe(bytes.length);
      expect(bytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.7');
      expect((await read(open, members, ADMIN)).bytes).toEqual(bytes);
      expect((await audits('proof_read', open)).map((r) => [r['actor_sub'], (r['payload'] as Record<string, unknown>)['job']])).toEqual([
        ['sub-editor', members],
        ['sub-admin', members],
      ]);
      // S5: nothing reaches a stored file, the public PDF, or ReadFile.
      expect((await owner.query(`SELECT count(*)::int AS n FROM stored_file`)).rows[0]).toEqual(files);
      expect((await owner.query(`SELECT public_pdf_file_id FROM edition WHERE id = $1`, [open])).rows[0]).toEqual({ public_pdf_file_id: null });
      const readFile = async (): Promise<void> => {
        for await (const _ of content().readFile({ fileId: members }, EDITOR)) void _;
      };
      await expect(readFile()).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('answers a job of another edition, an unknown job and a malformed id as not found', async () => {
      await expect(content().getProof({ editionId: bare, jobId: members }, EDITOR)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(read(bare, members)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(content().getProof({ editionId: open, jobId: randomUUID() }, EDITOR)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(content().getProof({ editionId: open, jobId: 'nope' }, EDITOR)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content().buildProof({ editionId: randomUUID(), audience: Audience.MEMBERS }, EDITOR)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(content().buildProof({ editionId: open, audience: Audience.UNSPECIFIED }, EDITOR)).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('lists the newest proofs on the issue page, the copies the caller may read only', async () => {
      const issue = await content().getEditionIssue({ editionId: open, audience: Audience.MEMBERS }, EDITOR);
      expect(issue.proofs.map((p) => p.id).sort()).toEqual([members, pub].sort());
      const lone = await content().getEditionIssue({ editionId: open, audience: Audience.PUBLIC }, LONE_ADMIN);
      expect(lone.proofs.map((p) => p.id)).toEqual([pub]);
    });

    it('is read up to its size limit, and one byte more is answered as not kept, whatever the database holds', async () => {
      const as = async (size: number) => {
        await owner.query(`UPDATE render_payload SET pdf = decode('255044462d312e370a', 'hex') || convert_to(repeat('x', $2::int - 9), 'UTF8') WHERE job_id = $1`, [members, size]);
        return (await read(open, members)).bytes.length;
      };
      const kept = (await owner.query<{ pdf: Buffer }>(`SELECT pdf FROM render_payload WHERE job_id = $1`, [members])).rows[0]!.pdf;
      await owner.query(`ALTER TABLE render_payload DISABLE TRIGGER USER`);
      await owner.query(`ALTER TABLE render_payload DROP CONSTRAINT render_payload_pdf`);
      try {
        expect(await as(MAX_PROOF_BYTES)).toBe(MAX_PROOF_BYTES);
        await expect(as(MAX_PROOF_BYTES + 1)).rejects.toMatchObject({ code: Code.NotFound });
        expect(MAX_PROOF_BYTES).toBe(DEFAULT_LIMITS.maxOutputBytes);
      } finally {
        await owner.query(`UPDATE render_payload SET pdf = $2 WHERE job_id = $1`, [members, kept]);
        await owner.query(`ALTER TABLE render_payload ADD CONSTRAINT render_payload_pdf CHECK (octet_length(pdf) BETWEEN 1 AND 20971520)`);
        await owner.query(`ALTER TABLE render_payload ENABLE TRIGGER USER`);
      }
    }, 180_000);

    it('refuses a read that cannot be audited', async () => {
      await owner.query(`ALTER TABLE audit_event ADD CONSTRAINT r5a_refuse_proof_read CHECK (action <> 'proof_read') NOT VALID`);
      try {
        await expect(read(open, members)).rejects.toBeInstanceOf(ConnectError);
      } finally {
        await owner.query(`ALTER TABLE audit_event DROP CONSTRAINT r5a_refuse_proof_read`);
      }
    });
  });

  describe('item 20: who may build and read a proof', () => {
    it.each([
      ['an officer who is not the Editor', PUB],
      ['a member', MEMBER],
    ])('refuses %s', async (_who, options) => {
      await expect(content().buildProof({ editionId: open, audience: Audience.PUBLIC }, options)).rejects.toMatchObject({ code: Code.PermissionDenied });
      const job = (await content().buildProof({ editionId: open, audience: Audience.PUBLIC }, EDITOR)).job?.id as string;
      await expect(content().getProof({ editionId: open, jobId: job }, options)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(read(open, job, options)).rejects.toMatchObject({ code: Code.PermissionDenied });
    });

    it('refuses the public with no token', async () => {
      await expect(content().buildProof({ editionId: open, audience: Audience.PUBLIC })).rejects.toMatchObject({ code: Code.Unauthenticated });
    });

    it('gives the Admin outside the members group the public copy only', async () => {
      await expect(content().buildProof({ editionId: open, audience: Audience.MEMBERS }, LONE_ADMIN)).rejects.toMatchObject({ code: Code.PermissionDenied });
      const members = (await content().buildProof({ editionId: open, audience: Audience.MEMBERS }, EDITOR)).job?.id as string;
      await expect(content().getProof({ editionId: open, jobId: members }, LONE_ADMIN)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(read(open, members, LONE_ADMIN)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect((await content().buildProof({ editionId: open, audience: Audience.PUBLIC }, LONE_ADMIN)).job?.audience).toBe(Audience.PUBLIC);
    });
  });

  describe('A12, item 23: the notes', () => {
    it('builds a proof of an edition with no volume or issue, with a note; the freeze still refuses it', async () => {
      const job = (await content().buildProof({ editionId: bare, audience: Audience.MEMBERS }, EDITOR)).job;
      expect(job?.warnings.map((w) => w.code)).toContain('no-volume');
      expect((await payload(job?.id as string)).input['edition']).toMatchObject({ volume: null, issueNumber: null });
      await expect(content().freezeEdition({ editionId: bare }, EDITOR)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });

    it('names the empty sections of an edition with no piece of its own and no event', async () => {
      const job = (await content().buildProof({ editionId: empty, audience: Audience.PUBLIC }, EDITOR)).job;
      const note = job?.warnings.find((w) => w.code === 'empty-section');
      expect(note).toMatchObject({ code: 'empty-section', count: 4, detail: 'front, article, end, calendar' });
      expect(job?.warnings.map((w) => w.code)).not.toContain('pending');
    });
  });

  describe('B2(1): the freeze snapshots each copy, and a frozen proof renders the snapshot', () => {
    let frozen: string;
    let snapshots: Record<string, { input: Record<string, unknown>; input_sha256: Buffer }>;

    beforeAll(async () => {
      frozen = await edition('2034-08', 42, 4);
      await publishItem(api.pool, { slug: 'proof-frozen', officeId: office, title: 'A Frozen Piece', editionId: frozen, body: words(`${C.published} in the frozen issue.`) });
      await freezeChecked(content(), frozen, EDITOR);
      snapshots = Object.fromEntries(
        (await owner.query<{ audience: string; input: Record<string, unknown>; input_sha256: Buffer }>(`SELECT audience, input, input_sha256 FROM edition_snapshot WHERE edition_id = $1`, [frozen])).rows.map((r) => [r.audience, { input: r.input, input_sha256: r.input_sha256 }]),
      );
    });

    it('stores the issue-render/1 input for the members and the public copy, with its sha256', () => {
      expect(Object.keys(snapshots).sort()).toEqual(['members', 'public']);
      for (const audience of ['members', 'public']) {
        const snap = snapshots[audience] as { input: Record<string, unknown>; input_sha256: Buffer };
        expect(snap.input['schema']).toBe('issue-render/1');
        expect(snap.input['audience']).toBe(audience);
        expect(proofText(snap.input)).toContain(C.published);
        expect(proofText(snap.input)).toContain(C.standing);
        expect(snap.input_sha256).toHaveLength(32);
      }
    });

    it('renders a frozen proof from the snapshot, whatever changed since: no pending piece, no live-standing note', async () => {
      await api.pool.query(`UPDATE office SET title = 'Renamed Since The Freeze' WHERE id = $1`, [office]);
      const job = (await content().buildProof({ editionId: frozen, audience: Audience.MEMBERS }, EDITOR)).job;
      const input = (await payload(job?.id as string)).input;
      expect(input).toEqual(snapshots['members']?.input);
      expect(proofText(input)).not.toContain(C.pending);
      expect(job?.warnings.map((w) => w.code)).not.toContain('standing-live');
    });

    it("renders a frozen public proof from the public copy's own snapshot, never the members one", async () => {
      expect(snapshots['public']?.input).not.toEqual(snapshots['members']?.input);
      const job = (await content().buildProof({ editionId: frozen, audience: Audience.PUBLIC }, EDITOR)).job;
      const input = (await payload(job?.id as string)).input;
      expect(input['audience']).toBe('public');
      expect(input).toEqual(snapshots['public']?.input);
      await work();
    });

    it.skipIf(!HAVE_TYPST)('renders the same frozen input to the same bytes, twice (item 13)', async () => {
      const scratch = scratchDir();
      try {
        const first = (await content().buildProof({ editionId: frozen, audience: Audience.PUBLIC }, EDITOR)).job?.id as string;
        await drainRenderJobs(api.worker, { render: localRender({ typst: TYPST as string, scratch: scratch.dir }) });
        const second = (await content().buildProof({ editionId: frozen, audience: Audience.PUBLIC }, EDITOR)).job?.id as string;
        await drainRenderJobs(api.worker, { render: localRender({ typst: TYPST as string, scratch: scratch.dir }) });
        const [a, b] = [(await read(frozen, first)).bytes, (await read(frozen, second)).bytes];
        expect(a.length).toBeGreaterThan(1000);
        expect(b.equals(a)).toBe(true);
        expect((await inspect(a)).text).toContain(C.published);
      } finally {
        scratch.remove();
      }
    }, 120_000);
  });

  describe.skipIf(!HAVE_TYPST)('S5 with the real Typst: the pending canary is in the proof PDF', () => {
    it('prints the pending piece in the members proof', async () => {
      const scratch = scratchDir();
      try {
        const job = (await content().buildProof({ editionId: open, audience: Audience.PUBLIC }, ADMIN)).job?.id as string;
        await drainRenderJobs(api.worker, { render: localRender({ typst: TYPST as string, scratch: scratch.dir }) });
        const done = (await content().getProof({ editionId: open, jobId: job }, EDITOR)).job;
        expect(done?.status).toBe(ProofStatus.DONE);
        const seen = await inspect((await read(open, job)).bytes);
        expect(seen.text).toContain(C.pending);
        expect(seen.text).toContain(C.standing);
        expect(seen.text).not.toContain(C.officers);
        expect(seen.pages).toBe(done?.pages);
      } finally {
        scratch.remove();
      }
    }, 120_000);
  });
});
