// THE REDACTION LEAK CONTRACT (REDACT R2a). Random canaries are seeded where
// the redaction policy or a mark withholds them from the public (the public's
// member_name cell tightened back to redact, as 0022 shows names by default):
//   - marked passages: a body (member_phone), a title (member_name), an
//     event's status note (member_address, withheld from members too), a
//     series description (member_phone);
//   - a whole-item mark, and a passage in a category the public policy HIDES;
//   - structured fields: an item's on-behalf-of name (member_name), a private
//     venue's name and link (private_venue), an event's contact office
//     (officer_contact).
// Then EVERY read RPC the port serves is called as each audience, and the
// whole serialized response (the protobuf bytes, unknown fields included) and
// every error is searched. The public must never get a canary; an officer must
// get every one (the positive control: a seed that never reached its place
// would otherwise pass vacuously).
//
//
// A PDF carries the marked canaries too (REDACT R3c): ReadFile's streamed
// bytes are searched as served and with every Flate stream inflated. And
// (LINKS L4) links in every copy of that PDF lead to targets holding the
// marked phone and name: GetLinkTarget must hold them from the public. The
// worker (L3) makes those copies with the real engine, asked (as a buggy
// worker would ask it) to place in the public's copy too the links store.ts
// leaves out of it, so the copy holds them and the read alone must hold them.
//
// The reads are enumerated from the service definitions (every
// NO_SIDE_EFFECTS method of every served service), and a read with no request
// here fails the first test, so a new read RPC cannot ship without joining it.
import { createHash, randomBytes } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { type DescMessage, type DescMethod, type MessageInitShape, fromBinary, toBinary } from '@bufbuild/protobuf';
import { MethodOptions_IdempotencyLevel as Idempotency, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService, ItemVisibility, LayoutSection, PieceSize, VersionStatus } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { NewsletterService } from '../../src/gen/nwfl/mensa/v1/newsletter_pb.js';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import {
  LedgerSubjectKind,
  MarkField,
  MarkSubjectKind,
  RedactionAction,
  RedactionAudience,
  RedactionCategory,
  RedactionPolicyService,
} from '../../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { PicturePlace, PictureSize } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { SERVED_SERVICES } from '../../src/grpc/routes.js';
import { MembershipService } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { MembershipVerifierService, VerificationOutcome } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { type Api, MEMBER, OFFICER, PEOPLE, as, dump, insertId, seenOf, startApi } from '../helpers/api.js';
import { paragraph, publishItem, text } from '../helpers/content.js';
import { live, url, withClient } from '../helpers/pg.js';
import { seedAccount } from '../helpers/standing.js';
import { type Redact, drain } from '../../src/pdf/regenerate.js';
import { redactPdf } from '../../src/pdf/redact.js';
import { textReply } from '../../src/pdf/gate-text.js';
import { storeOriginal } from '../../src/pdf/store.js';
import { indexFile } from '../../src/search/pages.js';
import { extractAll } from '../pdf/extract.js';
import { linesPdf } from '../pdf/fixtures.js';

const canary = (name: string): string => `${name}${randomBytes(6).toString('hex')}`;
const C = {
  phone: canary('phone'),
  name: canary('name'),
  byline: canary('byline'),
  whole: canary('whole'),
  email: canary('email'),
  address: canary('address'),
  description: canary('description'),
  venueName: canary('venuename'),
  venueUrl: canary('venueurl'),
};
const ALIAS = 'hospitality@nwflorida.us';
const RANGE = { from: { year: 2026, month: 11, day: 1 }, to: { year: 2026, month: 11, day: 30 } };
const AGENT = as('agent-token');
/** LINKS L4: links on the public PDF, in every copy of it: one plain, and two whose targets hold marked canaries. */
const LINK = { plain: 'leaklinkplainqqqqqqqqqqqqq', phone: 'leaklinkphoneqqqqqqqqqqqqq', name: 'leaklinknameqqqqqqqqqqqqqq' };

/** A member who changed their name after the check, on a database of its own (the last test). */
const RENAMED = { sub: 'sub-leak-renamed', token: 'leak-renamed-token' };

type Requests = Record<string, () => Array<MessageInitShape<DescMessage>>>;

