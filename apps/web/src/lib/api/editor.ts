// EDITOR E2: the officer editor's client for nwfl-mensa-api: the ContentService workflow (create, save
// a draft, mark ready, send back, approve, take down; the working items, one item, its history and the
// preview as the public and members will see it) and the EventService writes (a date, a series, a
// venue; live on save). The same wire as officer.ts: gRPC over HTTP/2 only, the API's address and
// timeout from API_URL and API_TIMEOUT_MS, and every call carries the signed-in officer's access token
// as "Authorization: Bearer", never a cookie. The API decides who may do what; the site only hides
// what the officer cannot use.
//
// A refusal becomes the one thing a page can act on:
//   UNAUTHENTICATED (or a bearer that is not one b64token)  SignInAgain: the page keeps the typed text
//                                                           and asks the officer to sign in again
//   ABORTED              VersionChanged: the version changed since it was opened (the approve hash)
//   FAILED_PRECONDITION  EditorRefused, with the API's words: a step the item is not ready for
//   INVALID_ARGUMENT     EditorRefused too: a value the API refused (the forms check first)
//   PERMISSION_DENIED    NotAllowed, with the API's words (EDITOR E4: "you approved your own change; someone
//                        else must publish it" is the page's to say)
//   ALREADY_EXISTS       SlugTaken on CreateItem: it tries the next slug (src/lib/editor/slug.ts);
//                        Duplicate on any other call (a series slug, a series date, a venue)
//   NOT_FOUND            ApiNotFound, as for the public reads; also an item id that is not one, never sent
//   anything else        ApiUnavailable
// Each is logged by call and code only: never the API's message, the token or what was typed.
//
// EDITOR E4: A1's Publish and the acting office (Approve, Send back), and A3b's link gate: GetItemLinks
// and ConfirmLinks, whose refusal of a list changed since it was read is LinksChanged.
//
// EDITOR E3: two public reads beside the workflow, sent as the public (no bearer): the roster, for the
// office ids an item is posted as, and an office's upcoming events, for the President's report's events
// box. Any failure there is ApiUnavailable.
import type { MessageInitShape } from '@bufbuild/protobuf';
import { create } from '@bufbuild/protobuf';
import { TimestampSchema, timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { apiLog } from '../../../server/log.mjs';
import { traceInterceptor } from '../../../server/trace.mjs';
import { PUBLIC_ONLY } from 'astro:env/server';
import type { Session } from '../../../server/session.mjs';
import {
  type ContentItem,
  ContentKind,
  ContentService,
  type ContentVersion,
  type Document,
  FiguresState,
  type GetIssueChecksResponse,
  MinutesState,
  ReportState,
  type HistoryEntry,
  type ItemLink,
  ItemState,
  ItemVisibility,
  type ChoiceSpot,
  ChoiceWhere,
  type GetEditionLayoutResponse,
  type IssueOrder,
  type PrintedPiece,
  type MembershipStats,
  type TreasurerReport,
  type LayoutPiece,
  type LayoutPlace,
  type LayoutPreference,
  LayoutSection,
  MachineVerdict,
  PieceSize,
  type ProofJob,
  ProofStatus,
  type ReadProofResponse,
  ReviewerAnswer,
  type Signoff,
  SignoffHow,
  SignoffStatus,
  VersionStatus,
  WorkingItemList,
} from '../../gen/nwfl/mensa/v1/content_pb.js';
import { Audience, type Date as ProtoDate } from '../../gen/nwfl/mensa/v1/common_pb.js';
import { type Edition, EditionKind, EditionStatus } from '../../gen/nwfl/mensa/v1/edition_pb.js';
import {
  type EventOccurrence,
  type EventOccurrenceSchema,
  type EventSeries,
  type EventSeriesSchema,
  EventService,
  OccurrenceStatus,
  type Venue,
  type VenueSchema,
} from '../../gen/nwfl/mensa/v1/event_pb.js';
import { type EventStatus, centralParts } from '../calendar';
import { LIST_PAGE, type ListName, type OfficerList, bothInOne, pagesOf } from '../editor/lists';
import type { RosterOffice } from '../editor/writer';
import { ApiBusy, type ApiConfig, ApiNotFound, ApiUnavailable, READ_MAX_BYTES, type Reader, apiSetup, sendable } from './client';
import { filePlaces, type Leave, leaveSoon } from './file-places';
import { sessionReader } from './membership';
import { OfficerSignInAgain, type OfficerReaderDeps } from './officer';
import { failureOf } from './saving';

/** The officer's token was refused, has run out, or is not one to send: the officer pages' own (officer.ts). */
export { OfficerSignInAgain as SignInAgain };

/** The version changed since the approver opened it: show it again. */
/** E3 round 2: SaveDraft refused a save from a base someone else has changed since; nothing was written. */
export class DraftChanged extends Error {
  constructor(readonly rpc: string) {
    super(`the draft changed before ${rpc}`);
    this.name = 'DraftChanged';
  }
}

/** The API's words for that refusal (apps/api/src/content/workflow.ts STALE_BASE). */
export const STALE_BASE = 'This draft was changed by someone else since you opened it';

/** A version's base, as a form carries it: "<seconds>.<nanoseconds, 9 digits>", exact (a Date keeps milliseconds only). */
export function baseToken(at: Timestamp): string {
  return `${at.seconds}.${String(at.nanos).padStart(9, '0')}`;
}

/** A form's base back as a timestamp; none for an empty one; one that is no base is the epoch, which is never current. */
export function baseTimestamp(token: string): Timestamp | undefined {
  if (token === '') return undefined;
  const match = /^(\d{1,12})\.(\d{9})$/.exec(token);
  return create(TimestampSchema, match ? { seconds: BigInt(match[1] as string), nanos: Number(match[2]) } : { seconds: 0n, nanos: 0 });
}

export class VersionChanged extends Error {
  constructor(readonly rpc: string) {
    super(`the version changed before ${rpc}`);
    this.name = 'VersionChanged';
  }
}

/** The API refused the officer this step on this item; `reason`: the API's words, one plain line (EDITOR E4). */
export class NotAllowed extends Error {
  constructor(
    readonly rpc: string,
    readonly reason = '',
  ) {
    super(`not allowed: ${rpc}`);
    this.name = 'NotAllowed';
  }
}

/** EDITOR E4: ConfirmLinks refused answers for a list of links that changed since it was read: read it again. */
export class LinksChanged extends Error {
  constructor(readonly rpc: string) {
    super(`the links changed before ${rpc}`);
    this.name = 'LinksChanged';
  }
}

/** The API's words for that refusal (apps/api/src/content/link-gate.ts, EDITOR A3b). */
export const LINKS_CHANGED = 'the links changed since you opened them; reload them';

/** The form made this before (new_id): nothing was written now, and this is what is stored. */
export class AlreadyMade extends Error {
  constructor(
    readonly rpc: string,
    readonly made: EditorItem | EventOccurrence | EventSeries,
  ) {
    super(`${rpc}: this form made it before`);
    this.name = 'AlreadyMade';
  }
}

/** The API's words for a form whose id is in use for something else (apps/api/src/db/new-id.ts). */
export const ID_IN_USE = 'this form cannot be sent again: open the page again and start from there';
export class FormUsed extends Error {
  constructor(readonly rpc: string) {
    super(`${rpc}: the form's id is in use`);
    this.name = 'FormUsed';
  }
}

/** The slug is someone else's already. */
export class SlugTaken extends Error {
  constructor(readonly rpc: string) {
    super(`the slug is taken (${rpc})`);
    this.name = 'SlugTaken';
  }
}

/** Something with the same unique key exists already: a series slug, a series date, a venue (not CreateItem's slug, which is SlugTaken). */
export class Duplicate extends Error {
  constructor(readonly rpc: string) {
    super(`it exists already (${rpc})`);
    this.name = 'Duplicate';
  }
}

/**
 * The most of the API's words a page shows. EDITOR E6: an event save refused for its addresses gives one
 * reason per address (A3a), each about 200 characters, and the event form shows each on its field.
 */
export const REASON_MAX = 2000;

/** A step the item is not ready for, or a value the API refused, in the API's words (`reason`), for the page to show. */
export class EditorRefused extends Error {
  constructor(
    readonly rpc: string,
    readonly reason: string,
  ) {
    super(`the API refused ${rpc}`);
    this.name = 'EditorRefused';
  }
}

export type KindName = 'article' | 'president_report' | 'announcement' | 'minutes' | 'treasurer_summary' | 'document' | 'page' | 'picture_set';
export type StateName = 'draft' | 'ready' | 'published' | 'withdrawn';
/** cleared (EDITOR A1): approved by a reviewer, waiting to be published; approved: published (live). */
export type VersionStatusName = 'draft' | 'ready' | 'cleared' | 'approved' | 'superseded' | 'discarded';
export type VisibilityName = 'public' | 'members' | 'officers';

export interface Targets {
  website: boolean;
  newsletter: boolean;
  email: boolean;
}

/** A version as the editor uses it. */
export interface EditorVersion {
  id: string;
  number: number;
  status: VersionStatusName;
  /** Always public. */
  title: string;
  /** Always public. */
  summary: string;
  visibility: VisibilityName;
  /** Filtered for the officer's lens. */
  body?: Document;
  /** What the author typed: empty when withheld. */
  markup: string;
  /** The officer's lens withholds part of it: the markup is empty, and the edit form must not open (src/lib/editor/form.ts). */
  markupWithheld: boolean;
  /** Set once ready; empty bytes before, or when withheld. */
  contentHash: Uint8Array;
  targets: Targets;
  editionId: string;
  printAsIs: boolean;
  onBehalfOf: string;
  readyAt?: Date;
  approvedAt?: Date;
  /** EDITOR E4: when it was published (made live); unset until it is. */
  publishedAt?: Date;
  /** EDITOR E4 (A1): the reader may approve it as it stands, without break-glass. */
  callerMayApprove: boolean;
  /** EDITOR E4 (A1): the reader may publish it as it stands. */
  callerMayPublish: boolean;
  /** EDITOR E4 (A1): who approved it, by role ("Treasurer", "Admin"); empty until approved. */
  approvedAsLabel: string;
  /** EDITOR E4 (A1): approved by the approver's own exception (break-glass, one approver): someone else publishes it. */
  approvalKindSelf: boolean;
  /** The approver's note since the version was last marked ready; empty once it is ready again. */
  sendBackNote: string;
  /** This officer edited the version: approving it needs one approver set, or the Admin's break-glass. */
  callerEdited: boolean;
  /** E3 round 2: when it was last saved, as a base for the next save (baseToken). */
  base?: string;
}

export interface EditorItem {
  id: string;
  slug: string;
  kind: KindName;
  officeId: string;
  state: StateName;
  /** What readers see now. */
  live?: EditorVersion;
  /** The draft or ready revision. */
  working?: EditorVersion;
  withdrawnAt?: Date;
  /** E3: when it last changed (its latest audited step); officer reads. */
  lastChangedAt?: Date;
}

export interface Problem {
  line: number;
  message: string;
}

/** The working version (else the live one) as each audience will get it once approved. An unset body: that audience will not see it. */
export interface Preview {
  title: string;
  summary: string;
  publicBody?: Document;
  membersBody?: Document;
  problems: Problem[];
  /** Good to know, and nothing to fix: a link readers get as plain text. */
  hints: Problem[];
}

/** One audited step, as the API gives it (oldest first); src/lib/editor/history.ts puts it in words. */
export interface HistoryStep {
  at?: Date;
  action: string;
  actorSubject: string;
  /** Who acted, by role at the time: never a name. */
  actorLabel: string;
  actingOfficeId: string;
  versionNumber: number;
  fromState: string;
  toState: string;
  /** A send-back note or a break-glass reason. */
  note: string;
}

/** EDITOR E4: one link of a piece, for checking by hand before Approve (A3b's ItemLink). */
export interface PieceLink {
  /** As written in the piece. */
  url: string;
  /** The link's words; empty for a printed address or an event's. */
  label: string;
  /** "in the text", "event: <title>" or "venue: <name>". */
  where: string;
  /** On a site that needs a sign-in to check (Facebook and the like): Approve waits for a yes. */
  loginWalled: boolean;
  /** On a site the link checker never requests (or an address it cannot read): its OK says nothing, so a person opens it and answers. */
  neverFetched: boolean;
  /** Who gave the latest answer on this version, by role; empty if no one has. */
  answeredByLabel: string;
  /** That latest answer: yes, no, or none yet. */
  reviewerAnswer: 'yes' | 'no' | 'none';
  /** The link checker's latest verdict (L-ITEM), its reasons and when it was given; absent when it has given none. */
  machine?: { verdict: 'ok' | 'confirm' | 'drop'; reasons: string[]; checkedAt: Date };
  /** The gate accepts the link (a yes, or the checker's recent OK): it does not hold Approve up. */
  accepted: boolean;
}

/** EDITOR E4: a piece's links, with the hash an answer is bound to. */
export interface PieceLinks {
  linksSha256: Uint8Array;
  links: PieceLink[];
  /** The version's ready time; unset for a draft. */
  readyAt?: Date;
}

/** EDITOR E4: one reviewer's answer for one link. */
export interface LinkAnswer {
  url: string;
  yes: boolean;
  note: string;
}

/** One of an office's events, as the President's report's events box lists it. */
export interface OfficeEvent {
  id: string;
  title: string;
  /** The Central date, YYYY-MM-DD. */
  date: string;
  /** Central wall clock, HH:MM; unset while the time is not decided. */
  start?: string;
  end?: { date: string; time: string };
  status: EventStatus;
  statusNote: string;
}

/** PR2a: an edition as the picker and the issue pages show it. 0 is an unset volume or issue number. */
export interface EditionSummary {
  id: string;
  slug: string;
  title: string;
  volume: number;
  issueNumber: number;
  status: 'planning' | 'collecting' | 'drafting' | 'proof' | 'published';
  /** NEWS-RENDER R5b-2: once published, the hosted public PDF and the members final (file ids). */
  publicPdfFileId?: string;
  membersPdfFileId?: string;
}

export type IssueAudience = 'members' | 'public';

/** NEWS-RENDER R5b-2 (A26): one signer's turn: 1 the Member at Large, 2 the President, 3 another officer. */
export interface SignoffTurnView {
  tier: number;
  /** Unset while no clock runs (nobody recorded that the Member at Large was told). */
  opensAt: Date | undefined;
  open: boolean;
  /** An earlier turn sent this issue back as it is: this turn never signs it. */
  barred: boolean;
  reason: string;
  /** Hours after "told" that this turn opens, and the wait itself: both from the database (S-8). */
  hoursAfterTold: number;
  waitHours: number;
}

export type SignoffStatusName = 'open' | 'signed' | 'sent_back' | 'superseded';
export type ToldHow = 'phone' | 'email' | 'mail' | 'in_person';

/** R5b-2: a sign-off request as the pages read it. */
export interface SignoffView {
  id: string;
  editionId: string;
  hashes: FreezeHashes;
  status: SignoffStatusName;
  requestedAt: Date | undefined;
  toldAt: Date | undefined;
  toldHow: ToldHow | '';
  turns: SignoffTurnView[];
  decision?: { decision: 'signed' | 'sent_back'; tier: number; reason: string; decidedAt: Date | undefined; note: string };
}

/** R5b-2: the sign page (GetSignoff). */
export interface SignPage {
  edition: EditionSummary;
  signoff?: SignoffView;
  earlier: SignoffView[];
  proofs: ProofView[];
  pieces: { office: string; title: string }[];
  /** The pair the issue has now (empty while it cannot be built). */
  hashes: FreezeHashes;
  canAsk: boolean;
  canDecide: boolean;
  myTier: number;
  whyNot: string;
  canDeclare: boolean;
  rosterNotes: string[];
}

/** R5b-2: the officer home's line (ListSignoffWaiting). */
export interface SignoffWaitingView {
  waiting: { edition: EditionSummary; requestId: string; tier: number }[];
  rosterNotes: string[];
}

/** R5b-2: what the publish page shows (GetPublishCheck). */
export interface PublishCheck {
  edition: EditionSummary;
  finals: ProofView[];
  signoff?: SignoffView;
  ready: boolean;
  whyNot: string;
}

/** PR2a: one edition as the Editor puts it together (ContentService.GetEditionIssue). */
export interface EditionIssue {
  edition: EditionSummary;
  /** In print order, as the audience asked gets them. */
  items: { itemId: string; kind: KindName; title: string }[];
  /** Picked for it, ready or approved, not yet published. */
  pending: EditorItem[];
  /** Ticked for the newsletter with no edition. */
  unplaced: EditorItem[];
  /** The pieces the freeze pins now, or pinned. */
  pinCount: number;
  contentJson: string;
  contractVersion: string;
  /** NEWS-RENDER R5a: the newest proofs of the copies this reader may have, newest first. */
  proofs: ProofView[];
  /** NEWS-RENDER R5b-1: once frozen, the newest final PDF of each copy this reader may have (members first). */
  finals: ProofView[];
}

/** NEWS-RENDER R5a: a proof job as the issue pages read it. */
export interface ProofView {
  id: string;
  audience: IssueAudience;
  status: 'queued' | 'done' | 'refused';
  pages: number;
  sizeBytes: number;
  /** A refused proof's code (input, timeout, ...); '' otherwise. */
  refusal: string;
  /** Codes and counts, and for a missing glyph its code points: never the issue's text. */
  warnings: { code: string; count: number; detail: string }[];
  /** Whether its PDF is still kept (the newest 3 per copy are). */
  kept: boolean;
  /** A21.5: a finished proof of a frozen issue that what may be shown now would change; it is not given, only built again. */
  outOfDate: boolean;
  /** R5b-1: a stored final PDF of a frozen issue (made by the site, never built by the Editor), read the same way. */
  final: boolean;
  /** R5b-1: a final that replaces an earlier one of its copy: being made again. */
  again: boolean;
  createdAt: Date | undefined;
  finishedAt: Date | undefined;
}

/** R5a: the most ReadProof may stream (the renderer's output cap), and how long it may take. */
export const PROOF_MAX_BYTES = 20 * 1024 * 1024;
export const PROOF_TIMEOUT_MS = 60_000;

/** R5a: a proof's PDF, still arriving; or not found (none, not done, or let go). */
export type ProofRead = { kind: 'pdf'; filename: string; size: number; body: ReadableStream<Uint8Array> } | { kind: 'not_found' };

/** NEWS-RENDER R2: where a piece goes in the printed issue. cover to filler: an edition's; cover and back: the standing pieces'. */
export type SectionName = 'cover' | 'front' | 'column' | 'article' | 'flyer' | 'notes' | 'end' | 'filler' | 'back';
export type SizeName = 'small' | 'normal' | 'large';

/** R2: a piece's place: its section, its position there (1-999), and its size. */
export interface Place {
  itemId: string;
  section: SectionName;
  position: number;
  size: SizeName;
}

/** R2: a piece with its place, none while the Editor has not placed it. */
export interface PlacedPiece {
  item: EditorItem;
  place?: Place;
  /** COMPOSE C1-7: where it prints in the proof of the reader's copy (placed or not); none when that proof leaves it out. */
  prints?: { section: SectionName; turn: number };
  /** COMPOSE C2: it has no place of its own, and prints there by a saved choice. */
  byChoice?: true;
}

/** COMPOSE C2-9: an issue's own fields, as the new-issue form holds them; every date is YYYY-MM-DD, '' when not set; 0 for no number. */
export interface NewIssue {
  title: string;
  kind: 'regular' | 'xtra';
  /** The period's name in the issue's address: 2027-02, or 2027-02-xtra. */
  slug: string;
  volume: number;
  issueNumber: number;
  periodStart: string;
  periodEnd: string;
  ranges: { start: string; end: string }[];
  deadline: string;
}

/** COMPOSE C2: where in its section a saved choice goes: the kind's usual place, first, after a usual kind, or after another choice. */
export type SpotView = { at: 'usual' } | { at: 'first' } | { at: 'kind'; kind: KindName } | { at: 'choice'; id: string; kind: KindName; officeTitle: string };

/** C2: a choice to preview or save; an empty officeId is every office, and with no spot the API gives the place. */
export interface ChoiceAsked {
  kind: KindName;
  officeId: string;
  section: SectionName;
  size: SizeName;
  spot?: SpotView;
}

/** C2: a saved choice. */
export interface SavedChoiceView extends ChoiceAsked {
  id: string;
  /** Empty for every office. */
  officeTitle: string;
  spot: SpotView;
}

/** C2-5: a piece as an issue prints it; an empty itemId is "Minutes to come". */
export interface PrintedView {
  itemId: string;
  title: string;
  section: SectionName;
  turn: number;
  size: SizeName;
}

/** C2-5: an issue before and after a choice, in the reader's copy. */
export interface IssueOrderView {
  edition: EditionSummary;
  before: PrintedView[];
  after: PrintedView[];
  keepOwnPlace: number;
  notShown: number;
}

/** C2-5: what a choice would do. */
export interface ChoicePreview {
  choice: SavedChoiceView;
  spots: SpotView[];
  thisIssue: IssueOrderView;
  nextIssue?: IssueOrderView;
  token: string;
}

/** R2: an edition's layout as GetEditionLayout gives it. Frozen: the pins as copied, and no layout token. */
export interface EditionLayout {
  edition: EditionSummary;
  pieces: PlacedPiece[];
  standing: PlacedPiece[];
  /** Published pages not printed in every issue yet. */
  pageItems: EditorItem[];
  layoutToken: string;
  standingToken: string;
}

/** NEWS-RENDER R3a: the Treasurer's report of an issue, in cents (under 10^12 in size: exact as numbers). */
export interface TreasurerFigures {
  periodLabel: string;
  beginningCents: number;
  depositsCents: number;
  checksCents: number;
  endingCents: number;
}

/** R3a: the membership figures of an issue: counts only. */
export interface MembershipFigures {
  periodLabel: string;
  entered: number;
  exited: number;
  total: number;
}

/** R3a: an issue and its figures, none while none are entered. */
export interface IssueFigures<T> {
  edition: EditionSummary;
  figures?: T;
}

/** R3a (S11): the sha256 of each copy's render input, as 64 hex characters; empty while the issue cannot be built. */
export interface FreezeHashes {
  members: string;
  public: string;
}

/** COMPOSE C1: an issue's minutes, report and membership figures, as GetIssueChecks says them. */
export type MinutesStateName = 'missing' | 'waiting' | 'in';
export type ReportStateName = 'missing' | 'in' | 'compared';
export type FiguresStateName = 'missing' | 'in';

/** C1-2: a place an amount appears in the minutes: the text before it on its line, the amount as written, the text after. */
export interface AmountPassage {
  before: string;
  amount: string;
  after: string;
  /** The text before or after was cut short of its line: the page shows "..." there. */
  clippedBefore: boolean;
  clippedAfter: boolean;
}

/** C1-2: where each of the report's four amounts appears in the minutes (up to 3 passages each), and the Editor's tick. */
export interface InMinutes {
  passages: { beginning: AmountPassage[]; deposits: AmountPassage[]; checks: AmountPassage[]; ending: AmountPassage[] };
  /** What was compared, sent back with the tick: 64 lowercase hex characters each. */
  minutesSha256: string;
  reportSha256: string;
  ticked: boolean;
  tickLapsed: boolean;
}

/** C1: what an issue still needs (GetIssueChecks). Amounts only for a reader of the members' copy. */
export interface IssueChecks {
  edition: EditionSummary;
  minutes: MinutesStateName;
  treasurer: ReportStateName;
  membership: FiguresStateName;
  figuresWithheld: boolean;
  /** C1-2: the minutes are in and a newer version of them waits for approval; the amounts were compared with the printed one. */
  newerMinutesWaiting: boolean;
  report?: TreasurerFigures;
  inMinutes?: InMinutes;
  /** C1-3: the beginning balance against the last earlier report's ending balance; `earlier` unset when there is none. */
  balance?: { earlier?: EditionSummary; earlierEndingCents: number; beginningCents: number };
  /** C1-4: the last earlier total, plus who joined, less who left, against this total. */
  carriedMembership?: { earlier?: EditionSummary; earlierTotal: number; entered: number; exited: number; total: number };
}

/** R3a: what the Editor checks before the freeze. */
export interface FreezeCheck {
  edition: EditionSummary;
  treasurer?: TreasurerFigures;
  membership?: MembershipFigures;
  hashes: FreezeHashes;
}

export interface EditorApi {
  createItem(as: Reader, item: { kind: KindName; officeId: string; slug: string; title: string; onBehalfOf?: string; newId?: string }): Promise<EditorItem>;
  /** `base`: the version's base as the form opened it (a changed one is refused: DraftChanged); `auto`: an automatic save, of a draft only. */
  saveDraft(
    as: Reader,
    draft: { itemId: string; title: string; summary: string; visibility: VisibilityName; markup: string; base?: string; auto?: boolean },
  ): Promise<{ item: EditorItem; problems: Problem[] }>;
  markReady(as: Reader, ready: { itemId: string; targets: Targets; editionId?: string; printAsIs?: boolean }): Promise<EditorItem>;
  /** `actingAsOfficeId` (E4): an office the reviewer holds; unset means their one office, if they hold exactly one. */
  sendBack(as: Reader, back: { itemId: string; note: string; actingAsOfficeId?: string }): Promise<EditorItem>;
  /** `targets` and `editionId` unset keep what was chosen at ready; `breakGlass` is the Admin's own change, with a reason. */
  approve(
    as: Reader,
    approval: { itemId: string; contentHash: Uint8Array; targets?: Targets; editionId?: string; breakGlass?: { reason: string }; actingAsOfficeId?: string },
  ): Promise<EditorItem>;
  /** EDITOR E4: an approved version goes live; `republishWithdrawn` puts a taken-down item back. */
  publish(as: Reader, publication: { itemId: string; contentHash: Uint8Array; republishWithdrawn?: boolean }): Promise<EditorItem>;
  /** EDITOR E4: the piece's links, each with its latest answer. */
  getItemLinks(as: Reader, itemId: string): Promise<PieceLinks>;
  /** EDITOR E4: a reviewer's answers, each kept at once; `notInPiece`: answered addresses not in it, not kept. */
  confirmLinks(
    as: Reader,
    confirmation: { itemId: string; linksSha256: Uint8Array; answers: readonly LinkAnswer[]; actingAsOfficeId?: string },
  ): Promise<{ links: PieceLink[]; notInPiece: string[] }>;
  withdraw(as: Reader, itemId: string): Promise<EditorItem>;
  /**
   * No states: drafts and ready ones (by the working version); published and withdrawn: items in that state (E3).
   * `versionStatuses` (E4): by the working version's status, draft, ready or cleared; then states are not read.
   * A piece of a kind the site does not know is left out, and counted; so too in officerList.
   */
  listWorkingItems(as: Reader, filter?: { states?: readonly StateName[]; officeId?: string; editionId?: string; versionStatuses?: readonly ('draft' | 'ready' | 'cleared')[] }): Promise<Pick<OfficerList, 'items' | 'leftOut'>>;
  /**
   * ARCH-SCALE: one page of one of the officers' lists (src/lib/editor/lists.ts), of the offices the person may write for.
   * From an API that does not know the lists, the whole list on one page, of every office.
   */
  officerList(as: Reader, list: ListName, page: number): Promise<OfficerList>;
  /** One of a kind the site does not know is not found. */
  getWorkingItem(as: Reader, itemId: string): Promise<EditorItem>;
  /** Oldest first, as the API gives it. */
  listItemHistory(as: Reader, itemId: string): Promise<HistoryStep[]>;
  previewWorkingItem(as: Reader, itemId: string): Promise<Preview>;
  /**
   * Live on save. A series date is addressed as `<series>:<YYYY-MM-DD>`; an empty id creates a one-off.
   * `venueDecidedLater` (EDITOR E6): the event has no venue after this one save, even a series date's first change.
   */
  saveOccurrence(as: Reader, occurrence: MessageInitShape<typeof EventOccurrenceSchema>, options?: { venueDecidedLater?: boolean; newId?: string }): Promise<EventOccurrence>;
  /** `active` unset keeps the series as it is. */
  saveSeries(as: Reader, series: MessageInitShape<typeof EventSeriesSchema>, active?: boolean, newId?: string): Promise<EventSeries>;
  /** `active` unset keeps the venue as it is. */
  saveVenue(as: Reader, venue: MessageInitShape<typeof VenueSchema>, active?: boolean): Promise<Venue>;
  /** E3: the roster's active offices, in its order, read as the public. */
  offices(): Promise<RosterOffice[]>;
  /** E3: the office's events from `from` to `to` (YYYY-MM-DD, Central), read as the public: its one-offs, and its series' dates. */
  officeEvents(officeId: string, from: string, to: string): Promise<OfficeEvent[]>;
  /** PR2a: the editions still open, soonest first: the picker's list. */
  listOpenEditions(as: Reader): Promise<EditionSummary[]>;
  /** C2-9: the next issue as it follows on from the last regular one; none when there is no last one. Saves nothing. */
  getNextEdition(as: Reader): Promise<{ last: EditionSummary; next: NewIssue } | undefined>;
  /** C2-9: a new issue, as typed; one for the same month is Duplicate. */
  createEdition(as: Reader, issue: NewIssue): Promise<EditionSummary>;
  /** PR2a: the Editor's or the Admin's view of one edition, with its JSON for the audience asked (audited by the API). */
  getEditionIssue(as: Reader, editionId: string, audience: IssueAudience): Promise<EditionIssue>;
  /** PR2a: freezes the edition for print; how many pieces it pinned. R3a (S11): with the hashes the freeze check gave. */
  freezeEdition(as: Reader, editionId: string, hashes: FreezeHashes, printWithoutMinutes?: boolean): Promise<{ pinnedItems: number }>;
  /** NEWS-RENDER R2: the edition's layout and the standing pieces (the Editor or the Admin). */
  getEditionLayout(as: Reader, editionId: string): Promise<EditionLayout>;
  /** R2: replaces an open edition's layout whole; a stale token is VersionChanged. */
  saveEditionLayout(as: Reader, editionId: string, layoutToken: string, places: readonly Place[]): Promise<EditionLayout>;
  /** R2: replaces the standing pieces whole; a stale token is VersionChanged. */
  saveStandingPieces(as: Reader, standingToken: string, places: readonly Place[]): Promise<{ standing: PlacedPiece[]; standingToken: string }>;
  /** COMPOSE C2: the choices kept for later issues, in print order, and their token. */
  listLayoutPreferences(as: Reader): Promise<{ choices: SavedChoiceView[]; token: string }>;
  /** C2-5: what a choice would do in this open issue and the next one; saves nothing. */
  previewLayoutPreference(as: Reader, editionId: string, change: ChoiceAsked): Promise<ChoicePreview>;
  /** C2: saves exactly what was previewed, and gives its id; anything else is VersionChanged. */
  saveLayoutPreference(as: Reader, editionId: string, change: ChoiceAsked, token: string): Promise<string>;
  /** C2-6: removes one; a list changed since is VersionChanged. */
  removeLayoutPreference(as: Reader, id: string, token: string): Promise<void>;
  /** NEWS-RENDER R5a: queues a proof of one copy (or gives back the one being built). */
  buildProof(as: Reader, editionId: string, audience: IssueAudience): Promise<ProofView>;
  /** R5a: one proof job of the edition. */
  getProof(as: Reader, editionId: string, jobId: string): Promise<ProofView>;
  /** R5b-1 fix round 1 (B-3): asks for a frozen issue's final PDFs again; the newest of each copy the reader may have. */
  remakeFinals(as: Reader, editionId: string): Promise<ProofView[]>;
  /** R5a: a done proof's PDF, streamed (audited by the API); not found when it is not done or not kept. */
  readProof(as: Reader, editionId: string, jobId: string): Promise<ProofRead>;
  /** NEWS-RENDER R3a: the issue's Treasurer's report (the Treasurer or the Admin). */
  getTreasurerReport(as: Reader, editionId: string): Promise<IssueFigures<TreasurerFigures>>;
  /** R3a: sets it whole; refused once the issue is frozen, or when the sum does not hold. */
  saveTreasurerReport(as: Reader, editionId: string, report: TreasurerFigures): Promise<IssueFigures<TreasurerFigures>>;
  /** R3a: the issue's membership figures (the Membership Officer or the Admin). */
  getMembershipStats(as: Reader, editionId: string): Promise<IssueFigures<MembershipFigures>>;
  /** R3a: sets them whole; refused once the issue is frozen. */
  saveMembershipStats(as: Reader, editionId: string, stats: MembershipFigures): Promise<IssueFigures<MembershipFigures>>;
  /** R3a: the freeze check (the Editor or the Admin who reads the members' copy). */
  getFreezeCheck(as: Reader, editionId: string): Promise<FreezeCheck>;
  /** COMPOSE C1: what the issue still needs (the Editor or the Admin). */
  getIssueChecks(as: Reader, editionId: string): Promise<IssueChecks>;
  /** C1-2: the Editor's tick that the report agrees with the minutes, for exactly what was compared (a stale pair: VersionChanged). */
  tickReportCompared(as: Reader, editionId: string, compared: { minutesSha256: string; reportSha256: string }): Promise<void>;
  /** NEWS-RENDER R5b-2 (A26): the sign page. */
  getSignoff(as: Reader, editionId: string): Promise<SignPage>;
  /** R5b-2: the Editor or the Admin asks for a sign-off of the pair they see. */
  openSignoff(as: Reader, editionId: string, hashes: FreezeHashes): Promise<SignoffView>;
  /** R5b-2: the Editor or the Admin records that the Member at Large was told. */
  recordSignoffTold(as: Reader, requestId: string, how: ToldHow): Promise<SignoffView>;
  /** R5b-2: the Member at Large's away (until a day) or stand-aside. */
  declareSignoffAway(as: Reader, editionId: string, away: { standAside: true } | { until: string }): Promise<void>;
  /** R5b-2: signs off, for the pair the signer read. */
  signOffEdition(as: Reader, requestId: string, hashes: FreezeHashes): Promise<SignoffView>;
  /** R5b-2: sends it back with a note, for the pair the signer read. */
  sendBackEdition(as: Reader, requestId: string, hashes: FreezeHashes, note: string): Promise<SignoffView>;
  /** R5b-2: the issues waiting for the reader's sign-off now. */
  listSignoffWaiting(as: Reader): Promise<SignoffWaitingView>;
  /** R5b-2: what Publish would check (the Webmaster or the Admin). */
  getPublishCheck(as: Reader, editionId: string): Promise<PublishCheck>;
  /** R5b-2: publishes a frozen, signed issue (the Webmaster or the Admin). */
  publishEdition(as: Reader, editionId: string): Promise<EditionSummary>;
}

const PROOF_STATUSES = { queued: ProofStatus.QUEUED, done: ProofStatus.DONE, refused: ProofStatus.REFUSED } as const;

/** R5a: a proof job from the API; a status or copy the site cannot read fails the call. */
function proofOf(job: ProofJob | undefined): ProofView {
  const j = present(job, 'proof');
  const audience = j.audience === Audience.MEMBERS ? 'members' : j.audience === Audience.PUBLIC ? 'public' : undefined;
  if (audience === undefined) throw new ConnectError('an answer the site cannot read', Code.DataLoss);
  return {
    id: j.id,
    audience,
    status: nameOf(PROOF_STATUSES, j.status),
    pages: j.pages,
    sizeBytes: Number(j.sizeBytes),
    refusal: j.refusal,
    warnings: j.warnings.map((w) => ({ code: w.code, count: w.count, detail: w.detail })),
    kept: j.kept,
    outOfDate: j.outOfDate,
    final: j.final,
    again: j.again,
    createdAt: j.createdAt === undefined ? undefined : timestampDate(j.createdAt),
    finishedAt: j.finishedAt === undefined ? undefined : timestampDate(j.finishedAt),
  };
}

const SECTIONS: Record<SectionName, LayoutSection> = {
  cover: LayoutSection.COVER,
  front: LayoutSection.FRONT,
  column: LayoutSection.COLUMN,
  article: LayoutSection.ARTICLE,
  flyer: LayoutSection.FLYER,
  notes: LayoutSection.NOTES,
  end: LayoutSection.END,
  filler: LayoutSection.FILLER,
  back: LayoutSection.BACK,
};
const SIZES: Record<SizeName, PieceSize> = { small: PieceSize.SMALL, normal: PieceSize.NORMAL, large: PieceSize.LARGE };

const KINDS: Record<KindName, ContentKind> = {
  article: ContentKind.ARTICLE,
  president_report: ContentKind.PRESIDENT_REPORT,
  announcement: ContentKind.ANNOUNCEMENT,
  minutes: ContentKind.MINUTES,
  treasurer_summary: ContentKind.TREASURER_SUMMARY,
  document: ContentKind.DOCUMENT,
  page: ContentKind.PAGE,
  picture_set: ContentKind.PICTURE_SET,
};
const STATES: Record<StateName, ItemState> = { draft: ItemState.DRAFT, ready: ItemState.READY, published: ItemState.PUBLISHED, withdrawn: ItemState.WITHDRAWN };
const STATUSES: Record<VersionStatusName, VersionStatus> = {
  draft: VersionStatus.DRAFT,
  ready: VersionStatus.READY,
  cleared: VersionStatus.CLEARED,
  approved: VersionStatus.APPROVED,
  superseded: VersionStatus.SUPERSEDED,
  discarded: VersionStatus.DISCARDED,
};
const EDITION_STATUSES: Record<EditionSummary['status'], EditionStatus> = {
  planning: EditionStatus.PLANNING,
  collecting: EditionStatus.COLLECTING,
  drafting: EditionStatus.DRAFTING,
  proof: EditionStatus.PROOF,
  published: EditionStatus.PUBLISHED,
};
const VISIBILITIES: Record<VisibilityName, ItemVisibility> = { public: ItemVisibility.PUBLIC, members: ItemVisibility.MEMBERS, officers: ItemVisibility.OFFICERS };

/** The name for an enum value, or a DATA_LOSS refusal for one the site cannot read (unset or unknown). */
function nameOf<K extends string>(table: Record<K, number>, value: number): K {
  const name = (Object.keys(table) as K[]).find((key) => table[key] === value);
  if (name === undefined) throw new ConnectError('an answer the site cannot read', Code.DataLoss);
  return name;
}

const date = (at: Timestamp | undefined) => (at === undefined ? {} : { at: timestampDate(at) });

function versionOf(v: ContentVersion): EditorVersion {
  return {
    id: v.id,
    number: v.number,
    status: nameOf(STATUSES, v.status),
    title: v.title,
    summary: v.summary,
    visibility: nameOf(VISIBILITIES, v.visibility),
    ...(v.body === undefined ? {} : { body: v.body }),
    markup: v.bodyMarkupWithheld ? '' : v.bodyMarkup,
    markupWithheld: v.bodyMarkupWithheld,
    contentHash: v.contentHash,
    targets: { website: v.targets?.website ?? false, newsletter: v.targets?.newsletter ?? false, email: v.targets?.email ?? false },
    editionId: v.editionId,
    printAsIs: v.printAsIs,
    onBehalfOf: v.onBehalfOf,
    ...(v.readyAt === undefined ? {} : { readyAt: timestampDate(v.readyAt) }),
    ...(v.approvedAt === undefined ? {} : { approvedAt: timestampDate(v.approvedAt) }),
    ...(v.publishedAt === undefined ? {} : { publishedAt: timestampDate(v.publishedAt) }),
    ...(v.updatedAt === undefined ? {} : { base: baseToken(v.updatedAt) }),
    sendBackNote: v.sendBackNote,
    callerEdited: v.callerEdited,
    callerMayApprove: v.callerMayApprove,
    callerMayPublish: v.callerMayPublish,
    approvedAsLabel: v.approvedAsLabel,
    approvalKindSelf: v.approvalKindSelf,
  };
}

const VERDICTS: Partial<Record<MachineVerdict, 'ok' | 'confirm' | 'drop'>> = { [MachineVerdict.OK]: 'ok', [MachineVerdict.CONFIRM]: 'confirm', [MachineVerdict.DROP]: 'drop' };
const ANSWERS: Partial<Record<ReviewerAnswer, 'yes' | 'no'>> = { [ReviewerAnswer.YES]: 'yes', [ReviewerAnswer.NO]: 'no' };

function linkOf(link: ItemLink): PieceLink {
  const verdict = VERDICTS[link.machineVerdict];
  return {
    url: link.url,
    label: link.label,
    where: link.where,
    loginWalled: link.loginWalled,
    neverFetched: link.neverFetched,
    answeredByLabel: link.answeredByLabel,
    reviewerAnswer: ANSWERS[link.reviewerAnswer] ?? 'none',
    // A verdict comes with its time; one without is read as none.
    ...(verdict !== undefined && link.machineCheckedAt !== undefined ? { machine: { verdict, reasons: [...link.reasons], checkedAt: timestampDate(link.machineCheckedAt) } } : {}),
    accepted: link.accepted,
  };
}

/**
 * Whether a piece is of a kind that came to the API after this site was built: the API is released first, so that is no
 * fault. A list goes on without it, and by its address it is not found. A piece with no kind at all is a fault.
 */
const isLater = (item: ContentItem): boolean => item.kind !== ContentKind.UNSPECIFIED && !Object.values(KINDS).includes(item.kind);

function itemOf(item: ContentItem | undefined): EditorItem {
  if (item === undefined) throw new ConnectError('no item in the answer', Code.DataLoss);
  return {
    id: item.id,
    slug: item.slug,
    kind: nameOf(KINDS, item.kind),
    officeId: item.officeId,
    state: nameOf(STATES, item.state),
    ...(item.live === undefined ? {} : { live: versionOf(item.live) }),
    ...(item.working === undefined ? {} : { working: versionOf(item.working) }),
    ...(item.withdrawnAt === undefined ? {} : { withdrawnAt: timestampDate(item.withdrawnAt) }),
    ...(item.lastChangedAt === undefined ? {} : { lastChangedAt: timestampDate(item.lastChangedAt) }),
  };
}

function editionOf(edition: Edition | undefined): EditionSummary {
  const e = present(edition, 'edition');
  return {
    id: e.id,
    slug: e.slug,
    title: e.title,
    volume: e.volume,
    issueNumber: e.issueNumber,
    status: nameOf(EDITION_STATUSES, e.status),
    ...(e.publicPdfFileId === '' ? {} : { publicPdfFileId: e.publicPdfFileId }),
    ...(e.membersPdfFileId === '' ? {} : { membersPdfFileId: e.membersPdfFileId }),
  };
}

const SIGNOFF_STATUSES: Record<SignoffStatusName, SignoffStatus> = {
  open: SignoffStatus.OPEN,
  signed: SignoffStatus.SIGNED,
  sent_back: SignoffStatus.SENT_BACK,
  superseded: SignoffStatus.SUPERSEDED,
};
const TOLD_HOW: Record<ToldHow, SignoffHow> = { phone: SignoffHow.PHONE, email: SignoffHow.EMAIL, mail: SignoffHow.MAIL, in_person: SignoffHow.IN_PERSON };
const dateOf = (at: Timestamp | undefined): Date | undefined => (at === undefined ? undefined : timestampDate(at));

/** R5b-2: a sign-off request from the API; a status the site cannot read fails the call. */
export function signoffOf(signoff: Signoff | undefined): SignoffView {
  const r = present(signoff, 'signoff');
  const decision = r.decision;
  if (decision !== undefined && decision.decision !== 'signed' && decision.decision !== 'sent_back') throw new ConnectError('an answer the site cannot read', Code.DataLoss);
  return {
    id: r.id,
    editionId: r.editionId,
    hashes: { members: hashOf(r.membersInputSha256), public: hashOf(r.publicInputSha256) },
    status: nameOf(SIGNOFF_STATUSES, r.status),
    requestedAt: dateOf(r.requestedAt),
    toldAt: dateOf(r.toldAt),
    toldHow: r.toldHow === SignoffHow.UNSPECIFIED ? '' : nameOf(TOLD_HOW, r.toldHow),
    turns: r.turns.map((t) => ({ tier: t.tier, opensAt: dateOf(t.opensAt), open: t.open, barred: t.barred, reason: t.reason, hoursAfterTold: t.hoursAfterTold, waitHours: t.waitHours })),
    ...(decision === undefined
      ? {}
      : { decision: { decision: decision.decision as 'signed' | 'sent_back', tier: decision.tier, reason: decision.reason, decidedAt: dateOf(decision.decidedAt), note: decision.note } }),
  };
}

/** R3a: cents from the API as a number, exact; an amount past 10^12 in size is not one the API stores, and fails the call. */
function centsOf(value: bigint): number {
  if (value <= -1_000_000_000_000n || value >= 1_000_000_000_000n) throw new ConnectError('an amount out of range in the answer', Code.DataLoss);
  return Number(value);
}

/** R3a: a report from the API. */
const reportOf = (r: TreasurerReport): TreasurerFigures => ({
  periodLabel: r.periodLabel,
  beginningCents: centsOf(r.beginningCents),
  depositsCents: centsOf(r.depositsCents),
  checksCents: centsOf(r.checksCents),
  endingCents: centsOf(r.endingCents),
});
const statsOf = (m: MembershipStats): MembershipFigures => ({ periodLabel: m.periodLabel, entered: m.entered, exited: m.exited, total: m.total });
const reportOut = (r: TreasurerFigures) => ({
  periodLabel: r.periodLabel,
  beginningCents: BigInt(r.beginningCents),
  depositsCents: BigInt(r.depositsCents),
  checksCents: BigInt(r.checksCents),
  endingCents: BigInt(r.endingCents),
});
const HEX64 = /^[0-9a-f]{64}$/;
/** R3a (S11): a hash as 64 lowercase hex characters, both ways; anything else is none (the API then refuses the freeze). */
const hashOf = (hex: string): string => (HEX64.test(hex) ? hex : '');

/** R2: a place from the API; none when it has no section; a section or size the site cannot read fails the call. */
function placeOf(place: LayoutPlace | undefined): Place | undefined {
  if (place === undefined || place.section === LayoutSection.UNSPECIFIED) return undefined;
  return { itemId: place.itemId, section: nameOf(SECTIONS, place.section), position: place.position, size: place.size === PieceSize.UNSPECIFIED ? 'normal' : nameOf(SIZES, place.size) };
}

function pieceOf(piece: LayoutPiece): PlacedPiece {
  const place = placeOf(piece.place);
  const at = piece.printPlace;
  const prints = at === undefined || at.section === LayoutSection.UNSPECIFIED ? undefined : { section: nameOf(SECTIONS, at.section), turn: at.turn };
  return { item: itemOf(piece.item), ...(place === undefined ? {} : { place }), ...(prints === undefined ? {} : { prints }), ...(piece.byChoice ? { byChoice: true as const } : {}) };
}

/** C2: a spot from the API; one the site cannot read fails the call. */
function spotOf(spot: ChoiceSpot | undefined): SpotView {
  const s = present(spot, 'spot');
  switch (s.where) {
    case ChoiceWhere.USUAL:
      return { at: 'usual' };
    case ChoiceWhere.FIRST:
      return { at: 'first' };
    case ChoiceWhere.AFTER_KIND:
      return { at: 'kind', kind: nameOf(KINDS, s.kind) };
    case ChoiceWhere.AFTER_CHOICE:
      return { at: 'choice', id: s.choiceId, kind: nameOf(KINDS, s.kind), officeTitle: s.officeTitle };
    default:
      throw new ConnectError('an answer the site cannot read', Code.DataLoss);
  }
}
const spotOut = (spot: SpotView) => {
  switch (spot.at) {
    case 'usual':
      return { where: ChoiceWhere.USUAL };
    case 'first':
      return { where: ChoiceWhere.FIRST };
    case 'kind':
      return { where: ChoiceWhere.AFTER_KIND, kind: KINDS[spot.kind] };
    case 'choice':
      return { where: ChoiceWhere.AFTER_CHOICE, choiceId: spot.id };
  }
};
const choiceOut = (c: ChoiceAsked) => ({ kind: KINDS[c.kind], officeId: c.officeId, section: SECTIONS[c.section], size: SIZES[c.size], ...(c.spot === undefined ? {} : { spot: spotOut(c.spot) }) });
function choiceOf(preference: LayoutPreference | undefined): SavedChoiceView {
  const p = present(preference, 'preference');
  return { id: p.id, kind: nameOf(KINDS, p.kind), officeId: p.officeId, officeTitle: p.officeTitle, section: nameOf(SECTIONS, p.section), size: nameOf(SIZES, p.size), spot: spotOf(p.spot) };
}
const printedOf = (p: PrintedPiece): PrintedView => {
  const at = present(p.place, 'place');
  return { itemId: p.itemId, title: p.title, section: nameOf(SECTIONS, at.section), turn: at.turn, size: nameOf(SIZES, p.size) };
};
function orderOf(order: IssueOrder | undefined): IssueOrderView {
  const o = present(order, 'issue');
  return { edition: editionOf(o.edition), before: o.before.map(printedOf), after: o.after.map(printedOf), keepOwnPlace: o.keepOwnPlace, notShown: o.notShown };
}

const placeOut = (p: Place) => ({ itemId: p.itemId, section: SECTIONS[p.section], position: p.position, size: SIZES[p.size] });

function stepOf(entry: HistoryEntry): HistoryStep {
  return {
    ...date(entry.at),
    action: entry.action,
    actorSubject: entry.actorSubject,
    actorLabel: entry.actorLabel,
    actingOfficeId: entry.actingOfficeId,
    versionNumber: entry.versionNumber,
    fromState: entry.fromState,
    toState: entry.toState,
    note: entry.note,
  };
}

function present<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new ConnectError(`no ${what} in the answer`, Code.DataLoss);
  return value;
}

