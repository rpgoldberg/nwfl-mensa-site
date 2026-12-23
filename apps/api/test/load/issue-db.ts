// A migrated database with the real API, PDF engine and search index, and what the loader's
// tests ask of it: what each reader is told, what is indexed, and whether a refused run left anything.
import { ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { expect } from 'vitest';
import type { Db } from '../../src/db/pool.js';
import { inTransaction } from '../../src/db/tx.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { LoadError, type LoadResult, applyBundle, issueContract, loadIssue, parseBundle } from '../../src/load/load.js';
import { textReply } from '../../src/pdf/gate-text.js';
import { redactPdf } from '../../src/pdf/redact.js';
import { drain } from '../../src/pdf/regenerate.js';
import { indexFile } from '../../src/search/pages.js';
import { type Api, MEMBER, OFFICER, insertId, startApi } from '../helpers/api.js';
import { url, urlFor } from '../helpers/pg.js';
import { extractAll } from '../pdf/extract.js';
import { MARKS, type V3Options, v3Json } from './bundle.js';

type Who = { headers?: Record<string, string> };

/** Every table a load, a withdrawal or a mark writes. */
const TABLES = ['content_item', 'content_version', 'content_version_editor', 'stored_file', 'pdf_original', 'redaction_mark', 'redaction_mark_anchor', 'audit_event', 'publication_ledger', 'pdf_regen', 'pdf_link', 'pdf_link_status'];

/** An issue as the loader left it while it still wrote the first two formats. */
export const loadOld = (db: Db, json: Record<string, unknown>): Promise<LoadResult> => {
  const bundle = parseBundle(json);
  return inTransaction(db, (client) => loadIssue(client, bundle, issueContract(bundle.issue), {}));
};

export async function issueDb(prefix: string) {
  const api: Api = await startApi(prefix);
  const owner = new pg.Client({ connectionString: urlFor('postgres', new URL(url as string).password, api.db) });
  await owner.connect();
  await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('editor', 'Newsletter Editor', 'appointed') RETURNING id`);
  await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  const content = api.client(ContentService);

  const load = async (json: Record<string, unknown>, db: Db = api.pool): Promise<LoadResult> => applyBundle(db, parseBundle(json));
  const apply = async (options: V3Options, db: Db = api.pool): Promise<LoadResult> => load(await v3Json(options), db);

  const bytesOf = async (fileId: string, who: Who = {}): Promise<Buffer | string> => {
    const chunks: Buffer[] = [];
    try {
      for await (const m of content.readFile({ fileId }, who)) {
        if (m.part.case === 'notReady') return 'not ready';
        if (m.part.case === 'chunk') chunks.push(Buffer.from(m.part.value));
      }
    } catch (error) {
      return ConnectError.from(error).message;
    }
    return Buffer.concat(chunks);
  };
  /** What the public, a member and an officer are told for a file. */
  const answers = async (fileId: string): Promise<string[]> => {
    const out: string[] = [];
    for (const who of [{}, MEMBER, OFFICER]) {
      const got = await bytesOf(fileId, who);
      out.push(typeof got === 'string' ? got : 'a PDF');
    }
    return out;
  };
  const textOf = async (fileId: string, who: Who = {}): Promise<string> => {
    const got = await bytesOf(fileId, who);
    return typeof got === 'string' ? got : extractAll(got);
  };
  const snapshot = async (): Promise<Record<string, unknown>> => {
    const out: Record<string, unknown> = {};
    for (const table of TABLES) out[table] = (await api.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n;
    out['items'] = (await api.pool.query(`SELECT id, slug, state, live_version_id, working_version_id, withdrawn_at, updated_at FROM content_item ORDER BY id`)).rows;
    return out;
  };

  return {
    api,
    owner,
    content,
    load,
    loadOld: (json: Record<string, unknown>) => loadOld(api.pool, json),
    apply,
    bytesOf,
    answers,
    textOf,
    snapshot,
    /** The worker: every queued copy made by the real engine, and its text indexed. */
    work: () => drain(api.worker, { redact: redactPdf, index: (fileId) => indexFile(api.worker, fileId, { text: ({ copy, quotes }) => textReply({ kind: 'text', copy, quotes }) }) }),
    /** Refused with this message, no quote in it, and nothing written. */
    refused: async (options: V3Options | { json: Record<string, unknown> }, message: RegExp, db?: Db): Promise<void> => {
      const before = await snapshot();
      const error = await ('json' in options ? load(options.json, db) : apply(options, db)).then(
        (result) => new Error(`not refused: ${result.status}`),
        (caught: Error) => caught,
      );
      expect(error.message).toMatch(message);
      expect(error).toBeInstanceOf(LoadError);
      for (const mark of MARKS) expect(error.message).not.toContain(mark.quote);
      expect(await snapshot()).toEqual(before);
    },
    item: async (id: string) => (await api.pool.query<{ slug: string; state: string }>(`SELECT slug, state FROM content_item WHERE id = $1`, [id])).rows[0]!,
    /** The item's live version, as stored. */
    version: async (id: string) =>
      (await api.pool.query<{ id: string; title: string; summary: string; visibility: string; approval_reason: string }>(
        `SELECT v.id, v.title, v.summary, v.visibility, v.approval_reason FROM content_item i JOIN content_version v ON v.id = i.live_version_id WHERE i.id = $1`,
        [id],
      )).rows[0]!,
    /** The item's page and item rows in the index, read from its tables: [public pages, members pages, public item, members item]. */
    indexed: async (itemId: string): Promise<number[]> => {
      const out: number[] = [];
      for (const table of ['search_page_public', 'search_page_members', 'search_item_public', 'search_item_members']) {
        out.push((await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE item_id = $1`, [itemId])).rows[0]!.n);
      }
      return out;
    },
    search: (query: string, who: Who = {}) => api.client(SearchService).search({ query }, who),
    close: async () => {
      await owner.end();
      await api.close();
    },
  };
}
export type IssueDb = Awaited<ReturnType<typeof issueDb>>;
