// ARCH-SCALE: an archive of made-up newsletter issues, as the loader, the worker and the ledger leave them, without the
// PDF engine: each issue has a public and a members file, twelve marks, a ready copy for each audience of each file it
// is given (three an issue), the ledger's rows and the index rows of ten pages a copy. The PDFs are not PDFs: nothing
// here opens one. Every word is made up.
import { createHash } from 'node:crypto';
import pg from 'pg';
import { recordItems } from '../../src/ledger/ledger.js';
import { ENGINE_VERSION, inputsFor } from '../../src/pdf/store.js';
import { TEXT_VERSION } from '../../src/search/text.js';
import type { Api } from './api.js';
import { publishItem } from './content.js';
import { url, urlFor } from './pg.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const LOADER = 'system:issue-loader';

export interface ArchiveIssue {
  itemId: string;
  versionId: string;
  /** The first month, YYYY-MM. */
  period: string;
  title: string;
  files: { public: string; members: string };
}

/** The issue of the nth month after January 2006, titled and named as the loader does. */
export function monthly(n: number): { period: string; slug: string; title: string } {
  const [year, month] = [2006 + Math.floor(n / 12), n % 12];
  const next = month === 11 ? `December ${year}-January ${year + 1}` : `${MONTHS[month]}-${MONTHS[month + 1]} ${year}`;
  const period = `${year}-${String(month + 1).padStart(2, '0')}`;
  return { period, slug: `pensa-mensa-${period}`, title: `Pensa Mensa, ${next}` };
}

export async function superuser(api: Pick<Api, 'db'>): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: urlFor('postgres', new URL(url as string).password, api.db) });
  await client.connect();
  return client;
}

/** The ledger's rows and the news rows of these items, in one transaction, as a change to them writes them. */
export async function record(api: Pick<Api, 'pool'>, items: readonly string[]): Promise<void> {
  const client = await api.pool.connect();
  try {
    await client.query('BEGIN');
    await recordItems(client, items);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** The words of one page: `meeting` is on every page, `picnic` on one in ten, `hayride` on every page members are given. */
const words = (n: number, page: number, audience: string): string =>
  `Issue ${n} page ${page} meeting notes ${page === 3 ? 'picnic' : 'quiet'} ${audience === 'members' ? 'hayride' : 'open'} ${n === 7 && page === 5 ? 'zarquonite' : ''} evening`;

/** Loads one made-up issue: published at `loadedAt`, by the loader, with its copies, ledger rows and index rows. */
export async function archiveIssue(api: Pick<Api, 'pool' | 'worker'>, owner: pg.Client, officeId: string, n: number, loadedAt: string): Promise<ArchiveIssue> {
  const { period, slug, title } = monthly(n);
  const bytes = { public: Buffer.from(`made-up public file ${n}`), members: Buffer.from(`made-up members file ${n}`) };
  const { itemId, versionId } = await publishItem(api.pool, {
    slug, kind: 'document', officeId, title, summary: `Volume ${1 + Math.floor(n / 12)}, Number ${1 + (n % 12)}`, body: { blocks: [] }, approvedAt: loadedAt,
    files: (['public', 'members'] as const).map((audience) => ({ objectKey: `${slug}-${audience}.pdf`, audience, bytes: bytes[audience] })),
  });
  const { rows } = await api.pool.query<{ id: string; audience: 'public' | 'members' }>(`SELECT id, audience FROM stored_file WHERE version_id = $1`, [versionId]);
  const files = Object.fromEntries(rows.map((row) => [row.audience, row.id])) as ArchiveIssue['files'];
  for (const audience of ['public', 'members'] as const) await owner.query(`SELECT pdf_original_put($1, $2, $3, ARRAY['nwfl-officers'], NULL)`, [files[audience], bytes[audience], LOADER]);
  await owner.query(
    `SELECT redaction_mark_add_file($1, 'made-up contact ' || q, (ARRAY['member_phone', 'member_email', 'member_address'])[1 + q % 3], $2::uuid[], $3, ARRAY['nwfl-officers'], NULL) FROM generate_series(1, 12) q`,
    [itemId, [files.public, files.members], LOADER],
  );
  const given = [['public', 'public'], ['public', 'members'], ['members', 'members']] as const;
  const shas: Buffer[] = [];
  for (const [file, audience] of given) {
    const inputs = await inputsFor(api.pool, files[file], audience);
    if (inputs?.kind !== 'copy') throw new Error('a made-up issue is served as copies');
    const copy = Buffer.from(`made-up copy of ${file} file ${n} for ${audience}`);
    await owner.query(`INSERT INTO pdf_copy (file_id, input_hash, engine, status, bytes) VALUES ($1, $2, $3, 'ready', $4)`, [files[file], inputs.hash, ENGINE_VERSION, copy]);
    shas.push(createHash('sha256').update(copy).digest());
  }
  await owner.query(`DELETE FROM pdf_regen WHERE file_id = ANY($1::uuid[])`, [[files.public, files.members]]);
  await owner.query(
    `INSERT INTO audit_event (at, actor_kind, actor_sub, action, subject_kind, subject_id, item_id, version_id)
     SELECT $1, 'system', $2, action, 'content_version', $3::text, $4, $3::uuid FROM unnest(ARRAY['create', 'ready', 'approve_self', 'publish']) AS action`,
    [loadedAt, LOADER, versionId, itemId],
  );
  await record(api, [itemId]);
  for (const [at, [file, audience]] of given.entries()) {
    const pages = Array.from({ length: 10 }, (_unused, page) => words(n, page + 1, audience));
    await api.worker.query(`SELECT search_page_put($1, $2, $3, $4, $5::text[], $6::text[])`, [files[file], audience, shas[at], TEXT_VERSION, pages, pages.map(() => '')]);
  }
  return { itemId, versionId, period, title, files };
}

/** `count` issues, the newest loaded first and the older ones after it, a minute apart and in no order of their dates. Returned oldest issue first. */
export async function archive(api: Pick<Api, 'pool' | 'worker'>, owner: pg.Client, officeId: string, count: number): Promise<ArchiveIssue[]> {
  const old = count - 1;
  const step = [37, 41, 43].find((by) => old % by !== 0) as number;
  const issues: ArchiveIssue[] = [];
  for (const [k, n] of [old, ...Array.from({ length: old }, (_unused, at) => (at * step) % old)].entries()) {
    issues.push(await archiveIssue(api, owner, officeId, n, new Date(Date.parse('2026-06-01T12:00:00Z') + k * 60_000).toISOString()));
  }
  await owner.query('ANALYZE');
  return issues.sort((a, b) => a.period.localeCompare(b.period));
}
