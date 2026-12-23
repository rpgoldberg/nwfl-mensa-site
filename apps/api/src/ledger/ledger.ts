// ============================================================================
// REDACT R-LEDGER: proof of what each audience was given (0016).
//
// A row is written whenever what an audience is given for a subject changes:
//   content_version  the published item a read returns for that version: the
//                    hash is over toBinary(ContentItem) from publishedItem(),
//                    the same function GetPublishedItem calls, so the two
//                    cannot drift;
//   stored_file      the PDF bytes ReadFile serves: the original's sha256, or
//                    the current copy's; nothing while the copy is not ready,
//                    refused or hidden.
// Rows are written in the same transaction as the change (publish, withdraw,
// a mark, an applied policy change), and by the regeneration job (as its own
// role, for the file it holds, through publication_ledger_record_file: 0019)
// in the transaction that finishes the file. The append lock is taken BEFORE rendering, so a writer
// renders only once every earlier append has committed.
//
// ledgerAsOf re-renders a row from the kept history: the immutable version,
// the marks active then and the policy cells then (lens.ts), with the item's
// state from the row's manifest (items change state in place), and the slug an
// issue had until the loader replaced it (content/replaced.ts). A file row
// made before LINKS L3 has no origin: it is rebuilt as it was made, under the
// engine it names, with no links and input hash v1; a copy no longer kept is
// made again with the worker's link fallback, and with no links when the row
// says it was made without them (LINKS L3 fix round 2, N4 and N5). verifyLedger
// rebuilds every row's canonical text HERE, outside the database, and walks
// the chain, the windows and the head.
//
// Nothing about a reader is recorded.
// ============================================================================
import { createHash } from 'node:crypto';
import { toBinary } from '@bufbuild/protobuf';
import pg from 'pg';
import type { Audience } from '../auth/caller.js';
import { onceReadable } from '../content/readable.js';
import { setAside } from '../content/replaced.js';
import { type ItemRow, itemQuery, publishedItems } from '../content/service.js';
import type { Db } from '../db/pool.js';
import { inTransaction } from '../db/tx.js';
import { type ContentItem, ContentItemSchema } from '../gen/nwfl/mensa/v1/content_pb.js';
import { type RedactRequest, redactPdf } from '../pdf/redact.js';
import { withLinkFallback } from '../pdf/rerun.js';
import { ENGINE_VERSION, type Inputs, inputsFor, linkOrigin } from '../pdf/store.js';
import { loadLens, markActive, policyCells } from '../redaction/lens.js';
import { AUDIENCES, CATEGORIES, TENANT, cellKey, resolveAction } from '../redaction/policy.js';
import { subjectKey } from '../redaction/render.js';
import { putItem } from '../search/items.js';

type Query = Pick<Db, 'query'>;

/** The engine's signature (regenerate.ts). */
export type Redact = (original: Uint8Array, request: RedactRequest) => ReturnType<typeof redactPdf>;

export type LedgerKind = 'content_version' | 'stored_file';

/** The text renderer's revision: the lens (R2a, R2b) and its Unicode data. */
export const TEXT_ENGINE = 'lens-r2b+confusables-18.0.0';

/** The previous hash of the first row. */
export const GENESIS = Buffer.alloc(32);

const sha256 = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();

/** What one audience is given for one subject, and what it was made from. */
export interface Rendering {
  output: Buffer | null;
  withheld: number;
  inputs: Record<string, unknown>;
  /** A content version's: the very item `output` is the hash of, for the search index (search/items.ts). */
  item?: ContentItem | null;
}

/** The fields a row's hash covers, as the database prints them (0016's publication_ledger_canonical). */
export interface CanonicalRow {
  seq: string;
  tenant: string;
  kind: string;
  subject: string;
  audience: string;
  output: Buffer | null;
  /** inputs::text */
  inputs: string;
  withheld: number;
  /** current_from in UTC, to the microsecond: YYYY-MM-DDTHH:MI:SS.USZ */
  from: string;
  prev: Buffer;
}