/** The API's words as a page may show them: one line of plain text, capped. */
export function plainReason(message: string): string {
  // By code points, so a cut never splits a character written as two UTF-16 units.
  const line = [...message.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim()];
  return line.length > REASON_MAX ? `${line.slice(0, REASON_MAX - 1).join('').trimEnd()}…` : line.join('');
}

const EVENT_STATUSES: Partial<Record<OccurrenceStatus, EventStatus>> = {
  [OccurrenceStatus.SCHEDULED]: 'scheduled',
  [OccurrenceStatus.TENTATIVE]: 'tentative',
  [OccurrenceStatus.CANCELLED]: 'cancelled',
  [OccurrenceStatus.MOVED]: 'moved',
};

const isoDate = (d: { year: number; month: number; day: number }) => `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
const protoDate = (iso: string) => ({ year: Number(iso.slice(0, 4)), month: Number(iso.slice(5, 7)), day: Number(iso.slice(8, 10)) });

/** An occurrence as the events box lists it; none for a status the site cannot read, or no date. */
function officeEventOf(o: EventOccurrence): OfficeEvent[] {
  const status = EVENT_STATUSES[o.status];
  if (status === undefined || o.localDate === undefined) return [];
  const start = o.startsAt === undefined ? undefined : centralParts(timestampDate(o.startsAt));
  return [
    {
      id: o.id,
      title: o.title,
      date: isoDate(o.localDate),
      ...(start === undefined ? {} : { start: start.time }),
      ...(o.endsAt === undefined ? {} : { end: centralParts(timestampDate(o.endsAt)) }),
      status,
      statusNote: o.statusNote,
    },
  ];
}

const codeName = (code: Code) => Code[code].replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function grpcEditor(config: ApiConfig, log: (line: string) => void): EditorApi {
  const transport = createGrpcTransport({ baseUrl: config.baseUrl, defaultTimeoutMs: config.timeoutMs, readMaxBytes: READ_MAX_BYTES, interceptors: [traceInterceptor] });
  const content = createClient(ContentService, transport);
  const events = createClient(EventService, transport);

  const call = async <T>(rpc: string, as: Reader, run: (options: { headers: { authorization: string } }) => Promise<T>, itemId?: string): Promise<T> => {
    const reader = sendable(as);
    if (reader === undefined) throw new OfficerSignInAgain(rpc);
    // An id that is not one is no item at all: never sent (an id in a page's path is anyone's to type).
    if (itemId !== undefined && !UUID.test(itemId)) throw new ApiNotFound(rpc);
    try {
      return await run({ headers: { authorization: `Bearer ${reader.bearer}` } });
    } catch (error) {
      const failure = ConnectError.from(error);
      const code = failure.code;
      // A refusal the page answers is a warning; anything that ends as unavailable is an error.
      const answered = [Code.Unauthenticated, Code.Aborted, Code.FailedPrecondition, Code.InvalidArgument, Code.PermissionDenied, Code.AlreadyExists, Code.NotFound].includes(code);
      log(JSON.stringify(answered ? { level: 'warn', msg: 'api refused the call', rpc, code: codeName(code) } : { level: 'error', msg: 'api call failed', rpc, code: codeName(code) }));
      switch (code) {
        case Code.Unauthenticated:
          throw new OfficerSignInAgain(rpc);
        case Code.Aborted:
          throw new VersionChanged(rpc);
        case Code.FailedPrecondition:
          if (failure.rawMessage === STALE_BASE) throw new DraftChanged(rpc);
          if (failure.rawMessage === ID_IN_USE) throw new FormUsed(rpc);
          if (failure.rawMessage === LINKS_CHANGED) throw new LinksChanged(rpc);
          throw new EditorRefused(rpc, plainReason(failure.rawMessage));
        case Code.InvalidArgument:
          throw new EditorRefused(rpc, plainReason(failure.rawMessage));
        case Code.PermissionDenied:
          throw new NotAllowed(rpc, plainReason(failure.rawMessage));
        case Code.AlreadyExists:
          // CreateItem's one unique key is the slug, which createWithSlug tries again; elsewhere it is no slug.
          throw rpc === 'CreateItem' ? new SlugTaken(rpc) : new Duplicate(rpc);
        case Code.NotFound:
          throw new ApiNotFound(rpc);
        default:
          if (rpc === 'ReadProof' && code === Code.ResourceExhausted) throw new ApiBusy(rpc);
          throw failureOf([ContentService, EventService], rpc, error);
      }
    }
  };

  /** The pieces of each answer of a list, without those of a later kind, which are counted, here and in the log. */
  const known = (rpc: string, ...answers: { items: ContentItem[] }[]): { read: EditorItem[][]; leftOut: number } => {
    const read = answers.map(({ items }) => items.filter((item) => !isLater(item)).map(itemOf));
    const leftOut = answers.reduce((sum, { items }, i) => sum + items.length - read[i]!.length, 0);
    if (leftOut > 0) log(JSON.stringify({ level: 'warn', msg: 'pieces of a kind the site does not know were left out', rpc, count: leftOut }));
    return { read, leftOut };
  };

  /** A call that may make something new: AlreadyMade when its form made it before (new_id). */
  const once = async <T extends EditorItem | EventOccurrence | EventSeries>(rpc: string, as: Reader, run: (options: { headers: { authorization: string } }) => Promise<{ made: T; already: boolean }>): Promise<T> => {
    const { made, already } = await call(rpc, as, run);
    if (already) throw new AlreadyMade(rpc, made);
    return made;
  };

  /** A public read: no bearer; any failure is unavailable, logged by call and code. */
  const read = async <T>(rpc: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      log(JSON.stringify({ level: 'error', msg: 'api call failed', rpc, code: codeName(ConnectError.from(error).code) }));
      throw new ApiUnavailable(rpc);
    }
  };

  return {
    createItem: (as, item) =>
      once('CreateItem', as, async (o) => {
        const answer = await content.createItem({ kind: KINDS[item.kind], officeId: item.officeId, slug: item.slug, title: item.title, onBehalfOf: item.onBehalfOf ?? '', newId: item.newId ?? '' }, o);
        return { made: itemOf(answer.item), already: answer.already };
      }),
    saveDraft: (as, draft) =>
      call(
        'SaveDraft',
        as,
        async (o) => {
          const base = baseTimestamp(draft.base ?? '');
          const answer = await content.saveDraft(
            { itemId: draft.itemId, title: draft.title, summary: draft.summary, visibility: VISIBILITIES[draft.visibility], bodyMarkup: draft.markup, auto: draft.auto ?? false, ...(base ? { baseUpdatedAt: base } : {}) },
            o,
          );
          return { item: itemOf(answer.item), problems: answer.problems.map((p) => ({ line: p.line, message: p.message })) };
        },
        draft.itemId,
      ),
    markReady: (as, ready) =>
      call(
        'MarkReady',
        as,
        async (o) => itemOf((await content.markReady({ itemId: ready.itemId, targets: ready.targets, editionId: ready.editionId ?? '', printAsIs: ready.printAsIs ?? false }, o)).item),
        ready.itemId,
      ),
    sendBack: (as, back) =>
      call('SendBack', as, async (o) => itemOf((await content.sendBack({ itemId: back.itemId, note: back.note, actingAsOfficeId: back.actingAsOfficeId ?? '' }, o)).item), back.itemId),
    approve: (as, approval) =>
      call(
        'Approve',
        as,
        async (o) =>
          itemOf(
            (
              await content.approve(
                {
                  itemId: approval.itemId,
                  contentHash: approval.contentHash,
                  ...(approval.targets === undefined ? {} : { targets: approval.targets }),
                  editionId: approval.editionId ?? '',
                  breakGlass: approval.breakGlass !== undefined,
                  breakGlassReason: approval.breakGlass?.reason ?? '',
                  actingAsOfficeId: approval.actingAsOfficeId ?? '',
                },
                o,
              )
            ).item,
          ),
        approval.itemId,
      ),
    publish: (as, publication) =>
      call(
        'Publish',
        as,
        async (o) =>
          itemOf((await content.publish({ itemId: publication.itemId, contentHash: publication.contentHash, republishWithdrawn: publication.republishWithdrawn ?? false }, o)).item),
        publication.itemId,
      ),
    getItemLinks: (as, itemId) =>
      call(
        'GetItemLinks',
        as,
        async (o) => {
          const answer = await content.getItemLinks({ itemId }, o);
          return { linksSha256: answer.linksSha256, links: answer.links.map(linkOf), ...(answer.readyAt === undefined ? {} : { readyAt: timestampDate(answer.readyAt) }) };
        },
        itemId,
      ),
    confirmLinks: (as, confirmation) =>
      call(
        'ConfirmLinks',
        as,
        async (o) => {
          const answer = await content.confirmLinks(
            {
              itemId: confirmation.itemId,
              linksSha256: confirmation.linksSha256,
              answers: confirmation.answers.map((a) => ({ url: a.url, yes: a.yes, note: a.note })),
              actingAsOfficeId: confirmation.actingAsOfficeId ?? '',
            },
            o,
          );
          return { links: answer.links.map(linkOf), notInPiece: answer.notInPiece };
        },
        confirmation.itemId,
      ),
    withdraw: (as, itemId) => call('Withdraw', as, async (o) => itemOf((await content.withdraw({ itemId }, o)).item), itemId),
    listWorkingItems: (as, filter = {}) =>
      call('ListWorkingItems', as, async (o) => {
        const answer = await content.listWorkingItems(
          {
            states: (filter.states ?? []).map((s) => STATES[s]),
            officeId: filter.officeId ?? '',
            editionId: filter.editionId ?? '',
            versionStatuses: (filter.versionStatuses ?? []).map((s) => STATUSES[s]),
          },
          o,
        );
        const { read, leftOut } = known('ListWorkingItems', answer);
        return { items: read[0]!, leftOut };
      }),
    officerList: (as, list, page) =>
      call('OfficerList', as, async (o) => {
        const asked = list === 'issues' ? WorkingItemList.ISSUES : WorkingItemList.NEWS;
        const answer = await content.listWorkingItems({ list: asked, mine: true, pageSize: LIST_PAGE, page }, o);
        if (answer.list === asked) {
          const { read, leftOut } = known('OfficerList', answer);
          return { items: read[0]!, total: answer.total, pages: pagesOf(answer.total), leftOut };
        }
        // An API from before the lists read none of that, and gave the items being written.
        const published = await content.listWorkingItems({ states: [ItemState.PUBLISHED, ItemState.WITHDRAWN] }, o);
        const { read, leftOut } = known('OfficerList', answer, published);
        return { ...bothInOne(list, read[0]!, read[1]!), leftOut };
      }),
    getWorkingItem: (as, itemId) =>
      call(
        'GetWorkingItem',
        as,
        async (o) => {
          const { item } = await content.getWorkingItem({ itemId }, o);
          if (item !== undefined && isLater(item)) throw new ConnectError('of a kind the site does not know', Code.NotFound);
          return itemOf(item);
        },
        itemId,
      ),
    listItemHistory: (as, itemId) => call('ListItemHistory', as, async (o) => (await content.listItemHistory({ itemId }, o)).entries.map(stepOf), itemId),
    previewWorkingItem: (as, itemId) =>
      call(
        'PreviewWorkingItem',
        as,
        async (o) => {
          const answer = await content.previewWorkingItem({ itemId }, o);
          return {
            title: answer.title,
            summary: answer.summary,
            ...(answer.publicBody === undefined ? {} : { publicBody: answer.publicBody }),
            ...(answer.membersBody === undefined ? {} : { membersBody: answer.membersBody }),
            problems: answer.problems.map((p) => ({ line: p.line, message: p.message })),
            hints: answer.hints.map((h) => ({ line: h.line, message: h.message })),
          };
        },
        itemId,
      ),
    saveOccurrence: (as, occurrence, options = {}) =>
      once('SaveOccurrence', as, async (o) => {
        const answer = await events.saveOccurrence({ occurrence, venueDecidedLater: options.venueDecidedLater ?? false, newId: options.newId ?? '' }, o);
        return { made: present(answer.occurrence, 'occurrence'), already: answer.already };
      }),
    saveSeries: (as, series, active, newId = '') =>
      once('SaveSeries', as, async (o) => {
        const answer = await events.saveSeries({ series, ...(active === undefined ? {} : { active }), newId }, o);
        return { made: present(answer.series, 'series'), already: answer.already };
      }),
    saveVenue: (as, venue, active) => call('SaveVenue', as, async (o) => present((await events.saveVenue({ venue, ...(active === undefined ? {} : { active }) }, o)).venue, 'venue')),
    offices: () =>
      read('GetRoster', async () => (await content.getRoster({})).offices.filter((o) => o.active).map((o) => ({ id: o.id, slug: o.slug, title: o.title }))),
    officeEvents: async (officeId, from, to) => {
      const [occurrences, series] = await Promise.all([
        read('ListOccurrences', async () => (await events.listOccurrences({ from: protoDate(from), to: protoDate(to), includeCancelled: true })).occurrences),
        read('ListSeries', async () => (await events.listSeries({ includeInactive: false })).series),
      ]);
      const hosted = new Set(series.filter((s) => s.hostOfficeId === officeId).map((s) => s.id));
      return occurrences.filter((o) => (o.seriesId === '' ? o.ownerOfficeId === officeId : hosted.has(o.seriesId))).flatMap(officeEventOf);
    },
    listOpenEditions: (as) => call('ListOpenEditions', as, async (o) => (await content.listOpenEditions({}, o)).editions.map((e) => editionOf(e))),
    getNextEdition: (as) =>
      call('GetNextEdition', as, async (o) => {
        const { last, suggested } = await content.getNextEdition({}, o);
        return last === undefined || suggested === undefined ? undefined : { last: editionOf(last), next: newIssueOf(suggested) };
      }),
    createEdition: (as, issue) =>
      call('SaveEdition', as, async (o) =>
        editionOf(
          (
            await content.saveEdition(
              {
                edition: {
                  slug: issue.slug,
                  title: issue.title,
                  kind: issue.kind === 'xtra' ? EditionKind.XTRA : EditionKind.REGULAR,
                  volume: issue.volume,
                  issueNumber: issue.issueNumber,
                  periodStart: protoDate(issue.periodStart),
                  periodEnd: protoDate(issue.periodEnd),
                  calendarRanges: issue.ranges.map((r) => ({ start: protoDate(r.start), end: protoDate(r.end) })),
                  ...(issue.deadline === '' ? {} : { submissionDeadline: protoDate(issue.deadline) }),
                },
              },
              o,
            )
          ).edition,
        ),
      ),
    getEditionIssue: (as, editionId, audience) =>
      call(
        'GetEditionIssue',
        as,
        async (o) => {
          const answer = await content.getEditionIssue({ editionId, audience: audience === 'members' ? Audience.MEMBERS : Audience.PUBLIC }, o);
          return {
            edition: editionOf(answer.edition),
            items: answer.items.map((i) => ({ itemId: i.itemId, kind: nameOf(KINDS, i.kind), title: i.title })),
            pending: answer.pending.map(itemOf),
            unplaced: answer.unplaced.map(itemOf),
            pinCount: answer.pinCount,
            contentJson: answer.contentJson,
            contractVersion: answer.contractVersion,
            proofs: answer.proofs.map(proofOf),
            finals: answer.finals.map(proofOf),
          };
        },
        editionId,
      ),
    freezeEdition: (as, editionId, hashes, printWithoutMinutes) =>
      call(
        'FreezeEdition',
        as,
        async (o) => ({
          pinnedItems: (await content.freezeEdition({ editionId, membersInputSha256: hashOf(hashes.members), publicInputSha256: hashOf(hashes.public), printWithoutMinutes: printWithoutMinutes === true }, o))
            .pinnedItems,
        }),
        editionId,
      ),
    getEditionLayout: (as, editionId) => call('GetEditionLayout', as, async (o) => layoutOf(await content.getEditionLayout({ editionId }, o)), editionId),
    saveEditionLayout: (as, editionId, layoutToken, places) =>
      call('SaveEditionLayout', as, async (o) => layoutOf(present((await content.saveEditionLayout({ editionId, layoutToken, places: places.map(placeOut) }, o)).layout, 'layout')), editionId),
    saveStandingPieces: (as, standingToken, places) =>
      call('SaveStandingPieces', as, async (o) => {
        const answer = await content.saveStandingPieces({ standingToken, places: places.map(placeOut) }, o);
        return { standing: answer.standing.map(pieceOf), standingToken: answer.standingToken };
      }),
    listLayoutPreferences: (as) =>
      call('ListLayoutPreferences', as, async (o) => {
        const answer = await content.listLayoutPreferences({}, o);
        return { choices: answer.preferences.map(choiceOf), token: answer.preferencesToken };
      }),
    previewLayoutPreference: (as, editionId, change) =>
      call(
        'PreviewLayoutPreference',
        as,
        async (o) => {
          const answer = await content.previewLayoutPreference({ editionId, change: choiceOut(change) }, o);
          return {
            choice: choiceOf(answer.preference),
            spots: answer.spots.map(spotOf),
            thisIssue: orderOf(answer.thisIssue),
            ...(answer.nextIssue === undefined ? {} : { nextIssue: orderOf(answer.nextIssue) }),
            token: answer.previewToken,
          };
        },
        editionId,
      ),
    saveLayoutPreference: (as, editionId, change, token) =>
      call('SaveLayoutPreference', as, async (o) => present((await content.saveLayoutPreference({ editionId, change: choiceOut(change), previewToken: token }, o)).preference, 'preference').id, editionId),
    removeLayoutPreference: (as, id, token) => call('RemoveLayoutPreference', as, async (o) => void (await content.removeLayoutPreference({ preferenceId: id, preferencesToken: token }, o)), id),
    buildProof: (as, editionId, audience) =>
      call('BuildProof', as, async (o) => proofOf((await content.buildProof({ editionId, audience: audience === 'members' ? Audience.MEMBERS : Audience.PUBLIC }, o)).job), editionId),
    remakeFinals: (as, editionId) => call('RemakeFinals', as, async (o) => (await content.remakeFinals({ editionId }, o)).finals.map(proofOf), editionId),
    getProof: (as, editionId, jobId) => call('GetProof', as, async (o) => proofOf((await content.getProof({ editionId, jobId }, o)).job), UUID.test(jobId) ? editionId : 'not-an-id'),
    readProof: async (as, editionId, jobId) => {
      // An id that is not one is no proof: never sent.
      if (!UUID.test(editionId) || !UUID.test(jobId)) return { kind: 'not_found' };
      const abort = new AbortController();
      const leave = await filePlaces.take(true);
      if (leave === undefined) {
        log(JSON.stringify({ level: 'warn', msg: 'no place for the file', rpc: 'ReadProof' }));
        throw new ApiBusy('ReadProof');
      }
      try {
        return await call('ReadProof', as, async (o) => {
          const messages = content.readProof({ editionId, jobId }, { ...o, signal: abort.signal, timeoutMs: PROOF_TIMEOUT_MS })[Symbol.asyncIterator]();
          const first = await messages.next();
          const part = first.done ? undefined : first.value.part;
          if (part?.case !== 'head') throw new ConnectError('the answer did not start with its head', Code.DataLoss);
          if (part.value.sizeBytes > BigInt(PROOF_MAX_BYTES)) throw new ConnectError('the proof is over 20 MiB', Code.OutOfRange);
          return { kind: 'pdf' as const, filename: part.value.filename, size: Number(part.value.sizeBytes), body: proofBody(messages, Number(part.value.sizeBytes), abort, log, leave) };
        });
      } catch (error) {
        abort.abort();
        leave();
        if (error instanceof ApiNotFound) return { kind: 'not_found' };
        throw error;
      }
    },
    getTreasurerReport: (as, editionId) =>
      call(
        'GetTreasurerReport',
        as,
        async (o) => {
          const answer = await content.getTreasurerReport({ editionId }, o);
          return { edition: editionOf(answer.edition), ...(answer.report ? { figures: reportOf(answer.report) } : {}) };
        },
        editionId,
      ),
    saveTreasurerReport: (as, editionId, report) =>
      call(
        'SaveTreasurerReport',
        as,
        async (o) => {
          const answer = await content.saveTreasurerReport({ editionId, report: reportOut(report) }, o);
          return { edition: editionOf(answer.edition), figures: reportOf(present(answer.report, 'report')) };
        },
        editionId,
      ),
    getMembershipStats: (as, editionId) =>
      call(
        'GetMembershipStats',
        as,
        async (o) => {
          const answer = await content.getMembershipStats({ editionId }, o);
          return { edition: editionOf(answer.edition), ...(answer.stats ? { figures: statsOf(answer.stats) } : {}) };
        },
        editionId,
      ),
    saveMembershipStats: (as, editionId, stats) =>
      call(
        'SaveMembershipStats',
        as,
        async (o) => {
          const answer = await content.saveMembershipStats({ editionId, stats }, o);
          return { edition: editionOf(answer.edition), figures: statsOf(present(answer.stats, 'stats')) };
        },
        editionId,
      ),
    getSignoff: (as, editionId) =>
      call(
        'GetSignoff',
        as,
        async (o) => {
          const a = await content.getSignoff({ editionId }, o);
          return {
            edition: editionOf(a.edition),
            ...(a.signoff === undefined ? {} : { signoff: signoffOf(a.signoff) }),
            earlier: a.earlier.map(signoffOf),
            proofs: a.proofs.map(proofOf),
            pieces: a.pieces.map((p) => ({ office: p.office, title: p.title })),
            hashes: { members: hashOf(a.membersInputSha256), public: hashOf(a.publicInputSha256) },
            canAsk: a.canAsk,
            canDecide: a.canDecide,
            myTier: a.myTier,
            whyNot: a.whyNot,
            canDeclare: a.canDeclare,
            rosterNotes: a.rosterNotes,
          };
        },
        editionId,
      ),
    openSignoff: (as, editionId, hashes) =>
      call('OpenSignoff', as, async (o) => signoffOf((await content.openSignoff({ editionId, membersInputSha256: hashOf(hashes.members), publicInputSha256: hashOf(hashes.public) }, o)).signoff), editionId),
    recordSignoffTold: (as, requestId, how) => call('RecordSignoffTold', as, async (o) => signoffOf((await content.recordSignoffTold({ requestId, how: TOLD_HOW[how] }, o)).signoff), requestId),
    declareSignoffAway: (as, editionId, away) =>
      call(
        'DeclareSignoffAway',
        as,
        async (o) => {
          if ('standAside' in away) await content.declareSignoffAway({ editionId, standAside: true }, o);
          else {
            const [year = 0, month = 0, day = 0] = away.until.split('-').map(Number);
            await content.declareSignoffAway({ editionId, standAside: false, awayUntil: { year, month, day } }, o);
          }
        },
        editionId,
      ),
    signOffEdition: (as, requestId, hashes) =>
      call('SignOffEdition', as, async (o) => signoffOf((await content.signOffEdition({ requestId, membersInputSha256: hashOf(hashes.members), publicInputSha256: hashOf(hashes.public) }, o)).signoff), requestId),
    sendBackEdition: (as, requestId, hashes, note) =>
      call(
        'SendBackEdition',
        as,
        async (o) => signoffOf((await content.sendBackEdition({ requestId, membersInputSha256: hashOf(hashes.members), publicInputSha256: hashOf(hashes.public), note }, o)).signoff),
        requestId,
      ),
    listSignoffWaiting: (as) =>
      call('ListSignoffWaiting', as, async (o) => {
        const a = await content.listSignoffWaiting({}, o);
        return { waiting: a.waiting.map((w) => ({ edition: editionOf(w.edition), requestId: w.requestId, tier: w.tier })), rosterNotes: a.rosterNotes };
      }),
    getPublishCheck: (as, editionId) =>
      call(
        'GetPublishCheck',
        as,
        async (o) => {
          const a = await content.getPublishCheck({ editionId }, o);
          return { edition: editionOf(a.edition), finals: a.finals.map(proofOf), ...(a.signoff === undefined ? {} : { signoff: signoffOf(a.signoff) }), ready: a.ready, whyNot: a.whyNot };
        },
        editionId,
      ),
    publishEdition: (as, editionId) => call('PublishEdition', as, async (o) => editionOf((await content.publishEdition({ editionId }, o)).edition), editionId),
    getIssueChecks: (as, editionId) => call('GetIssueChecks', as, async (o) => checksOf(await content.getIssueChecks({ editionId }, o)), editionId),
    tickReportCompared: (as, editionId, compared) =>
      call(
        'TickReportCompared',
        as,
        async (o) => {
          await content.tickReportCompared({ editionId, minutesSha256: hashOf(compared.minutesSha256), reportSha256: hashOf(compared.reportSha256) }, o);
        },
        editionId,
      ),
    getFreezeCheck: (as, editionId) =>
      call(
        'GetFreezeCheck',
        as,
        async (o) => {
          const answer = await content.getFreezeCheck({ editionId }, o);
          return {
            edition: editionOf(answer.edition),
            ...(answer.treasurer ? { treasurer: reportOf(answer.treasurer) } : {}),
            ...(answer.membership ? { membership: statsOf(answer.membership) } : {}),
            hashes: { members: hashOf(answer.membersInputSha256), public: hashOf(answer.publicInputSha256) },
          };
        },
        editionId,
      ),
  };
}

/** R5a: a proof's bytes after the head, as a stream that fails on a break, or on more or fewer bytes than the head said. However it ends, its place is given back. */
function proofBody(messages: AsyncIterator<ReadProofResponse>, size: number, abort: AbortController, log: (line: string) => void, leave: Leave): ReadableStream<Uint8Array> {
  let seen = 0;
  let letGo = false;
  const fail = (controller: ReadableStreamDefaultController<Uint8Array>, code: string) => {
    if (letGo) return;
    log(JSON.stringify({ level: 'error', msg: 'api stream failed', rpc: 'ReadProof', code }));
    abort.abort();
    leave();
    controller.error(new ApiUnavailable('ReadProof'));
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: IteratorResult<ReadProofResponse>;
      try {
        next = await messages.next();
      } catch (error) {
        fail(controller, codeName(ConnectError.from(error).code));
        return;
      }
      if (next.done) {
        if (seen !== size) return fail(controller, 'short');
        leave();
        controller.close();
        return;
      }
      const { part } = next.value;
      if (part.case !== 'chunk') return fail(controller, 'unexpected_message');
      seen += part.value.length;
      if (seen > size) return fail(controller, 'too_long');
      controller.enqueue(part.value);
    },
    cancel() {
      letGo = true;
      abort.abort();
      leaveSoon(leave);
    },
  });
}

const MINUTES_STATES: Record<number, MinutesStateName> = { [MinutesState.MISSING]: 'missing', [MinutesState.WAITING]: 'waiting', [MinutesState.IN]: 'in' };
const REPORT_STATES: Record<number, ReportStateName> = { [ReportState.MISSING]: 'missing', [ReportState.IN]: 'in', [ReportState.COMPARED]: 'compared' };
const FIGURES_STATES: Record<number, FiguresStateName> = { [FiguresState.MISSING]: 'missing', [FiguresState.IN]: 'in' };
/** A state the site cannot read fails the call, as an unknown section does. */
const stateOf = <T>(states: Record<number, T>, value: number, what: string): T => {
  const name = states[value];
  if (name === undefined) throw new ConnectError(`${what} the site cannot read`, Code.DataLoss);
  return name;
};

/** COMPOSE C1: GetIssueChecks' answer as the pages read it. */
const passageOf = (p: AmountPassage): AmountPassage => ({ before: p.before, amount: p.amount, after: p.after, clippedBefore: p.clippedBefore, clippedAfter: p.clippedAfter });

function checksOf(answer: GetIssueChecksResponse): IssueChecks {
  const m = answer.inMinutes;
  const b = answer.balance;
  const c = answer.carriedMembership;
  return {
    edition: editionOf(answer.edition),
    minutes: stateOf(MINUTES_STATES, answer.minutes, 'a minutes state'),
    treasurer: stateOf(REPORT_STATES, answer.treasurer, 'a report state'),
    membership: stateOf(FIGURES_STATES, answer.membership, 'a figures state'),
    figuresWithheld: answer.figuresWithheld,
    newerMinutesWaiting: answer.newerMinutesWaiting,
    ...(answer.report ? { report: reportOf(answer.report) } : {}),
    ...(m
      ? {
          inMinutes: {
            passages: { beginning: m.beginning.map(passageOf), deposits: m.deposits.map(passageOf), checks: m.checks.map(passageOf), ending: m.ending.map(passageOf) },
            minutesSha256: hashOf(m.minutesSha256),
            reportSha256: hashOf(m.reportSha256),
            ticked: m.ticked,
            tickLapsed: m.tickLapsed,
          },
        }
      : {}),
    ...(b ? { balance: { ...(b.earlier ? { earlier: editionOf(b.earlier) } : {}), earlierEndingCents: centsOf(b.earlierEndingCents), beginningCents: centsOf(b.beginningCents) } } : {}),
    ...(c ? { carriedMembership: { ...(c.earlier ? { earlier: editionOf(c.earlier) } : {}), earlierTotal: c.earlierTotal, entered: c.entered, exited: c.exited, total: c.total } } : {}),
  };
}

/** C2-9: the suggested issue as the form holds it. */
function newIssueOf(e: Edition): NewIssue {
  const day = (d: ProtoDate | undefined): string => (d === undefined ? '' : `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`);
  return {
    title: e.title,
    kind: e.kind === EditionKind.XTRA ? 'xtra' : 'regular',
    slug: e.slug,
    volume: e.volume,
    issueNumber: e.issueNumber,
    periodStart: day(e.periodStart),
    periodEnd: day(e.periodEnd),
    ranges: e.calendarRanges.map((r) => ({ start: day(r.start), end: day(r.end) })),
    deadline: day(e.submissionDeadline),
  };
}

/** R2: GetEditionLayout's answer as the pages read it. */
function layoutOf(answer: GetEditionLayoutResponse): EditionLayout {
  return {
    edition: editionOf(answer.edition),
    pieces: answer.pieces.map(pieceOf),
    standing: answer.standing.map(pieceOf),
    pageItems: answer.pageItems.map(itemOf),
    layoutToken: answer.layoutToken,
    standingToken: answer.standingToken,
  };
}

/** Every call fails: the API is switched on but set up wrongly. */
export function unavailableEditor(): EditorApi {
  const fail = (rpc: string) => () => Promise.reject(new ApiUnavailable(rpc));
  return {
    createItem: fail('CreateItem'),
    saveDraft: fail('SaveDraft'),
    markReady: fail('MarkReady'),
    sendBack: fail('SendBack'),
    approve: fail('Approve'),
    publish: fail('Publish'),
    getItemLinks: fail('GetItemLinks'),
    confirmLinks: fail('ConfirmLinks'),
    withdraw: fail('Withdraw'),
    listWorkingItems: fail('ListWorkingItems'),
    officerList: fail('OfficerList'),
    getWorkingItem: fail('GetWorkingItem'),
    listItemHistory: fail('ListItemHistory'),
    previewWorkingItem: fail('PreviewWorkingItem'),
    saveOccurrence: fail('SaveOccurrence'),
    saveSeries: fail('SaveSeries'),
    saveVenue: fail('SaveVenue'),
    offices: fail('GetRoster'),
    officeEvents: fail('ListOccurrences'),
    listOpenEditions: fail('ListOpenEditions'),
    getNextEdition: fail('GetNextEdition'),
    createEdition: fail('SaveEdition'),
    getEditionIssue: fail('GetEditionIssue'),
    freezeEdition: fail('FreezeEdition'),
    getEditionLayout: fail('GetEditionLayout'),
    saveEditionLayout: fail('SaveEditionLayout'),
    saveStandingPieces: fail('SaveStandingPieces'),
    listLayoutPreferences: fail('ListLayoutPreferences'),
    previewLayoutPreference: fail('PreviewLayoutPreference'),
    saveLayoutPreference: fail('SaveLayoutPreference'),
    removeLayoutPreference: fail('RemoveLayoutPreference'),
    buildProof: fail('BuildProof'),
    getProof: fail('GetProof'),
    remakeFinals: fail('RemakeFinals'),
    readProof: fail('ReadProof'),
    getTreasurerReport: fail('GetTreasurerReport'),
    saveTreasurerReport: fail('SaveTreasurerReport'),
    getMembershipStats: fail('GetMembershipStats'),
    saveMembershipStats: fail('SaveMembershipStats'),
    getFreezeCheck: fail('GetFreezeCheck'),
    getIssueChecks: fail('GetIssueChecks'),
    tickReportCompared: fail('TickReportCompared'),
    getSignoff: fail('GetSignoff'),
    openSignoff: fail('OpenSignoff'),
    recordSignoffTold: fail('RecordSignoffTold'),
    declareSignoffAway: fail('DeclareSignoffAway'),
    signOffEdition: fail('SignOffEdition'),
    sendBackEdition: fail('SendBackEdition'),
    listSignoffWaiting: fail('ListSignoffWaiting'),
    getPublishCheck: fail('GetPublishCheck'),
    publishEdition: fail('PublishEdition'),
  };
}

/** The editor client for this environment: none without API_URL, and none in a public-only build (no sign-in at all). */
export function editorFromEnv(env: Record<string, string | undefined>, { publicOnly, log }: { publicOnly: boolean; log: (line: string) => void }): EditorApi | undefined {
  if (publicOnly) return undefined;
  const setup = apiSetup(env);
  if (!setup.enabled) return undefined;
  if ('error' in setup) {
    log(JSON.stringify({ level: 'error', msg: setup.error }));
    return unavailableEditor();
  }
  return grpcEditor(setup.config, log);
}

let editor: { api: EditorApi | undefined } | undefined;

/** One per process, as officerApi() is. */
export function editorApi(): EditorApi | undefined {
  editor ??= { api: editorFromEnv(process.env, { publicOnly: PUBLIC_ONLY, log: apiLog }) };
  return editor.api;
}

/** Who may open the editor's pages: the API also lets the Admin and the Webmaster read the queue (E1). */
const EDITOR_GROUPS = ['nwfl-officers', 'nwfl-admin', 'nwfl-webmaster'];

/** EDITOR E3: whether the person may open the editor's pages at all (what they may write is postingOffices'). */
export function editorAdmits(session: Pick<Session, 'groups'> | undefined): boolean {
  return session !== undefined && session.groups.some((group) => EDITOR_GROUPS.includes(group));
}

/**
 * The token to send for the editor, if any: for an officer's, the Admin's or the Webmaster's live session
 * whose token has more than 30 seconds to live (officerReader's rule, with the Webmaster too). Lapsed when
 * that session or token has run out (sign in again).
 */
export function editorReader(session: Session | undefined, deps: OfficerReaderDeps): { reader: Reader | undefined; lapsed: boolean } {
  if (!editorAdmits(session)) return { reader: undefined, lapsed: false };
  return sessionReader(session, deps);
}
