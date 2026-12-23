// ============================================================================
// NEWS-RENDER R5b-2 (A26, THE SIGN-OFF RULE v2): the Member at Large's
// sign-off of an issue BEFORE it is frozen, and Publish.
//
// What is signed is the pair GetFreezeCheck gives (the members and public
// input sha256 of the issue as it would be frozen, A17). The Editor or the
// Admin, who reads the members copy, asks (OpenSignoff) for the pair they see;
// a newer request supersedes the open one; the sign-off proofs of exactly that
// input (both copies, no waiting piece) are queued with it, kind 'signoff',
// their input_sha256 the pair's. FreezeEdition (editions.ts) refuses unless the
// edition's NEWEST request is signed for exactly the pair it computes.
//
// Who signs (S3), in turns whose opening times are the database's
// (signoff_tiers, 0042; the 72 h live there only): T1 the holder of
// nwfl-office-member-at-large; T2 nwfl-office-president; T3 nwfl-officers.
// Only these group checks admit a signer: never requireOffice (the Admin may
// not act for the seat) and never requireReviewer (the Admin and the Webmaster
// are not signers as such). Every signer reads the members copy, and is not:
// (a) a holder of an excluded seat (EXCLUDED_SEATS, read from the groups in
// force and those withheld), (b) the one who asked or recorded "told". The
// earliest open turn the caller holds is recorded. A pair an earlier turn sent
// back is never signed by a later one (barred), unless that seat is vacant.
//
// SignOff and SendBack carry (request_id, both hashes) as shown, take
// publication_ledger_lock() then the edition row FOR UPDATE, and are refused
// ("The issue changed while you read it; open it again") unless the request is
// the newest, open, its pair the one shown and the issue's now. One decision
// per request (the table's key). The note lives only in its decision row: it
// is never in an audit row, a log line or an error message, and is read only by
// a caller who reads the members copy and is the Editor, the Admin or its
// signer (S-5). A refusal to a caller in a group that signs is audited as
// signoff_refused in a transaction of its own after it, up to a set number a
// person and hour (audit.ts recordRefusal; if that write fails, the refusal
// stands and a code-only warning is logged); a decision whose audit row cannot be written is refused.
// ============================================================================
import { randomUUID } from 'node:crypto';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { recordAudit, recordRefusal } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import { EDITOR_OFFICE, requireEditor, requireMembersReader, requirePublisher, requireUser, rolesOf } from '../auth/roles.js';
import { dbError } from '../db/errors.js';
import type { Db } from '../db/pool.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import { calendarSource } from '../events/service.js';
import { isoDate, todayIn } from '../events/zone.js';
import {
  type ContentService,
  type ProofJob,
  type Signoff,
  SignoffDecisionSchema,
  SignoffHow,
  SignoffPieceSchema,
  SignoffSchema,
  SignoffStatus,
  SignoffTurnSchema,
  SignoffWaitingSchema,
} from '../gen/nwfl/mensa/v1/content_pb.js';
import type { ExportAudience } from '../newsletter/content-json.js';
import { FrameError } from '../pdf/engine-protocol.js';
import type { StructuredLogger } from '../platform/logger.js';
import { type ImageReader, NO_PICTURE_STORE, inputSha256, issueInputFor, issueInputHashes, printPictures } from '../render/issue-input.js';
import { frozenFingerprint, isFrozen, proofOf } from '../render/proof.js';
import { type ProofRow, latestFinals, proofMessage } from '../render/proof-jobs.js';
import { encodeRenderRequest } from '../render/protocol.js';
import { EDITION_SELECT, type EditionRow, editionMessages } from './editions.js';
import { asLf, refuseHidden } from './save-text.js';

export const MAL_GROUP = 'nwfl-office-member-at-large';
export const PRESIDENT_GROUP = 'nwfl-office-president';
export const OFFICERS_GROUP = 'nwfl-officers';
/** N-1: the seats whose holders never sign an issue (the Editor's, and the Publications Officer's). */
export const EXCLUDED_SEATS = [EDITOR_OFFICE, 'publications'] as const;
/** S-1: what a signer is told when the issue or the request moved since they read it. */
export const CHANGED = 'The issue changed while you read it; open it again.';
export const NOT_SIGNED = 'The Member at Large has not signed off this issue as it is now. Ask for a sign-off, then freeze it once it is signed.';
export const MAX_NOTE = 2000;