export function canonicalText(row: CanonicalRow): string {
  return [
    'nwfl-ledger-v1',
    row.seq,
    row.tenant,
    row.kind,
    row.subject,
    row.audience,
    row.output === null ? '-' : row.output.toString('hex'),
    row.inputs,
    String(row.withheld),
    row.from,
    row.prev.toString('hex'),
  ].join('\n');
}

const UTC_MICROS = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/** Runs `fn` in one transaction: on a pool, a new one; on a client, the caller's. */
function inTx<T>(db: Query, fn: (client: Query) => Promise<T>): Promise<T> {
  return db instanceof pg.Pool ? inTransaction(db, fn) : fn(db);
}

const asOfArgs = (asOf: Date | undefined): Date[] => (asOf === undefined ? [] : [asOf]);

/** The policy cells, for the manifest: every category, fail-closed. */
async function policySnapshot(db: Query, audience: string, asOf: Date | undefined): Promise<Record<string, string>> {
  const policy = new Map((await policyCells(db, audience, asOf)).map((cell) => [cellKey(audience, cell.category), cell.action]));
  return Object.fromEntries(CATEGORIES.map((category) => [category, resolveAction(policy, audience, category)]));
}

/** The item state a re-render takes from the row it checks: items change state in place. */
export interface ItemAsOf {
  at: Date;
  itemState: string | null;
  withdrawnAt: string | null;
}

/**
 * The slug the item had in that state: the loader changes it as it sets aside an issue it replaces, in one transaction,
 * and the item's withdrawal is of that moment from then on. So any other state of a set-aside item, live or taken down
 * by an officer before, is of the time before the change. A live item's slug is as it stands.
 */
const slugThen = async (db: Query, item: ItemRow, then: ItemAsOf): Promise<string> => {
  const asItStands = item.state !== 'withdrawn' || (then.itemState === 'withdrawn' && then.withdrawnAt === item.withdrawn_at?.toISOString());
  return (asItStands ? undefined : (await setAside(db, item.id))?.slug) ?? item.slug;
};

/** The published item this audience is given for the version: now, or as of a row's time. */
export async function renderVersion(db: Query, versionId: string, audience: Audience, asOf?: ItemAsOf): Promise<Rendering> {
  return (await renderVersions(db, [versionId], audience, asOf)).get(versionId) as Rendering;
}

/** renderVersion, for several versions at once, in the statements one takes (ARCH-SCALE): every version asked for is in the map. */
export async function renderVersions(db: Query, versionIds: readonly string[], audience: Audience, asOf?: ItemAsOf): Promise<Map<string, Rendering>> {
  const query = itemQuery(audience, 'any');
  const current = asOf === undefined ? `AND i.live_version_id = v.id AND i.state IN ('published', 'withdrawn')` : '';
  const found = (
    await db.query<ItemRow>(`${query.select} WHERE v.id = ANY($1::uuid[]) AND ${asOf === undefined ? query.visible : onceReadable(audience)} ${current}`, [[...new Set(versionIds)]])
  ).rows;
  const rows =
    asOf === undefined
      ? found
      : asOf.itemState === null
        ? []
        : await Promise.all(
            found.map(
              async (row): Promise<ItemRow> => ({
                ...row,
                slug: await slugThen(db, row, asOf),
                state: asOf.itemState as string,
                withdrawn_at: asOf.withdrawnAt === null ? null : new Date(asOf.withdrawnAt),
              }),
            ),
          );
  const base = (versionId: string) => ({ v: 1, engine: TEXT_ENGINE, version_id: versionId });
  const out = new Map<string, Rendering>(versionIds.map((id) => [id, { output: null, withheld: 0, inputs: { ...base(id), item_state: null } }]));
  if (rows.length === 0) return out;
  const at = asOf?.at;
  const items = rows.map((row) => row.id);
  const [lens, policy, marks] = await Promise.all([
    loadLens(db, audience, { items, versions: rows.map((row) => row.version_id) }, { uniform: true, ...(at === undefined ? {} : { asOf: at }) }),
    policySnapshot(db, audience, at),
    db.query<{ id: string; content_item_id: string }>(
      `SELECT id, content_item_id FROM redaction_mark WHERE tenant_id = $1 AND content_item_id = ANY($2::uuid[]) AND ${markActive(at, 3)} ORDER BY id`,
      [TENANT, items, ...asOfArgs(at)],
    ),
  ]);
  const given = await publishedItems(db, audience, rows, lens);
  const marksOf = Map.groupBy(marks.rows, (mark) => mark.content_item_id);
  for (const row of rows) {
    const item = given.get(row.version_id) ?? null;
    const byline = row.state !== 'withdrawn' && row.on_behalf_of !== null && lens.action('member_name') !== 'show' ? 1 : 0;
    out.set(row.version_id, {
      output: item === null ? null : sha256(toBinary(ContentItemSchema, item)),
      item,
      withheld: lens.withheld([subjectKey('content_item', row.id)]) + byline,
      inputs: {
        ...base(row.version_id),
        item_id: row.id,
        original_sha256: row.content_hash?.toString('hex') ?? null,
        item_state: row.state,
        withdrawn_at: row.withdrawn_at?.toISOString() ?? null,
        marks: (marksOf.get(row.id) ?? []).map((mark) => mark.id),
        policy,
        image: policy['image'],
      },
    });
  }
  return out;
}

