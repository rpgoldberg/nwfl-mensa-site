// NEWS-RENDER R5b-2 (A26 S8), on a live Postgres: after the freeze, a frozen copy of an issue frozen under a
// sign-off is read through the lens that never shows MORE than at the sign-off (today's lens plus every mark active
// at decided_at, each policy cell the stricter of then and now). A lift after the sign-off leaves the copy (and its
// fingerprint, so its stored final) as it is; a new mark still withholds. An issue frozen with no sign-off keeps A21
// (a lifted mark shows again). Every name here is made up.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { calendarSource } from '../../src/events/service.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { frozenFingerprint, proofOf, signedFloor } from '../../src/render/proof.js';
import { type Api, insertId, startApi } from '../helpers/api.js';
import { paragraph, publishItem, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';

describe.skipIf(!live)('a frozen copy never shows more than at its sign-off (A26 S8)', () => {
  let api: Api;
  let owner: pg.Client;
  let office: string;
  let year = 2050;
  const deps = () => ({ db: api.pool, calendar: calendarSource(api.pool, createStructuredLogger({ sink: () => {} })), readImage: () => Promise.resolve(undefined) });
  const row = async (id: string): Promise<EditionRow> => (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [id])).rows[0] as EditionRow;
  const json = async (id: string, copy: 'members' | 'public'): Promise<string> => JSON.stringify((await proofOf(deps(), await row(id), copy)).input);

  /** A frozen edition with one piece saying `words`, its snapshot taken by the real freeze path (owner-forced here). */
  const frozen = async (words: string): Promise<{ id: string; itemId: string }> => {
    year += 1;
    const id = await insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 70, 1, 'Made-up Issue', 'regular', $2, $3, 'collecting') RETURNING id`,
      [`${year}-02`, `${year}-02-01`, `${year}-03-31`],
    );
    const { itemId } = await publishItem(api.pool, { slug: `floor-${randomUUID().slice(0, 8)}`, officeId: office, title: 'Floor', body: { blocks: [paragraph(text(words))] }, editionId: id });
    const { frozenCopies, keepSnapshot } = await import('../../src/render/proof.js');
    await owner.query(`INSERT INTO edition_item (edition_id, item_id, version_id) SELECT $1, i.id, i.live_version_id FROM content_item i WHERE i.id = $2`, [id, itemId]);
    await owner.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [id]);
    const copies = await frozenCopies(api.pool, deps().calendar, await row(id));
    await owner.query(`UPDATE edition SET frozen_members_input_sha256 = $2, frozen_public_input_sha256 = $3 WHERE id = $1`, [id, copies.members.sha256, copies.public.sha256]);
    await keepSnapshot(api.pool, id, copies);
    return { id, itemId };
  };
  /** The edition's request for its frozen pair, signed now and pinned (as the superuser, past row security). */
  const sign = async (id: string): Promise<Date> => {
    const req = randomUUID();
    await owner.query(
      `INSERT INTO signoff_request (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub, status, closed_at)
       SELECT $1, id, frozen_members_input_sha256, frozen_public_input_sha256, 'sub-editor', 'signed', now() FROM edition WHERE id = $2`,
      [req, id],
    );
    return (
      await owner.query<{ at: Date }>(
        `WITH d AS (INSERT INTO signoff_decision (request_id, edition_id, members_input_sha256, public_input_sha256, decision, signer_sub, tier, reason, decided_at)
           SELECT id, edition_id, members_input_sha256, public_input_sha256, 'signed', 'sub-mal', 1, 'holder', clock_timestamp() FROM signoff_request WHERE id = $1 RETURNING decided_at, edition_id, request_id)
         UPDATE edition e SET signoff_request_id = d.request_id FROM d WHERE e.id = d.edition_id RETURNING d.decided_at AS at`,
        [req],
      )
    ).rows[0]?.at as Date;
  };
  const mark = async (itemId: string, quote: string): Promise<string> =>
    (await owner.query<{ id: string }>(`INSERT INTO redaction_mark (content_item_id, field, quote, category, created_by_sub) VALUES ($1, 'body', $2, 'member_address', 'sub-officer') RETURNING id`, [itemId, quote]))
      .rows[0]?.id as string;
  const lift = async (id: string): Promise<void> => {
    await owner.query(`INSERT INTO redaction_mark_removal (mark_id, status, proposed_by_sub) VALUES ($1, 'pending', 'sub-officer')`, [id]);
    await owner.query(`UPDATE redaction_mark_removal SET status = 'applied', approved_by_sub = 'sub-editor', approved_at = now() WHERE mark_id = $1`, [id]);
    await owner.query(`UPDATE redaction_mark SET status = 'removed', removed_at = now() WHERE id = $1`, [id]);
  };

  beforeAll(async () => {
    api = await startApi('nwfl_signed_floor');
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

  it('keeps a mark active at the sign-off withheld after a lift: same copy, same fingerprint (a lift leaves the finals)', async () => {
    const { id, itemId } = await frozen('Meet at Kestrel Mews tonight.');
    const markId = await mark(itemId, 'Kestrel Mews');
    // The mark came after the freeze, before the sign-off here, so the floor holds it.
    await sign(id);
    const before = { members: await json(id, 'members'), print: await frozenFingerprint(api.pool, deps().calendar, await row(id), 'public') };
    expect(before.members).not.toContain('Kestrel Mews');
    await lift(markId);
    expect(await json(id, 'members')).not.toContain('Kestrel Mews');
    expect(await json(id, 'public')).not.toContain('Kestrel Mews');
    expect((await frozenFingerprint(api.pool, deps().calendar, await row(id), 'public')).equals(before.print)).toBe(true);
  });

  it('still withholds a mark made after the sign-off', async () => {
    const { id, itemId } = await frozen('Meet at Plover Yard tonight.');
    await sign(id);
    await mark(itemId, 'Plover Yard');
    expect(await json(id, 'public')).not.toContain('Plover Yard');
  });

  it('shows a lifted mark again on an issue frozen with no sign-off (A21 unchanged)', async () => {
    const { id, itemId } = await frozen('Meet at Avocet Row tonight.');
    const markId = await mark(itemId, 'Avocet Row');
    expect(await json(id, 'public')).not.toContain('Avocet Row');
    await lift(markId);
    expect(await json(id, 'public')).toContain('Avocet Row');
    expect(await signedFloor(api.pool, await row(id))).toBeUndefined();
  });

  it('takes the floor only from the pinned request, signed for the frozen pair; a later request does not move it (S-1)', async () => {
    const { id } = await frozen('Nothing marked here.');
    const at = await sign(id);
    expect((await signedFloor(api.pool, await row(id)))?.getTime()).toBe(at.getTime());
    // A newer request (only a superuser can write one now) is not the pin: the floor stays.
    await owner.query(
      `INSERT INTO signoff_request (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub) SELECT $1, id, frozen_members_input_sha256, frozen_public_input_sha256, 'sub-editor' FROM edition WHERE id = $2`,
      [randomUUID(), id],
    );
    expect((await signedFloor(api.pool, await row(id)))?.getTime()).toBe(at.getTime());
    await owner.query(`UPDATE edition SET frozen_public_input_sha256 = sha256('other') WHERE id = $1`, [id]);
    expect(await signedFloor(api.pool, await row(id))).toBeUndefined();
  });
});
