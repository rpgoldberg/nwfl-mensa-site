// ARCH-SCALE: SearchService.Search with 200 older issues beside the current one, over real gRPC against a real Postgres,
// with a small pool. What is held here:
//   * a word on every page answers inside the search's time limit, on the first page and on the last, for both
//     audiences, in a number of statements that does not grow with the number of issues found;
//   * a stored copy is hashed once, not at every search, and a copy that changed, went or was withdrawn still gives no hit;
//   * hits that match as well as each other come newest issue first, by the issue's own date and not by when it was loaded.
// Every word is made up.
import { type Client, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { type SearchResponse, SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { copyShas } from '../../src/search/copy-shas.js';
import { startServer } from '../../src/server.js';
import { type Api, MEMBER, as, insertId, startApi } from '../helpers/api.js';
import { type ArchiveIssue, archive, monthly, record, superuser } from '../helpers/archive.js';
import { paragraph, publishItem, text } from '../helpers/content.js';
import { live } from '../helpers/pg.js';

const ISSUES = 201;
const ANYONE = {};
type Who = { headers?: Record<string, string> };

describe.skipIf(!live)('search with 200 older issues', () => {
  let api: Api;
  let owner: pg.Client;
  let search: Client<typeof SearchService>;
  let content: Client<typeof ContentService>;
  let office: string;
  let issues: ArchiveIssue[];
  /** Every statement the API's pool sent, while `watch` runs. */
  let sent: string[] = [];

  const find = (query: string, who: Who = ANYONE, page = 1): Promise<SearchResponse> => search.search({ query, page }, who);
  const pages = (response: SearchResponse) => response.hits.flatMap((hit) => (hit.hit.case === 'issuePage' ? [hit.hit.value] : []));
  const watch = async <T>(run: () => Promise<T>): Promise<{ result: T; statements: string[] }> => {
    sent = [];
    const result = await run();
    return { result, statements: sent };
  };
  const hashed = (statements: string[]): string[] => statements.filter((statement) => /sha256\((c\.)?bytes\)/.test(statement));

  beforeAll(async () => {
    api = await startApi('nwfl_archive', { search: { perSecond: 100_000, burst: 100_000 } });
    api.pool.on('connect', (client) => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as { query: unknown }).query = (...args: unknown[]) => {
        if (typeof args[0] === 'string') sent.push(args[0]);
        return query(...args);
      };
    });
    search = api.client(SearchService);
    content = api.client(ContentService);
    owner = await superuser(api);
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    issues = await archive(api, owner, office, ISSUES);
  }, 600_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  it.each([
    ['the public', ANYONE],
    ['a member', MEMBER],
  ] as const)('answers a word on every page, first and last page of hits, for %s, inside its time limit and in a bounded number of statements', async (_who, who) => {
    for (const page of [1, 10]) {
      const { result, statements } = await watch(() => find('meeting', who, page));
      expect(result.hits).toHaveLength(10);
      expect(result.hasMore).toBe(page === 1);
      // Up to a hundred files stand behind the last page: each check is asked for all of them at once.
      expect(statements.length, `page ${page}`).toBeLessThanOrEqual(80);
    }
    expect(pages(await find('zarquonite', who)).map((hit) => [hit.issueLabel, hit.page])).toEqual([[monthly(7).title, 5]]);
  });

  it('sorts equal matches by the issue\'s own date, newest first, though the newest was loaded first', async () => {
    const newest = [...issues].reverse();
    // One page of each issue holds the word, and each such page matches as well as the next.
    const first = pages(await find('picnic'));
    expect(first.map((hit) => hit.issueLabel)).toEqual(newest.slice(0, 10).map((issue) => issue.title));
    const last = pages(await find('picnic', MEMBER, 10));
    expect(last.map((hit) => hit.issueLabel)).toEqual(newest.slice(90, 100).map((issue) => issue.title));
  });

  it('dates a news item among the issues by its publication, as before', async () => {
    const made = await publishItem(api.pool, { slug: 'picnic-news', officeId: office, title: 'Quiet evening', body: { blocks: [paragraph(text('A picnic.'))] }, approvedAt: '2010-06-15T12:00:00Z' });
    await record(api, [made.itemId]);
    const order: string[] = [];
    for (let page = 1; page <= 10; page++) order.push(...(await find('picnic', ANYONE, page)).hits.map((hit) => (hit.hit.case === 'newsItem' ? 'news' : hit.hit.case === 'issuePage' ? hit.hit.value.issueLabel : '')));
    // Its place by rank may differ from the pages'; the issues around it keep their own order.
    const labels = order.filter((label) => label !== 'news');
    expect(labels).toEqual([...issues].reverse().slice(0, labels.length).map((issue) => issue.title));
  });

  describe('a stored copy is hashed once, and what changed since is still no hit', () => {
    /** Runs a change to the copy as only the database's owner could, with its guard off. */
    const rewrite = async (fileId: string, bytes: Buffer): Promise<void> => {
      await owner.query('ALTER TABLE pdf_copy DISABLE TRIGGER pdf_copy_guard');
      try {
        await owner.query(`UPDATE pdf_copy SET bytes = $2 WHERE file_id = $1`, [fileId, bytes]);
      } finally {
        await owner.query('ALTER TABLE pdf_copy ENABLE TRIGGER pdf_copy_guard');
      }
    };

    it('hashes none at the first search of a new process, once the copies served were hashed ahead', async () => {
      const shas = copyShas();
      expect(await shas.warm(api.pool, () => Promise.resolve(true))).toBe(3 * ISSUES);
      const logger = createStructuredLogger({ sink: () => {} });
      const server = await startServer({ host: '127.0.0.1', grpcPort: 0, healthPort: 0, db: api.pool, logger, copyShas: shas, checkIdRequired: false });
      try {
        const fresh = createClient(SearchService, createGrpcTransport({ baseUrl: `http://127.0.0.1:${server.grpcPort}` }));
        const first = await watch(() => fresh.search({ query: 'picnic', page: 10 }));
        expect(first.result.hits).toHaveLength(10);
        expect(hashed(first.statements)).toEqual([]);
      } finally {
        await server.close();
      }
    });

    it('hashes no copy a second time', async () => {
      await find('picnic', ANYONE, 10);
      const again = await watch(() => find('picnic', ANYONE, 10));
      expect(again.result.hits).toHaveLength(10);
      expect(hashed(again.statements)).toEqual([]);
    });

    it('gives no hit for a copy whose bytes are others now, though the ledger, the index and the copy\'s own id stand; and gives it again once they are back', async () => {
      const file = issues.at(-1)!.files.public;
      expect(pages(await find('picnic'))[0]?.fileId).toBe(file);
      const kept = (await owner.query<{ bytes: Buffer }>(`SELECT bytes FROM pdf_copy c WHERE file_id = $1 AND EXISTS (SELECT 1 FROM publication_ledger l WHERE l.subject_id = c.file_id AND l.audience = 'public' AND l.current_to IS NULL AND l.output_sha256 = sha256(c.bytes))`, [file])).rows[0]!.bytes;
      await rewrite(file, Buffer.from('other bytes'));
      expect(pages(await find('picnic')).map((hit) => hit.fileId)).not.toContain(file);
      await rewrite(file, kept);
      expect(pages(await find('picnic'))[0]?.fileId).toBe(file);
    });

    it('gives no hit once the copy is gone', async () => {
      const file = issues.at(-2)!.files.public;
      expect(pages(await find('picnic'))[1]?.fileId).toBe(file);
      await owner.query(`DELETE FROM pdf_copy WHERE file_id = $1`, [file]);
      expect(pages(await find('picnic')).map((hit) => hit.fileId)).not.toContain(file);
    });

    it('gives no hit once the issue is withdrawn, for either audience', async () => {
      const issue = issues.at(-3)!;
      for (const who of [ANYONE, MEMBER]) expect(pages(await find('picnic', who)).map((hit) => hit.issueLabel)).toContain(issue.title);
      await content.withdraw({ itemId: issue.itemId }, as('pub-token'));
      for (const who of [ANYONE, MEMBER]) expect(pages(await find('picnic', who)).map((hit) => hit.issueLabel)).not.toContain(issue.title);
    });
  });
});