/** What a file's copies are made with: the links' origin (LINK_ORIGIN's when absent) and the engine (this one's when absent). */
export interface Running {
  origin?: string | undefined;
  engine?: string | undefined;
  /** The copies this worker run made with no links (rerun.ts), by input hash (hex), and why (fix 2, N4). */
  linksDropped?: ReadonlyMap<string, string>;
  /** The inputs of a row made before LINKS L3: no origin, no links, input hash v1 (fix 2, N5). */
  legacy?: boolean;
}

/**
 * The PDF bytes this audience is given for the file (store.ts readPdf): now, or from the inputs at `asOf`. The inputs
 * record the engine and (LINKS L3 fix 1, N3) the origin the copy's input hash was made with, and (fix 2, N4) why a
 * copy this run made was made with no links (`links_dropped`), so the ledger makes it again the same way.
 */
export async function renderFile(db: Query, fileId: string, audience: Audience, asOf?: Date, running: Running = {}): Promise<Rendering> {
  const origin = running.origin ?? linkOrigin();
  const engine = running.engine ?? ENGINE_VERSION;
  const [inputs, file, policy, marks] = await Promise.all([
    inputsFor(db, fileId, audience, asOf, origin, engine, running.legacy === true ? 1 : 2),
    db.query<{ version_id: string | null; edition_id: string | null; sha256: Buffer }>(`SELECT version_id, edition_id, sha256 FROM stored_file WHERE id = $1`, [fileId]),
    policySnapshot(db, audience, asOf),
    db.query<{ id: string }>(
      `SELECT id FROM redaction_mark WHERE tenant_id = $1 AND content_item_id IN (SELECT pdf_file_items($2)) AND ${markActive(asOf, 3)} ORDER BY id`,
      [TENANT, fileId, ...asOfArgs(asOf)],
    ),
  ]);
  const stored = file.rows[0];
  const base = {
    v: 1,
    engine,
    ...(running.legacy === true ? {} : { origin }),
    file_id: fileId,
    version_id: stored?.version_id ?? null,
    edition_id: stored?.edition_id ?? null,
    original_sha256: stored?.sha256.toString('hex') ?? null,
    marks: marks.rows.map((mark) => mark.id),
    policy,
    image: policy['image'],
  };
  if (inputs === null || stored === undefined) return { output: null, withheld: 0, inputs: { ...base, served: 'not_found' } };
  if (inputs.kind === 'hidden') return { output: null, withheld: 0, inputs: { ...base, served: 'hidden' } };
  // The store (0015) keeps only bytes whose sha256 is the file's, and an original is never rewritten.
  if (inputs.kind === 'original') return { output: stored.sha256, withheld: 0, inputs: { ...base, served: 'original' } };
  const copy = await db.query<{ status: string; sha: Buffer | null }>(`SELECT status, sha256(bytes) AS sha FROM pdf_copy WHERE file_id = $1 AND input_hash = $2`, [
    fileId,
    inputs.hash,
  ]);
  const made = copy.rows[0];
  const served = made === undefined ? 'not_ready' : made.status === 'ready' ? 'copy' : 'refused';
  const hash = inputs.hash.toString('hex');
  const dropped = served === 'copy' ? running.linksDropped?.get(hash) : undefined;
  return {
    output: served === 'copy' ? (made?.sha as Buffer) : null,
    withheld: inputs.request.quotes.length,
    inputs: { ...base, input_hash: hash, served, ...(dropped === undefined ? {} : { links_dropped: dropped }) },
  };
}

