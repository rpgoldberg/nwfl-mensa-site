// Publishing a content item the way approval will (A4b): a numbered version,
// ready with its hash, approved with the derived public tree and both search
// indexes, published (EDITOR A1, 0029), then made the item's live version. Used
// to seed read tests.
import { createHash } from 'node:crypto';
import pg from 'pg';
import { deriveForApproval } from '../../src/content/tree.js';
import { url } from './pg.js';
import { makeSignoffCopies } from './signoff-copies.js';
import type { CallOptions, Client } from '@connectrpc/connect';
import type { ContentService, FreezeEditionResponse } from '../../src/gen/nwfl/mensa/v1/content_pb.js';

export interface PublishOptions {
  slug: string;
  officeId: string;
  kind?: string;
  visibility?: 'public' | 'members' | 'officers';
  title: string;
  summary?: string | null;
  body: unknown;
  approvedAt?: string;
  /** Overrides the derived public tree, to prove which column a read loads. */
  publicAst?: unknown;
  /** Files attached to the version before it is approved: an approved version's files are frozen (0011). */
  files?: Array<{ objectKey: string; audience: 'public' | 'members' | 'officers'; mimeType?: string; role?: string; bytes?: Uint8Array; /** A chosen id, so the body can name the file. */ id?: string }>;
  onBehalfOf?: string;
  editionId?: string;
}

export async function publishItem(pool: pg.Pool, options: PublishOptions): Promise<{ itemId: string; versionId: string }> {
  const visibility = options.visibility ?? 'public';
  const derived = deriveForApproval({ title: options.title, summary: options.summary ?? null, visibility, body: options.body });
  const item = await pool.query<{ id: string }>(`INSERT INTO content_item (slug, kind, office_id) VALUES ($1, $2, $3) RETURNING id`, [
    options.slug,
    options.kind ?? 'article',
    options.officeId,
  ]);
  const itemId = (item.rows[0] as { id: string }).id;
  const distributed = visibility !== 'officers';
  const version = await pool.query<{ id: string }>(
    `INSERT INTO content_version (item_id, n, title, summary, visibility, body_ast, created_by_sub, acting_office_id, target_newsletter, on_behalf_of, edition_id)
     VALUES ($1, 1, $2, $3, $4, $5, 'sub-author', $6, $7, $8, $9) RETURNING id`,
    [itemId, options.title, options.summary ?? null, visibility, JSON.stringify(options.body), options.officeId, distributed, options.onBehalfOf ?? null, options.editionId ?? null],
  );
  const versionId = (version.rows[0] as { id: string }).id;
  for (const file of options.files ?? []) {
    await pool.query(
      `INSERT INTO stored_file (id, version_id, object_key, filename, mime_type, size_bytes, sha256, audience, role) VALUES (coalesce($8::uuid, gen_random_uuid()), $1, $2, $2, $3, $7, $4, $5, $6)`,
      [
        versionId,
        file.objectKey,
        file.mimeType ?? 'application/pdf',
        createHash('sha256').update(file.bytes ?? file.objectKey).digest(),
        file.audience,
        file.role ?? 'primary',
        file.bytes?.length ?? 10,
        file.id ?? null,
      ],
    );
  }
  const hash = createHash('sha256').update(JSON.stringify(options.body)).digest();
  await pool.query(`UPDATE content_version SET status = 'ready', content_hash = $2, ready_at = now() WHERE id = $1`, [versionId, hash]);
  // Approved (cleared), then published (0029): two steps, as the API takes them.
  await pool.query(
    `UPDATE content_version SET status = 'cleared', approved_at = $2, approved_by_sub = 'sub-webmaster', approval_kind = 'normal',
       public_ast = $3, search_public = to_tsvector('english', $4), search_members = to_tsvector('english', $5) WHERE id = $1`,
    [versionId, options.approvedAt ?? '2026-10-01T12:00:00Z', JSON.stringify(options.publicAst ?? derived.publicAst), derived.publicText, derived.membersText],
  );
  await pool.query(`UPDATE content_version SET status = 'approved', published_at = now(), published_by_sub = 'sub-webmaster' WHERE id = $1`, [versionId]);
  await pool.query(`UPDATE content_item SET state = 'ready' WHERE id = $1`, [itemId]);
  await pool.query(`UPDATE content_item SET state = 'published', live_version_id = $2 WHERE id = $1`, [itemId, versionId]);
  await asPublishedBefore0029(pool, versionId);
  return { itemId, versionId };
}

/**
 * A seeded item stands for one published before 0029, so its publication time is its approval time, as 0029's backfill
 * leaves such a row: the reads order and date it by `approvedAt`. The guard pins a publication to its transaction's
 * now(), so this one write runs as the superuser with the triggers off, exactly as the backfill ran before the guard.
 */
async function asPublishedBefore0029(pool: pg.Pool, versionId: string): Promise<void> {
  const database = (await pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
  const target = new URL(url as string);
  target.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: target.toString() });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL session_replication_role = replica`);
    await client.query(`UPDATE content_version SET published_at = approved_at WHERE id = $1`, [versionId]);
    await client.query('COMMIT');
  } finally {
    await client.end();
  }
}

export const paragraph = (...children: unknown[]): unknown => ({ type: 'paragraph', children });
export const text = (value: string): unknown => ({ type: 'text', text: value });
export const membersSpan = (value: string): unknown => ({ type: 'members', children: [text(value)] });

/**
 * NEWS-RENDER R3a (S11): the freeze as the Editor makes it: the freeze check first, then the freeze with the input
 * hashes the check gave. R5b-2 (A26 S1): between them, the caller asks for a sign-off of that pair and the made-up
 * Member at Large (mal-token) signs it; a caller who may not ask goes on to the freeze, which refuses them itself.
 * COMPOSE C1-6: most suites' issues carry no minutes, so the Editor's choice "Print without minutes" is sent unless
 * `printWithoutMinutes` is false (test/workflow/minutes-freeze.test.ts proves the refusal without it).
 */
export async function freezeChecked(
  content: Client<typeof ContentService>,
  editionId: string,
  options?: CallOptions,
  printWithoutMinutes = true,
): Promise<FreezeEditionResponse> {
  const check = await content.getFreezeCheck({ editionId }, options);
  const pair = { membersInputSha256: check.membersInputSha256, publicInputSha256: check.publicInputSha256 };
  await signedOff(content, editionId, pair, options);
  return content.freezeEdition({ editionId, ...pair, printWithoutMinutes }, options);
}

/** R5b-2: asks for a sign-off of `pair` as `options`, and the made-up Member at Large signs it; a refused ask is left to the caller's next step. */
export async function signedOff(
  content: Client<typeof ContentService>,
  editionId: string,
  pair: { membersInputSha256: string; publicInputSha256: string },
  options?: CallOptions,
): Promise<void> {
  let requestId: string;
  try {
    requestId = (await content.openSignoff({ editionId, ...pair }, options)).signoff?.id as string;
  } catch {
    return;
  }
  await makeSignoffCopies(editionId);
  await content.signOffEdition({ requestId, ...pair }, { headers: { authorization: 'Bearer mal-token' } });
}