describe.skipIf(!live)('the redaction leak contract', () => {
  let api: Api;
  const ids: Record<string, string> = {};

  const reads: Record<string, Requests> = {
    'nwfl.mensa.v1.EventService': {
      ListOccurrences: () => [RANGE, { ...RANGE, includeCancelled: true }],
      GetOccurrence: () => [{ id: ids['occurrence'] }, { id: `${ids['series'] as string}:2026-11-15` }],
      ListSeries: () => [{}, { includeInactive: true }],
      ListVenues: () => [{}, { includeInactive: true }],
    },
    'nwfl.mensa.v1.ContentService': {
      ListPublishedItems: () => [{}, { pageSize: 1 }, { pageSize: 50 }],
      GetPublishedItem: () => [{ slug: 'leak-public' }, { slug: 'leak-whole' }, { slug: 'leak-hidden' }],
      GetRoster: () => [{}],
      ListPublishedEditions: () => [{}],
      ListWorkingItems: () => [{}, { states: [] }],
      GetWorkingItem: () => [{ itemId: ids['public'] }, { itemId: ids['whole'] }, { itemId: ids['hidden'] }],
      ListItemHistory: () => [{ itemId: ids['public'] }],
      PreviewWorkingItem: () => [{ itemId: ids['public'] }, { itemId: ids['whole'] }, { itemId: ids['hidden'] }],
      // EDITOR A3b: the links a reviewer checks, through the caller's lens.
      GetItemLinks: () => [{ itemId: ids['public'] }, { itemId: ids['whole'] }, { itemId: ids['hidden'] }],
      ReadFile: () => [{ fileId: ids['publicFile'] }, { fileId: ids['wholeFile'] }],
      GetFileHead: () => [{ fileId: ids['publicFile'] }, { fileId: ids['wholeFile'] }],
      GetLinkTarget: () => [{ linkId: LINK.plain }, { linkId: LINK.phone }, { linkId: LINK.name }],
      // PR2a: the edition picker's list, and the Editor's issue in both audiences (the Admin without the
      // members group is given the public one only).
      ListOpenEditions: () => [{}],
      GetEditionIssue: () => [
        { editionId: ids['edition'], audience: Audience.MEMBERS },
        { editionId: ids['edition'], audience: Audience.PUBLIC },
      ],
      // NEWS-RENDER R2: the Editor's layout, its pieces through the caller's lens (officerItem).
      GetEditionLayout: () => [{ editionId: ids['edition'] }],
      // NEWS-RENDER R5a: a proof job and its PDF, the Editor's and the Admin's only (refused before any lookup to anyone
      // else; test/render/proof.test.ts holds a proof's own canaries).
      GetProof: () => [{ editionId: ids['edition'], jobId: ids['edition'] }],
      ReadProof: () => [{ editionId: ids['edition'], jobId: ids['edition'] }],
      // NEWS-RENDER R3a: the figures (no marked text: marks never anchor on them) and the freeze check.
      GetTreasurerReport: () => [{ editionId: ids['edition'] }],
      GetMembershipStats: () => [{ editionId: ids['edition'] }],
      GetFreezeCheck: () => [{ editionId: ids['edition'] }],
      // COMPOSE C1: what an issue still needs: states, the figures, found or not, and hashes; the minutes' text is read
      // through the members copy's lens and never given back.
      GetIssueChecks: () => [{ editionId: ids['edition'] }],
      // COMPOSE C2: the saved choices, and the order of the edition's pieces with the titles the caller's copy gives.
      ListLayoutPreferences: () => [{}],
      PreviewLayoutPreference: () => [{ editionId: ids['edition'], change: { kind: ContentKind.ARTICLE, section: LayoutSection.FRONT, size: PieceSize.NORMAL } }],
      // COMPOSE C2-9: the last issue's dates and numbers, moved on.
      GetNextEdition: () => [{}],
      // NEWS-RENDER R5b-2: the sign page (its piece list through the members copy's lens, its note to its readers only),
      // the officer home's line, and the publish check.
      GetSignoff: () => [{ editionId: ids['edition'] }],
      ListSignoffWaiting: () => [{}],
      GetPublishCheck: () => [{ editionId: ids['edition'] }],
    },
    'nwfl.mensa.v1.MembershipService': {
      GetMyAccount: () => [{}],
      ListSignupRequests: () => [{}],
      // OFFICER-VERIFY: the queue banner's lookup; this database has no sign-up, so a made-up id.
      GetSignupRequest: () => [{ requestId: '6a1f0c8e-0000-4000-8000-0000000000aa' }],
      ListMembers: () => [{}],
      // MEMBERS-PAGE: one member by id; this database's one member (startApi's sub-member), by the API's id for it.
      GetMember: () => ['sub-member', RENAMED.sub].map((sub) => ({ id: createHash('sha256').update(`nwfl-member:${sub}`, 'utf8').digest('hex') })),
      ListRejectedSignups: () => [{}],
      // PROFILE-ERASE: the Admin's decided sign-ups.
      ListSignupRecords: () => [{}],
    },
    'nwfl.mensa.v1.NewsletterService': {
      ListEditions: () => [{}],
      ListEditionItems: () => [{ editionId: ids['edition'] }],
      GetEditionCalendar: () => [{ editionId: ids['edition'] }],
      GetEditionRoster: () => [{ editionId: ids['edition'] }],
      ExportEdition: () => [{ editionId: ids['edition'], audience: Audience.MEMBERS }],
    },
    'nwfl.mensa.v1.MembershipVerifierService': {
      ListPendingVerifications: () => [{}],
      ListReleasedClaims: () => [{}],
    },
    // L-ITEM: the link checker's only (every audience here is refused); swept like any read.
    'nwfl.mensa.v1.LinkCheckService': {
      ListLinksAwaitingVerdict: () => [{}],
    },
    'nwfl.mensa.v1.ApprovalRuleService': {
      GetApprovalRules: () => [{}],
      ListApprovalRuleChanges: () => [{}],
    },
    'nwfl.mensa.v1.PictureService': {
      GetPictureRule: () => [{}],
      // No picture here: test/pictures/pictures.test.ts holds their own canaries, with a store.
      GetPictureSet: () => [{ itemId: '00000000-0000-4000-8000-00000000abcd' }],
      PreviewPicture: () => [{ pictureId: '00000000-0000-4000-8000-00000000abcd', size: PictureSize.WEBP_512 }],
      GetPlacedPicture: () => [{ place: PicturePlace.HOME }],
      ReadPicture: () => [{ pictureId: '00000000-0000-4000-8000-00000000abcd', size: PictureSize.WEBP_512 }],
    },
    'nwfl.mensa.v1.RedactionPolicyService': {
      GetRedactionPolicy: () => [{}],
      ListRedactionMarks: () => [
        { subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: ids['public'] },
        { subjectKind: MarkSubjectKind.EVENT_OCCURRENCE, subjectId: ids['occurrence'] },
        { subjectKind: MarkSubjectKind.EVENT_SERIES, subjectId: ids['series'] },
      ],
      // The publication ledger (R-LEDGER): read-only, officers only, and swept like a read.
      LedgerAsOf: () =>
        [RedactionAudience.PUBLIC, RedactionAudience.MEMBERS, RedactionAudience.OFFICERS].flatMap((audience) => [
          { subjectKind: LedgerSubjectKind.STORED_FILE, subjectId: ids['publicFile'], audience, at: timestampFromDate(new Date()) },
          { subjectKind: LedgerSubjectKind.STORED_FILE, subjectId: ids['wholeFile'], audience, at: timestampFromDate(new Date()) },
        ]),
      VerifyLedger: () => [{}],
    },
    // ARCHIVE-SEARCH S3: a search for every canary by itself (three to a query, either of them), and for the plain
    // words beside them, whose hits carry titles and snippets. A member finds the canaries the members policy shows.
    'nwfl.mensa.v1.SearchService': {
      Search: () => [
        ...[0, 3, 6].map((at) => ({ query: Object.values(C).slice(at, at + 3).join(' or ') })),
        { query: 'Picnic' },
        { query: 'Rides call Friday' },
        { query: 'Words' },
        { query: 'Mailing or Write' },
      ],
    },
  };

  // Every method that is NOT swept, by name, with why. Every other method of every served service is
  // swept, whatever its idempotency option says, and the two together must be the service
  // definitions exactly (S1): a new RPC fails the first test until it is placed in one or the other.
  const WRITES = new Set([
    // Health carries no content; Watch streams.
    'Health.Check',
    'Health.List',
    'Health.Watch',
    'EventService.SaveSeries',
    'EventService.SaveOccurrence',
    'EventService.SaveVenue',
    'ContentService.CreateItem',
    'ContentService.SaveDraft',
    'ContentService.MarkReady',
    'ContentService.SendBack',
    'ContentService.Approve',
    // EDITOR A1: the second step; its answer is the officer read Approve gives, through the caller's lens.
    'ContentService.Publish',
    // EDITOR A3b: a reviewer's answers on a ready version; its answer is GetItemLinks' list, through the caller's lens.
    'ContentService.ConfirmLinks',
    'ContentService.Withdraw',
    'ContentService.Restore',
    'ContentService.SaveOfficeTerm',
    'ContentService.SaveEdition',
    'ContentService.FreezeEdition',
    // NEWS-RENDER R2: the layout and the standing pieces; their answer is GetEditionLayout's pieces, through the same lens.
    'ContentService.SaveEditionLayout',
    'ContentService.SaveStandingPieces',
    // NEWS-RENDER R5a: queues a proof; its answer is the job (ids, status, counts and warning codes), no issue text.
    'ContentService.BuildProof',
    // NEWS-RENDER R5b-1 fix round 1 (B-3): asks for the finals again; its answer is the finals' jobs, no issue text.
    'ContentService.RemakeFinals',
    // NEWS-RENDER R5b-2: the sign-off's writes and Publish; their answers are a request (ids, hashes, times, turns, a
    // decision whose note goes to its readers only) or an edition, no issue text.
    'ContentService.OpenSignoff',
    'ContentService.RecordSignoffTold',
    'ContentService.DeclareSignoffAway',
    'ContentService.SignOffEdition',
    'ContentService.SendBackEdition',
    'ContentService.PublishEdition',
    // NEWS-RENDER R3a: the figure forms; their answer is the figures as entered, which hold no marked text.
    'ContentService.SaveTreasurerReport',
    'ContentService.SaveMembershipStats',
    // COMPOSE C1-2: the Editor's tick; its answer is empty.
    'ContentService.TickReportCompared',
    // COMPOSE C2: a saved choice; its answer is the choice in fixed words and its office's title. A removal's is empty.
    'ContentService.SaveLayoutPreference',
    'ContentService.RemoveLayoutPreference',
    'MembershipService.SubmitSignup',
    'MembershipService.ApproveSignup',
    'MembershipService.RejectSignup',
    // Takes a late answer off the approvers' list; its answer is empty.
    'MembershipService.MarkLateCheckSeen',
    'MembershipService.RemoveMember',
    'MembershipService.ConfirmMember',
    'MembershipService.GrantAffiliate',
    // MEMBERS-PAGE: the Admin ends a granted guest's officer tools; its answer is the account's standing, no content.
    'MembershipService.RevokeAffiliate',
    'MembershipService.ReopenSignup',
    // PROFILE-ID: an approved member's own two names; no content, no redacted value.
    'MembershipService.UpdateMyProfile',
    // PROFILE-ERASE: the Admin's erasure (two counts back) and number correction (an empty answer); no content.
    'MembershipService.EraseSignup',
    'MembershipService.GiveOfficerToolsBack',
    'MembershipService.CorrectMembershipNumber',
    'MembershipVerifierService.ReportVerification',
    // L-ITEM: the link checker's verdicts; its answer is counts and the addresses it sent, no content.
    'LinkCheckService.RecordLinkVerdicts',
    'RedactionPolicyService.ProposeRedactionChange',
    'RedactionPolicyService.ApproveRedactionChange',
    'RedactionPolicyService.AddRedactionMark',
    'RedactionPolicyService.ProposeMarkRemoval',
    'RedactionPolicyService.ApproveMarkRemoval',
    // SOLO-APPROVE: the Admin's switch; it carries a rule and a reason, no content.
    'ApprovalRuleService.SetApprovalRule',
    // Event pictures: the Admin's switch; two fixed words, no content.
    'PictureService.SetPictureRule',
    // The officers' own words, back to the officer who wrote them; read through the lens (test/pictures/pictures.test.ts).
    'PictureService.AddPicture',
    'PictureService.SavePictureSet',
    // Its answer is empty; that no word of the picture is in its errors or the log either: test/pictures/pictures.test.ts.
    'PictureService.TakeDownPicture',
  ]);
  const rpcName = (method: DescMethod): string => `${method.parent.name}.${method.name}`;
  const allMethods = (): DescMethod[] => SERVED_SERVICES.flatMap((service) => service.methods);
  const readMethods = (): DescMethod[] => allMethods().filter((method) => !WRITES.has(rpcName(method)));

  /** A served PDF's Flate streams, inflated. */
  const inflated = (bytes: Buffer): Buffer[] => {
    const out: Buffer[] = [];
    const text = bytes.toString('latin1');
    for (const m of text.matchAll(/stream\r?\n/g)) {
      const start = m.index + m[0].length;
      const end = text.indexOf('endstream', start);
      if (end < 0) continue;
      try {
        out.push(inflateSync(bytes.subarray(start, end)));
      } catch {
        // Not a Flate stream.
      }
    }
    return out;
  };

  /** Every read (or those of one service), every request: the serialized responses and the errors, by RPC. */
  async function sweep(options: { headers?: Record<string, string> }, only?: string, from: Api = api): Promise<Map<string, Buffer>> {
    const out = new Map<string, Buffer>();
    for (const method of readMethods().filter((m) => only === undefined || m.parent.typeName === only)) {
      const client = from.client(method.parent) as unknown as Record<string, (request: unknown, options: unknown) => Promise<unknown>>;
      const call = client[method.localName] as (request: unknown, options: unknown) => Promise<unknown>;
      const parts: Buffer[] = [];
      for (const request of reads[method.parent.typeName]?.[method.name]?.() ?? []) {
        try {
          // A stream (ReadFile): each message, the PDF it carries with every Flate stream inflated, and its text as pdf.js reads it.
          if (method.methodKind === 'server_streaming') {
            const served: Buffer[] = [];
            for await (const message of call(request, options) as unknown as AsyncIterable<unknown>) {
              served.push(Buffer.from(toBinary(method.output, message as never)));
              parts.push(Buffer.from(dump(message)));
            }
            const pdf = Buffer.concat(
              served.flatMap((bytes) => {
                const part = fromBinary(method.output, bytes) as unknown as { part: { case?: string; value?: unknown } };
                return part.part.case === 'chunk' ? [Buffer.from(part.part.value as Uint8Array)] : [];
              }),
            );
            parts.push(...served, ...inflated(pdf));
            if (pdf.length > 0) parts.push(Buffer.from(await extractAll(pdf)));
            continue;
          }
          const response = await call(request, options);
          parts.push(Buffer.from(toBinary(method.output, response as never)), Buffer.from(dump(response)));
        } catch (error) {
          const connectError = ConnectError.from(error);
          expect([Code.NotFound, Code.Unauthenticated, Code.PermissionDenied], `${method.name}: ${connectError.message}`).toContain(connectError.code);
          parts.push(Buffer.from([connectError.message, dump(connectError.details), dump(connectError.metadata)].join('\n')));
        }
      }
      out.set(`${method.parent.name}.${method.name}`, Buffer.concat(parts));
    }
    return out;
  }

  /** The canaries found, and in which RPCs. */
  const found = (responses: Map<string, Buffer>, needles: Record<string, string>): Record<string, string[]> =>
    Object.fromEntries(
      Object.entries(needles)
        .map(([key, needle]) => [key, [...responses].filter(([, bytes]) => bytes.includes(Buffer.from(needle))).map(([rpc]) => rpc)] as const)
        .filter(([, rpcs]) => rpcs.length > 0),
    );
  const whole = (responses: Map<string, Buffer>): string => Buffer.concat([...responses.values()]).toString('utf8');

  beforeAll(async () => {
    // The sweeps search faster than ten a second: a refused search would read as a search that found nothing.
    api = await startApi('nwfl_leak', { search: { perSecond: 100_000, burst: 100_000 } });
    const { pool } = api;
    const policy = api.client(RedactionPolicyService);
    const office = await insertId(pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    // The group's public contact: an office and its verified role alias, never officer_contact.
    ids['host'] = await insertId(
      pool,
      `INSERT INTO office (slug, title, kind, role_alias, role_alias_verified_on) VALUES ('hospitality', 'Hospitality', 'appointed', $1, '2026-10-01') RETURNING id`,
      [ALIAS],
    );
    ids['edition'] = await insertId(
      pool,
      `INSERT INTO edition (slug, title, kind, period_start, period_end, status) VALUES ('2026-11', 'November 2026', 'regular', '2026-11-01', '2026-11-30', 'collecting') RETURNING id`,
    );
    const edition = ids['edition'];

    const publicPdf = await linesPdf([`Picnic with ${C.name}`, `Rides: call ${C.phone} by Friday.`]);
    const wholePdf = await linesPdf([`Words by ${C.whole}`]);
    ids['public'] = (
      await publishItem(pool, {
        files: [{ objectKey: 'leak-public.pdf', audience: 'public', bytes: publicPdf }],
        slug: 'leak-public',
        officeId: office,
        title: `Picnic with ${C.name}`,
        onBehalfOf: `${C.byline}, guest writer`,
        editionId: edition,
        body: { blocks: [paragraph(text('Rides: call '), text(C.phone), text(' by Friday.'))] },
      })
    ).itemId;
    ids['whole'] = (
      await publishItem(pool, {
        slug: 'leak-whole',
        officeId: office,
        title: 'Remembering a friend',
        editionId: edition,
        body: { blocks: [paragraph(text(`Words by ${C.whole}`))] },
        files: [{ objectKey: 'leak-whole.pdf', audience: 'public', bytes: wholePdf }],
      })
    ).itemId;
    const fileOf = async (key: string) => (await pool.query<{ id: string }>(`SELECT id FROM stored_file WHERE object_key = $1`, [key])).rows[0]!.id;
    ids['publicFile'] = await fileOf('leak-public.pdf');
    ids['wholeFile'] = await fileOf('leak-whole.pdf');
    ids['hidden'] = (await publishItem(pool, { slug: 'leak-hidden', officeId: office, title: 'Mailing list', editionId: edition, body: { blocks: [paragraph(text(`Write to ${C.email}`))] } }))
      .itemId;

    ids['venue'] = await insertId(pool, `INSERT INTO venue (kind, name, area, url, host_office_id) VALUES ('virtual', $1, 'virtual', $2, $3) RETURNING id`, [
      `Room ${C.venueName}`,
      `https://example.org/${C.venueUrl}`,
      ids['host'],
    ]);
    ids['series'] = await insertId(
      pool,
      `INSERT INTO event_series (slug, title, category, recurrence, starts_on, default_start, area, host_office_id, description, default_venue_id)
       VALUES ('leak-coffee', 'Coffee', 'other', 'FREQ=MONTHLY;BYDAY=3SU', '2026-01-18', '10:00', 'bay', $1, $2, $3) RETURNING id`,
      [ids['host'], `Ask for ${C.description}`, ids['venue']],
    );
    ids['occurrence'] = await insertId(
      pool,
      `INSERT INTO event_occurrence (title, starts_at, visibility, venue_id, status_note, detail, owner_office_id) VALUES ('Games night', '2026-11-06T23:00:00Z', 'public', $1, $2, $2, $3) RETURNING id`,
      [ids['venue'], `Meet at ${C.address}`, ids['host']],
    );
    const home = await insertId(pool, `INSERT INTO venue (kind, name, area, host_office_id) VALUES ('member_home', 'A home', 'okaloosa', $1) RETURNING id`, [ids['host']]);
    await pool.query(`INSERT INTO event_occurrence (title, starts_at, visibility, venue_id) VALUES ('Potluck', '2026-11-21T23:00:00Z', 'public', $1)`, [home]);

    const mark = (kind: MarkSubjectKind, subjectId: string, field: MarkField, quote: string, category: RedactionCategory) =>
      policy.addRedactionMark({ subjectKind: kind, subjectId, field, quote, category }, OFFICER);
    await mark(MarkSubjectKind.CONTENT_ITEM, ids['public'], MarkField.BODY, C.phone, RedactionCategory.MEMBER_PHONE);
    await mark(MarkSubjectKind.CONTENT_ITEM, ids['public'], MarkField.TITLE, C.name, RedactionCategory.MEMBER_NAME);
    await mark(MarkSubjectKind.CONTENT_ITEM, ids['whole'], MarkField.UNSPECIFIED, '', RedactionCategory.MEMBER_NAME);
    await mark(MarkSubjectKind.CONTENT_ITEM, ids['hidden'], MarkField.BODY, C.email, RedactionCategory.MEMBER_EMAIL);
    await mark(MarkSubjectKind.EVENT_OCCURRENCE, ids['occurrence'], MarkField.STATUS_NOTE, C.address, RedactionCategory.MEMBER_ADDRESS);
    await mark(MarkSubjectKind.EVENT_SERIES, ids['series'], MarkField.DESCRIPTION, C.description, RedactionCategory.MEMBER_PHONE);
    // A tightening applies at once: the public no longer gets items with a marked email at all.
    await policy.proposeRedactionChange({ audience: RedactionAudience.PUBLIC, category: RedactionCategory.MEMBER_EMAIL, action: RedactionAction.HIDE }, OFFICER);
    // 0022 shows member names to the public by default (the editor, 11-02). The contract tightens the cell back
    // to redact, which applies at once, so the title, whole-item and byline paths stay checked.
    await policy.proposeRedactionChange({ audience: RedactionAudience.PUBLIC, category: RedactionCategory.MEMBER_NAME, action: RedactionAction.REDACT }, OFFICER);
    // The originals, then their copies, made by the real engine as the background job would.
    const storer = { sub: 'sub-officer', groups: ['nwfl-members', 'nwfl-officers'] };
    await storeOriginal(pool, { fileId: ids['publicFile'], bytes: publicPdf, ...storer });
    await storeOriginal(pool, { fileId: ids['wholeFile'], bytes: wholePdf, ...storer });
    // LINKS L4: the links, as the loader (L2) leaves them (written as the superuser), before the copies are made.
    const database = (await pool.query<{ db: string }>(`SELECT current_database() AS db`)).rows[0]!.db;
    const rootUrl = new URL(url as string);
    rootUrl.pathname = `/${database}`;
    const targets: Array<[string, string]> = [[LINK.plain, 'https://club.example/picnic'], [LINK.phone, `https://club.example/call/${C.phone}`], [LINK.name, `https://club.example/host/${C.name}`]];
    /** Each link's box, below the text: one a row. */
    const rect = (n: number): [number, number, number, number] => [72, 500 - 20 * n, 300, 514 - 20 * n];
    await withClient(rootUrl.toString(), async (root) => {
      for (const [n, [id, target]] of targets.entries()) {
        await root.query(
          `INSERT INTO pdf_link (id, file_id, page, rect, url, host, kind, confirm, approval_reference, links_sha256, created_by_sub)
           VALUES ($1, $2, 1, $4, $3, 'club.example', 'web', false, 'LINKS-LEAK', sha256('leak'::bytea), 'system:issue-loader')`,
          [id, ids['publicFile'], target, rect(n)],
        );
        await root.query(`INSERT INTO pdf_link_status (link_id, status, reason, by_sub) VALUES ($1, 'active', 'attached', 'system:issue-loader')`, [id]);
      }
    });
    // The copies, made by the real engine as the worker (L3) makes them: keyed by inputHash v2, holding the links
    // the engine placed (pdf_copy_put's seventh argument). Every copy of the public PDF is asked to place all three.
    const everyLink: Redact = (original, request) => {
      const asked = request.links ?? [];
      const plain = asked.find((link) => link.id === LINK.plain);
      if (plain === undefined) return redactPdf(original, request);
      const links = targets.map(([id], n) => asked.find((link) => link.id === id) ?? { ...plain, id, rect: rect(n) });
      return redactPdf(original, { ...request, links });
    };
    // ARCHIVE-SEARCH S3: and each copy's text indexed, as the worker does after it makes one (the real reader, in this process).
    await drain(api.worker, {
      redact: everyLink,
      index: async (fileId) => void (await indexFile(api.worker, fileId, { text: ({ copy, quotes }) => textReply({ kind: 'text', copy, quotes }) })),
    });
    // Every ready copy of the public PDF holds all three, as the read is to be tested against.
    await withClient(rootUrl.toString(), async (root) => {
      const { rows } = await root.query<{ held: string[] }>(
        `SELECT array_agg(cl.link_id ORDER BY cl.link_id) AS held FROM pdf_copy c LEFT JOIN pdf_copy_link cl USING (file_id, input_hash)
          WHERE c.file_id = $1 AND c.status = 'ready' GROUP BY c.input_hash`,
        [ids['publicFile']],
      );
      expect(rows.length).toBeGreaterThanOrEqual(2);
      for (const row of rows) expect(row.held).toEqual(Object.values(LINK).sort());
    });
  }, 60_000);

  afterAll(async () => {
    await api?.close();
  });

  it('places every method of every served service in the sweep or the write allowlist, exactly once', () => {
    const swept = Object.entries(reads).flatMap(([service, methods]) => Object.keys(methods).map((name) => `${service.split('.').at(-1) as string}.${name}`));
    expect(swept.filter((name) => WRITES.has(name))).toEqual([]);
    expect([...swept, ...WRITES].sort()).toEqual(allMethods().map(rpcName).sort());
    const uncovered = readMethods().filter((method) => (reads[method.parent.typeName]?.[method.name]?.() ?? []).length === 0);
    expect(uncovered.map(rpcName)).toEqual([]);
  });

  it('sweeps every side-effect-free method, so the allowlist holds no read', () => {
    expect(allMethods().filter((method) => method.idempotency === Idempotency.NO_SIDE_EFFECTS && WRITES.has(rpcName(method))).map(rpcName)).toEqual([]);
  });

  it('gives the public no canary, in any read RPC or error', async () => {
    const responses = await sweep({});
    expect(responses.size).toBeGreaterThanOrEqual(20);
    expect(found(responses, C)).toEqual({});
    expect(whole(responses)).toContain('[withheld]');
    // The public was served the PDF itself (a redacted copy), not only "not ready".
    expect(responses.get('ContentService.ReadFile')?.includes('%PDF-')).toBe(true);
  });

  it('serves an officer the PDF with its canaries: the PDF positive control', async () => {
    const files = await sweep(OFFICER, 'nwfl.mensa.v1.ContentService');
    expect(found(new Map([['ReadFile', files.get('ContentService.ReadFile') as Buffer]]), { name: C.name, phone: C.phone, whole: C.whole })).toEqual({
      name: ['ReadFile'],
      phone: ['ReadFile'],
      whole: ['ReadFile'],
    });
  });

  it('never gives the public a length-revealing mask', async () => {
    expect(whole(await sweep({}))).not.toMatch(/█|\*{3,}|x{5,}/);
  });

  it('resolves the plain link for the public, and the held ones for a member, whose policy shows them (the link positive control)', async () => {
    const content = api.client(ContentService);
    expect((await content.getLinkTarget({ linkId: LINK.plain })).url).toBe('https://club.example/picnic');
    for (const id of [LINK.phone, LINK.name]) await expect(content.getLinkTarget({ linkId: id }), id).rejects.toMatchObject({ code: Code.NotFound });
    const swept = found(await sweep(MEMBER, 'nwfl.mensa.v1.ContentService'), { phone: C.phone, name: C.name });
    expect(swept['phone']).toContain('ContentService.GetLinkTarget');
    expect(swept['name']).toContain('ContentService.GetLinkTarget');
  });

  // ARCHIVE-SEARCH S3: the search positive control. The sweep's searches do find the seeded text: a member is given the
  // phone and the name, in a news item and on a page of the PDF; the public the same hits without either.
  it('finds the marked item and its PDF by search: with the canaries for a member, and without them for the public', async () => {
    const search = api.client(SearchService);
    const kinds = (response: { hits: Array<{ hit: { case?: string } }> }): string[] => [...new Set(response.hits.map((hit) => hit.hit.case as string))].sort();
    const member = await search.search({ query: C.phone }, MEMBER);
    expect(kinds(member)).toEqual(['issuePage', 'newsItem']);
    expect(dump(member)).toContain(C.phone);
    expect((await search.search({ query: C.phone })).hits).toEqual([]);
    const open = await search.search({ query: 'Rides' });
    expect(kinds(open)).toEqual(['issuePage', 'newsItem']);
    expect(found(new Map([['Search', Buffer.from(dump(open))]]), C)).toEqual({});
    expect(dump(await search.search({ query: 'Rides' }, MEMBER))).toContain(C.phone);
    // The item hidden from the public by the email policy, and the one a whole-item mark withholds: no hit at all.
    expect((await search.search({ query: 'Mailing or Write' })).hits).toEqual([]);
    expect((await search.search({ query: 'Words' })).hits).toEqual([]);
  });

  it('gives a member what the members policy shows, and not a member’s address', async () => {
    const responses = await sweep(MEMBER);
    const { address, ...shown } = C;
    expect(Object.keys(found(responses, shown)).sort()).toEqual(Object.keys(shown).sort());
    expect(found(responses, { address })).toEqual({});
  });

  it('gives an officer every canary and the event contact: the positive control', async () => {
    const responses = await sweep(OFFICER);
    expect(Object.keys(found(responses, C)).sort()).toEqual(Object.keys(C).sort());
    expect(found(await sweep(OFFICER, 'nwfl.mensa.v1.EventService'), { host: ids['host'] as string })).not.toEqual({});
  });

  // EDITOR E1: the Admin and the Webmaster without the officers group read through the public's lens, and reach
  // GetWorkingItem, PreviewWorkingItem and the send-back note: nothing the public's lens withholds may reach them.
  it.each([
    ['the Admin without the officers group', as('lone-admin-token')],
    ['the Webmaster without the officers group', as('lone-webmaster-token')],
  ])('gives %s (the public\'s audience) no canary, in any read RPC or error', async (_who, who) => {
    const responses = await sweep(who);
    expect(responses.get('ContentService.PreviewWorkingItem')?.length).toBeGreaterThan(0);
    expect(found(responses, C)).toEqual({});
  });

  it('gives the newsletter agent (members) no member’s address, and the members canaries', async () => {
    const responses = await sweep(AGENT, 'nwfl.mensa.v1.NewsletterService');
    const { address, ...shown } = C;
    expect(found(responses, { address })).toEqual({});
    // No newsletter read carries an item's on-behalf-of name; every other members canary reaches the agent.
    expect(Object.keys(found(responses, shown)).sort()).toEqual(['description', 'email', 'name', 'phone', 'venueName', 'venueUrl', 'whole']);
  });

  it('keeps every canary out of the PUBLIC export', async () => {
    const exported = await api.client(NewsletterService).exportEdition({ editionId: ids['edition'] as string, audience: Audience.PUBLIC }, AGENT);
    const bytes = new Map([['ExportEdition', Buffer.from(toBinary(NewsletterService.method.exportEdition.output, exported))]]);
    expect(found(bytes, C)).toEqual({});
    expect(exported.contentJson).toContain('[withheld]');
  });

  // EDITOR A3b: the link gate's writes answer with words too. A ready piece whose printed URL carries the
  // marked phone canary, answered no by an officer: Approve's refusal and ConfirmLinks' answer, for every
  // audience, hold no canary unless the caller's lens shows it (the officer, the positive control).
  it("keeps every canary out of the link gate's refusals and answers, but for an officer", async () => {
    const content = api.client(ContentService);
    const PUB = as('pub-token');
    const office = (await api.pool.query<{ id: string }>(`SELECT id FROM office WHERE slug = 'publications'`)).rows[0]!.id;
    const item = (await content.createItem({ kind: ContentKind.ARTICLE, officeId: office, slug: 'leak-gate', title: 'Rides' }, PUB)).item!;
    const ring = `https://example.org/ring/${C.phone}`;
    await content.saveDraft({ itemId: item.id, title: 'Rides', summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: `Rides: ${ring} or https://example.org/rides.` }, PUB);
    const contentHash = (await content.markReady({ itemId: item.id }, PUB)).item!.working!.contentHash;
    await api.client(RedactionPolicyService).addRedactionMark(
      { subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: item.id, field: MarkField.BODY, quote: C.phone, category: RedactionCategory.MEMBER_PHONE },
      OFFICER,
    );
    const officerList = await content.getItemLinks({ itemId: item.id }, OFFICER);
    await content.confirmLinks({ itemId: item.id, linksSha256: officerList.linksSha256, answers: [{ url: ring, yes: false }] }, OFFICER);
    // A3B-HARDEN: Publish checks the status first, so its refusal is swept on a second piece with the same
    // marked phone, cleared by an officer (both links answered yes).
    const cleared = (await content.createItem({ kind: ContentKind.ARTICLE, officeId: office, slug: 'leak-gate-cleared', title: 'Rides' }, PUB)).item!;
    await content.saveDraft({ itemId: cleared.id, title: 'Rides', summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: `Rides: ${ring} or https://example.org/rides.` }, PUB);
    const clearedHash = (await content.markReady({ itemId: cleared.id }, PUB)).item!.working!.contentHash;
    await api.client(RedactionPolicyService).addRedactionMark(
      { subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: cleared.id, field: MarkField.BODY, quote: C.phone, category: RedactionCategory.MEMBER_PHONE },
      OFFICER,
    );
    const clearedList = await content.getItemLinks({ itemId: cleared.id }, OFFICER);
    await content.confirmLinks({ itemId: cleared.id, linksSha256: clearedList.linksSha256, answers: clearedList.links.map((link) => ({ url: link.url, yes: true })) }, OFFICER);
    expect((await content.approve({ itemId: cleared.id, contentHash: clearedHash }, OFFICER)).item!.working!.status).toBe(VersionStatus.CLEARED);
    /** Approve's refusal, ConfirmLinks' answer (or refusal) and Publish's refusal for one caller, by RPC. */
    const gate = async (who: { headers?: Record<string, string> }): Promise<Map<string, Buffer>> => {
      const said = async (call: () => Promise<unknown>): Promise<Buffer> => {
        try {
          return Buffer.from(dump(await call()));
        } catch (error) {
          const connectError = ConnectError.from(error);
          return Buffer.from([connectError.message, dump(connectError.details), dump(connectError.metadata)].join('\n'));
        }
      };
      const linksSha256 = await content.getItemLinks({ itemId: item.id }, who).then(
        (list) => list.linksSha256,
        () => new Uint8Array(),
      );
      return new Map([
        ['ContentService.Approve', await said(() => content.approve({ itemId: item.id, contentHash }, who))],
        ['ContentService.ConfirmLinks', await said(() => content.confirmLinks({ itemId: item.id, linksSha256, answers: [{ url: 'https://example.org/not-here', yes: true }] }, who))],
        ['ContentService.Publish', await said(() => content.publish({ itemId: cleared.id, contentHash: clearedHash }, who))],
      ]);
    };
    for (const who of [{}, MEMBER, AGENT, as('lone-admin-token'), as('lone-webmaster-token')]) expect(found(await gate(who), C), JSON.stringify(who)).toEqual({});
    // A3B-HARDEN: part of this version is withheld from the Admin and the Webmaster without the officers group, so
    // they are refused, in words that say only that.
    for (const who of [as('lone-admin-token'), as('lone-webmaster-token')]) {
      const said = await gate(who);
      expect(said.get('ContentService.Approve')?.toString()).toContain('part of this item is withheld from you; an officer who can see all of it must approve it');
      expect(said.get('ContentService.ConfirmLinks')?.toString()).toContain('part of this item is withheld from you; an officer who can see all of it must check its links');
      expect(said.get('ContentService.Publish')?.toString()).toContain('part of this item is withheld from you; an officer who can see all of it must publish it');
    }
    expect(found(await gate(OFFICER), C)).toEqual({ phone: ['ContentService.Approve', 'ContentService.ConfirmLinks'] });
  });

  // Last: it tightens the public officer_contact cell, which must change none of this.
  it('shows the public each event’s host office and its verified role alias, whatever officer_contact says', async () => {
    await api.client(RedactionPolicyService).proposeRedactionChange(
      { audience: RedactionAudience.PUBLIC, category: RedactionCategory.OFFICER_CONTACT, action: RedactionAction.HIDE },
      OFFICER,
    );
    const host = ids['host'] as string;
    const events = await sweep({}, 'nwfl.mensa.v1.EventService');
    expect(found(events, { host })).toEqual({
      host: ['EventService.ListOccurrences', 'EventService.GetOccurrence', 'EventService.ListSeries', 'EventService.ListVenues'],
    });
    const roster = dump(await api.client(ContentService).getRoster({}));
    expect(roster).toContain('Hospitality');
    expect(roster).toContain(ALIAS);
    const exported = await api.client(NewsletterService).exportEdition({ editionId: ids['edition'] as string, audience: Audience.PUBLIC }, AGENT);
    expect(exported.contentJson).toContain(`(contact ${ALIAS})`);
  });

  // The answers about sign-ups, filled: the other tests' database has none. The officer check is on, so all of them are given.
  it('gives a sign-up\'s earlier name, its late answer and the email of an earlier claim to those they are for, and to no one else', async () => {
    const M = { earlier: canary('Earlier'), late: canary('late'), claimEmail: canary('claim'), typed: canary('Typed') };
    const people = await startApi('nwfl_leak_people', { officerVerify: true });
    try {
      const CHAPTER = 'Northwest Florida Mensa';
      for (const sub of ['sub-admin', 'sub-approver', 'sub-leak-approver']) await seedAccount(people.pool, { sub, check: { localGroup: CHAPTER } });
      PEOPLE['leak-approver-token'] = { client: 'site', subject: 'sub-leak-approver', groups: ['nwfl-members', 'nwfl-membership-approvers'], scopes: [] };
      const membership = people.client(MembershipService);
      const verifier = people.client(MembershipVerifierService);
      const signUp = async (token: string, subject: string, firstName: string, email: string, number: string) => {
        PEOPLE[token] = { client: 'site', subject, groups: ['nwfl-users'], scopes: [], name: 'Signin Sample', email };
        return (await membership.submitSignup({ firstName, lastName: 'Sample', membershipNumber: number }, as(token))).requestId;
      };
      const approver = as('approver-token');
      const first = await signUp(RENAMED.token, RENAMED.sub, M.earlier, `${M.claimEmail}@example.org`, '440001');
      await verifier.reportVerification({ requestId: first, outcome: VerificationOutcome.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true }, as('verifier-token'));
      await membership.approveSignup({ requestId: first }, approver);
      await membership.updateMyProfile({ firstName: 'Plain', lastName: 'Sample' }, as(RENAMED.token));
      const second = await signUp('leak-second-token', 'sub-leak-second', M.typed, 'second@example.org', '440001');
      await verifier.reportVerification({ requestId: second, outcome: VerificationOutcome.DUPLICATE_CLAIM, conflictingRequestId: first }, as('verifier-token'));
      const third = await signUp('leak-third-token', 'sub-leak-third', 'Tess', 'third@example.org', '440003');
      await people.pool.query(`UPDATE signup_request SET created_at = created_at - interval '25 hours' WHERE id = $1`, [third]);
      await membership.approveSignup({ requestId: third, confirmedWarning: true, seen: await seenOf(people, third) }, approver);
      await verifier.reportVerification({ requestId: third, outcome: VerificationOutcome.VERIFIED_OTHER_GROUP, localGroup: `${M.late} Mensa` }, as('verifier-token'));

      const got = async (options: { headers?: Record<string, string> }) => found(await sweep(options, MembershipService.typeName, people), M);
      const queue = 'MembershipService.ListSignupRequests';
      const members = ['MembershipService.ListMembers', 'MembershipService.GetMember'];
      const records = 'MembershipService.ListSignupRecords';
      expect(await got({})).toEqual({});
      expect(await got(MEMBER)).toEqual({});
      expect(await got(OFFICER)).toEqual({});
      // Their own: what they typed, never a later answer about them, nor that an earlier name is kept.
      expect(await got(as(RENAMED.token))).toEqual({});
      expect(await got(as('leak-third-token'))).toEqual({});
      // An approver: the queue whole, but for the earlier name.
      expect(await got(as('leak-approver-token'))).toEqual({ late: [queue], claimEmail: [queue, ...members], typed: [queue] });
      // The Membership Officer and the Admin: that too, on the queue and on the member; the records are the Admin's alone.
      expect(await got(approver)).toEqual({ earlier: [queue, 'MembershipService.GetMember'], late: [queue], claimEmail: [queue, ...members], typed: [queue] });
      expect(await got(as('admin-token'))).toEqual({ earlier: [queue, 'MembershipService.GetMember', records], late: [queue], claimEmail: [queue, ...members, records], typed: [queue] });
    } finally {
      for (const token of Object.keys(PEOPLE).filter((t) => t.startsWith('leak-'))) delete PEOPLE[token];
      await people.close();
    }
  }, 60_000);
});