const RENDER: Record<LedgerKind, (db: Query, subject: string, audience: Audience) => Promise<Rendering>> = {
  content_version: (db, subject, audience) => renderVersion(db, subject, audience),
  stored_file: (db, subject, audience) => renderFile(db, subject, audience),
};

/** Renders and records every audience of these subjects; returns how many rows were appended. Holds the lock. */
async function recordSubjects(db: Query, subjects: Array<[LedgerKind, string]>): Promise<number> {
  let written = 0;
  for (const [kind, subject] of subjects) {
    for (const audience of AUDIENCES) {
      const rendering = await RENDER[kind](db, subject, audience);
      const { rows } = await db.query<{ seq: string | null }>(`SELECT publication_ledger_record($1, $2, $3, $4, $5, $6) AS seq`, [
        kind,
        subject,
        audience,
        rendering.output,
        rendering.inputs,
        rendering.withheld,
      ]);
      if (rows[0]?.seq !== null && rows[0]?.seq !== undefined) written++;
      // ARCHIVE-SEARCH S1: the item's search row, from the item just hashed, in this same transaction. Officers read the members index.
      if (kind === 'content_version' && audience !== 'officers') await putItem(db, subject, audience, rendering);
    }
  }
  return written;
}

/** The subjects already in the ledger with a current row, of one kind, narrowed by an SQL test on subject_id. */
const OPEN = (kind: LedgerKind, narrow: string): string =>
  `SELECT l.subject_id AS id FROM publication_ledger l WHERE l.tenant_id = '${TENANT}' AND l.subject_kind = '${kind}' AND l.current_to IS NULL AND ${narrow}`;

async function ids(db: Query, sql: string, values: unknown[] = []): Promise<string[]> {
  return (await db.query<{ id: string }>(`SELECT DISTINCT id FROM (${sql}) s ORDER BY id`, values)).rows.map((row) => row.id);
}

const both = (versions: string[], files: string[]): Array<[LedgerKind, string]> => [
  ...versions.map((id): [LedgerKind, string] => ['content_version', id]),
  ...files.map((id): [LedgerKind, string] => ['stored_file', id]),
];

/** Records what changed for these content items: their versions (live or still current in the ledger) and their PDF files. */
export function recordItems(db: Query, items: readonly string[]): Promise<number> {
  return inTx(db, async (client) => {
    await client.query('SELECT publication_ledger_lock()');
    const versions = await ids(
      client,
      `SELECT live_version_id AS id FROM content_item WHERE id = ANY($1::uuid[]) AND live_version_id IS NOT NULL
       UNION ${OPEN('content_version', 'l.subject_id IN (SELECT v.id FROM content_version v WHERE v.item_id = ANY($1::uuid[]))')}`,
      [items],
    );
    const files = await ids(
      client,
      `SELECT o.file_id AS id FROM pdf_original o WHERE o.file_id IN (
         SELECT f.id FROM stored_file f JOIN content_version v ON v.id = f.version_id WHERE v.item_id = ANY($1::uuid[])
         UNION SELECT f.id FROM stored_file f JOIN edition_item ei ON ei.edition_id = f.edition_id WHERE ei.item_id = ANY($1::uuid[]))`,
      [items],
    );
    return recordSubjects(client, both(versions, files));
  });
}