const OPEN = new Set(['planning', 'collecting', 'drafting']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX = /^[0-9a-f]{64}$/;
const TIER_NAMES = ['', 'the Member at Large', 'the President', 'another officer'] as const;
const TIER_GROUPS = ['', MAL_GROUP, PRESIDENT_GROUP, OFFICERS_GROUP] as const;
const STATUS = { open: SignoffStatus.OPEN, signed: SignoffStatus.SIGNED, sent_back: SignoffStatus.SENT_BACK, superseded: SignoffStatus.SUPERSEDED } as const;
const HOW: Record<string, SignoffHow> = { phone: SignoffHow.PHONE, email: SignoffHow.EMAIL, mail: SignoffHow.MAIL, in_person: SignoffHow.IN_PERSON };
const HOW_NAMES = new Map<SignoffHow, string>(Object.entries(HOW).map(([name, value]) => [value, name]));
const SEATS = [
  ['member-at-large', 'the Member at Large'],
  ['president', 'the President'],
] as const;

const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);
/** A refusal with its audit code. */
class Refused extends ConnectError {
  constructor(
    message: string,
    code: Code,
    readonly why: string,
  ) {
    super(message, code);
  }
}
const refused = (why: string, message: string, code: Code = Code.FailedPrecondition): Refused => new Refused(message, code, why);
/**
 * Whether an error is a Refused. Not `instanceof`: ConnectError's Symbol.hasInstance answers true for every ConnectError,
 * subclasses included (fix round 1, found by N-9's test).
 */
const whyOf = (error: unknown): string | undefined => (error instanceof ConnectError && typeof (error as Partial<Refused>).why === 'string' ? (error as Refused).why : undefined);
/** The first 12 hex characters: what an audit row and a person read. */
export const short = (hex: string): string => hex.slice(0, 12);
/** RS-1 (fix round 2): a decision needs both sign-off copies of the pair, made and kept. */
export const COPIES_MAKING = 'The sign-off copies are still being made. Check again in a minute.';
export const COPIES_MISSING = 'The sign-off copies of the issue as it is now are not kept. Build the sign-off copies again: the Editor asks for the sign-off again.';

/** Whether both sign-off copies of `pair` are made and kept: the newest job of each copy with that input. */
async function copiesOf(db: Pick<Db, 'query'>, editionId: string, pair: { members: string; public: string }): Promise<'kept' | 'making' | 'missing'> {
  const { rows } = await db.query<{ audience: string; status: string; kept: boolean }>(
    `SELECT DISTINCT ON (j.audience) j.audience, j.status, p.pdf IS NOT NULL AS kept FROM render_job j JOIN render_payload p ON p.job_id = j.id
      WHERE j.edition_id = $1 AND j.kind = 'signoff'
        AND ((j.audience = 'members' AND j.input_sha256 = $2) OR (j.audience = 'public' AND j.input_sha256 = $3))
      ORDER BY j.audience, j.created_at DESC, j.id DESC`,
    [editionId, Buffer.from(pair.members, 'hex'), Buffer.from(pair.public, 'hex')],
  );
  if (rows.length === 2 && rows.every((row) => row.status === 'done' && row.kept)) return 'kept';
  return rows.length === 2 && rows.every((row) => row.status === 'queued' || (row.status === 'done' && row.kept)) ? 'making' : 'missing';
}

/** The audit subject of a refusal whose request id was not an id (N-9): a fixed word, never the caller's text. */
export const BAD_ID = 'not-an-id';

type Queryable = Pick<Db, 'query'>;

export interface RequestRow {
  id: string;
  seq: string;
  edition_id: string;
  members_input_sha256: Buffer;
  public_input_sha256: Buffer;
  status: keyof typeof STATUS;
  requested_by_sub: string;
  requested_at: Date;
  notified_at: Date | null;
  notified_by_sub: string | null;
  notified_how: string | null;
}
interface DecisionRow {
  request_id: string;
  decision: 'signed' | 'sent_back';
  note: string | null;
  signer_sub: string;
  tier: number;
  reason: string;
  decided_at: Date;
}
export interface TurnRow {
  tier: number;
  opens_at: Date | null;
  reason: string | null;
  barred: boolean;
  open: boolean;
  after_told: number;
  wait_hours: number;
}

const REQUEST = `SELECT id, seq, edition_id, members_input_sha256, public_input_sha256, status, requested_by_sub, requested_at, notified_at, notified_by_sub, notified_how FROM signoff_request`;

/** The edition's requests, newest first. */
async function requestsOf(db: Queryable, editionId: string): Promise<RequestRow[]> {
  return (await db.query<RequestRow>(`${REQUEST} WHERE edition_id = $1 ORDER BY seq DESC`, [editionId])).rows;
}

export const turnsOf = async (db: Queryable, requestId: string): Promise<TurnRow[]> =>
  (await db.query<TurnRow>(`SELECT tier, opens_at, reason, barred, open, after_told, wait_hours FROM signoff_tiers($1) ORDER BY tier`, [requestId])).rows;

/** The pair the issue has now, as GetFreezeCheck gives it (A17); undefined while it cannot be built. */
async function pairNow(db: Queryable, logger: StructuredLogger, edition: EditionRow): Promise<{ members: string; public: string } | undefined> {
  const hashes = await issueInputHashes(db, calendarSource(db, logger), edition, 'frozen');
  return hashes === undefined ? undefined : { members: hashes.members.toString('hex'), public: hashes.public.toString('hex') };
}

