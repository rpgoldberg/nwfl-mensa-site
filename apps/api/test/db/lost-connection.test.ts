// A database connection that ends while a call is using it, against a real Postgres: the call fails with a plain
// answer and one line with the code, nothing is half done, nothing is said to be done that may not be, and the API
// answers the next call. An 'error' nobody listens for would fail this file by itself (vitest: uncaught exception).
import net, { type AddressInfo } from 'node:net';
import { type Client, Code, type UnaryRequest, type UnaryResponse, createContextValues } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { checkout } from '../../src/db/checkout.js';
import { COMMIT_UNKNOWN, UNAVAILABLE } from '../../src/db/errors.js';
import { guardPool } from '../../src/db/pool.js';
import { inTransaction } from '../../src/db/tx.js';
import { ApprovalRule, ApprovalRuleService, ApprovalScope } from '../../src/gen/nwfl/mensa/v1/approval_pb.js';
import { CorrectionReason, MembershipService } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { ContentKind, ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { accessLogInterceptor } from '../../src/grpc/interceptors.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { runBackfill } from '../../src/search/backfill.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { COMMIT, type Forwarder, forwarder } from '../helpers/forwarder.js';
import { captureLogs } from '../helpers/servers.js';
import { APP, APP_PW, asSuper, live, testPool, url, urlFor, withClient } from '../helpers/pg.js';
import { renderVersions } from '../../src/ledger/ledger.js';

import { paragraph, publishItem, text } from '../helpers/content.js';

const PUB = as('pub-token');
/** The superuser's address of one of this file's databases. */
const at = (database: string): string => {
  const target = new URL(url as string);
  target.pathname = `/${database}`;
  return target.toString();
};
const LOST = 'a database connection was lost while in use; its call failed and the pool opens a new one';

describe.skipIf(!live)('a database connection that ends while it is used', () => {
  let api: Api;
  let through: Forwarder;
  let content: Client<typeof ContentService>;
  let office: string;

  beforeAll(async () => {
    through = await forwarder();
    api = await startApi('nwfl_lostconn', { through });
    content = api.client(ContentService);
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  }, 120_000);
  afterAll(async () => {
    await api?.close();
    await through?.close();
  });
  afterEach(() => void (api.logs.length = 0));

  const owner = <T>(fn: (client: pg.Client) => Promise<T>): Promise<T> => {
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    return withClient(target.toString(), fn);
  };
  /** Ends the one connection the API has in the state `where` names, once it is there. */
  const end = async (where: string): Promise<void> => {
    await vi.waitFor(async () => {
      const ended = await asSuper((client) => client.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND usename = 'nwfl' AND ${where}`, [api.db]));
      expect(ended.rowCount).toBe(1);
    }, { timeout: 15_000, interval: 50 });
  };
  const create = (slug: string) => content.createItem({ kind: ContentKind.ARTICLE, officeId: office, slug, title: 'Fall picnic' }, PUB);
  const items = async (slug: string): Promise<number> => (await owner((client) => client.query(`SELECT 1 FROM content_item WHERE slug = $1`, [slug]))).rowCount as number;
  const lostLines = () => api.logs.filter((line) => line['msg'] === LOST);
  const failure = (call: Promise<unknown>): Promise<unknown> => call.then(() => 'an answer', (error: unknown) => error);

  it('in the middle of a statement: UNAVAILABLE, nothing written, one line with the code, and the next call is answered', async () => {
    await owner(async (holder) => {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE content_item IN ACCESS EXCLUSIVE MODE');
      const call = failure(create('lost-in-statement'));
      await end(`wait_event_type = 'Lock'`);
      expect(await call).toMatchObject({ code: Code.Unavailable, rawMessage: UNAVAILABLE });
      await holder.query('ROLLBACK');
    });
    expect(lostLines()).toEqual([expect.objectContaining({ level: 'warn', error_code: '57P01' })]);
    expect(api.logs.find((line) => line['msg'] === 'rpc')).toMatchObject({ level: 'warn', code: 'unavailable', error_code: '57P01' });
    expect(await items('lost-in-statement')).toBe(0);
    expect((await create('lost-in-statement')).item?.slug).toBe('lost-in-statement');
  });

  it('in a read of one transaction (the search) and in a single statement of the pool: the same', async () => {
    for (const [table, call] of [
      ['search_item_public', () => api.client(SearchService).search({ query: 'picnic', page: 0 })],
      ['content_item', () => content.listPublishedItems({})],
    ] as const) {
      api.logs.length = 0;
      await owner(async (holder) => {
        await holder.query('BEGIN');
        await holder.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
        const failed = failure(call());
        await end(`wait_event_type = 'Lock'`);
        expect(await failed, table).toMatchObject({ code: Code.Unavailable, rawMessage: UNAVAILABLE });
        await holder.query('ROLLBACK');
      });
      expect(lostLines(), table).toEqual([expect.objectContaining({ error_code: '57P01' })]);
      await call();
    }
  });

  it('between two statements of a transaction: the second fails, the first is undone, and the client is not used again', async () => {
    let pid = 0;
    const lost = await failure(
      inTransaction(api.pool, async (tx) => {
        pid = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await tx.query(`INSERT INTO content_item (slug, kind, office_id) VALUES ('lost-between', 'article', $1)`, [office]);
        await end(`pid = ${pid} AND state = 'idle in transaction'`);
        await vi.waitFor(async () => expect((await asSuper((client) => client.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [pid]))).rowCount).toBe(0));
        await new Promise((resolve) => setTimeout(resolve, 100));
        await tx.query('SELECT 1');
        return 'done';
      }),
    );
    expect(lost).toMatchObject({ name: 'ConnectionLost', code: '57P01' });
    expect(lostLines()).toHaveLength(1);
    expect(await items('lost-between')).toBe(0);
    const pids = await Promise.all(Array.from({ length: 8 }, async () => (await api.pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid));
    expect(pids).not.toContain(pid);
  });

  it('under the search backfill at the start: its one line says so, and nothing else stops', async () => {
    const said: unknown[] = [];
    const logger = { info: (fields: unknown) => void said.push(fields), warn: (fields: unknown, message: string) => void said.push([fields, message]) };
    await owner(async (holder) => {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE search_item_public IN ACCESS EXCLUSIVE MODE');
      const run = runBackfill(api.pool, logger);
      await end(`wait_event_type = 'Lock'`);
      await run;
      await holder.query('ROLLBACK');
    });
    expect(said).toEqual([[{ code: '57P01' }, 'search backfill failed']]);
    expect(lostLines()).toHaveLength(1);
    // The lock it held went with its connection: the next run has it.
    await runBackfill(api.pool, logger);
    expect(said[1]).toMatchObject({ ran: true });
  });

  describe('during COMMIT', () => {
    it('before the database took it: the caller hears that it is not known, and here nothing was saved', async () => {
      await owner((client) =>
        client.query(`CREATE FUNCTION slow_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(20); RETURN NULL; END $$;
          CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT ON content_item DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slow_commit()`),
      );
      try {
        const call = failure(create('lost-before-commit'));
        await end(`query = 'COMMIT' AND state = 'active'`);
        expect(await call).toMatchObject({ code: Code.Unknown, rawMessage: COMMIT_UNKNOWN });
      } finally {
        await owner((client) => client.query('DROP FUNCTION slow_commit() CASCADE'));
      }
      expect(lostLines()).toEqual([expect.objectContaining({ error_code: '57P01' })]);
      expect(await items('lost-before-commit')).toBe(0);
      expect((await create('lost-before-commit')).item?.slug).toBe('lost-before-commit');
    });

    it('after the database took it, its answer lost on the way: the same words, and here the change was saved', async () => {
      through.loseAnswerTo = COMMIT;
      let heard: unknown;
      try {
        heard = await failure(create('lost-after-commit'));
      } finally {
        through.loseAnswerTo = undefined;
      }
      expect(heard).toMatchObject({ code: Code.Unknown, rawMessage: COMMIT_UNKNOWN });
      expect(lostLines()).toHaveLength(1);
      expect(await items('lost-after-commit')).toBe(1);
      // Looking first, as the words say, shows it; doing it again is refused, not doubled.
      expect(await failure(create('lost-after-commit'))).toMatchObject({ code: Code.AlreadyExists });
    });
  });
});

describe.skipIf(!live)('a write whose answer is lost', () => {
  let made: Api;
  let through: Forwarder;
  beforeAll(async () => {
    through = await forwarder();
    made = await startApi('nwfl_lostwrite', { through });
  }, 120_000);
  afterAll(async () => {
    await made?.close();
    await through?.close();
  });

  const ADMIN = as('admin-token');
  const count = async (sql: string): Promise<number> => (await withClient(at(made.db), (client) => client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`))).rows[0]!.n;
  /** Each is called with its write's answer lost, then with COMMIT's: what it hears, and whether its write was saved. */
  const told = async (statement: string, call: () => Promise<unknown>, saved: () => Promise<boolean>): Promise<void> => {
    for (const [lose, code, message, kept] of [
      [statement, Code.Unavailable, UNAVAILABLE, false],
      [COMMIT, Code.Unknown, COMMIT_UNKNOWN, true],
    ] as const) {
      through.loseAnswerTo = lose;
      const heard: unknown = await call().then(() => 'an answer', (error: unknown) => error);
      through.loseAnswerTo = undefined;
      expect({ heard, saved: await saved() }, lose).toMatchObject({ heard: { code, rawMessage: message }, saved: kept });
    }
  };

  it('of the approval rule: "try again" only when the rule was not changed', async () => {
    const rules = made.client(ApprovalRuleService);
    await told(
      'approval_rule_set(',
      () => rules.setApprovalRule({ scope: ApprovalScope.CONTENT, rule: ApprovalRule.ONE_APPROVER, reason: 'One officer is away.' }, ADMIN),
      async () => (await count(`approval_rule WHERE scope = 'content' AND rule = 'one_approver'`)) === 1,
    );
  });

  it('of a corrected membership number and of an erased sign-up: the same', async () => {
    const membership = made.client(MembershipService);
    const { requestId } = await membership.submitSignup({ firstName: 'Quill', lastName: 'Example', membershipNumber: '100200300401' }, as('joiner-token'));
    await membership.approveSignup({ requestId }, as('approver-token'));
    const row = (where: string) => async (): Promise<boolean> => (await count(`signup_request WHERE id = '${requestId}' AND ${where}`)) === 1;
    await told('signup_request_correct_number(', () => membership.correctMembershipNumber({ requestId, membershipNumber: '100200300402', reason: CorrectionReason.TYPED_WRONG }, ADMIN), row(`membership_number = '100200300402'`));
    await told('signup_request_erase(', () => membership.eraseSignup({ requestId }, ADMIN), async () => !(await row(`membership_number = '100200300402'`)()));
  });
});

describe.skipIf(!live)('statements a step started together, the first of them refused', () => {
  it('leave nothing behind for the caller that waits for the connection', async () => {
    const made = await startApi('nwfl_together');
    onTestFinished(() => made.close());
    const officeId = await insertId(made.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    const { versionId } = await publishItem(made.pool, { slug: 'fall-picnic', kind: 'article', officeId, title: 'Fall picnic', body: { blocks: [paragraph(text('A picnic.'))] } });
    // A pool of one, as a busy pool is: the next caller has the connection the moment it is given back.
    const one = testPool({ connectionString: urlFor(APP, APP_PW, made.db), max: 1 });
    onTestFinished(() => one.end());
    const seen: string[] = [];
    for (let run = 0; run < 10; run++) {
      await withClient(at(made.db), async (holder) => {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE redaction_policy IN ACCESS EXCLUSIVE MODE');
        const first = inTransaction(one, async (tx) => {
          await tx.query('SET LOCAL lock_timeout = 60');
          return renderVersions(tx, [versionId], 'public');
        }).then(() => 'rendered', (error: unknown) => (error as { code?: string }).code);
        const next = inTransaction(one, async (tx) => {
          await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
          return (await tx.query<{ n: number }>('SELECT 1 AS n')).rows[0]?.n;
        }).then((n) => `the next has ${n}`, (error: unknown) => `the next fails: ${(error as Error).message}`);
        // The table is let go only once the first has failed: whatever it left behind would now go on, beside the next.
        const failed = await first;
        await holder.query('ROLLBACK');
        seen.push(`${failed}, ${await next}`);
      });
    }
    expect([...new Set(seen)]).toEqual(['55P03, the next has 1']);
  }, 60_000);
});

describe.skipIf(!live)('a step that swallows a refused statement', () => {
  it('gets no result from its COMMIT, which the database answers with ROLLBACK: INTERNAL, one line, nothing saved', async () => {
    const made = await startApi('nwfl_swallow');
    onTestFinished(() => made.close());
    const { lines, sink } = captureLogs();
    const step = (savepoint: boolean) =>
      inTransaction(made.pool, async (tx) => {
        await tx.query(`INSERT INTO office (slug, title, kind) VALUES ('kept', 'Kept', 'appointed')`);
        if (savepoint) await tx.query('SAVEPOINT refused');
        await tx.query(`INSERT INTO office (slug, title, kind) VALUES ('kept', 'Again', 'appointed')`).catch(() => undefined);
        if (savepoint) await tx.query('ROLLBACK TO SAVEPOINT refused');
        return 'done';
      });
    const offices = async () => (await made.pool.query<{ title: string }>(`SELECT title FROM office WHERE slug = 'kept'`)).rows;
    const request = { service: { typeName: 'S' }, method: { name: 'M' }, contextValues: createContextValues() } as unknown as UnaryRequest;
    const call = accessLogInterceptor(createStructuredLogger({ sink }))(() => step(false) as unknown as Promise<UnaryResponse>);
    await expect(call(request)).rejects.toMatchObject({ code: Code.Internal, rawMessage: 'internal error' });
    expect(lines).toEqual([expect.objectContaining({ level: 'error', code: 'internal', error: 'RolledBack' })]);
    expect(await offices()).toEqual([]);
    // The control: past a savepoint the rest stands, and COMMIT is a COMMIT.
    expect(await step(true)).toBe('done');
    expect(await offices()).toEqual([{ title: 'Kept' }]);
  });
});

describe('a connection ended in the instant it is handed over', () => {
  it('is heard: the checkout fails its first statement and the process stays up', async () => {
    // A made-up server: ready for queries and shutting down, in one packet, so that the end is read before the caller runs.
    const message = (type: string, body: Buffer): Buffer => {
      const length = Buffer.alloc(4);
      length.writeInt32BE(body.length + 4);
      return Buffer.concat([Buffer.from(type), length, body]);
    };
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () =>
        socket.end(Buffer.concat([message('R', Buffer.alloc(4)), message('Z', Buffer.from('I')), message('E', Buffer.from('SFATAL\0VFATAL\0C57P01\0Mshutting down\0\0'))])),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const warned: unknown[] = [];
    const pool = guardPool(new pg.Pool({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, user: 'x', database: 'x' }), (fields) => void warned.push(fields));
    const held = await checkout(pool);
    await expect(held.query('SELECT 1')).rejects.toMatchObject({ name: 'ConnectionLost' });
    held.release();
    expect(pool.totalCount).toBe(0);
    expect(warned).toEqual([{ error_code: 'CONNECTION_ENDED' }]);
    await pool.end();
    await new Promise((resolve) => server.close(resolve));
  });
});
