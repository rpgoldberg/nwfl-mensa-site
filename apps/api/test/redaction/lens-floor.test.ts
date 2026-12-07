// NEWS-RENDER R5b-2 (A26 S8), on a live Postgres: the lens that never shows more than at a sign-off. loadLens with
// `floor` T withholds what today's lens withholds PLUS every mark active at T, and reads each policy cell as the
// stricter of its value at T and now. Without `floor` nothing changes (A21: a lifted mark shows again).
// Every name and value here is made up.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadLens, stricter } from '../../src/redaction/lens.js';
import { subjectKey } from '../../src/redaction/render.js';
import { type Api, insertId, startApi } from '../helpers/api.js';
import { paragraph, publishItem, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';

describe('stricter (A26 S8)', () => {
  it('keeps the stricter action of a category, and reads anything unknown or missing as hide', () => {
    expect(stricter('member_name', 'show', 'redact')).toBe('redact');
    expect(stricter('member_name', 'hide', 'redact')).toBe('hide');
    expect(stricter('image', 'blur', 'show')).toBe('blur');
    expect(stricter('member_name', undefined, 'show')).toBe('hide');
    expect(stricter('member_name', 'show', 'nonsense')).toBe('hide');
    expect(stricter('no_such_category', 'show', 'show')).toBe('hide');
  });
});

describe.skipIf(!live)('loadLens with a floor (A26 S8)', () => {
  let api: Api;
  let owner: pg.Client;
  let office: string;
  const SECRET = 'Heron Quay Cottage';

  const piece = async (): Promise<{ itemId: string; versionId: string }> =>
    publishItem(api.pool, { slug: `floor-${Math.random().toString(36).slice(2, 10)}`, officeId: office, title: 'Floor piece', body: { blocks: [paragraph(text(`Meet at ${SECRET} soon.`))] } });
  const mark = async (itemId: string): Promise<{ id: string; at: Date }> =>
    (
      await owner.query<{ id: string; at: Date }>(
        `INSERT INTO redaction_mark (content_item_id, field, quote, category, created_by_sub) VALUES ($1, 'body', $2, 'member_address', 'sub-officer') RETURNING id, created_at AS at`,
        [itemId, SECRET],
      )
    ).rows[0] as { id: string; at: Date };
  const lift = async (id: string): Promise<void> => {
    await owner.query(`INSERT INTO redaction_mark_removal (mark_id, status, proposed_by_sub) VALUES ($1, 'pending', 'sub-officer')`, [id]);
    await owner.query(`UPDATE redaction_mark_removal SET status = 'applied', approved_by_sub = 'sub-editor', approved_at = now() WHERE mark_id = $1`, [id]);
    await owner.query(`UPDATE redaction_mark SET status = 'removed', removed_at = now() WHERE id = $1`, [id]);
  };
  const shown = async (p: { itemId: string; versionId: string }, audience: string, floor?: Date): Promise<string> =>
    (await loadLens(api.pool, audience, { items: [p.itemId], versions: [p.versionId] }, floor === undefined ? {} : { floor })).text(`Meet at ${SECRET} soon.`, [subjectKey('content_item', p.itemId)]);
  const dbNow = async (): Promise<Date> => (await owner.query<{ t: Date }>(`SELECT clock_timestamp() AS t`)).rows[0]?.t as Date;

  beforeAll(async () => {
    api = await startApi('nwfl_lens_floor');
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

  it('keeps withholding a mark active at the floor after it is lifted; without a floor it shows again (A21)', async () => {
    const p = await piece();
    const made = await mark(p.itemId);
    const signedAt = await dbNow();
    await lift(made.id);
    for (const audience of ['members', 'public']) {
      expect(await shown(p, audience), audience).toContain(SECRET);
      expect(await shown(p, audience, signedAt), audience).not.toContain(SECRET);
    }
  });

  it('withholds a mark made after the floor (tightening still reaches the copy)', async () => {
    const p = await piece();
    const signedAt = await dbNow();
    await mark(p.itemId);
    expect(await shown(p, 'public', signedAt)).not.toContain(SECRET);
  });

  it('does not withhold a mark lifted before the floor', async () => {
    const p = await piece();
    const made = await mark(p.itemId);
    await lift(made.id);
    const signedAt = await dbNow();
    expect(await shown(p, 'public', signedAt)).toContain(SECRET);
  });

  it('reads a policy cell loosened after the floor at its stricter value (fix round 1, S-3: it really loosens)', async () => {
    const was = (await owner.query<{ action: string }>(`SELECT action FROM redaction_policy WHERE audience = 'public' AND category = 'member_name'`)).rows[0]?.action as string;
    const change = (from: string, to: string) =>
      owner.query(
        `INSERT INTO redaction_change (audience, category, from_action, to_action, status, proposed_by_sub, approved_by_sub, approved_at, decided_at) VALUES ('public', 'member_name', $1, $2, 'applied', 'sub-officer', 'sub-editor', now(), now())`,
        [from, to],
      );
    const set = (action: string) => owner.query(`UPDATE redaction_policy SET action = $1 WHERE audience = 'public' AND category = 'member_name'`, [action]);
    // The cell is hide at the sign-off (its strictest), then loosened to show.
    if (was !== 'hide') await change(was, 'hide');
    await set('hide');
    const signedAt = await dbNow();
    await change('hide', 'show');
    await set('show');
    try {
      const pick = (lens: Awaited<ReturnType<typeof loadLens>>): string => lens.action('member_name');
      expect(pick(await loadLens(api.pool, 'public', {}))).toBe('show');
      expect(pick(await loadLens(api.pool, 'public', {}, { floor: signedAt }))).toBe('hide');
    } finally {
      await set(was);
    }
  });
});