const isEditorOrAdmin = (caller: Caller): boolean => {
  const roles = rolesOf(caller);
  return roles.admin || roles.offices.includes(EDITOR_OFFICE);
};
/** Whether a group the caller holds now admits a signer. */
const inSigningGroup = (caller: Caller): boolean => TIER_GROUPS.slice(1).some((group) => caller.groups.includes(group));
/** Whether the caller may sit at the sign page at all: the Editor, the Admin, or any group that admits a signer. */
const maySee = (caller: Caller): boolean => isEditorOrAdmin(caller) || inSigningGroup(caller);

/** Exclusions (a) and (b), and the group checks: the turns the caller holds, or why none. */
export function heldTurns(caller: Caller, request: Pick<RequestRow, 'requested_by_sub' | 'notified_by_sub'>): { turns: number[] } | { why: string; message: string } {
  const all = [...caller.groups, ...(caller.withheld ?? [])];
  if (EXCLUDED_SEATS.some((seat) => all.includes(`nwfl-office-${seat}`))) {
    return { why: 'excluded_seat', message: "You hold the Editor's or the Publications Officer's seat, so someone else signs off this issue." };
  }
  if (caller.subject !== null && (caller.subject === request.requested_by_sub || caller.subject === request.notified_by_sub)) {
    return { why: 'asked_or_told', message: 'You asked for this sign-off or recorded that the Member at Large was told, so someone else signs it.' };
  }
  const turns = [1, 2, 3].filter((tier) => caller.groups.includes(TIER_GROUPS[tier] as string));
  if (turns.length === 0) return { why: 'no_group', message: 'Only the Member at Large, the President or another officer signs off an issue.' };
  return { turns };
}

const central = (at: Date): string =>
  `${at.toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} Central`;

/** The earliest open, unbarred turn the caller holds (N-5), or why they cannot sign now. */
export function myTurn(held: number[], turns: readonly TurnRow[]): { tier: number; reason: string } | { why: string; message: string } {
  const mine = turns.filter((turn) => held.includes(turn.tier));
  const ok = mine.find((turn) => turn.open && !turn.barred);
  if (ok !== undefined) return { tier: ok.tier, reason: ok.reason as string };
  const waiting = mine.filter((turn) => !turn.barred);
  if (waiting.length === 0) {
    return { why: 'barred', message: 'An earlier signer sent this issue back as it is, so your turn cannot sign it. The Editor changes the issue and asks again.' };
  }
  const first = waiting[0] as TurnRow;
  return first.opens_at === null
    ? { why: 'not_open', message: `Your turn as ${TIER_NAMES[first.tier]} opens ${first.after_told} hours after the Member at Large is told; the Editor has not recorded that yet.` }
    : { why: 'not_open', message: `Your turn as ${TIER_NAMES[first.tier]} opens ${central(first.opens_at)}.` };
}

function signoffMessage(row: RequestRow, turns: readonly TurnRow[], decision: DecisionRow | undefined, note: boolean): Signoff {
  return create(SignoffSchema, {
    id: row.id,
    editionId: row.edition_id,
    membersInputSha256: row.members_input_sha256.toString('hex'),
    publicInputSha256: row.public_input_sha256.toString('hex'),
    status: STATUS[row.status],
    requestedAt: timestampFromDate(row.requested_at),
    ...(row.notified_at === null ? {} : { toldAt: timestampFromDate(row.notified_at), toldHow: HOW[row.notified_how as string] ?? SignoffHow.UNSPECIFIED }),
    turns: turns.map((turn) =>
      create(SignoffTurnSchema, { tier: turn.tier, open: turn.open, barred: turn.barred, reason: turn.reason ?? '', hoursAfterTold: turn.after_told, waitHours: turn.wait_hours, ...(turn.opens_at === null ? {} : { opensAt: timestampFromDate(turn.opens_at) }) }),
    ),
    ...(decision === undefined
      ? {}
      : {
          decision: create(SignoffDecisionSchema, {
            decision: decision.decision,
            tier: decision.tier,
            reason: decision.reason,
            decidedAt: timestampFromDate(decision.decided_at),
            note: note ? (decision.note ?? '') : '',
          }),
        }),
  });
}

/** S-5: who reads a decision's note: a reader of the members copy who is the Editor, the Admin or its signer. */
export const readsNote = (caller: Caller, decision: Pick<DecisionRow, 'signer_sub'>): boolean =>
  caller.kind === 'user' && caller.audience !== 'public' && (isEditorOrAdmin(caller) || (caller.subject !== null && caller.subject === decision.signer_sub));

const hexOf = (value: string, field: string): string => {
  if (!HEX.test(value)) throw invalid(`${field} is 64 lowercase hex characters`);
  return value;
};

