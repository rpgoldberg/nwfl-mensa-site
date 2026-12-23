// ============================================================================
// NEWS-RENDER R5b-2 (A26, THE SIGN-OFF RULE v2), on a live Postgres through the gRPC API, with made-up people:
//   S1   what is signed is GetFreezeCheck's pair; FreezeEdition refuses unless the NEWEST request is signed for
//        exactly the pair it computes (a superseded sign-off, a send-back, a changed issue: refused).
//   S2   OpenSignoff: the Editor or the Admin who reads the members copy, for the pair they see; one open per edition;
//        the sign-off proofs queued with it, their input hash the pair's.
//   S3   who signs: group checks only; exclusions (a) seat, (b) asked or told; turns by the DB clock; barred pairs.
//   S4   SignOff and SendBack carry (request, pair); stale hashes or a moved issue: "The issue changed while you read
//        it"; one decision per request; the note read only by the Editor, the Admin and its signer.
//   S5   audit rows: request, told, signed, sent back, refused (its own transaction); never the note; a failed audit
//        write refuses a decision.
//   S6   GetSignoff and ListSignoffWaiting; the piece list from the A18/A21 read.
//   S7   Publish: the Webmaster or the Admin; refused while a final is queued; sets both files; members read the
//        members final only after it.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { CHANGED, COPIES_MAKING, COPIES_MISSING, NOT_SIGNED, heldTurns, myTurn, noteOf } from '../../src/content/signoff.js';
import { MEMBERS_COPY_NEEDED } from '../../src/auth/roles.js';
import type { Caller } from '../../src/auth/caller.js';
import { ContentService, ProofStatus, SignoffHow, SignoffStatus } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { drainRenderJobs } from '../../src/render/render-job.js';
import { keepAllFinals } from '../../src/content/finals.js';
import { calendarSource } from '../../src/events/service.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import type { Texter } from '../../src/search/pages.js';
import { type Api, MEMBER, as, dump, insertId, startApi } from '../helpers/api.js';
import { paragraph, publishItem, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';
import { tinyPdf } from '../render/tiny-pdf.js';

const EDITOR = as('editor-token');
const ADMIN = as('admin-token');
const MAL = as('mal-token');
const PRESIDENT = as('president-token');
const OFFICER = as('officer-token');
const ADMIN_MAL = as('admin-mal-token');
const sha = (value: Buffer | string): Buffer => createHash('sha256').update(value).digest();
const pass: Texter = (job) => Promise.resolve({ sha256: sha(Buffer.from(job.copy)).toString('hex'), pages: [{ text: 'page', extra: '' }] });

async function codeOf(run: () => Promise<unknown>): Promise<{ code: Code | 'ok'; message: string }> {
  try {
    await run();
    return { code: 'ok', message: '' };
  } catch (error) {
    const e = ConnectError.from(error);
    return { code: e.code, message: e.rawMessage };
  }
}

describe('the turn rules, by themselves (A26 S3)', () => {
  const caller = (groups: string[], withheld: string[] = [], subject = 'sub-x'): Caller => ({ kind: 'user', subject, groups, withheld, scopes: [], audience: 'officers' });
  const request = { requested_by_sub: 'sub-asker', notified_by_sub: 'sub-teller' };
  it('excludes an Editor or Publications seat held or withheld, the asker and the teller, and a caller no group admits', () => {
    expect(heldTurns(caller(['nwfl-office-member-at-large', 'nwfl-office-editor']), request)).toMatchObject({ why: 'excluded_seat' });
    expect(heldTurns(caller(['nwfl-office-member-at-large'], ['nwfl-office-publications']), request)).toMatchObject({ why: 'excluded_seat' });
    expect(heldTurns(caller(['nwfl-office-member-at-large'], [], 'sub-asker'), request)).toMatchObject({ why: 'asked_or_told' });
    expect(heldTurns(caller(['nwfl-officers'], [], 'sub-teller'), request)).toMatchObject({ why: 'asked_or_told' });
    expect(heldTurns(caller(['nwfl-admin', 'nwfl-webmaster']), request)).toMatchObject({ why: 'no_group' });
    expect(heldTurns(caller(['nwfl-office-member-at-large', 'nwfl-office-president', 'nwfl-officers']), request)).toEqual({ turns: [1, 2, 3] });
  });
  it('records the earliest open turn the caller holds (N-5), skips a barred one, and names when a turn opens', () => {
    const at = new Date('2027-01-05T15:00:00Z');
    const turns = [
      { tier: 1, opens_at: at, reason: 'holder', barred: false, open: true, after_told: 0, wait_hours: 72 },
      { tier: 2, opens_at: at, reason: 'no_answer', barred: true, open: true, after_told: 72, wait_hours: 72 },
      { tier: 3, opens_at: null, reason: null, barred: false, open: false, after_told: 144, wait_hours: 72 },
    ];
    expect(myTurn([1, 3], turns)).toEqual({ tier: 1, reason: 'holder' });
    expect(myTurn([2], turns)).toMatchObject({ why: 'barred' });
    const told = myTurn([3], turns);
    expect(told).toMatchObject({ why: 'not_open' });
    expect('message' in told && told.message).toMatch(/opens 144 hours after the Member at Large is told/);
    const later = myTurn([3], [{ tier: 3, opens_at: at, reason: 'no_answer', barred: false, open: false, after_told: 144, wait_hours: 72 }]);
    expect('message' in later && later.message).toMatch(/Tue, Jan 5, 9:00 AM Central/);
  });
  it('keeps a note to 1-2000 characters with LF line breaks and no hidden character, naming the field and never the text', () => {
    expect(noteOf('  p.2: the picnic is 01-17\r\nthanks ')).toBe('p.2: the picnic is 01-17\nthanks');
    for (const bad of ['', '   ', 'x'.repeat(2001)]) expect(() => noteOf(bad)).toThrow();
    expect(noteOf('x'.repeat(2000))).toHaveLength(2000);
    try {
      noteOf('Canary words‮hidden');
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toMatch(/^\[invalid_argument\] The note has a hidden character on line 1/);
      expect((error as Error).message).not.toMatch(/Canary/);
    }
  });
});

describe.skipIf(!live)('the Member at Large sign-off and Publish (NEWS-RENDER R5b-2)', () => {
  let api: Api;
  let owner: pg.Client;
  let office: string;
  let year = 2060;
  const content = () => api.client(ContentService);
  const seats: Record<string, string> = {};

  const edition = async (): Promise<string> => {
    year += 1;
    return insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 80, 1, 'Made-up Sign-off Issue', 'regular', $2, $3, 'collecting') RETURNING id`,
      [`${year}-02`, `${year}-02-01`, `${year}-03-31`],
    );
  };
  const pairOf = async (editionId: string, who = EDITOR) => {
    const check = await content().getFreezeCheck({ editionId }, who);
    return { membersInputSha256: check.membersInputSha256, publicInputSha256: check.publicInputSha256 };
  };
  /** Asks for a sign-off; its two copies are made (RS-1: a decision needs both kept) unless `made` is false. */
  const open = async (editionId: string, who = EDITOR, made = true) => {
    const pair = await pairOf(editionId);
    const signoff = (await content().openSignoff({ editionId, ...pair }, who)).signoff;
    if (made) await work();
    return { requestId: signoff?.id as string, pair, signoff };
  };
  const sign = (r: { requestId: string; pair: { membersInputSha256: string; publicInputSha256: string } }, who = MAL) => codeOf(() => content().signOffEdition({ requestId: r.requestId, ...r.pair }, who));
  const sendBack = (r: { requestId: string; pair: { membersInputSha256: string; publicInputSha256: string } }, note: string, who = MAL) =>
    codeOf(() => content().sendBackEdition({ requestId: r.requestId, ...r.pair, note }, who));
  // COMPOSE C1-6: these issues carry no minutes; the Editor's choice to print without them.
  const freeze = (editionId: string, pair: { membersInputSha256: string; publicInputSha256: string }, who = EDITOR) => codeOf(() => content().freezeEdition({ editionId, ...pair, printWithoutMinutes: true }, who));
  /** The request as if told `hours` ago (asked an hour before). */
  const toldAgo = async (requestId: string, hours: number): Promise<void> => {
    await content().recordSignoffTold({ requestId, how: SignoffHow.PHONE }, EDITOR);
    await owner.query(`UPDATE signoff_request SET requested_at = now() - make_interval(hours => $2 + 1), notified_at = now() - make_interval(hours => $2) WHERE id = $1`, [requestId, hours]);
  };
  const seat = async (slug: string, status: 'active' | 'vacant'): Promise<void> => {
    await owner.query(`DELETE FROM office_term WHERE office_id = $1`, [seats[slug]]);
    await owner.query(`INSERT INTO office_term (office_id, holder_display_name, starts_on, status) VALUES ($1, $2, current_date - 10, $3)`, [seats[slug], status === 'vacant' ? null : 'Made-up Holder', status]);
  };
  const audits = async (editionId: string): Promise<Array<{ action: string; payload: Record<string, unknown>; note: string | null }>> =>
    (await owner.query<{ action: string; payload: Record<string, unknown>; note: string | null }>(`SELECT action, payload, note FROM audit_event WHERE subject_id = $1 AND action LIKE 'signoff_%' ORDER BY id`, [editionId])).rows;
  const work = () => drainRenderJobs(api.worker, { render: (m) => Promise.resolve({ kind: 'pdf', pdf: tinyPdf(2, sha(JSON.stringify(m.issue)).toString('hex')), warnings: [] }), gate: pass });

  beforeAll(async () => {
    api = await startApi('nwfl_signoff');
    const db = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    for (const [slug, title] of [
      ['member-at-large', 'Member at Large'],
      ['president', 'President'],
    ]) {
      seats[slug as string] = (await owner.query<{ id: string }>(`INSERT INTO office (slug, title, kind) VALUES ($1, $2, 'elected') RETURNING id`, [slug, title])).rows[0]?.id as string;
      await seat(slug as string, 'active');
    }
  }, 180_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  describe('S1 and S2: ask, sign, freeze', () => {
    it('freezes only under a sign-off of exactly the pair it computes, and queues sign-off proofs of that input', async () => {
      const id = await edition();
      await publishItem(api.pool, { slug: `so-${randomUUID().slice(0, 8)}`, officeId: office, title: 'Made-up piece', body: { blocks: [paragraph(text('Picnic on the seventeenth.'))] }, editionId: id });
      const pair = await pairOf(id);
      expect(await freeze(id, pair)).toEqual({ code: Code.FailedPrecondition, message: NOT_SIGNED });
      const r = await open(id, EDITOR, false);
      expect(r.signoff?.status).toBe(SignoffStatus.OPEN);
      const jobs = (await owner.query<{ audience: string; input: string; status: string }>(`SELECT audience, encode(input_sha256, 'hex') AS input, status FROM render_job WHERE edition_id = $1 AND kind = 'signoff' ORDER BY audience`, [id])).rows;
      expect(jobs).toEqual([
        { audience: 'members', input: pair.membersInputSha256, status: 'queued' },
        { audience: 'public', input: pair.publicInputSha256, status: 'queued' },
      ]);
      expect(await freeze(id, pair)).toMatchObject({ code: Code.FailedPrecondition });
      await work();
      expect(await sign(r)).toEqual({ code: 'ok', message: '' });
      expect(await freeze(id, pair)).toEqual({ code: 'ok', message: '' });
      expect((await owner.query(`SELECT status FROM edition WHERE id = $1`, [id])).rows[0]).toEqual({ status: 'proof' });
    });

    it('refuses a freeze under a superseded sign-off, or after a send-back (S-9)', async () => {
      const id = await edition();
      const first = await open(id);
      expect(await sign(first)).toMatchObject({ code: 'ok' });
      await open(id, ADMIN_MAL);
      expect(await freeze(id, first.pair)).toEqual({ code: Code.FailedPrecondition, message: NOT_SIGNED });
      const id2 = await edition();
      const sent = await open(id2);
      expect(await sendBack(sent, 'Made-up: fix the date.')).toMatchObject({ code: 'ok' });
      expect(await freeze(id2, sent.pair)).toEqual({ code: Code.FailedPrecondition, message: NOT_SIGNED });
    });

    it('refuses a freeze when the issue changed after the sign-off (the pair it computes is another)', async () => {
      const id = await edition();
      const r = await open(id);
      expect(await sign(r)).toMatchObject({ code: 'ok' });
      await api.pool.query(`UPDATE edition SET title = 'Made-up Retitled Issue' WHERE id = $1`, [id]);
      const now = await pairOf(id);
      expect(await freeze(id, now)).toEqual({ code: Code.FailedPrecondition, message: NOT_SIGNED });
    });

    it('asks only for the pair the issue has now, by the Editor or the Admin who reads the members copy, while open', async () => {
      const id = await edition();
      const pair = await pairOf(id);
      expect((await codeOf(() => content().openSignoff({ editionId: id, ...pair, membersInputSha256: 'a'.repeat(64) }, EDITOR))).code).toBe(Code.Aborted);
      for (const who of [MAL, PRESIDENT, OFFICER, as('webmaster-token'), MEMBER]) expect((await codeOf(() => content().openSignoff({ editionId: id, ...pair }, who))).code).toBe(Code.PermissionDenied);
      expect((await codeOf(() => content().openSignoff({ editionId: id, ...pair }, as('lone-admin-token')))).code).toBe(Code.PermissionDenied);
      expect((await codeOf(() => content().openSignoff({ editionId: id, ...pair, publicInputSha256: 'nothex' }, EDITOR))).code).toBe(Code.InvalidArgument);
      const a = await open(id);
      const b = await open(id, ADMIN);
      const rows = (await owner.query<{ id: string; status: string }>(`SELECT id, status FROM signoff_request WHERE edition_id = $1 ORDER BY seq`, [id])).rows;
      expect(rows).toEqual([
        { id: a.requestId, status: 'superseded' },
        { id: b.requestId, status: 'open' },
      ]);
      // A decision on a superseded request never counts: it is refused.
      expect(await sign(a)).toEqual({ code: Code.Aborted, message: CHANGED });
    });
  });

  describe('S3: who signs, and when (the S10 mutants)', () => {
    it('admits no Admin as the Member at Large, no Admin or Webmaster without a group, no Editor or Publications seat', async () => {
      const id = await edition();
      const r = await open(id);
      for (const [who, code] of [
        [ADMIN, Code.PermissionDenied],
        [as('lone-admin-token'), Code.PermissionDenied],
        [as('lone-webmaster-token'), Code.PermissionDenied],
        [EDITOR, Code.PermissionDenied],
        [as('pub-token'), Code.PermissionDenied],
        [as('mal-editor-token'), Code.PermissionDenied],
        // An officer (the Webmaster is one here) waits for the third turn.
        [as('webmaster-token'), Code.FailedPrecondition],
        [OFFICER, Code.FailedPrecondition],
        [PRESIDENT, Code.FailedPrecondition],
        [MEMBER, Code.PermissionDenied],
      ] as const) {
        expect((await sign(r, who)).code, JSON.stringify(who)).toBe(code);
      }
      expect(await sign(r, MAL)).toMatchObject({ code: 'ok' });
    });

    it('admits no Admin or Webmaster through requireReviewer: members-copy readers with no signer group, at any hour (S-11)', async () => {
      for (const sub of ['sub-member-admin', 'sub-member-webmaster']) {
        await api.pool.query(
          `INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on) VALUES ($1, 'member', 'signup', 'sub-approver', now(), '2026-10-01') ON CONFLICT DO NOTHING`,
          [sub],
        );
      }
      const id = await edition();
      const r = await open(id);
      await toldAgo(r.requestId, 500);
      for (const who of [as('member-admin-token'), as('member-webmaster-token')]) expect(await sign(r, who)).toMatchObject({ code: Code.PermissionDenied, message: expect.stringContaining('Only the Member at Large') as unknown });
      expect((await content().getSignoff({ editionId: id }, as('member-admin-token'))).canDecide).toBe(false);
    });

    it('refuses the one who asked, and the one who recorded "told", whatever seat they hold', async () => {
      const id = await edition();
      const r = await open(id, ADMIN_MAL);
      expect(await sign(r, ADMIN_MAL)).toMatchObject({ code: Code.PermissionDenied });
      const id2 = await edition();
      const r2 = await open(id2);
      await content().recordSignoffTold({ requestId: r2.requestId, how: SignoffHow.EMAIL }, ADMIN_MAL);
      expect(await sign(r2, ADMIN_MAL)).toMatchObject({ code: Code.PermissionDenied });
      expect(await sign(r2, MAL)).toMatchObject({ code: 'ok' });
    });

    it('opens the President 72 h after "told" by the DB clock, and the other officers 72 h after that (seats filled)', async () => {
      const id = await edition();
      const r = await open(id);
      expect((await sign(r, PRESIDENT)).message).toMatch(/after the Member at Large is told/);
      await toldAgo(r.requestId, 71);
      expect((await sign(r, PRESIDENT)).message).toMatch(/opens .* Central/);
      await owner.query(`UPDATE signoff_request SET notified_at = now() - interval '73 hours' WHERE id = $1`, [r.requestId]);
      expect(await sign(r, OFFICER)).toMatchObject({ code: Code.FailedPrecondition });
      expect(await sign(r, PRESIDENT)).toMatchObject({ code: 'ok' });
      expect((await owner.query(`SELECT tier, reason, signer_sub FROM signoff_decision WHERE request_id = $1`, [r.requestId])).rows[0]).toEqual({ tier: 2, reason: 'no_answer', signer_sub: 'sub-president' });

      const id2 = await edition();
      const r2 = await open(id2);
      await toldAgo(r2.requestId, 143);
      expect(await sign(r2, OFFICER)).toMatchObject({ code: Code.FailedPrecondition });
      await owner.query(`UPDATE signoff_request SET notified_at = now() - interval '145 hours' WHERE id = $1`, [r2.requestId]);
      expect(await sign(r2, OFFICER)).toMatchObject({ code: 'ok' });
    });

    it('never opens T3 at minute 1 with only the President vacant; with the Member at Large vacant the President signs at once', async () => {
      await seat('president', 'vacant');
      try {
        const id = await edition();
        const r = await open(id);
        await toldAgo(r.requestId, 0);
        expect(await sign(r, OFFICER)).toMatchObject({ code: Code.FailedPrecondition });
      } finally {
        await seat('president', 'active');
      }
      await seat('member-at-large', 'vacant');
      try {
        const id = await edition();
        const r = await open(id);
        await toldAgo(r.requestId, 0);
        expect(await sign(r, PRESIDENT)).toMatchObject({ code: 'ok' });
        expect((await owner.query(`SELECT tier, reason FROM signoff_decision WHERE request_id = $1`, [r.requestId])).rows[0]).toEqual({ tier: 2, reason: 'vacant' });
      } finally {
        await seat('member-at-large', 'active');
      }
    });

    it('records the earliest turn the signer holds: a Member at Large signing late is T1 holder (N-5)', async () => {
      const id = await edition();
      const r = await open(id);
      await toldAgo(r.requestId, 200);
      expect(await sign(r, MAL)).toMatchObject({ code: 'ok' });
      expect((await owner.query(`SELECT tier, reason FROM signoff_decision WHERE request_id = $1`, [r.requestId])).rows[0]).toEqual({ tier: 1, reason: 'holder' });
    });

    it('never lets a later turn sign a pair an earlier turn sent back, asked again or not (B2)', async () => {
      const id = await edition();
      const r = await open(id);
      expect(await sendBack(r, 'Made-up: wrong total.')).toMatchObject({ code: 'ok' });
      const again = await open(id);
      expect(again.pair).toEqual(r.pair);
      await toldAgo(again.requestId, 300);
      const barred = await sign(again, PRESIDENT);
      expect(barred.code).toBe(Code.FailedPrecondition);
      expect(barred.message).toMatch(/sent this issue back/);
      expect(await sign(again, OFFICER)).toMatchObject({ code: Code.FailedPrecondition });
      expect(await sign(again, MAL)).toMatchObject({ code: 'ok' });
    });

    it("opens the President's turn at once on the Member at Large's own stand-aside, which only they may record", async () => {
      const id = await edition();
      const r = await open(id);
      for (const who of [EDITOR, ADMIN, PRESIDENT]) expect((await codeOf(() => content().declareSignoffAway({ editionId: id, standAside: true }, who))).code).toBe(Code.PermissionDenied);
      expect((await codeOf(() => content().declareSignoffAway({ editionId: id, standAside: false }, MAL))).code).toBe(Code.InvalidArgument);
      expect((await codeOf(() => content().declareSignoffAway({ editionId: id, standAside: false, awayUntil: { year: 2001, month: 1, day: 1 } }, MAL))).code).toBe(Code.InvalidArgument);
      await content().declareSignoffAway({ editionId: id, standAside: true }, MAL);
      expect(await sign(r, PRESIDENT)).toMatchObject({ code: 'ok' });
      expect((await owner.query(`SELECT tier, reason FROM signoff_decision WHERE request_id = $1`, [r.requestId])).rows[0]).toEqual({ tier: 2, reason: 'stood_aside' });
      const id2 = await edition();
      const r2 = await open(id2);
      await content().declareSignoffAway({ editionId: id2, standAside: false, awayUntil: { year: 2999, month: 1, day: 1 } }, MAL);
      expect(await sign(r2, PRESIDENT)).toMatchObject({ code: 'ok' });
    });

    it('uses the database clock, not the API process clock (the test API runs at 2026-10-22)', async () => {
      const id = await edition();
      const r = await open(id);
      await toldAgo(r.requestId, 73);
      expect(await sign(r, PRESIDENT)).toMatchObject({ code: 'ok' });
    });
  });

  describe('fix round 1: the guards each have their test', () => {
    it("records \"told\" once: a second tick is refused and moves neither the teller nor exclusion (b) (S-4, C13)", async () => {
      const id = await edition();
      const r = await open(id);
      await content().recordSignoffTold({ requestId: r.requestId, how: SignoffHow.PHONE }, ADMIN_MAL);
      expect(await codeOf(() => content().recordSignoffTold({ requestId: r.requestId, how: SignoffHow.EMAIL }, EDITOR))).toEqual({
        code: Code.FailedPrecondition,
        message: 'that the Member at Large was told is already recorded',
      });
      expect((await owner.query(`SELECT notified_by_sub, notified_how FROM signoff_request WHERE id = $1`, [r.requestId])).rows[0]).toEqual({ notified_by_sub: 'sub-admin-mal', notified_how: 'phone' });
      expect(await sign(r, ADMIN_MAL)).toMatchObject({ code: Code.PermissionDenied });
    });

    it('refuses a Member at Large who reads only the public copy: no sign-off, no send-back, no sign-off copy (S-5, C07, C08)', async () => {
      const LONE_MAL = as('lone-mal-token');
      const id = await edition();
      const r = await open(id);
      await work();
      expect(await sign(r, LONE_MAL)).toEqual({ code: Code.PermissionDenied, message: MEMBERS_COPY_NEEDED });
      expect(await sendBack(r, 'Made-up note', LONE_MAL)).toEqual({ code: Code.PermissionDenied, message: MEMBERS_COPY_NEEDED });
      // Each refusal is audited with its code (a ConnectError is not a Refused: fix round 1).
      const audited = await owner.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM audit_event WHERE action = 'signoff_refused' AND actor_sub = 'sub-lone-mal' AND subject_id = $1 ORDER BY id`, [r.requestId]);
      expect(audited.rows.map((row) => row.payload['refusal'])).toEqual(['members_copy', 'members_copy']);
      const jobs = (await content().getSignoff({ editionId: id }, MAL)).proofs.map((p) => p.id);
      expect(jobs).toHaveLength(2);
      for (const jobId of jobs) {
        expect((await codeOf(() => content().getProof({ editionId: id, jobId }, LONE_MAL))).code).toBe(Code.PermissionDenied);
        expect(
          (
            await codeOf(async () => {
              for await (const part of content().readProof({ editionId: id, jobId }, LONE_MAL)) expect(part.part.case).toBeDefined();
            })
          ).code,
        ).toBe(Code.PermissionDenied);
      }
    });

    it('audits a refusal before the request is read: a bad id, a bad hash, an invalid note, never the note (N-9)', async () => {
      const id = await edition();
      const r = await open(id);
      const CANARY = 'Made-up canary early note';
      const since = Number((await owner.query<{ n: string }>(`SELECT coalesce(max(id), 0) AS n FROM audit_event`)).rows[0]?.n);
      await codeOf(() => content().signOffEdition({ requestId: 'made-up junk id', ...r.pair }, MAL));
      await codeOf(() => content().signOffEdition({ requestId: r.requestId, membersInputSha256: 'nothex', publicInputSha256: r.pair.publicInputSha256 }, MAL));
      await codeOf(() => content().sendBackEdition({ requestId: r.requestId, ...r.pair, note: `${CANARY}\u202E` }, MAL));
      await codeOf(() => content().sendBackEdition({ requestId: r.requestId, ...r.pair, note: ' ' }, MAL));
      const rows = (
        await owner.query<{ subject_id: string; payload: Record<string, unknown> }>(
          `SELECT subject_id, payload FROM audit_event WHERE action = 'signoff_refused' AND actor_sub = 'sub-mal' AND id > $1 ORDER BY id`,
          [since],
        )
      ).rows;
      expect(rows.map((row) => [row.subject_id, row.payload['refusal']])).toEqual([
        ['not-an-id', 'invalid'],
        [r.requestId, 'invalid'],
        [r.requestId, 'invalid'],
        [r.requestId, 'invalid'],
      ]);
      expect(JSON.stringify(rows)).not.toContain('canary');
      expect(JSON.stringify(rows)).not.toContain('junk');
    });

    it('says how long each turn waits before "told" from the one wait the database keeps: 72 h, and 144 h for the others (S-8)', async () => {
      const id = await edition();
      const r = await open(id);
      expect((await sign(r, PRESIDENT)).message).toBe('Your turn as the President opens 72 hours after the Member at Large is told; the Editor has not recorded that yet.');
      expect((await sign(r, OFFICER)).message).toBe('Your turn as another officer opens 144 hours after the Member at Large is told; the Editor has not recorded that yet.');
      const turns = (await content().getSignoff({ editionId: id }, MAL)).signoff?.turns.map((t) => [t.tier, t.hoursAfterTold]);
      expect(turns).toEqual([
        [1, 0],
        [2, 72],
        [3, 144],
      ]);
      // A vacant President seat: the third turn opens with the second (the roster change also changes the issue, so the
      // turns are read, not signed).
      await seat('president', 'vacant');
      try {
        const vacant = (await content().getSignoff({ editionId: id }, MAL)).signoff?.turns.map((t) => [t.tier, t.hoursAfterTold, t.waitHours]);
        expect(vacant).toEqual([
          [1, 0, 72],
          [2, 72, 72],
          [3, 72, 72],
        ]);
      } finally {
        await seat('president', 'active');
      }
    });
  });

  describe('S4: what the signer saw', () => {
    it('refuses stale hashes, a moved issue, a second decision and a closed request with "The issue changed while you read it"', async () => {
      const id = await edition();
      const r = await open(id);
      expect(await sign({ ...r, pair: { ...r.pair, publicInputSha256: 'b'.repeat(64) } })).toEqual({ code: Code.Aborted, message: CHANGED });
      await api.pool.query(`UPDATE edition SET title = 'Made-up Moved Issue' WHERE id = $1`, [id]);
      expect(await sign(r)).toEqual({ code: Code.Aborted, message: CHANGED });
      const id2 = await edition();
      const r2 = await open(id2);
      expect(await sign(r2)).toMatchObject({ code: 'ok' });
      expect(await sign(r2)).toEqual({ code: Code.Aborted, message: CHANGED });
      expect(await sendBack(r2, 'Made-up second thoughts')).toEqual({ code: Code.Aborted, message: CHANGED });
      expect((await codeOf(() => content().signOffEdition({ requestId: randomUUID(), ...r2.pair }, MAL))).code).toBe(Code.NotFound);
      expect((await codeOf(() => content().signOffEdition({ requestId: 'nope', ...r2.pair }, MAL))).code).toBe(Code.InvalidArgument);
    });

    it('shows the note only to a members-copy reader who is the Editor, the Admin or its signer (S-5)', async () => {
      const id = await edition();
      const r = await open(id);
      const NOTE = 'Made-up canary note: page two date wrong';
      expect(await sendBack(r, NOTE)).toMatchObject({ code: 'ok' });
      const noteFor = async (who: ReturnType<typeof as>) => (await content().getSignoff({ editionId: id }, who)).signoff?.decision?.note;
      expect(await noteFor(EDITOR)).toBe(NOTE);
      expect(await noteFor(ADMIN)).toBe(NOTE);
      expect(await noteFor(MAL)).toBe(NOTE);
      expect(await noteFor(PRESIDENT)).toBe('');
      expect(await noteFor(OFFICER)).toBe('');
      expect((await codeOf(() => content().getSignoff({ editionId: id }, as('lone-admin-token')))).code).toBe(Code.PermissionDenied);
      expect((await codeOf(() => content().getSignoff({ editionId: id }, MEMBER))).code).toBe(Code.PermissionDenied);
    });
  });

  describe('S5: the audit rows, and never the note', () => {
    it('audits ask, told, sign and send-back with short hashes and the turn; a refusal in its own row; no note anywhere', async () => {
      const id = await edition();
      const r = await open(id);
      await content().recordSignoffTold({ requestId: r.requestId, how: SignoffHow.IN_PERSON }, EDITOR);
      const CANARY = 'Made-up canary send-back words';
      expect(await sign(r, PRESIDENT)).toMatchObject({ code: Code.FailedPrecondition });
      expect(await sendBack(r, CANARY)).toMatchObject({ code: 'ok' });
      expect(await sendBack(r, `${CANARY} again`)).toMatchObject({ code: Code.Aborted });
      const rows = await audits(id);
      expect(rows.map((row) => row.action)).toEqual(['signoff_request', 'signoff_notified', 'signoff_refused', 'signoff_sent_back', 'signoff_refused']);
      const short = (hex: string) => hex.slice(0, 12);
      expect(rows[0]?.payload).toEqual({ request: r.requestId, members: short(r.pair.membersInputSha256), public: short(r.pair.publicInputSha256) });
      expect(rows[2]?.payload).toEqual({ request: r.requestId, members: short(r.pair.membersInputSha256), public: short(r.pair.publicInputSha256), refusal: 'not_open' });
      expect(rows[3]?.payload).toEqual({ request: r.requestId, members: short(r.pair.membersInputSha256), public: short(r.pair.publicInputSha256), tier: 1, reason: 'holder' });
      const everything = dump((await owner.query(`SELECT * FROM audit_event`)).rows);
      expect(everything).not.toContain('canary send-back');
      expect(dump(api.logs)).not.toContain('canary send-back');
    });

    it('refuses a decision whose audit row cannot be written; a refusal still stands when its own audit fails', async () => {
      const id = await edition();
      const r = await open(id);
      await owner.query(`REVOKE INSERT ON audit_event FROM nwfl`);
      try {
        expect((await sign(r)).code).not.toBe('ok');
        expect(await sign(r, PRESIDENT)).toMatchObject({ code: Code.FailedPrecondition });
      } finally {
        await owner.query(`GRANT INSERT (trace_id, actor_kind, actor_sub, acting_office_id, actor_groups, action, subject_kind, subject_id, item_id, version_id, content_hash, from_state, to_state, note, payload) ON audit_event TO nwfl`);
      }
      expect((await owner.query(`SELECT count(*)::int AS n FROM signoff_decision WHERE request_id = $1`, [r.requestId])).rows[0]).toEqual({ n: 0 });
      expect(dump(api.logs)).toContain('signoff_refused_audit_failed');
      expect(await sign(r)).toMatchObject({ code: 'ok' });
    });
  });

  describe('RS-1 (fix round 2): a decision needs both sign-off copies of the issue now, kept', () => {
    const lift = async (markId: string) => {
      await owner.query(`INSERT INTO redaction_mark_removal (mark_id, status, proposed_by_sub) VALUES ($1, 'pending', 'sub-officer')`, [markId]);
      await owner.query(`UPDATE redaction_mark_removal SET status = 'applied', approved_by_sub = 'sub-editor', approved_at = now() WHERE mark_id = $1`, [markId]);
      await owner.query(`UPDATE redaction_mark SET status = 'removed', removed_at = now() WHERE id = $1`, [markId]);
    };
    const read = async (editionId: string, jobId: string, who = MAL) =>
      codeOf(async () => {
        for await (const part of content().readProof({ editionId, jobId }, who)) expect(part.part.case).toBeDefined();
      });

    it("keeps an open issue's copies through a stale read; current again, they read and sign (the challenger's RS-1 sequence)", async () => {
      const id = await edition();
      const { itemId } = await publishItem(api.pool, { slug: `so-${randomUUID().slice(0, 8)}`, officeId: office, title: 'Undo piece', body: { blocks: [paragraph(text('Meet at Plover Quay.'))] }, editionId: id });
      const r = await open(id);
      const jobs = (await content().getSignoff({ editionId: id }, MAL)).proofs.map((p) => p.id);
      expect(jobs).toHaveLength(2);
      const markId = (
        await owner.query<{ id: string }>(`INSERT INTO redaction_mark (content_item_id, field, quote, category, created_by_sub) VALUES ($1, 'body', 'Plover Quay', 'member_address', 'sub-officer') RETURNING id`, [itemId])
      ).rows[0]?.id as string;
      expect((await read(id, jobs[0] as string)).code).toBe(Code.FailedPrecondition);
      expect((await owner.query(`SELECT count(*)::int AS n FROM render_payload WHERE job_id = ANY($1) AND pdf IS NOT NULL`, [jobs])).rows[0]).toEqual({ n: 2 });
      await lift(markId);
      const page = await content().getSignoff({ editionId: id }, MAL);
      expect(page.proofs.map((p) => [p.kept, p.outOfDate])).toEqual([
        [true, false],
        [true, false],
      ]);
      expect([page.canDecide, page.whyNot]).toEqual([true, '']);
      expect((await read(id, jobs[0] as string)).code).toBe('ok');
      expect(await sign(r)).toMatchObject({ code: 'ok' });
    });

    it('refuses SignOff and SendBack while a copy is being made or not kept, and says to build the sign-off copies again', async () => {
      const id = await edition();
      const r = await open(id, EDITOR, false);
      expect(await sign(r)).toEqual({ code: Code.FailedPrecondition, message: COPIES_MAKING });
      const making = await content().getSignoff({ editionId: id }, MAL);
      expect([making.canDecide, making.whyNot]).toEqual([false, COPIES_MAKING]);
      await work();
      const members = (await content().getSignoff({ editionId: id }, MAL)).proofs.find((p) => p.audience === Audience.MEMBERS)?.id as string;
      await owner.query(`UPDATE render_payload SET pdf = NULL WHERE job_id = $1`, [members]);
      expect(await sign(r)).toEqual({ code: Code.FailedPrecondition, message: COPIES_MISSING });
      expect(await sendBack(r, 'Made-up note')).toEqual({ code: Code.FailedPrecondition, message: COPIES_MISSING });
      const missing = await content().getSignoff({ editionId: id }, MAL);
      expect([missing.canDecide, missing.whyNot]).toEqual([false, COPIES_MISSING]);
      expect(COPIES_MISSING).toContain('Build the sign-off copies again');
      expect(COPIES_MISSING).not.toMatch(/newest three/);
      const audited = await owner.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM audit_event WHERE action = 'signoff_refused' AND subject_id = $1 ORDER BY id`, [id]);
      expect(audited.rows.map((row) => row.payload['refusal'])).toEqual(['copies', 'copies', 'copies']);
      // The Editor asks again: the copies are made again, and the sign-off goes through.
      const again = await open(id);
      expect(await sign(again)).toMatchObject({ code: 'ok' });
    });
  });

  describe('B-1 (fix round 1): a stale sign-off copy is out of date for everyone', () => {
    it('lists, describes and serves a sign-off copy only while it is the issue now (probe P1)', async () => {
      await api.pool.query(
        `INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on) VALUES ('sub-member-mal', 'member', 'signup', 'sub-approver', now(), '2026-10-01') ON CONFLICT DO NOTHING`,
      );
      const MEMBER_MAL = as('member-mal-token');
      const id = await edition();
      const { itemId } = await publishItem(api.pool, { slug: `so-${randomUUID().slice(0, 8)}`, officeId: office, title: 'Stale copy', body: { blocks: [paragraph(text('Meet at Gannet Lane 42.'))] }, editionId: id });
      await open(id);
      await work();
      const listed = async (who = MEMBER_MAL) => (await content().getSignoff({ editionId: id }, who)).proofs;
      const proofs = await listed();
      expect(proofs.map((p) => [p.status, p.kept])).toEqual([
        [ProofStatus.DONE, true],
        [ProofStatus.DONE, true],
      ]);
      const read = async (jobId: string, who: ReturnType<typeof as>) =>
        codeOf(async () => {
          for await (const part of content().readProof({ editionId: id, jobId }, who)) expect(part.part.case).toBeDefined();
        });
      const members = proofs[0]?.id as string;
      expect((await read(members, MEMBER_MAL)).code).toBe('ok');
      await owner.query(`INSERT INTO redaction_mark (content_item_id, field, quote, category, created_by_sub) VALUES ($1, 'body', 'Gannet Lane', 'member_address', 'sub-officer')`, [itemId]);
      expect(await listed()).toEqual([]);
      expect(await listed(EDITOR)).toEqual([]);
      for (const who of [MEMBER_MAL, EDITOR, ADMIN]) expect((await content().getProof({ editionId: id, jobId: members }, who)).job?.outOfDate, JSON.stringify(who)).toBe(true);
      for (const who of [MEMBER_MAL, MAL, EDITOR, ADMIN]) expect((await read(members, who)).code, JSON.stringify(who)).toBe(Code.FailedPrecondition);
      // An open issue's copy keeps its bytes (RS-1: let go only at the freeze), so it reads again once current.
      expect((await owner.query(`SELECT pdf IS NULL AS gone FROM render_payload WHERE job_id = $1`, [members])).rows[0]).toEqual({ gone: false });
    });

    it("takes a frozen issue's sign-off copies as out of date: the finals take over", async () => {
      const id = await edition();
      const r = await open(id);
      await work();
      const jobs = (await content().getSignoff({ editionId: id }, MAL)).proofs.map((p) => p.id);
      expect(jobs).toHaveLength(2);
      expect(await sign(r)).toMatchObject({ code: 'ok' });
      expect(await freeze(id, r.pair)).toMatchObject({ code: 'ok' });
      expect((await content().getSignoff({ editionId: id }, MAL)).proofs).toEqual([]);
      expect((await content().getProof({ editionId: id, jobId: jobs[0] as string }, MAL)).job?.outOfDate).toBe(true);
    });
  });

  describe('S6: the sign page and the officer home', () => {
    it('lists the issue as waiting for whoever may sign now, and for nobody once it moved or was decided', async () => {
      const id = await edition();
      const r = await open(id);
      const waitingFor = async (who: ReturnType<typeof as>) => (await content().listSignoffWaiting({}, who)).waiting.filter((w) => w.edition?.id === id).map((w) => w.tier);
      expect(await waitingFor(MAL)).toEqual([1]);
      expect(await waitingFor(PRESIDENT)).toEqual([]);
      expect(await waitingFor(EDITOR)).toEqual([]);
      expect(await waitingFor(MEMBER)).toEqual([]);
      const page = await content().getSignoff({ editionId: id }, MAL);
      expect(page).toMatchObject({ canDecide: true, myTier: 1, whyNot: '', canDeclare: true, canAsk: false, membersInputSha256: r.pair.membersInputSha256 });
      expect((await content().getSignoff({ editionId: id }, PRESIDENT)).whyNot).toMatch(/after the Member at Large is told/);
      expect((await content().getSignoff({ editionId: id }, EDITOR)).canAsk).toBe(true);
      await api.pool.query(`UPDATE edition SET title = 'Made-up Moved Again' WHERE id = $1`, [id]);
      expect(await waitingFor(MAL)).toEqual([]);
      expect((await content().getSignoff({ editionId: id }, MAL)).whyNot).toMatch(/changed after this sign-off was asked for/);
    });

    it('tells the Editor and the Admin when the roster has no current term for a seat', async () => {
      await owner.query(`DELETE FROM office_term WHERE office_id = $1`, [seats['president']]);
      try {
        expect((await content().listSignoffWaiting({}, EDITOR)).rosterNotes).toEqual([expect.stringContaining('no current term for the President')]);
        expect((await content().listSignoffWaiting({}, MAL)).rosterNotes).toEqual([]);
      } finally {
        await seat('president', 'active');
      }
    });

    it('lists the pieces by office and title, as the proof prints them (a marked title is withheld), never the raw snapshot', async () => {
      const id = await edition();
      const { itemId } = await publishItem(api.pool, { slug: `so-${randomUUID().slice(0, 8)}`, officeId: office, title: 'Notes from Osprey Point', body: { blocks: [paragraph(text('Body.'))] }, editionId: id });
      await open(id);
      expect((await content().getSignoff({ editionId: id }, MAL)).pieces.map((p) => [p.office, p.title])).toEqual([['Publications Officer', 'Notes from Osprey Point']]);
      await owner.query(`INSERT INTO redaction_mark (content_item_id, field, quote, category, created_by_sub) VALUES ($1, 'title', 'Osprey Point', 'member_address', 'sub-officer')`, [itemId]);
      expect(dump((await content().getSignoff({ editionId: id }, MAL)).pieces)).not.toContain('Osprey Point');
    });
  });

  describe('S7: Publish', () => {
    const frozenSigned = async () => {
      const id = await edition();
      await publishItem(api.pool, { slug: `so-${randomUUID().slice(0, 8)}`, officeId: office, title: 'Published piece', body: { blocks: [paragraph(text('Made-up words.'))] }, editionId: id });
      const r = await open(id);
      expect(await sign(r)).toMatchObject({ code: 'ok' });
      expect(await freeze(id, r.pair)).toMatchObject({ code: 'ok' });
      return id;
    };

    it('is the Webmaster or the Admin, refused while a final is queued, then sets both files and opens the members final to members', async () => {
      const id = await frozenSigned();
      for (const who of [EDITOR, MAL, OFFICER, MEMBER]) expect((await codeOf(() => content().publishEdition({ editionId: id }, who))).code).toBe(Code.PermissionDenied);
      expect(await codeOf(() => content().publishEdition({ editionId: id }, as('webmaster-token')))).toEqual({ code: Code.FailedPrecondition, message: 'The members final PDF is still being made.' });
      expect((await content().getPublishCheck({ editionId: id }, as('webmaster-token'))).ready).toBe(false);
      await work();
      const check = await content().getPublishCheck({ editionId: id }, as('webmaster-token'));
      expect(check.whyNot).toBe('');
      expect(check.ready).toBe(true);
      expect(check.signoff?.decision?.note).toBe('');
      const published = (await content().publishEdition({ editionId: id }, as('webmaster-token'))).edition;
      expect(published?.status).toBe(EditionStatus.PUBLISHED);
      const files = (await owner.query<{ public_pdf_file_id: string; members_pdf_file_id: string }>(`SELECT public_pdf_file_id, members_pdf_file_id FROM edition WHERE id = $1`, [id])).rows[0];
      expect(published?.publicPdfFileId).toBe(files?.public_pdf_file_id);
      expect(published?.membersPdfFileId).toBe(files?.members_pdf_file_id);
      expect((await owner.query(`SELECT action, actor_sub FROM audit_event WHERE subject_id = $1 AND action = 'publish'`, [id])).rows).toEqual([{ action: 'publish', actor_sub: 'sub-webmaster' }]);
      expect((await codeOf(() => content().publishEdition({ editionId: id }, ADMIN))).code).toBe(Code.FailedPrecondition);
    });

    /** What ReadFile answers; and GetFileHead must say the same, by hash and size. */
    const readFile = async (fileId: string, who?: ReturnType<typeof as>): Promise<{ code: Code | 'ok' | 'not_ready'; bytes: Buffer }> => {
      const read = await readBytes(fileId, who);
      const head = await content()
        .getFileHead({ fileId }, who)
        .then(({ answer }) => (answer.case === 'head' ? { code: 'ok', sha256: Buffer.from(answer.value.sha256).toString('hex'), size: Number(answer.value.sizeBytes) } : { code: 'not_ready' }), (error: unknown) => ({ code: ConnectError.from(error).code }));
      expect(head).toEqual(read.code === 'ok' ? { code: 'ok', sha256: createHash('sha256').update(read.bytes).digest('hex'), size: read.bytes.length } : { code: read.code });
      return read;
    };
    const readBytes = async (fileId: string, who?: ReturnType<typeof as>): Promise<{ code: Code | 'ok' | 'not_ready'; bytes: Buffer }> => {
      const chunks: Buffer[] = [];
      try {
        for await (const m of content().readFile({ fileId }, who)) {
          if (m.part.case === 'notReady') return { code: 'not_ready', bytes: Buffer.alloc(0) };
          if (m.part.case === 'chunk') chunks.push(Buffer.from(m.part.value));
        }
        return { code: 'ok', bytes: Buffer.concat(chunks) };
      } catch (error) {
        return { code: ConnectError.from(error).code, bytes: Buffer.alloc(0) };
      }
    };
    const finalFiles = async (id: string) =>
      Object.fromEntries(
        (await owner.query<{ audience: string; file_id: string }>(`SELECT audience, file_id FROM render_job WHERE edition_id = $1 AND kind = 'final' AND status = 'done' ORDER BY created_at`, [id])).rows.map((row) => [
          row.audience,
          row.file_id,
        ]),
      ) as Record<'members' | 'public', string>;
    const stored = async (fileId: string): Promise<Buffer> =>
      (await owner.query<{ pdf: Buffer }>(`SELECT p.pdf FROM render_payload p JOIN render_job j ON j.id = p.job_id WHERE j.file_id = $1`, [fileId])).rows[0]?.pdf as Buffer;

    it('serves no final through ReadFile before Publish: not the public one, not the members one to a member', async () => {
      const id = await frozenSigned();
      await work();
      const files = await finalFiles(id);
      expect((await readFile(files.public)).code).toBe(Code.NotFound);
      expect((await readFile(files.public, MEMBER)).code).toBe(Code.NotFound);
      expect((await readFile(files.members, MEMBER)).code).toBe(Code.NotFound);
      expect((await readFile(files.members, OFFICER)).code).toBe(Code.NotFound);
    });

    it('after Publish serves the public final to anyone and the members final to members only; withholds one gone out of date', async () => {
      const id = await edition();
      const { itemId } = await publishItem(api.pool, { slug: `so-${randomUUID().slice(0, 8)}`, officeId: office, title: 'Read piece', body: { blocks: [paragraph(text('Meet by Curlew Dock.'))] }, editionId: id });
      const r = await open(id);
      expect(await sign(r)).toMatchObject({ code: 'ok' });
      expect(await freeze(id, r.pair)).toMatchObject({ code: 'ok' });
      await work();
      await content().publishEdition({ editionId: id }, ADMIN);
      const files = await finalFiles(id);
      expect(await readFile(files.public)).toEqual({ code: 'ok', bytes: await stored(files.public) });
      expect(await readFile(files.public, MEMBER)).toEqual({ code: 'ok', bytes: await stored(files.public) });
      expect((await readFile(files.members)).code).toBe(Code.NotFound);
      expect(await readFile(files.members, MEMBER)).toEqual({ code: 'ok', bytes: await stored(files.members) });
      // A recorded hash that is not that of the bytes: the first reading puts it right.
      const change = async (sha: string) => {
        await owner.query('ALTER TABLE render_job DISABLE TRIGGER USER');
        await owner.query(`UPDATE render_job SET sha256 = ${sha} WHERE file_id = $1`, [files.public]);
        await owner.query('ALTER TABLE render_job ENABLE TRIGGER USER');
      };
      await change(`sha256('another file')`);
      const { bytes } = await readBytes(files.public);
      expect(bytes).toEqual(await stored(files.public));
      expect(await readFile(files.public)).toEqual({ code: 'ok', bytes });
      await change(`sha256('another file, once more')`);
      const { answer } = await content().getFileHead({ fileId: files.public });
      // The control: until it is read again, the head can only say what is recorded.
      expect(answer.case === 'head' && Buffer.from(answer.value.sha256).equals(createHash('sha256').update('another file, once more').digest())).toBe(true);
      // A mark after the sign-off: the hosted copies would change, so they are withheld until made again.
      await owner.query(`INSERT INTO redaction_mark (content_item_id, field, quote, category, created_by_sub) VALUES ($1, 'body', 'Curlew Dock', 'member_address', 'sub-officer')`, [itemId]);
      expect((await readFile(files.public)).code).toBe('not_ready');
      expect((await readFile(files.members, MEMBER)).code).toBe('not_ready');
    });

    it('gives the sign-off proofs to the signers who read the members copy, not to a member', async () => {
      const id = await edition();
      await open(id);
      await work();
      const proofs = (await content().getSignoff({ editionId: id }, MAL)).proofs;
      expect(proofs.map((p) => p.pages)).toEqual([2, 2]);
      const read = async (jobId: string, who: ReturnType<typeof as>) =>
        codeOf(async () => {
          for await (const part of content().readProof({ editionId: id, jobId }, who)) expect(part.part.case).toBeDefined();
        });
      for (const who of [MAL, PRESIDENT, OFFICER, EDITOR]) expect((await read(proofs[0]?.id as string, who)).code).toBe('ok');
      expect((await read(proofs[0]?.id as string, MEMBER)).code).toBe(Code.PermissionDenied);
      expect((await read(proofs[1]?.id as string, as('lone-admin-token'))).code).toBe('ok');
      expect((await read(proofs[0]?.id as string, as('lone-admin-token'))).code).toBe(Code.PermissionDenied);
    });

    it('keeps the floor through a published issue: a lift changes nothing, and no SQL path of the app role moves it (S-1, B-2: A35)', async () => {
      const id = await edition();
      const { itemId } = await publishItem(api.pool, { slug: `so-${randomUUID().slice(0, 8)}`, officeId: office, title: 'Floor piece', body: { blocks: [paragraph(text('Meet by Shrike Alley.'))] }, editionId: id });
      const markId = (
        await owner.query<{ id: string }>(`INSERT INTO redaction_mark (content_item_id, field, quote, category, created_by_sub) VALUES ($1, 'body', 'Shrike Alley', 'member_address', 'sub-officer') RETURNING id`, [itemId])
      ).rows[0]?.id as string;
      const r = await open(id);
      expect(await sign(r)).toMatchObject({ code: 'ok' });
      expect(await freeze(id, r.pair)).toMatchObject({ code: 'ok' });
      await work();
      await content().publishEdition({ editionId: id }, ADMIN);
      const hosted = async () => (await owner.query<{ public_pdf_file_id: string }>(`SELECT public_pdf_file_id FROM edition WHERE id = $1`, [id])).rows[0]?.public_pdf_file_id;
      const before = await hosted();
      // The OpenSignoff guard: a frozen issue is never asked again (mutant C03).
      expect(await codeOf(() => content().openSignoff({ editionId: id, ...r.pair }, EDITOR))).toEqual({ code: Code.FailedPrecondition, message: 'a frozen issue is not signed off again' });
      await owner.query(`INSERT INTO redaction_mark_removal (mark_id, status, proposed_by_sub) VALUES ($1, 'pending', 'sub-officer')`, [markId]);
      await owner.query(`UPDATE redaction_mark_removal SET status = 'applied', approved_by_sub = 'sub-editor', approved_at = now() WHERE mark_id = $1`, [markId]);
      await owner.query(`UPDATE redaction_mark SET status = 'removed', removed_at = now() WHERE id = $1`, [markId]);
      const deps = { db: api.pool, calendar: calendarSource(api.pool, createStructuredLogger({ sink: () => {} })), readImage: () => Promise.resolve(undefined) };
      // The keeper's pass, counted for this edition only (other tests' editions share the database).
      const finalsOf = async () => Number((await owner.query<{ n: string }>(`SELECT count(*) AS n FROM render_job WHERE edition_id = $1 AND kind = 'final'`, [id])).rows[0]?.n);
      const queuedHere = async () => {
        const before = await finalsOf();
        await keepAllFinals(deps);
        return (await finalsOf()) - before;
      };
      expect(await queuedHere()).toBe(0);
      // A35 B-2: each app-role SQL path that would void or supersede the sign-off. Each is refused (42501), or changes no
      // row (row security hides the request of an edition that is not open); after each, the pin, the pair and the
      // floor are as they were, the keeper queues nothing, and the hosted public PDF is the same file.
      const pinned = (await owner.query<{ signoff_request_id: string }>(`SELECT signoff_request_id FROM edition WHERE id = $1`, [id])).rows[0]?.signoff_request_id as string;
      const state = async () =>
        (
          await owner.query<Record<string, unknown>>(
            `SELECT e.signoff_request_id, encode(e.frozen_members_input_sha256, 'hex') AS m, encode(e.frozen_public_input_sha256, 'hex') AS p, r.status,
                    (SELECT count(*) FROM signoff_request x WHERE x.edition_id = e.id)::int AS requests, (SELECT count(*) FROM signoff_decision d WHERE d.edition_id = e.id)::int AS decisions
               FROM edition e JOIN signoff_request r ON r.id = e.signoff_request_id WHERE e.id = $1`,
            [id],
          )
        ).rows[0];
      const was = await state();
      expect(was).toEqual({ signoff_request_id: pinned, m: r.pair.membersInputSha256, p: r.pair.publicInputSha256, status: 'signed', requests: 1, decisions: 1 });
      const m = Buffer.from(r.pair.membersInputSha256, 'hex');
      const p = Buffer.from(r.pair.publicInputSha256, 'hex');
      const asApp = (sql: string, params: unknown[]) =>
        api.pool.query(sql, params).then(
          (result) => `rows ${result.rowCount}`,
          (error: { code?: string }) => error.code,
        );
      const later = randomUUID();
      const paths: [string, () => Promise<string | undefined>, string][] = [
        ['a newer request (probe P12)', () => asApp(`INSERT INTO signoff_request (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub) VALUES ($1, $2, $3, $4, 'sub-editor')`, [randomUUID(), id, m, p]), '42501'],
        ['the signed request superseded', () => asApp(`UPDATE signoff_request SET status = 'superseded', closed_at = now() WHERE id = $1`, [pinned]), 'rows 0'],
        ['the signed request reopened', () => asApp(`UPDATE signoff_request SET status = 'open', closed_at = NULL WHERE id = $1`, [pinned]), 'rows 0'],
        ['the signed request sent back', () => asApp(`UPDATE signoff_request SET status = 'sent_back' WHERE id = $1`, [pinned]), 'rows 0'],
        ['the frozen public hash moved', () => asApp(`UPDATE edition SET frozen_public_input_sha256 = sha256('moved') WHERE id = $1`, [id]), '42501'],
        ['the frozen members hash moved', () => asApp(`UPDATE edition SET frozen_members_input_sha256 = sha256('moved') WHERE id = $1`, [id]), '42501'],
        [
          'a later request forged signed, with its decision',
          () =>
            asApp(
              `WITH q AS (INSERT INTO signoff_request (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub, status, closed_at) VALUES ($1, $2, $3, $4, 'sub-editor', 'signed', now()) RETURNING *)
               INSERT INTO signoff_decision (request_id, edition_id, members_input_sha256, public_input_sha256, decision, signer_sub, tier, reason) SELECT id, edition_id, members_input_sha256, public_input_sha256, 'signed', 'sub-mal', 1, 'holder' FROM q`,
              [later, id, m, p],
            ),
          '42501',
        ],
        ['the pin moved', () => asApp(`UPDATE edition SET signoff_request_id = NULL WHERE id = $1`, [id]), '42501'],
      ];
      for (const [what, path, refused] of paths) {
        expect(await path(), what).toBe(refused);
        expect(await state(), what).toEqual(was);
        expect(await queuedHere(), what).toBe(0);
        await work();
        expect(await hosted(), what).toBe(before);
      }
    });

    it('refuses Publish while a final is out of date: a mark made after the sign-off (S-2, C02)', async () => {
      const id = await edition();
      const { itemId } = await publishItem(api.pool, { slug: `so-${randomUUID().slice(0, 8)}`, officeId: office, title: 'Dated piece', body: { blocks: [paragraph(text('Meet by Kittiwake Row.'))] }, editionId: id });
      const r = await open(id);
      expect(await sign(r)).toMatchObject({ code: 'ok' });
      expect(await freeze(id, r.pair)).toMatchObject({ code: 'ok' });
      await work();
      await owner.query(`INSERT INTO redaction_mark (content_item_id, field, quote, category, created_by_sub) VALUES ($1, 'body', 'Kittiwake Row', 'member_address', 'sub-officer')`, [itemId]);
      const check = await content().getPublishCheck({ editionId: id }, ADMIN);
      expect([check.ready, check.whyNot]).toEqual([false, 'The members final PDF is out of date: it is being made again.']);
      expect(await codeOf(() => content().publishEdition({ editionId: id }, ADMIN))).toEqual({ code: Code.FailedPrecondition, message: 'The members final PDF is out of date: it is being made again.' });
      expect((await owner.query(`SELECT status FROM edition WHERE id = $1`, [id])).rows[0]).toEqual({ status: 'proof' });
    });

    it("lists a frozen issue's pieces by office and title as the lens shows them (N-6)", async () => {
      const id = await edition();
      const { itemId } = await publishItem(api.pool, { slug: `so-${randomUUID().slice(0, 8)}`, officeId: office, title: 'Notes from Puffin Cove', body: { blocks: [paragraph(text('Body.'))] }, editionId: id });
      const r = await open(id);
      expect(await sign(r)).toMatchObject({ code: 'ok' });
      expect(await freeze(id, r.pair)).toMatchObject({ code: 'ok' });
      expect((await content().getSignoff({ editionId: id }, MAL)).pieces.map((p) => [p.office, p.title])).toEqual([['Publications Officer', 'Notes from Puffin Cove']]);
      await owner.query(`INSERT INTO redaction_mark (content_item_id, field, quote, category, created_by_sub) VALUES ($1, 'title', 'Puffin Cove', 'member_address', 'sub-officer')`, [itemId]);
      expect((await content().getSignoff({ editionId: id }, MAL)).pieces.map((p) => [p.office, p.title])).toEqual([['Publications Officer', 'Notes from [withheld]']]);
    });

    it('refuses a freeze whose finals are too large to send to the renderer, even signed (N-7)', async () => {
      const id = await edition();
      await publishItem(api.pool, { slug: `so-${randomUUID().slice(0, 8)}`, officeId: office, title: 'A Very Long Piece', body: { blocks: Array.from({ length: 50 }, (_, i) => paragraph(text(`${i} ${'z'.repeat(90_000)}`))) }, editionId: id });
      const pair = await pairOf(id);
      // Signed past OpenSignoff (whose sign-off copy is refused as too large), as the superuser: only the freeze's own guard is left.
      const req = randomUUID();
      await owner.query(
        `INSERT INTO signoff_request (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub, status, closed_at) VALUES ($1, $2, $3, $4, 'sub-editor', 'signed', now())`,
        [req, id, Buffer.from(pair.membersInputSha256, 'hex'), Buffer.from(pair.publicInputSha256, 'hex')],
      );
      await owner.query(
        `INSERT INTO signoff_decision (request_id, edition_id, members_input_sha256, public_input_sha256, decision, signer_sub, tier, reason) SELECT id, edition_id, members_input_sha256, public_input_sha256, 'signed', 'sub-mal', 1, 'holder' FROM signoff_request WHERE id = $1`,
        [req],
      );
      expect(await freeze(id, pair)).toEqual({ code: Code.FailedPrecondition, message: 'the issue is too large to print: nothing was frozen' });
      expect((await owner.query(`SELECT status, signoff_request_id FROM edition WHERE id = $1`, [id])).rows[0]).toEqual({ status: 'collecting', signoff_request_id: null });
    }, 120_000);

    it('refuses an open issue, and an issue frozen with no sign-off', async () => {
      const id = await edition();
      expect(await codeOf(() => content().publishEdition({ editionId: id }, ADMIN))).toEqual({ code: Code.FailedPrecondition, message: 'Only a frozen issue is published.' });
      await owner.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [id]);
      expect(await codeOf(() => content().publishEdition({ editionId: id }, ADMIN))).toEqual({ code: Code.FailedPrecondition, message: 'This issue was not frozen under a sign-off.' });
    });
  });
});
