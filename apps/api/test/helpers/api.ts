// A real gRPC server over a migrated throwaway database, with the production
// routes and interceptors and a FAKE token verifier, so read RPCs are tested
// end to end the way the BFF will call them. Rows are written as the app role.
import { createClient, type Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { DescService } from '@bufbuild/protobuf';
import type http2 from 'node:http2';
import pg from 'pg';
import { registerDatabase } from './signoff-copies.js';
import type { TokenVerifier, VerifiedToken } from '../../src/auth/caller.js';
import type { OfficerVerify } from '../../src/auth/config.js';
import { dbStanding } from '../../src/auth/standing.js';
import { loginWalled } from '../../src/content/item-links.js';
import { MembershipService } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { MachineVerdict } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { LinkCheckService } from '../../src/gen/nwfl/mensa/v1/link_check_pb.js';
import { apiRoutes } from '../../src/grpc/routes.js';
import { apiInterceptors } from '../../src/grpc/interceptors.js';
import { createGrpcServer } from '../../src/grpc/server.js';
import type { PictureStore } from '../../src/pictures/store.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import type { SearchLimits } from '../../src/search/limits.js';
import { type Forwarder, by } from './forwarder.js';
import { APP, APP_PW, WORKER, WORKER_PW, dockerExec, dropDatabase, freshDatabase, migrate, treeBelow, urlFor, testPool } from './pg.js';
import { captureLogs, closeHard, listen } from './servers.js';
import { accountId } from './standing.js';

export const MEMBER = { headers: { authorization: 'Bearer member-token' } };
export const OFFICER = { headers: { authorization: 'Bearer officer-token' } };

/** Made-up people, by token. Groups as the nwfl-site provider would emit them. */
export const PEOPLE: Record<string, VerifiedToken> = {
  'member-token': { client: 'site', subject: 'sub-member', groups: ['nwfl-members'], scopes: [] },
  'officer-token': { client: 'site', subject: 'sub-officer', groups: ['nwfl-members', 'nwfl-officers'], scopes: [] },
  // Publications Officer.
  'pub-token': { client: 'site', subject: 'sub-pub', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-publications'], scopes: [] },
  // Treasurer.
  'treasurer-token': { client: 'site', subject: 'sub-treasurer', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-treasurer'], scopes: [] },
  // The Admin, who also holds two offices (the Admin-with-offices pattern, with a made-up subject).
  'admin-token': {
    client: 'site',
    subject: 'sub-admin',
    groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-publications', 'nwfl-office-editor', 'nwfl-admin'],
    scopes: [],
  },
  // People signing up: pending, with the name and email their token carries.
  // NEWS-RENDER R5b-2 (A26): the Member at Large, the President, and a Member at Large who also holds the Editor's seat.
  'mal-token': { client: 'site', subject: 'sub-mal', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-member-at-large'], scopes: [] },
  'president-token': { client: 'site', subject: 'sub-president', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-president'], scopes: [] },
  'mal-editor-token': { client: 'site', subject: 'sub-mal-editor', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-member-at-large', 'nwfl-office-editor'], scopes: [] },
  // The Member at Large's seat without the officers group, and the Admin who is also the Member at Large.
  'admin-mal-token': { client: 'site', subject: 'sub-admin-mal', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-admin', 'nwfl-office-member-at-large'], scopes: [] },
  // A member who is the Admin, or the Webmaster, without the officers group (requireReviewer admits both; A26 S3 does not).
  'member-admin-token': { client: 'site', subject: 'sub-member-admin', groups: ['nwfl-members', 'nwfl-admin'], scopes: [] },
  'member-webmaster-token': { client: 'site', subject: 'sub-member-webmaster', groups: ['nwfl-members', 'nwfl-webmaster'], scopes: [] },
  // R5b-2 fix 1 (B-1): a Member at Large who is a member (members audience), not in the officers group.
  'member-mal-token': { client: 'site', subject: 'sub-member-mal', groups: ['nwfl-members', 'nwfl-office-member-at-large'], scopes: [] },
  'lone-mal-token': { client: 'site', subject: 'sub-lone-mal', groups: ['nwfl-members', 'nwfl-office-member-at-large'], scopes: [] },
  // The Newsletter Editor alone (PR2a): the edition setup, the issue read and the freeze, without the Admin.
  'editor-token': { client: 'site', subject: 'sub-editor', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'], scopes: [] },
  'joiner-token': { client: 'site', subject: 'sub-joiner', groups: ['nwfl-pending'], scopes: [], name: 'Jamie Example', email: 'jamie@example.org' },
  'joiner2-token': { client: 'site', subject: 'sub-joiner2', groups: ['nwfl-pending'], scopes: [], name: 'Robin Sample', email: 'robin@example.org' },
  'joiner3-token': { client: 'site', subject: 'sub-joiner3', groups: ['nwfl-pending'], scopes: [], name: 'Morgan Fictional', email: 'morgan@example.org' },
  'affiliate-token': { client: 'site', subject: accountId('sub-affiliate'), groups: ['nwfl-affiliates', 'nwfl-role-rvc'], scopes: [], name: 'Avery Madeup', email: 'avery@example.org' },
  'noprofile-token': { client: 'site', subject: 'sub-noprofile', groups: ['nwfl-pending'], scopes: [] },
  'bademail-token': { client: 'site', subject: 'sub-bademail', groups: ['nwfl-pending'], scopes: [], name: 'Lee Example', email: 'not an address' },
  // W-SIGNUP D2: invited by an officer (fc INVITE1): the enrolee groups and <prefix>invited; still signs up.
  'invitee-token': { client: 'site', subject: 'sub-invitee', groups: ['nwfl-users', 'nwfl-members', 'nwfl-invited'], scopes: [], name: 'Taylor Example', email: 'taylor@example.org' },
  // W-SIGNUP fix 1 (SHOULD-1): a sign-up an approver rejects, whose account is then removed.
  'turned-down-token': { client: 'site', subject: 'sub-turned-down', groups: ['nwfl-users'], scopes: [], name: 'Morgan Example', email: 'morgan@example.org' },
  'racer-token': { client: 'site', subject: 'sub-racer', groups: ['nwfl-pending'], scopes: [], name: 'Quinn Example', email: 'quinn@example.org' },
  // VET fix 1: a sign-up whose number was typed with spaces and dashes.
  'spacer-token': { client: 'site', subject: 'sub-spacer', groups: ['nwfl-pending'], scopes: [], name: 'Sky Spacer', email: 'sky@example.org' },
  // PROFILE-ID: a person whose sign-up is refused for a mistyped number, so no error is seen to give it back.
  'typo-token': { client: 'site', subject: 'sub-typo', groups: ['nwfl-pending'], scopes: [], name: 'Lee Typo', email: 'lee@example.org' },
  // PROFILE-ERASE: a member an officer removes, and a person whose sign-up claims a number already claimed.
  'leaver-token': { client: 'site', subject: 'sub-leaver', groups: ['nwfl-pending'], scopes: [], name: 'Blake Leaver', email: 'blake@example.org' },
  'claimant-token': { client: 'site', subject: 'sub-claimant', groups: ['nwfl-pending'], scopes: [], name: 'Reese Claimant', email: 'reese@example.org' },
  // PROFILE-ERASE fix 1: a member once turned down and reopened, then removed; a person removed while still
  // waiting; a member and a person waiting whose numbers a correction may not take.
  'returner-token': { client: 'site', subject: 'sub-returner', groups: ['nwfl-pending'], scopes: [], name: 'Casey Returner', email: 'casey@example.org' },
  'waiter-token': { client: 'site', subject: 'sub-waiter', groups: ['nwfl-pending'], scopes: [], name: 'Drew Waiting', email: 'drew@example.org' },
  'holder-token': { client: 'site', subject: 'sub-holder', groups: ['nwfl-pending'], scopes: [], name: 'Jordan Holder', email: 'jordan@example.org' },
  'pender-token': { client: 'site', subject: 'sub-pender', groups: ['nwfl-pending'], scopes: [], name: 'Riley Pending', email: 'riley@example.org' },
  // The Membership Officer: approves sign-ups; also signs up once, to show no one decides their own.
  'approver-token': {
    client: 'site',
    subject: 'sub-approver',
    groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-membership', 'nwfl-membership-approvers'],
    scopes: [],
    name: 'Casey Placeholder',
    email: 'casey@example.org',
  },
  // The newsletter agent and the membership verifier (machine clients).
  'agent-token': { client: 'agent', subject: 'svc-nwfl-newsletter', groups: [], scopes: ['newsletter.read'] },
  'verifier-token': { client: 'verifier', subject: 'svc-nwfl-verifier', groups: [], scopes: ['membership.verify'] },
  // L-ITEM: the link checker (a machine client), a stand-in for its client-credentials token.
  'linkcheck-token': { client: 'linkcheck', subject: 'svc-nwfl-linkcheck', groups: [], scopes: ['links.check'] },
  // The Webmaster, who also holds the webmaster seat.
  'webmaster-token': { client: 'site', subject: 'sub-webmaster', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-webmaster', 'nwfl-webmaster'], scopes: [] },
  // SOLO-APPROVE: an officer whose token carries an admin group under another chapter's prefix, which the gate drops.
  'stray-admin-token': { client: 'site', subject: 'sub-stray', groups: ['nwfl-members', 'nwfl-officers', 'mensa-nwfl-admin', 'admin'], scopes: [] },
  // SOLO-APPROVE: the Admin's group alone, without the officers group.
  'lone-admin-token': { client: 'site', subject: 'sub-lone-admin', groups: ['nwfl-admin'], scopes: [] },
  // EDITOR E1: the Webmaster's group alone, without the officers group.
  'lone-webmaster-token': { client: 'site', subject: 'sub-lone-webmaster', groups: ['nwfl-webmaster'], scopes: [] },
  // EDITOR A3b: a seat holder without the officers group: writes as the Publications Officer, reviews nothing.
  'lone-holder-token': { client: 'site', subject: 'sub-lone-holder', groups: ['nwfl-members', 'nwfl-office-publications'], scopes: [] },
  // EDITOR A1: a site token naming the issue loader's subject (load.ts LOADER), with every role: refused at the gate.
  'system-token': { client: 'site', subject: 'system:issue-loader', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-publications', 'nwfl-admin', 'nwfl-webmaster'], scopes: [] },
};

export const fakeVerifier: TokenVerifier = {
  verify: (token) => {
    const person = PEOPLE[token];
    return person === undefined ? Promise.reject(new Error('unknown token')) : Promise.resolve(person);
  },
};

/** Call options carrying a made-up person's bearer token. */
export const as = (token: keyof typeof PEOPLE  ): { headers: Record<string, string> } => ({ headers: { authorization: `Bearer ${token}` } });

export interface Api {
  /** The database's name. */
  db: string;
  pool: pg.Pool;
  /** The PDF regeneration worker's connection (0017): only it may run the job. */
  worker: pg.Pool;
  baseUrl: string;
  logs: Record<string, unknown>[];
  client<T extends DescService>(service: T): Client<T>;
  close(): Promise<void>;
}

/** Thursday 2026-10-22, 10:00 Central. */
export const NOW = new Date('2026-10-22T15:00:00Z');

export async function startApi(prefix: string, options: {
    verifier?: TokenVerifier;
    now?: () => Date;
    groupPrefix?: string;
    /** OFFICER_VERIFY=on; default off. */
    officerVerify?: boolean;
    /** CHECK_ID_REQUIRED=on; default off. */
    checkIdRequired?: boolean;
    /** Another API over the database of this one, which stays its owner: for two releases of the API after one another. */
    beside?: Pick<Api, 'db'>;
    /** CHAPTER_GROUP_NAME; default the chapter's own. Read only when switched on, as the API reads it. */
    chapterGroup?: string | null;
    /** The search limits to run with, where a suite searches faster than production allows (ARCHIVE-SEARCH S3). */
    search?: Partial<SearchLimits>;
    /** COMPOSE C1-8: migrate only the files numbered below this one (the suite migrates the rest itself, by `api.db`). */
    below?: number;
    /** The picture store; none, as in the API, when absent. */
    pictures?: PictureStore;
    /** The API reaches the database by way of this, not directly. */
    through?: Forwarder;
  } = {},): Promise<Api> {
  const now = options.now ?? ((): Date => NOW);
  // As auth/config.ts: switched on, with the chapter's group (it refuses to start without one); off, none.
  const chapterGroup = options.chapterGroup === undefined ? 'Northwest Florida Mensa' : options.chapterGroup;
  if (options.officerVerify === true && chapterGroup === null) throw new Error('switched on needs a chapter group, as the API does');
  const mode: OfficerVerify | null = options.officerVerify === true ? { chapterGroup: chapterGroup as string } : null;
  const db = options.beside?.db ?? (await freshDatabase(prefix));
  if (options.beside === undefined) {
    registerDatabase(db);
    const run = await migrate(db, options.below === undefined ? undefined : await treeBelow(`${db}-tree`, options.below));
    if (run.code !== 0) throw new Error(`migrate failed: ${run.stderr}`);
  }
  const { lines, sink } = captureLogs();
  const logger = createStructuredLogger({ sink });
  const direct = urlFor(APP, APP_PW, db);
  const pool = testPool({ connectionString: options.through === undefined ? direct : by(options.through, direct), max: 4 }, (fields, message) => logger.warn(fields, message));
  const worker = testPool({ connectionString: urlFor(WORKER, WORKER_PW, db), max: 2 });
  // The member reads at member level because member_account says so (AC6 b), not because of its token groups.
  await pool.query(
    `INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on) VALUES ('sub-member', 'member', 'signup', 'sub-approver', now(), '2026-10-01') ON CONFLICT (sub) DO NOTHING`,
  );
  const server: http2.Http2Server = createGrpcServer({
    routes: apiRoutes({ db: pool, logger, now, officerVerify: mode, checkIdRequired: options.checkIdRequired === true, ...(options.search === undefined ? {} : { search: options.search }), ...(options.pictures === undefined ? {} : { pictures: options.pictures }), readiness: { draining: false, startDraining: () => {}, check: () => Promise.resolve({ ready: true, db: 'ok', draining: false }) } }),
    interceptors: apiInterceptors({ logger, verifier: options.verifier ?? fakeVerifier, standing: dbStanding(pool, now, mode?.chapterGroup ?? null), groupPrefix: options.groupPrefix, officerVerify: mode !== null }),
    // As in production: the gate's verifier also admits edge streams.
    verifier: options.verifier ?? fakeVerifier,
  });
  const baseUrl = await listen(server);
  const transport = createGrpcTransport({ baseUrl });
  return {
    db,
    pool,
    worker,
    baseUrl,
    logs: lines,
    client: (service) => createClient(service, transport),
    close: async () => {
      await closeHard(server);
      await pool.end();
      await worker.end();
      if (options.beside === undefined) await dropDatabase(db);
      if (options.below !== undefined) await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-tree`]);
    },
  };
}

/** One row back from an INSERT ... RETURNING id. */
export async function insertId(pool: pg.Pool, text: string, values: unknown[] = []): Promise<string> {
  const result = await pool.query<{ id: string }>(text, values);
  return (result.rows[0] as { id: string }).id;
}

/** Everything a response carries, as text, for "this string appears nowhere" checks. */
export function dump(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v,
  );
}

/** A UUID; hex of 16 digits or more (a hash, a trace or span id); an ISO time. */
const BY_CHANCE = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?<![0-9a-z])[0-9a-f]{16,}(?![0-9a-z])|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;

/**
 * dump() without random ids, hashes and times, for "this short number appears nowhere" checks: their digits
 * spell any four given ones now and then (a UUID, one time in about 2,200). All else stays, so a leak shows.
 */
export function dumpSteady(value: unknown): string {
  const timeless = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(timeless);
    if (typeof v !== 'object' || v === null || v instanceof Uint8Array || v instanceof Date) return v;
    if ((v as { $typeName?: unknown }).$typeName === 'google.protobuf.Timestamp') return '<time>';
    return Object.fromEntries(Object.entries(v).map(([key, inner]) => [key, timeless(inner)]));
  };
  return dump(timeless(value)).replace(BY_CHANCE, '<by chance>');
}

/**
 * L-ITEM: the link checker's OK on every address waiting that needs no sign-in, as its run would give
 * (a stand-in for the check): Approve then waits only for a yes on a link that needs a sign-in.
 */
export async function linksCheckedOk(api: Pick<Api, 'client'>): Promise<void> {
  const checker = api.client(LinkCheckService);
  const token = as('linkcheck-token');
  for (;;) {
    const { urls, more } = await checker.listLinksAwaitingVerdict({}, token);
    const ok = urls.filter((url) => !loginWalled(url));
    if (ok.length === 0) return;
    await checker.recordLinkVerdicts({ verdicts: ok.map((url) => ({ url, verdict: MachineVerdict.OK })) }, token);
    if (!more) return;
  }
}

/** SignupRequest `seen` of one open sign-up, as the approver `who` is shown it; empty when it is not on the queue. */
export async function seenOf(api: Pick<Api, 'client'>, requestId: string, who = as('approver-token')): Promise<string> {
  return (await api.client(MembershipService).listSignupRequests({}, who)).requests.find((r) => r.requestId === requestId)?.seen ?? '';
}

/**
 * The checker is given a sign-up whose fresh check was asked for, as ListPendingVerifications records it: an answer
 * belongs to a fresh check only after that. Nothing is written for any other sign-up.
 */
export async function givenToChecker(api: Pick<Api, 'pool'>, requestId: string): Promise<void> {
  await api.pool.query(
    `INSERT INTO audit_event (actor_kind, actor_sub, actor_groups, action, subject_kind, subject_id)
     SELECT 'verifier', 'svc-nwfl-verifier', '{}', 'verification_listed', 'signup_request', id::text FROM signup_request WHERE id = $1 AND recheck_requested_at IS NOT NULL`,
    [requestId],
  );
}