/**
 * The regeneration job's append (0019): every audience of the one file it holds, through
 * publication_ledger_record_file under its claim, then `finish` in the same transaction (which
 * drops the claim, so it comes last). Throws 42501 when the claim is no longer live.
 */
export function recordClaimedFile<T>(db: Query, fileId: string, claim: string, running: Running, finish: (client: Query) => Promise<T>): Promise<T> {
  return inTx(db, async (client) => {
    await client.query('SELECT publication_ledger_lock()');
    for (const audience of AUDIENCES) {
      const rendering = await renderFile(client, fileId, audience, undefined, running);
      await client.query(`SELECT publication_ledger_record_file($1, $2, $3, $4, $5, $6)`, [
        fileId,
        claim,
        audience,
        rendering.output,
        rendering.inputs,
        rendering.withheld,
      ]);
    }
    return finish(client);
  });
}

/** Records everything a policy change can reach: every live version, every PDF, and every subject still current. */
export function recordAll(db: Query): Promise<number> {
  return inTx(db, async (client) => {
    await client.query('SELECT publication_ledger_lock()');
    const versions = await ids(client, `SELECT live_version_id AS id FROM content_item WHERE live_version_id IS NOT NULL UNION ${OPEN('content_version', 'true')}`);
    const files = await ids(client, `SELECT file_id AS id FROM pdf_original UNION ${OPEN('stored_file', 'true')}`);
    return recordSubjects(client, both(versions, files));
  });
}

export interface LedgerRowData {
  seq: string;
  subject_kind: LedgerKind;
  subject_id: string;
  audience: Audience;
  output_sha256: Buffer | null;
  inputs: Record<string, unknown>;
  passages_withheld: number;
  current_from: Date;
  current_to: Date | null;
  prev_hash: Buffer;
  row_hash: Buffer;
}

export interface AsOf {
  row: LedgerRowData | null;
  rerender: Buffer | null;
  matches: boolean;
  detail: string;
}

const same = (a: Buffer | null, b: Buffer | null): boolean => (a === null ? b === null : b !== null && a.equals(b));

/** Who asks for a copy to be made again (0016's publication_ledger_original audits it), and with which engine and origin. */
export interface AsOfOptions {
  caller?: { sub: string; groups: readonly string[]; trace?: string | null };
  redact?: Redact;
  /** The running engine's version (this one's when absent); a row made by another cannot be rebuilt or made again byte for byte. */
  engine?: string;
  /** The links' origin now (LINK_ORIGIN's when absent); a row made under another cannot be rebuilt (fix 1, N3). */
  origin?: string;
}

/** Why a row's inputs cannot be rebuilt now: what they were made with has changed since (fix 1, N3). */
export const ENGINE_CHANGED = 'the engine changed since this row: its inputs cannot be rebuilt to compare';
export const ORIGIN_CHANGED = 'the link origin changed since this row: its inputs cannot be rebuilt to compare';

const MISMATCH = 'the re-render does not match the row';

/** Why a copy made before LINKS L3 by another engine than this one is not made again (fix 2, N5). */
export const OTHER_ENGINE = 'the copy is no longer kept and another engine made it: inputs verified only';

/**
 * Makes a copy no longer kept again: the original, the inputs as of `at`, the same engine, and the worker's link fallback
 * (rerun.ts withLinkFallback); with no links when the row says the copy was made without them (fix 2, N4).
 */