/** The send-back note as saved: LF line breaks, no hidden character (item 26), 1 to 2000 characters once trimmed. */
export function noteOf(value: string): string {
  const lf = asLf(value);
  refuseHidden([['signoffNote', lf]]);
  const note = lf.trim();
  if (note === '') throw invalid('Write what should change: the note is required to send the issue back.');
  if ([...note].length > MAX_NOTE) throw invalid(`The note is at most ${MAX_NOTE} characters.`);
  return note;
}

export interface SignoffDeps {
  db: Db;
  logger: StructuredLogger;
  readImage?: ImageReader;
}

export function signoffHandlers(deps: SignoffDeps): Partial<ServiceImpl<typeof ContentService>> {
  const { db, logger } = deps;
  const calendar = calendarSource(db, logger);
  const callerIn = (ctx: HandlerContext): Caller => callerOf(ctx.values);
  const tx = async <T>(fn: (client: TxClient) => Promise<T>): Promise<T> => {
    try {
      return await inTransaction(db, fn);
    } catch (error) {
      throw dbError(error);
    }
  };
  const edition = async (client: Queryable, id: string, lock: boolean): Promise<EditionRow> => {
    if (!UUID.test(id)) throw invalid('edition_id is not an id');
    const row = (await client.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1${lock ? ' FOR UPDATE OF e' : ''}`, [id])).rows[0];
    if (row === undefined) throw new ConnectError('edition not found', Code.NotFound);
    return row;
  };
  const decisionOf = async (client: Queryable, requestId: string): Promise<DecisionRow | undefined> =>
    (await client.query<DecisionRow>(`SELECT request_id, decision, note, signer_sub, tier, reason, decided_at FROM signoff_decision WHERE request_id = $1`, [requestId])).rows[0];
  const message = async (client: Queryable, caller: Caller, row: RequestRow): Promise<Signoff> => {
    const decision = await decisionOf(client, row.id);
    return signoffMessage(row, await turnsOf(client, row.id), decision, decision !== undefined && readsNote(caller, decision));
  };

  /** The sign-off proof of each copy: the check's input (no waiting piece), its input_sha256 the pair's (S1). */
  const queueProofs = async (client: TxClient, row: EditionRow, pair: { members: string; public: string }): Promise<void> => {
    for (const audience of ['members', 'public'] as const) {
      const { input, files, imageAction } = await issueInputFor(client, calendarSource(client, logger), row, audience, 'frozen');
      const sha = inputSha256(input);
      if (sha.toString('hex') !== pair[audience]) throw refused('changed', CHANGED, Code.Aborted);
      const images = await printPictures(files, imageAction, deps.readImage ?? NO_PICTURE_STORE);
      const creationSeconds = Math.floor(Date.now() / 1000);
      try {
        encodeRenderRequest({ issue: input, creationSeconds, images });
      } catch (error) {
        if (error instanceof FrameError) throw new ConnectError('the issue is too large to build a sign-off proof of', Code.FailedPrecondition);
        throw error;
      }
      const id = randomUUID();
      await client.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'signoff', $3, $4)`, [id, row.id, audience, sha]);
      await client.query(`INSERT INTO render_payload (job_id, input, creation_seconds, image_ids, images, warnings) VALUES ($1, $2, $3, $4, $5, '[]')`, [
        id,
        JSON.stringify(input),
        creationSeconds,
        images.map((image) => image.id),
        images.map((image) => Buffer.from(image.bytes)),
      ]);
    }
  };

  /** S5 (S-10): a refused attempt by someone who could sign, audited after the refusal in its own transaction; a failed write is a code-only warning. */
  const auditRefusal = async (caller: Caller, subject: string, payload: Record<string, unknown>): Promise<void> => {
    if (!inSigningGroup(caller)) return;
    try {
      await inTransaction(db, (client) => recordRefusal(client, caller, { subjectKind: 'edition', subjectId: subject, payload }));
    } catch (error) {
      logger.warn({ event: 'signoff_refused_audit_failed', code: (error as { code?: unknown }).code ?? 'unknown' }, 'a refused sign-off could not be audited');
    }
  };

  /** SignOff or SendBack (S4). */
  const decide = async (
    caller: Caller,
    request: { requestId: string; membersInputSha256: string; publicInputSha256: string },
    decision: 'signed' | 'sent_back',
    readNote: () => string | null,
  ) => {
    requireUser(caller);
    // Every refusal from here on is audited, for a caller who could sign (auditRefusal). A bad id is recorded as a fixed word, a bad hash as
    // nothing, and the note never.
    const idOk = UUID.test(request.requestId);
    const hexOr = (value: string): string => (HEX.test(value) ? value : '');
    const shown = { members: hexOr(request.membersInputSha256), public: hexOr(request.publicInputSha256) };
    const audit: { subject: string; tier?: number; reason?: string } = { subject: idOk ? request.requestId : BAD_ID };
    try {
      if (!idOk) throw invalid('request_id is not an id');
      hexOf(request.membersInputSha256, 'members_input_sha256');
      hexOf(request.publicInputSha256, 'public_input_sha256');
      const note = readNote();
      return await tx(async (client) => {
        requireMembersReader(caller);
        await client.query(`SELECT publication_ledger_lock()`);
        const row = (await client.query<RequestRow>(`${REQUEST} WHERE id = $1`, [request.requestId])).rows[0];
        if (row === undefined) throw refused('not_found', 'sign-off request not found', Code.NotFound);
        audit.subject = row.edition_id;
        const ed = await edition(client, row.edition_id, true);
        const newest = (await requestsOf(client, ed.id))[0] as RequestRow;
        const now = OPEN.has(ed.status) ? await pairNow(client, logger, ed) : undefined;
        const same = row.members_input_sha256.toString('hex') === shown.members && row.public_input_sha256.toString('hex') === shown.public;
        if (newest.id !== row.id || row.status !== 'open' || !same || now?.members !== shown.members || now?.public !== shown.public) throw refused('changed', CHANGED, Code.Aborted);
        const copies = await copiesOf(client, row.edition_id, shown);
        if (copies !== 'kept') throw refused('copies', copies === 'making' ? COPIES_MAKING : COPIES_MISSING);
        const held = heldTurns(caller, row);
        if ('why' in held) throw refused(held.why, held.message, Code.PermissionDenied);
        const turn = myTurn(held.turns, await turnsOf(client, row.id));
        if ('why' in turn) throw refused(turn.why, turn.message);
        audit.tier = turn.tier;
        audit.reason = turn.reason;
        await client.query(
          `INSERT INTO signoff_decision (request_id, edition_id, members_input_sha256, public_input_sha256, decision, note, signer_sub, tier, reason) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [row.id, row.edition_id, row.members_input_sha256, row.public_input_sha256, decision, note, caller.subject, turn.tier, turn.reason],
        );
        await client.query(`UPDATE signoff_request SET status = $2, closed_at = now() WHERE id = $1`, [row.id, decision]);
        // S5: the request, both short hashes, the tier and its reason; never the note.
        await recordAudit(client, caller, {
          action: decision === 'signed' ? 'signoff_signed' : 'signoff_sent_back',
          subjectKind: 'edition',
          subjectId: row.edition_id,
          payload: { request: row.id, members: short(shown.members), public: short(shown.public), tier: turn.tier, reason: turn.reason },
        });
        const after = (await client.query<RequestRow>(`${REQUEST} WHERE id = $1`, [row.id])).rows[0] as RequestRow;
        return { signoff: await message(client, caller, after) };
      });
    } catch (error) {
      const code = error instanceof ConnectError ? error.code : undefined;
      const why = whyOf(error) ?? (code === Code.PermissionDenied ? 'members_copy' : code === Code.InvalidArgument ? 'invalid' : 'error');
      await auditRefusal(caller, audit.subject, {
        request: idOk ? request.requestId : BAD_ID,
        members: short(shown.members),
        public: short(shown.public),
        ...(audit.tier === undefined ? {} : { tier: audit.tier, reason: audit.reason }),
        refusal: why,
      });
      throw error;
    }
  };

  /** The open edition's newest request, open, for a write by the Editor or the Admin. */
  const openRequest = async (client: TxClient, requestId: string): Promise<RequestRow> => {
    if (!UUID.test(requestId)) throw invalid('request_id is not an id');
    const row = (await client.query<RequestRow>(`${REQUEST} WHERE id = $1`, [requestId])).rows[0];
    if (row === undefined) throw new ConnectError('sign-off request not found', Code.NotFound);
    const ed = await edition(client, row.edition_id, true);
    const newest = (await requestsOf(client, ed.id))[0] as RequestRow;
    if (!OPEN.has(ed.status) || newest.id !== row.id || row.status !== 'open') throw new ConnectError('this sign-off request is closed', Code.FailedPrecondition);
    return row;
  };

  /** Roster notes for the Editor and the Admin: a seat the roster has no current term for (S3, VACANT). */
  const rosterNotes = async (client: Queryable, caller: Caller): Promise<string[]> => {
    if (!isEditorOrAdmin(caller)) return [];
    const notes: string[] = [];
    for (const [slug, name] of SEATS) {
      const { seat } = (await client.query<{ seat: string }>(`SELECT signoff_seat($1) AS seat`, [slug])).rows[0] as { seat: string };
      if (seat === 'none') notes.push(`The roster has no current term for ${name}: ask the Admin to update it. Until then that seat's turn waits for its clock.`);
    }
    return notes;
  };

  return {
    openSignoff: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      requireMembersReader(caller);
      const shown = { members: hexOf(request.membersInputSha256, 'members_input_sha256'), public: hexOf(request.publicInputSha256, 'public_input_sha256') };
      return tx(async (client) => {
        await client.query(`SELECT publication_ledger_lock()`);
        const ed = await edition(client, request.editionId, true);
        if (!OPEN.has(ed.status)) throw new ConnectError('a frozen issue is not signed off again', Code.FailedPrecondition);
        const now = await pairNow(client, logger, ed);
        if (now === undefined) throw new ConnectError('set the volume and issue number before asking for a sign-off', Code.FailedPrecondition);
        if (now.members !== shown.members || now.public !== shown.public) throw new ConnectError(CHANGED, Code.Aborted);
        await client.query(`UPDATE signoff_request SET status = 'superseded', closed_at = now() WHERE edition_id = $1 AND status = 'open'`, [ed.id]);
        const id = randomUUID();
        await client.query(`INSERT INTO signoff_request (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub) VALUES ($1, $2, $3, $4, $5)`, [
          id,
          ed.id,
          Buffer.from(shown.members, 'hex'),
          Buffer.from(shown.public, 'hex'),
          caller.subject,
        ]);
        await queueProofs(client, ed, shown);
        await recordAudit(client, caller, { action: 'signoff_request', subjectKind: 'edition', subjectId: ed.id, payload: { request: id, members: short(shown.members), public: short(shown.public) } });
        const row = (await client.query<RequestRow>(`${REQUEST} WHERE id = $1`, [id])).rows[0] as RequestRow;
        return { signoff: await message(client, caller, row) };
      });
    },

    recordSignoffTold: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      const how = HOW_NAMES.get(request.how);
      if (how === undefined) throw invalid('how is required: phone, email, mail or in person');
      return tx(async (client) => {
        const row = await openRequest(client, request.requestId);
        if (row.notified_at !== null) throw new ConnectError('that the Member at Large was told is already recorded', Code.FailedPrecondition);
        // The time is the database's (N-7): a "told" tick can never be dated earlier.
        await client.query(`UPDATE signoff_request SET notified_at = now(), notified_by_sub = $2, notified_how = $3 WHERE id = $1`, [row.id, caller.subject, how]);
        await recordAudit(client, caller, { action: 'signoff_notified', subjectKind: 'edition', subjectId: row.edition_id, payload: { request: row.id, how } });
        const after = (await client.query<RequestRow>(`${REQUEST} WHERE id = $1`, [row.id])).rows[0] as RequestRow;
        return { signoff: await message(client, caller, after) };
      });
    },

    declareSignoffAway: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireUser(caller);
      // The Member at Large alone (S-4): not the Admin, not the Editor.
      if (!caller.groups.includes(MAL_GROUP)) throw new ConnectError('only the Member at Large records that', Code.PermissionDenied);
      let until: string | null = null;
      if (!request.standAside) {
        if (request.awayUntil === undefined) throw invalid('away_until is required unless you stand aside');
        try {
          until = isoDate(request.awayUntil);
        } catch {
          throw invalid('away_until is not a calendar date');
        }
        if (until < todayIn(new Date())) throw invalid('away_until is a day in the past');
      }
      return tx(async (client) => {
        const ed = await edition(client, request.editionId, true);
        if (!OPEN.has(ed.status)) throw new ConnectError('the issue is already frozen', Code.FailedPrecondition);
        const kind = request.standAside ? 'stood_aside' : 'declared_away';
        await client.query(`INSERT INTO signoff_away (id, edition_id, kind, away_until, declared_by_sub) VALUES ($1, $2, $3, $4, $5)`, [randomUUID(), ed.id, kind, until, caller.subject]);
        await recordAudit(client, caller, { action: 'signoff_away', subjectKind: 'edition', subjectId: ed.id, payload: { kind, ...(until === null ? {} : { until }) } });
        return {};
      });
    },

    signOffEdition: async (request, ctx) => decide(callerIn(ctx), request, 'signed', () => null),

    sendBackEdition: async (request, ctx) => {
      const caller = callerIn(ctx);
      return decide(caller, request, 'sent_back', () => noteOf(request.note));
    },

    getSignoff: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireUser(caller);
      if (!maySee(caller)) throw new ConnectError('not permitted', Code.PermissionDenied);
      requireMembersReader(caller);
      const ed = await edition(db, request.editionId, false);
      const rows = await requestsOf(db, ed.id);
      const newest = rows[0];
      const now = OPEN.has(ed.status) ? await pairNow(db, logger, ed) : undefined;
      let canDecide = false;
      let myTier = 0;
      let whyNot = '';
      if (newest === undefined) whyNot = 'No sign-off has been asked for yet.';
      else if (newest.status !== 'open') whyNot = 'This sign-off request is closed.';
      else if (now?.members !== newest.members_input_sha256.toString('hex') || now?.public !== newest.public_input_sha256.toString('hex')) {
        whyNot = 'The issue changed after this sign-off was asked for. The Editor asks again for the issue as it is now.';
      } else {
        // RS-1 (fix round 2): both sign-off copies of the pair, made and kept, before any turn is read.
        const copies = await copiesOf(db, ed.id, now);
        const held = heldTurns(caller, newest);
        const turn = copies !== 'kept' ? undefined : 'why' in held ? held : myTurn(held.turns, await turnsOf(db, newest.id));
        if (turn === undefined) whyNot = copies === 'making' ? COPIES_MAKING : COPIES_MISSING;
        else if ('why' in turn) whyNot = turn.message;
        else {
          canDecide = true;
          myTier = turn.tier;
        }
      }
      const proofs: ProofJob[] = [];
      // Fix round 1 (B-1): only the copies of the issue as it is now, while it is open.
      if (newest !== undefined && now !== undefined) {
        for (const audience of ['members', 'public'] as const) {
          const sha = Buffer.from(now[audience], 'hex');
          const job = (
            await db.query<ProofRow>(
              `SELECT j.id, j.kind, j.edition_id, j.audience, j.status, j.pages, j.size_bytes, j.refusal, j.input_sha256, j.created_at, j.finished_at, p.warnings, p.pdf IS NOT NULL AS kept
                 FROM render_job j JOIN render_payload p ON p.job_id = j.id
                WHERE j.edition_id = $1 AND j.kind = 'signoff' AND j.audience = $2 AND j.input_sha256 = $3 ORDER BY j.created_at DESC, j.id DESC LIMIT 1`,
              [ed.id, audience, sha],
            )
          ).rows[0];
          if (job !== undefined) proofs.push(proofMessage(job));
        }
      }
      return {
        edition: (await editionMessages(db, [ed]))[0],
        ...(newest === undefined ? {} : { signoff: await message(db, caller, newest) }),
        earlier: await Promise.all(rows.slice(1).map((row) => message(db, caller, row))),
        proofs,
        pieces: await piecesOf(ed),
        membersInputSha256: now?.members ?? '',
        publicInputSha256: now?.public ?? '',
        canAsk: isEditorOrAdmin(caller) && OPEN.has(ed.status),
        canDecide,
        myTier,
        whyNot,
        canDeclare: caller.groups.includes(MAL_GROUP) && OPEN.has(ed.status),
        rosterNotes: await rosterNotes(db, caller),
      };
    },

    listSignoffWaiting: async (_request, ctx) => {
      const caller = callerIn(ctx);
      requireUser(caller);
      if (caller.audience === 'public') return { waiting: [], rosterNotes: [] };
      const { rows } = await db.query<RequestRow & { status_e: string }>(
        `SELECT r.id, r.seq, r.edition_id, r.members_input_sha256, r.public_input_sha256, r.status, r.requested_by_sub, r.requested_at, r.notified_at, r.notified_by_sub, r.notified_how
           FROM signoff_request r JOIN edition e ON e.id = r.edition_id
          WHERE r.status = 'open' AND e.status IN ('planning', 'collecting', 'drafting')
            AND r.seq = (SELECT max(n.seq) FROM signoff_request n WHERE n.edition_id = r.edition_id)
          ORDER BY e.period_start, e.id`,
      );
      const waiting = [];
      for (const row of rows) {
        const held = heldTurns(caller, row);
        if ('why' in held) continue;
        const turn = myTurn(held.turns, await turnsOf(db, row.id));
        if ('why' in turn) continue;
        const ed = await edition(db, row.edition_id, false);
        const now = await pairNow(db, logger, ed);
        // N-6: a request the issue has moved past is not shown as waiting.
        if (now?.members !== row.members_input_sha256.toString('hex') || now?.public !== row.public_input_sha256.toString('hex')) continue;
        waiting.push(create(SignoffWaitingSchema, { edition: (await editionMessages(db, [ed]))[0], requestId: row.id, tier: turn.tier }));
      }
      return { waiting, rosterNotes: await rosterNotes(db, caller) };
    },

    getPublishCheck: async (request, ctx) => {
      const caller = callerIn(ctx);
      requirePublisher(caller);
      const ed = await edition(db, request.editionId, false);
      const check = await publishCheck(db, ed);
      const signed = (await requestsOf(db, ed.id))[0];
      const audiences: ExportAudience[] = ['members', 'public'];
      return {
        edition: (await editionMessages(db, [ed]))[0],
        finals: await latestFinals(db, calendar, ed, audiences),
        ...(signed === undefined ? {} : { signoff: signoffMessage(signed, [], await decisionOf(db, signed.id), false) }),
        ready: check.ready,
        whyNot: check.ready ? '' : check.why,
      };
    },

    publishEdition: async (request, ctx) => {
      const caller = callerIn(ctx);
      requirePublisher(caller);
      return tx(async (client) => {
        await client.query(`SELECT publication_ledger_lock()`);
        const ed = await edition(client, request.editionId, true);
        const check = await publishCheck(client, ed);
        if (!check.ready) throw new ConnectError(check.why, Code.FailedPrecondition);
        let requestId: string;
        try {
          await client.query('SAVEPOINT publish');
          requestId = (await client.query<{ id: string }>(`SELECT edition_publish($1, $2, $3, $4) AS id`, [ed.id, check.members, check.public, [...caller.groups]])).rows[0]?.id as string;
        } catch (error) {
          if ((error as { code?: string }).code !== '55000') throw error;
          await client.query('ROLLBACK TO SAVEPOINT publish');
          throw new ConnectError('The issue cannot be published as it stands: open the publish page again.', Code.FailedPrecondition);
        }
        await recordAudit(client, caller, {
          action: 'publish',
          subjectKind: 'edition',
          subjectId: ed.id,
          fromState: 'proof',
          toState: 'published',
          payload: { request: requestId, members_file: check.members, public_file: check.public },
        });
        return { edition: (await editionMessages(client, [await edition(client, ed.id, false)]))[0] };
      });
    },
  };

  /** S6 (S-8): the piece list, from the same read as the proof (never the raw snapshot): office and title, members copy. */
  async function piecesOf(ed: EditionRow) {
    if (isFrozen(ed)) {
      const made = await proofOf({ db, calendar, readImage: NO_PICTURE_STORE }, ed, 'members');
      return made.input.pieces.map((piece, i) => create(SignoffPieceSchema, { office: made.pieceOffices[i] ?? '', title: piece.title }));
    }
    // No volume or issue number yet: nothing can be built, so nothing is listed (the page says to set them).
    if (ed.volume === null || ed.issue_number === null) return [];
    const { view, input, pins } = await issueInputFor(db, calendar, ed, 'members', 'frozen');
    const officeOf = new Map(view.rows.map((row) => [row.item_id, view.offices.find((office) => office.id === row.office_id)?.title ?? '']));
    return input.pieces.map((piece, i) => create(SignoffPieceSchema, { office: officeOf.get(pins.pieces[i]?.item ?? '') ?? '', title: piece.title }));
  }

  /** What Publish needs that the database cannot see (S7): each copy's newest final done, kept and current (A21.5). */
  async function publishCheck(client: Queryable, ed: EditionRow): Promise<{ ready: true; members: string; public: string } | { ready: false; why: string }> {
    if (ed.status === 'published') return { ready: false, why: 'This issue is already published.' };
    if (ed.status !== 'proof') return { ready: false, why: 'Only a frozen issue is published.' };
    const newest = (await requestsOf(client, ed.id))[0];
    if (newest?.status !== 'signed') return { ready: false, why: 'This issue was not frozen under a sign-off.' };
    const files: Record<string, string> = {};
    for (const audience of ['members', 'public'] as const) {
      const job = (
        await client.query<{ id: string; status: string; file_id: string | null; input_sha256: Buffer; kept: boolean }>(
          `SELECT j.id, j.status, j.file_id, j.input_sha256, p.pdf IS NOT NULL AS kept FROM render_job j JOIN render_payload p ON p.job_id = j.id
            WHERE j.edition_id = $1 AND j.kind = 'final' AND j.audience = $2 ORDER BY j.created_at DESC, j.id DESC LIMIT 1`,
          [ed.id, audience],
        )
      ).rows[0];
      if (job?.status === 'queued') return { ready: false, why: `The ${audience} final PDF is still being made.` };
      if (job === undefined || job.status !== 'done' || job.file_id === null || !job.kept) return { ready: false, why: `The ${audience} final PDF is not ready.` };
      if (!job.input_sha256.equals(await frozenFingerprint(client, calendarSource(client, logger), ed, audience))) {
        return { ready: false, why: `The ${audience} final PDF is out of date: it is being made again.` };
      }
      files[audience] = job.file_id;
    }
    return { ready: true, members: files['members'] as string, public: files['public'] as string };
  }

}

/**
 * S1 (fix round 1, S-1): FreezeEdition's gate and pin, in its transaction: edition_freeze_signoff (0042) refuses unless the
 * edition's NEWEST request is signed for exactly this pair, then sets the frozen pair and pins that request. A refusal is
 * NOT_SIGNED; the freeze rolls back.
 */
export async function pinSignoff(client: Queryable, editionId: string, members: Buffer, pub: Buffer): Promise<void> {
  try {
    await client.query(`SELECT edition_freeze_signoff($1, $2, $3)`, [editionId, members, pub]);
  } catch (error) {
    if ((error as { code?: string }).code === '55000') throw new ConnectError(NOT_SIGNED, Code.FailedPrecondition);
    throw error;
  }
}