async function remake(db: Query, row: LedgerRowData, audience: Audience, at: Date, options: AsOfOptions, legacy: boolean): Promise<{ detail: string; rerender: Buffer | null }> {
  if (options.caller === undefined) return { detail: 'the copy is no longer kept: an officer makes it again', rerender: null };
  const engine = options.engine ?? ENGINE_VERSION;
  // A row made with links-1 or later had its input hash rebuilt with this engine (fileVerdict), so this engine made it; an
  // older row's was rebuilt with the engine it names, which only that engine makes again byte for byte.
  if (legacy && row.inputs['engine'] !== engine) return { detail: OTHER_ENGINE, rerender: null };
  const inputs = (await inputsFor(db, row.subject_id, audience, at, options.origin ?? linkOrigin(), engine, legacy ? 1 : 2)) as Extract<Inputs, { kind: 'copy' }>;
  // 0017: once the worker role exists, the app role reaches no original. Asked first, so a transaction is not aborted.
  const allowed = await db.query<{ ok: boolean }>(`SELECT has_function_privilege('publication_ledger_original(bigint, text, text[], text)', 'EXECUTE') AS ok`);
  if (allowed.rows[0]?.ok !== true) return { detail: 'the copy is no longer kept and only the worker reads originals: inputs verified only', rerender: null };
  const original = await db.query<{ bytes: Buffer }>(`SELECT publication_ledger_original($1, $2, $3, $4) AS bytes`, [
    row.seq,
    options.caller.sub,
    [...options.caller.groups],
    options.caller.trace ?? null,
  ]);
  const request = typeof row.inputs['links_dropped'] === 'string' ? { ...inputs.request, links: [] } : inputs.request;
  const result = await withLinkFallback(options.redact ?? redactPdf)(new Uint8Array((original.rows[0] as { bytes: Buffer }).bytes), request);
  if (result.kind !== 'redacted') return { detail: 'the engine refused to make the copy again', rerender: null };
  const rerender = sha256(result.pdf);
  return { detail: same(rerender, row.output_sha256) ? '' : MISMATCH, rerender };
}

/** Whether a re-render of a file row agrees with it; a copy no longer kept is made again. */
async function fileVerdict(db: Query, row: LedgerRowData, again: Rendering, audience: Audience, at: Date, options: AsOfOptions, legacy: boolean): Promise<{ detail: string; rerender: Buffer | null }> {
  const was = row.inputs['served'];
  const now = again.inputs['served'];
  const verdict = (ok: boolean): { detail: string; rerender: Buffer | null } => ({ detail: ok ? '' : MISMATCH, rerender: again.output });
  if (was === 'copy' || was === 'not_ready' || was === 'refused') {
    if (again.inputs['input_hash'] !== row.inputs['input_hash']) {
      // An engine bump or a new origin changes every input hash: said as such, never as a mismatch (fix 1, N3).
      if (row.inputs['engine'] !== again.inputs['engine']) return { detail: ENGINE_CHANGED, rerender: null };
      if (row.inputs['origin'] !== again.inputs['origin']) return { detail: ORIGIN_CHANGED, rerender: null };
      return { detail: 'the inputs rebuilt from the history do not match the row', rerender: again.output };
    }
    if (was !== 'copy') return verdict(true);
    if (now === 'not_ready') return remake(db, row, audience, at, options, legacy);
    return verdict(same(again.output, row.output_sha256));
  }
  return verdict(now === was && same(again.output, row.output_sha256));
}

/** The row current at `at` for this subject and audience, rendered again from the history as of `at`. */
export async function ledgerAsOf(db: Query, kind: LedgerKind, subject: string, audience: Audience, at: Date, options: AsOfOptions = {}): Promise<AsOf> {
  const { rows } = await db.query<LedgerRowData>(
    `SELECT seq::text AS seq, subject_kind, subject_id, audience, output_sha256, inputs, passages_withheld, current_from, current_to, prev_hash, row_hash
     FROM publication_ledger
     WHERE tenant_id = $1 AND subject_kind = $2 AND subject_id = $3 AND audience = $4 AND current_from <= $5 AND (current_to IS NULL OR current_to > $5)`,
    [TENANT, kind, subject, audience, at],
  );
  const row = rows[0];
  if (row === undefined) return { row: null, rerender: null, matches: false, detail: 'no row was current then' };
  let again: Rendering;
  let verdict: { detail: string; rerender: Buffer | null };
  if (kind === 'content_version') {
    again = await renderVersion(db, subject, audience, {
      at,
      itemState: (row.inputs['item_state'] as string | null) ?? null,
      withdrawnAt: (row.inputs['withdrawn_at'] as string | null | undefined) ?? null,
    });
    verdict = { detail: same(again.output, row.output_sha256) ? '' : MISMATCH, rerender: again.output };
  } else {
    // A row made before LINKS L3 has no origin: it is rebuilt as it was made, under the engine it names, with no links and
    // input hash v1, so the rows of the issues loaded before links still verify (fix 2, N5).
    const legacy = !('origin' in row.inputs);
    again = await renderFile(db, subject, audience, at, legacy ? { engine: String(row.inputs['engine']), legacy } : { origin: options.origin, engine: options.engine });
    verdict = await fileVerdict(db, row, again, audience, at, options, legacy);
  }
  let detail = verdict.detail;
  if (detail === '' && again.withheld !== row.passages_withheld) detail = 'the re-render withholds a different number of passages';
  return { row, rerender: verdict.rerender, matches: detail === '', detail };
}

export interface Verification {
  intact: boolean;
  rows: number;
  /** The first row that breaks the chain; null when intact. */
  firstBreak: number | null;
  problem: string;
  head: Buffer;
}

interface ChainRow {
  seq: string;
  tenant_id: string;
  subject_kind: string;
  subject_id: string;
  audience: string;
  output_sha256: Buffer | null;
  inputs: string;
  passages_withheld: number;
  from_text: string;
  to_text: string | null;
  prev_hash: Buffer;
  row_hash: Buffer;
}

/** Walks the whole chain: each seq in turn, each link, each row's hash, each window, and the head. */
export async function verifyLedger(db: Query): Promise<Verification> {
  const [chain, heads] = await Promise.all([
    db.query<ChainRow>(
      `SELECT seq::text AS seq, tenant_id, subject_kind, subject_id::text AS subject_id, audience, output_sha256, inputs::text AS inputs,
         passages_withheld, to_char(current_from AT TIME ZONE 'UTC', ${UTC_MICROS}) AS from_text,
         to_char(current_to AT TIME ZONE 'UTC', ${UTC_MICROS}) AS to_text, prev_hash, row_hash
       FROM publication_ledger ORDER BY publication_ledger.seq`,
    ),
    db.query<{ seq: string; row_hash: Buffer }>(`SELECT seq::text AS seq, row_hash FROM publication_ledger_head`),
  ]);
  const head = heads.rows[0] as { seq: string; row_hash: Buffer };
  const broken = (seq: number, problem: string): Verification => ({ intact: false, rows: chain.rows.length, firstBreak: seq, problem, head: head.row_hash });
  let prev: Buffer = GENESIS;
  const last = new Map<string, ChainRow>();
  for (const [index, row] of chain.rows.entries()) {
    const seq = Number(row.seq);
    if (seq !== index + 1) return broken(index + 1, 'a row is missing from the chain');
    if (!row.prev_hash.equals(prev)) return broken(seq, "the previous row's hash does not match this row's link");
    const text = canonicalText({
      seq: row.seq,
      tenant: row.tenant_id,
      kind: row.subject_kind,
      subject: row.subject_id,
      audience: row.audience,
      output: row.output_sha256,
      inputs: row.inputs,
      withheld: row.passages_withheld,
      from: row.from_text,
      prev: row.prev_hash,
    });
    if (!sha256(Buffer.from(text, 'utf8')).equals(row.row_hash)) return broken(seq, "the row's hash does not match its contents");
    const key = `${row.subject_kind}:${row.subject_id}:${row.audience}`;
    const before = last.get(key);
    if (before !== undefined && before.to_text !== row.from_text) return broken(Number(before.seq), 'the window does not close where the next row for its subject opens');
    last.set(key, row);
    prev = row.row_hash;
  }
  for (const row of last.values()) if (row.to_text !== null) return broken(Number(row.seq), 'the window is closed but no later row replaces it');
  if (Number(head.seq) !== chain.rows.length || !head.row_hash.equals(prev)) return broken(Number(head.seq), 'the head does not match the last row');
  return { intact: true, rows: chain.rows.length, firstBreak: null, problem: '', head: head.row_hash };
}
