// OFFICER-VERIFY end to end, with the switch on: an officer power needs member standing as well as its
// group. For every RPC that checks a power, a token holding EVERY power group but no member standing
// gets exactly what a powerless caller gets (the same code, or the same answer), and the same groups
// WITH standing get something else, so each row proves the power is real and is withheld. Switched off
// (the default), the unverified holder keeps every power, as before. Every name is made up.
//
// Every call the API serves is placed in one of two lists, once: ROWS, tested here, or NO_POWER, where an office gives
// no power, each with the reason.
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TokenVerifier, VerifiedToken } from '../../src/auth/caller.js';
import { ApprovalRule, ApprovalRuleService, ApprovalScope } from '../../src/gen/nwfl/mensa/v1/approval_pb.js';
import { PictureNamesRule, PicturePeopleRule, PicturePlace, PictureService, PictureSize } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService, SignoffHow } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { Area, EventCategory, EventService, EventVisibility, OccurrenceStatus, VenueKind } from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import { Health } from '../../src/gen/grpc/health/v1/health_pb.js';
import { LinkCheckService } from '../../src/gen/nwfl/mensa/v1/link_check_pb.js';
import { CorrectionReason, MembershipService } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { MembershipVerifierService } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { NewsletterService } from '../../src/gen/nwfl/mensa/v1/newsletter_pb.js';
import {
  LedgerSubjectKind,
  MarkField,
  MarkSubjectKind,
  RedactionAction,
  RedactionAudience,
  RedactionCategory,
  RedactionPolicyService,
} from '../../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { SERVED_SERVICES } from '../../src/grpc/routes.js';
import { storeOriginal } from '../../src/pdf/store.js';
import { backfillItems } from '../../src/search/backfill.js';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { type Api, insertId, startApi } from '../helpers/api.js';
import { membersSpan, paragraph, publishItem, text } from '../helpers/content.js';
import { live, url, withClient } from '../helpers/pg.js';
import { enterPicture, openSets, storedPicture } from '../helpers/picture-sets.js';
import { makeSignoffCopies } from '../helpers/signoff-copies.js';
import { seedAccount } from '../helpers/standing.js';
import { linesPdf } from '../pdf/fixtures.js';

/** Every group with a power (groups.ts isPowerGroup), plus the enrolee group. */
const ALL_POWERS = [
  'nwfl-members',
  'nwfl-officers',
  'nwfl-admin',
  'nwfl-webmaster',
  'nwfl-membership-approvers',
  'nwfl-office-publications',
  'nwfl-office-editor',
  'nwfl-office-membership',
  'nwfl-office-member-at-large',
];
/** The groups of someone who signs an issue off: whoever holds the Editor's or the Publications Officer's seat may not. */
const SIGNER = ['nwfl-members', 'nwfl-officers', 'nwfl-office-member-at-large'];
const person = (subject: string, groups: string[]): VerifiedToken => ({ client: 'site', subject, groups, scopes: [], name: 'Robin Madeup', email: `${subject}@example.org` });
const PEOPLE: Record<string, VerifiedToken> = {
  // Every power, no member_account row.
  unverified: person('sub-ov-unverified', ALL_POWERS),
  // Every power, a verified member.
  verified: person('sub-ov-verified', ALL_POWERS),
  // Every power, an affiliate (Admin-granted standing) the check confirmed in full: keeps the powers.
  // One the check did not confirm reads as a member, with none.
  affiliate: person('sub-ov-affiliate', ALL_POWERS),
  affiliateUnchecked: person('sub-ov-affiliate-unchecked', ALL_POWERS),
  // Fix round 3 (S1): a chapter member whose first name the check did not confirm.
  unnamed: person('sub-ov-unnamed', ALL_POWERS),
  // A member with standing and no power group: what a holder whose powers are withheld must equal.
  plainMember: person('sub-ov-plain-member', ['nwfl-members']),
  // Every power, a guest member (another local group): option (a), no power.
  guest: person('sub-ov-guest', ALL_POWERS),
  // Every power, a member approved with no local group reported: no power.
  unconfirmed: person('sub-ov-unconfirmed', ALL_POWERS),
  // Every power, a member whose verification lapsed (13 months): withheld again.
  lapsed: person('sub-ov-lapsed', ALL_POWERS),
  // No power at all, no standing: the yardstick.
  powerless: person('sub-ov-powerless', ['nwfl-members']),
};
// Asks for the sign-offs, so that nobody above has asked for one.
PEOPLE['opener'] = person('sub-ov-opener', ALL_POWERS);
for (const who of ['unverified', 'verified', 'affiliateUnchecked', 'unnamed', 'guest', 'lapsed']) PEOPLE[`${who}Signer`] = person((PEOPLE[who] as VerifiedToken).subject, SIGNER);
const verifier: TokenVerifier = {
  verify: (token) => {
    const found = PEOPLE[token];
    return found === undefined ? Promise.reject(new Error('unknown token')) : Promise.resolve(found);
  },
};
type Who = keyof typeof PEOPLE;
const as = (token: Who): { headers: Record<string, string> } => ({ headers: { authorization: `Bearer ${token}` } });
const OTHER = '0b6c1e5a-3d2f-4a8b-9c7d-1e2f3a4b5c6d';

/** What a call gives: its error code by name, or its answer as JSON (bigints and bytes made plain). */
async function outcome(call: () => Promise<unknown>): Promise<string> {
  try {
    const answer = await call();
    return `ok ${JSON.stringify(answer, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value instanceof Uint8Array ? [...value] : value))}`;
  } catch (error) {
    return Code[ConnectError.from(error).code];
  }
}

describe.skipIf(!live)('OFFICER-VERIFY: every officer power needs member standing, switched on', () => {
  let api: Api;
  let off: Api;
  let item: string;
  let publications: string;
  let pictureSet: string;
  /** What the reads ask for: each is there for members or officers only, or is given to an officer in full. */
  const there = { file: '', link: 'verifyaaaaaaaaaaaaaaaaaaaa', series: '', event: '', picture: '', withdrawn: '', issue: '' };

  beforeAll(async () => {
    api = await startApi('nwfl_officer_verify', { verifier, officerVerify: true });
    off = await startApi('nwfl_officer_verify_off', { verifier });
    for (const db of [api, off]) {
      // Chapter or guest by the group the approved sign-up's check reported (decided when read, auth/standing.ts).
      await seedAccount(db.pool, { sub: 'sub-ov-opener', route: 'invite', check: { localGroup: 'Northwest Florida Mensa' } });
      await seedAccount(db.pool, { sub: 'sub-ov-verified', route: 'invite', check: { localGroup: 'Northwest Florida Mensa' } });
      await seedAccount(db.pool, { sub: 'sub-ov-guest', route: 'invite', check: { localGroup: 'Boston Mensa' } });
      await seedAccount(db.pool, { sub: 'sub-ov-unconfirmed', check: { verification: 'verified_local' } });
      await seedAccount(db.pool, { sub: 'sub-ov-lapsed', route: 'invite', verifiedOn: '2025-08-01', check: { localGroup: 'Northwest Florida Mensa' } });
      await seedAccount(db.pool, { sub: 'sub-ov-affiliate', status: 'affiliate', route: 'admin_grant', check: { verification: 'verified_other_group', localGroup: 'Boston Mensa' } });
      await seedAccount(db.pool, { sub: 'sub-ov-affiliate-unchecked', status: 'affiliate', route: 'admin_grant' });
      await seedAccount(db.pool, { sub: 'sub-ov-plain-member' });
      await seedAccount(db.pool, { sub: 'sub-ov-unnamed', route: 'invite', check: { localGroup: 'Northwest Florida Mensa', firstNameMatched: false } });
    }
    publications = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    await api.pool.query(`INSERT INTO office (slug, title, kind) VALUES ('editor', 'Newsletter Editor', 'appointed'), ('membership', 'Membership Officer', 'appointed')`);
    item = (await publishItem(api.pool, { slug: 'report', officeId: publications, title: 'Report', body: { blocks: [paragraph(text('Call 850-555-0143.'))] } })).itemId;
    await publishItem(api.pool, { slug: 'board-only', officeId: publications, visibility: 'officers', title: 'Board only', body: { blocks: [paragraph(text('For the board, line by line.'))] } });
    await publishItem(api.pool, { slug: 'members-note', officeId: publications, visibility: 'members', title: 'Members note', body: { blocks: [paragraph(membersSpan('Members only line.'))] } });
    await openSets(api.db);
    pictureSet = (await api.client(ContentService).createItem({ kind: ContentKind.PICTURE_SET, officeId: publications, slug: 'ov-pictures', title: 'Pictures' }, as('verified'))).item!.id;
    // A file with a phone number that the policy keeps from the public: an officer is given the original.
    const bytes = await linesPdf(['Rides: call 850-555-0144 by Friday.']);
    const filed = await publishItem(api.pool, { slug: 'with-file', officeId: publications, title: 'Rides', body: { blocks: [paragraph(text('Rides: call 850-555-0144.'))] }, files: [{ objectKey: 'ov-rides.pdf', audience: 'public', bytes }] });
    there.file = (await api.pool.query<{ id: string }>(`SELECT id FROM stored_file WHERE object_key = 'ov-rides.pdf'`)).rows[0]!.id;
    await api.client(RedactionPolicyService).addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: filed.itemId, field: MarkField.BODY, quote: '850-555-0144', category: RedactionCategory.MEMBER_PHONE }, as('verified'));
    await storeOriginal(api.pool, { fileId: there.file, bytes, sub: 'sub-ov-verified', groups: ALL_POWERS });
    there.withdrawn = (await publishItem(api.pool, { slug: 'comes-and-goes', officeId: publications, title: 'Comes and goes', body: { blocks: [paragraph(text('Here today.'))] } })).itemId;
    there.series = await insertId(api.pool, `INSERT INTO event_series (slug, title, category, recurrence, starts_on, default_start, area, visibility) VALUES ('ov-members', 'Members walk', 'other', 'FREQ=WEEKLY;BYDAY=TH', '2026-11-05', '10:00', 'bay', 'members') RETURNING id`);
    const venue = await insertId(api.pool, `INSERT INTO venue (kind, name, business_address, area) VALUES ('business', 'Members grill', '2 Example Way', 'bay') RETURNING id`);
    there.event = await insertId(api.pool, `INSERT INTO event_occurrence (title, starts_at, visibility, venue_id, owner_office_id) VALUES ('Members evening', '2026-11-12T23:00:00Z', 'members', $1, $2) RETURNING id`, [venue, publications]);
    there.issue = await insertId(api.pool, `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ('2036-01', 80, 1, 'Made-up issue', 'regular', '2036-01-01', '2036-02-29', 'collecting') RETURNING id`);
    // A published set for members, with its one picture on Home.
    const shown = (await api.client(ContentService).createItem({ kind: ContentKind.PICTURE_SET, officeId: publications, slug: 'ov-shown', title: 'Shown' }, as('verified'))).item!.id;
    there.picture = await storedPicture(api.pool, shown);
    await enterPicture(api.pool, shown, there.picture, 1, { audience: 'members' });
    await api.pool.query(`INSERT INTO picture_place (version_id, picture_id, place) SELECT working_version_id, $2, 'home' FROM content_item WHERE id = $1`, [shown, there.picture]);
    // The index of the search, over the pieces above: the members' note has its line in it.
    await backfillItems(api.pool);
    // A link in that file that was turned off, and the set's publication: as the loader and the workflow leave them.
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    await withClient(target.toString(), async (root) => {
      await root.query(
        `INSERT INTO pdf_link (id, file_id, page, rect, url, host, kind, confirm, approval_reference, links_sha256, created_by_sub)
         VALUES ($1, $2, 1, '{72, 500, 300, 514}', 'https://club.example/rides', 'club.example', 'web', false, 'LINKS-OV', sha256('ov'::bytea), 'system:issue-loader')`,
        [there.link, there.file],
      );
      await root.query(`INSERT INTO pdf_link_status (link_id, status, reason, by_sub) VALUES ($1, 'disabled', 'attached', 'system:issue-loader')`, [there.link]);
      await root.query(`SET session_replication_role = replica`);
      await root.query(
        `UPDATE content_version v SET status = 'approved', visibility = 'members', content_hash = sha256('x'), ready_at = now(), approved_at = now(), approved_by_sub = 'sub-x', approval_kind = 'normal',
           approval_rule = 'two_person', public_ast = '{}', published_at = now(), published_by_sub = 'sub-y' FROM content_item i WHERE i.id = $1 AND v.id = i.working_version_id`,
        [shown],
      );
      await root.query(`UPDATE content_item SET state = 'published', live_version_id = working_version_id, working_version_id = NULL WHERE id = $1`, [shown]);
    });
  });

  afterAll(async () => {
    await api?.close();
    await off?.close();
  });

  const content = () => api.client(ContentService);
  const events = () => api.client(EventService);
  const redaction = () => api.client(RedactionPolicyService);
  const membership = () => api.client(MembershipService);
  const approval = () => api.client(ApprovalRuleService);
  const pictures = () => api.client(PictureService);
  const NOVEMBER = { from: { year: 2026, month: 11, day: 1 }, to: { year: 2026, month: 11, day: 30 } };
  const spot = { editionId: OTHER, change: {} };
  /** The parts of a streamed answer. */
  const parts = async <T>(stream: AsyncIterable<T>): Promise<T[]> => {
    const all: T[] = [];
    for await (const part of stream) all.push(part);
    return all;
  };
  /** A sign-off asked for just now, its copies made, and how to answer it. */
  const askedFor = async () => {
    const { membersInputSha256, publicInputSha256 } = await content().getFreezeCheck({ editionId: there.issue }, as('opener'));
    const pair = { membersInputSha256, publicInputSha256 };
    const { signoff } = await content().openSignoff({ editionId: there.issue, ...pair }, as('opener'));
    await makeSignoffCopies(there.issue);
    return { requestId: signoff!.id, ...pair };
  };
  /** The same person as a signer; the powerless and the plain member have no such seat. */
  const signer = (who: Who) => as(PEOPLE[`${who}Signer`] === undefined ? who : `${who}Signer`);
  // eslint-disable-next-line @typescript-eslint/require-await -- one message, already made
  async function* headOf(itemId: string) {
    yield { part: { case: 'head' as const, value: { itemId, sizeBytes: 10n, sha256: new Uint8Array(32) } } };
  }
  const series = () => ({
    slug: 'ov-lunch',
    title: 'Lunch',
    category: EventCategory.LUNCH,
    recurrence: 'FREQ=WEEKLY;BYDAY=WE',
    startsOn: { year: 2026, month: 11, day: 4 },
    defaultStart: { hours: 11, minutes: 30 },
    defaultDurationMinutes: 90,
    area: Area.BAY,
    hostOfficeId: publications,
    visibility: EventVisibility.PUBLIC,
  });
  const occurrence = () => ({
    title: 'One-off',
    startsAt: timestampFromDate(new Date('2026-11-20T17:00:00Z')),
    status: OccurrenceStatus.SCHEDULED,
    visibility: EventVisibility.PUBLIC,
    ownerOfficeId: publications,
  });
  const edition = { slug: 'ov-2027-02', title: 'Issue', kind: EditionKind.REGULAR, periodStart: { year: 2027, month: 2, day: 1 }, periodEnd: { year: 2027, month: 3, day: 31 } };

  // Each row: the RPC (by service and method), called the same way for each person.
  const ROWS: Array<[string, (who: Who) => Promise<unknown>]> = [
    // Reads at the officers audience (caller.ts audienceFor).
    ['ContentService.ListPublishedItems (audience)', (who) => content().listPublishedItems({}, as(who))],
    // approval/service.ts: requireOfficerOrAdmin, requireAdmin.
    ['ApprovalRuleService.GetApprovalRules', (who) => approval().getApprovalRules({}, as(who))],
    ['ApprovalRuleService.ListApprovalRuleChanges', (who) => approval().listApprovalRuleChanges({}, as(who))],
    ['ApprovalRuleService.SetApprovalRule', (who) => approval().setApprovalRule({ scope: ApprovalScope.CONTENT, rule: ApprovalRule.ONE_APPROVER, reason: 'away' }, as(who))],
    // The audience's other reads: what is for members or officers, or given to an officer in full.
    ['ContentService.GetPublishedItem', (who) => content().getPublishedItem({ slug: 'board-only' }, as(who))],
    ['ContentService.ReadFile', (who) => parts(content().readFile({ fileId: there.file }, as(who)))],
    ['ContentService.GetFileHead', (who) => content().getFileHead({ fileId: there.file }, as(who))],
    ['ContentService.GetLinkTarget', (who) => content().getLinkTarget({ linkId: there.link }, as(who))],
    ['EventService.ListOccurrences', (who) => events().listOccurrences(NOVEMBER, as(who))],
    ['EventService.GetOccurrence', (who) => events().getOccurrence({ id: there.event }, as(who))],
    ['EventService.ListSeries', (who) => events().listSeries({}, as(who))],
    ['EventService.ListVenues', (who) => events().listVenues({}, as(who))],
    // The board-only item holds the word too: an officer who found it would get more than a member.
    ['SearchService.Search', (who) => api.client(SearchService).search({ query: 'line' }, as(who))],
    ['PictureService.GetPlacedPicture', (who) => pictures().getPlacedPicture({ place: PicturePlace.HOME }, as(who))],
    ['PictureService.ReadPicture', (who) => parts(pictures().readPicture({ pictureId: there.picture, size: PictureSize.WEBP_512 }, as(who)))],
    // pictures/rule.ts: requireEditorReader, requireAdmin.
    ['PictureService.GetPictureRule', (who) => pictures().getPictureRule({}, as(who))],
    ['PictureService.SetPictureRule', (who) => pictures().setPictureRule({ people: PicturePeopleRule.AGREED_ONLY, names: PictureNamesRule.NONE }, as(who))],
    // pictures/officers.ts and reader.ts: requireOffice, requireEditorReader.
    ['PictureService.AddPicture', (who) => pictures().addPicture(headOf(pictureSet), as(who))],
    ['PictureService.GetPictureSet', (who) => pictures().getPictureSet({ itemId: pictureSet }, as(who))],
    ['PictureService.SavePictureSet', (who) => pictures().savePictureSet({ itemId: pictureSet }, as(who))],
    // Without a reason: whoever may take a picture down is asked for one, and nothing changes.
    ['PictureService.TakeDownPicture', (who) => pictures().takeDownPicture({ pictureId: OTHER }, as(who))],
    ['PictureService.PreviewPicture', async (who) => { for await (const _ of pictures().previewPicture({ pictureId: OTHER, size: PictureSize.WEBP_512 }, as(who))) void _; }],
    // events/writes.ts: requireOfficer, requireOwner (requireOffice, or the Admin).
    ['EventService.SaveVenue', (who) => events().saveVenue({ venue: { kind: VenueKind.BUSINESS, name: `Grill ${who}`, businessAddress: '1 Example Way', area: Area.BAY } }, as(who))],
    ['EventService.SaveSeries', (who) => events().saveSeries({ series: { ...series(), slug: `ov-lunch-${who}` } }, as(who))],
    ['EventService.SaveOccurrence', (who) => events().saveOccurrence({ occurrence: occurrence() }, as(who))],
    // content/workflow.ts: requireOffice, requireReviewer, requirePublisher, requireEditorReader, roles of requireUser.
    ['ContentService.CreateItem', (who) => content().createItem({ kind: ContentKind.ARTICLE, officeId: publications, slug: `ov-${who}`, title: 'Item' }, as(who))],
    ['ContentService.SaveDraft', (who) => content().saveDraft({ itemId: item, title: 'Report', bodyMarkup: 'Changed.' }, as(who))],
    ['ContentService.MarkReady', (who) => content().markReady({ itemId: item }, as(who))],
    ['ContentService.SendBack', (who) => content().sendBack({ itemId: item, note: 'Please fix.' }, as(who))],
    ['ContentService.Approve', (who) => content().approve({ itemId: item }, as(who))],
    ['ContentService.Publish', (who) => content().publish({ itemId: item }, as(who))],
    ['ContentService.ListWorkingItems', (who) => content().listWorkingItems({}, as(who))],
    ['ContentService.GetWorkingItem', (who) => content().getWorkingItem({ itemId: item }, as(who))],
    ['ContentService.ListItemHistory', (who) => content().listItemHistory({ itemId: item }, as(who))],
    ['ContentService.PreviewWorkingItem', (who) => content().previewWorkingItem({ itemId: item }, as(who))],
    ['ContentService.Withdraw', (who) => content().withdraw({ itemId: there.withdrawn }, as(who))],
    ['ContentService.Restore', (who) => content().restore({ itemId: there.withdrawn }, as(who))],
    // content/link-gate.ts: roles of requireUser, requireReviewer.
    ['ContentService.GetItemLinks', (who) => content().getItemLinks({ itemId: item }, as(who))],
    ['ContentService.ConfirmLinks', (who) => content().confirmLinks({ itemId: item }, as(who))],
    // content/editions.ts: requireEditor (the Admin or the editor seat).
    ['ContentService.SaveEdition', (who) => content().saveEdition({ edition: { ...edition, slug: `ov-${who}` } }, as(who))],
    ['ContentService.FreezeEdition', (who) => content().freezeEdition({ editionId: OTHER }, as(who))],
    // PR2a: requireEditor (the Admin or the editor seat); requireEditorReader for the picker's list.
    ['ContentService.GetEditionIssue', (who) => content().getEditionIssue({ editionId: OTHER, audience: Audience.PUBLIC }, as(who))],
    ['ContentService.ListOpenEditions', (who) => content().listOpenEditions({}, as(who))],
    // NEWS-RENDER R2: the layout, requireEditor (the Admin or the editor seat).
    ['ContentService.GetEditionLayout', (who) => content().getEditionLayout({ editionId: OTHER }, as(who))],
    ['ContentService.SaveEditionLayout', (who) => content().saveEditionLayout({ editionId: OTHER, layoutToken: '', places: [] }, as(who))],
    ['ContentService.SaveStandingPieces', (who) => content().saveStandingPieces({ standingToken: '', places: [] }, as(who))],
    // NEWS-RENDER R3a: the figures, requireOffice (the seat, or the Admin); the freeze check, requireEditor.
    ['ContentService.GetTreasurerReport', (who) => content().getTreasurerReport({ editionId: OTHER }, as(who))],
    ['ContentService.SaveTreasurerReport', (who) => content().saveTreasurerReport({ editionId: OTHER }, as(who))],
    ['ContentService.GetMembershipStats', (who) => content().getMembershipStats({ editionId: OTHER }, as(who))],
    ['ContentService.SaveMembershipStats', (who) => content().saveMembershipStats({ editionId: OTHER }, as(who))],
    ['ContentService.GetFreezeCheck', (who) => content().getFreezeCheck({ editionId: OTHER }, as(who))],
    // content/proofs.ts, editions.ts, issue-checks.ts and layout-preferences.ts: requireEditor.
    ['ContentService.BuildProof', (who) => content().buildProof({ editionId: OTHER, audience: Audience.PUBLIC }, as(who))],
    ['ContentService.GetProof', (who) => content().getProof({ editionId: OTHER, jobId: OTHER }, as(who))],
    ['ContentService.ReadProof', (who) => parts(content().readProof({ editionId: OTHER, jobId: OTHER }, as(who)))],
    ['ContentService.RemakeFinals', (who) => content().remakeFinals({ editionId: OTHER }, as(who))],
    ['ContentService.GetNextEdition', (who) => content().getNextEdition({}, as(who))],
    ['ContentService.GetIssueChecks', (who) => content().getIssueChecks({ editionId: OTHER }, as(who))],
    ['ContentService.TickReportCompared', (who) => content().tickReportCompared({ editionId: OTHER }, as(who))],
    ['ContentService.ListLayoutPreferences', (who) => content().listLayoutPreferences({}, as(who))],
    ['ContentService.PreviewLayoutPreference', (who) => content().previewLayoutPreference(spot, as(who))],
    ['ContentService.SaveLayoutPreference', (who) => content().saveLayoutPreference(spot, as(who))],
    ['ContentService.RemoveLayoutPreference', (who) => content().removeLayoutPreference({ preferenceId: OTHER }, as(who))],
    // content/signoff.ts: requireEditor, a signer's seat, requirePublisher.
    ['ContentService.OpenSignoff', (who) => content().openSignoff({ editionId: OTHER }, as(who))],
    ['ContentService.RecordSignoffTold', (who) => content().recordSignoffTold({ requestId: OTHER, how: SignoffHow.PHONE }, as(who))],
    ['ContentService.DeclareSignoffAway', (who) => content().declareSignoffAway({ editionId: OTHER, standAside: true }, as(who))],
    ['ContentService.SignOffEdition', async (who) => content().signOffEdition(await askedFor(), signer(who))],
    ['ContentService.SendBackEdition', async (who) => content().sendBackEdition({ ...(await askedFor()), note: 'Please fix.' }, signer(who))],
    ['ContentService.GetSignoff', (who) => content().getSignoff({ editionId: OTHER }, as(who))],
    ['ContentService.ListSignoffWaiting', async (who) => (await askedFor(), content().listSignoffWaiting({}, signer(who)))],
    ['ContentService.GetPublishCheck', (who) => content().getPublishCheck({ editionId: OTHER }, as(who))],
    ['ContentService.PublishEdition', (who) => content().publishEdition({ editionId: OTHER }, as(who))],
    // redaction/service.ts and marks.ts: requireOfficer, roles of requireUser; ledger/handlers.ts: requireOfficer.
    ['RedactionPolicyService.GetRedactionPolicy', (who) => redaction().getRedactionPolicy({}, as(who))],
    [
      'RedactionPolicyService.ProposeRedactionChange',
      (who) => redaction().proposeRedactionChange({ audience: RedactionAudience.PUBLIC, category: RedactionCategory.MEMBER_NAME, action: RedactionAction.REDACT }, as(who)),
    ],
    ['RedactionPolicyService.ApproveRedactionChange', (who) => redaction().approveRedactionChange({ changeId: OTHER }, as(who))],
    [
      'RedactionPolicyService.AddRedactionMark',
      (who) =>
        redaction().addRedactionMark(
          { subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: item, field: MarkField.BODY, quote: '850-555-0143', category: RedactionCategory.MEMBER_PHONE },
          as(who),
        ),
    ],
    ['RedactionPolicyService.ListRedactionMarks', (who) => redaction().listRedactionMarks({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: item }, as(who))],
    ['RedactionPolicyService.ProposeMarkRemoval', (who) => redaction().proposeMarkRemoval({ markId: OTHER }, as(who))],
    ['RedactionPolicyService.ApproveMarkRemoval', (who) => redaction().approveMarkRemoval({ removalId: OTHER }, as(who))],
    [
      'RedactionPolicyService.LedgerAsOf',
      (who) => redaction().ledgerAsOf({ subjectKind: LedgerSubjectKind.CONTENT_VERSION, subjectId: OTHER, audience: RedactionAudience.PUBLIC, at: timestampFromDate(new Date()) }, as(who)),
    ],
    ['RedactionPolicyService.VerifyLedger', (who) => redaction().verifyLedger({}, as(who))],
    // membership/service.ts: requireMembershipApprover, requireGrantor, requireSignupReopener.
    ['MembershipService.ListSignupRequests', (who) => membership().listSignupRequests({}, as(who))],
    ['MembershipService.ApproveSignup', (who) => membership().approveSignup({ requestId: OTHER }, as(who))],
    ['MembershipService.RejectSignup', (who) => membership().rejectSignup({ requestId: OTHER }, as(who))],
    ['MembershipService.ListMembers', (who) => membership().listMembers({}, as(who))],
    ['MembershipService.RemoveMember', (who) => membership().removeMember({ subject: 'sub-nobody' }, as(who))],
    ['MembershipService.ConfirmMember', (who) => membership().confirmMember({ subject: 'sub-nobody' }, as(who))],
    ['MembershipService.GrantAffiliate', (who) => membership().grantAffiliate({ subject: 'sub-nobody' }, as(who))],
    ['MembershipService.ListRejectedSignups', (who) => membership().listRejectedSignups({}, as(who))],
    ['MembershipService.ReopenSignup', (who) => membership().reopenSignup({ requestId: OTHER }, as(who))],
    // membership/service.ts: requireMembershipApprover, requireAdmin.
    ['MembershipService.GetSignupRequest', (who) => membership().getSignupRequest({ requestId: OTHER }, as(who))],
    ['MembershipService.MarkLateCheckSeen', (who) => membership().markLateCheckSeen({ requestId: OTHER }, as(who))],
    ['MembershipService.GetMember', (who) => membership().getMember({ id: OTHER }, as(who))],
    ['MembershipService.RevokeAffiliate', (who) => membership().revokeAffiliate({ id: OTHER }, as(who))],
    ['MembershipService.ListSignupRecords', (who) => membership().listSignupRecords({}, as(who))],
    ['MembershipService.EraseSignup', (who) => membership().eraseSignup({ requestId: OTHER }, as(who))],
    ['MembershipService.GiveOfficerToolsBack', (who) => membership().giveOfficerToolsBack({ requestId: OTHER }, as(who))],
    ['MembershipService.CorrectMembershipNumber', (who) => membership().correctMembershipNumber({ requestId: OTHER, membershipNumber: '1234567', reason: CorrectionReason.TYPED_WRONG }, as(who))],
  ];
  /** The reads that give an officer what they give a member, and no more. */
  const AS_A_MEMBER = new Set([
    'EventService.ListOccurrences',
    'EventService.GetOccurrence',
    'EventService.ListSeries',
    'EventService.ListVenues',
    'SearchService.Search',
    'PictureService.GetPlacedPicture',
    'PictureService.ReadPicture',
  ]);
  // The calls where an office gives no power: why, and the call itself, unless its answer is about the one who asks or
  // there is none.
  const newsletter = () => api.client(NewsletterService);
  const checks = () => api.client(MembershipVerifierService);
  const links = () => api.client(LinkCheckService);
  const [EVERYONE, OWN, AGENT, VERIFIER, LINKCHECK] = ['public reading, the same for everyone', "the caller's own account", 'the newsletter agent only, by its own token', 'the membership check only, by its own token', 'the link checker only, by its own token'];
  const NO_POWER: Array<[string, string, ((who: Who) => Promise<unknown>)?]> = [
    ['Health.Check', 'says only whether the API is ready, the same to everyone', (who) => api.client(Health).check({}, as(who))],
    ['Health.List', 'the same one answer as Check, as a list', (who) => api.client(Health).list({}, as(who))],
    ['Health.Watch', 'not built: it answers nobody'],
    ['ContentService.GetRoster', EVERYONE, (who) => content().getRoster({}, as(who))],
    ['ContentService.ListPublishedEditions', EVERYONE, (who) => content().listPublishedEditions({}, as(who))],
    ['ContentService.SaveOfficeTerm', 'not built: it answers nobody', (who) => content().saveOfficeTerm({}, as(who))],
    ['MembershipService.GetMyAccount', OWN],
    ['MembershipService.SubmitSignup', "the caller's own sign-up. An office does change two things in it, and neither gives a power: the invite route (test/membership/officer-verify.test.ts) and a fresh check of the caller's own details while the officer tools wait (officer-verify-recheck.test.ts)"],
    ['MembershipService.UpdateMyProfile', OWN],
    ['NewsletterService.ListEditions', AGENT, (who) => newsletter().listEditions({}, as(who))],
    ['NewsletterService.ListEditionItems', AGENT, (who) => newsletter().listEditionItems({ editionId: OTHER }, as(who))],
    ['NewsletterService.GetEditionCalendar', AGENT, (who) => newsletter().getEditionCalendar({ editionId: OTHER }, as(who))],
    ['NewsletterService.GetEditionRoster', AGENT, (who) => newsletter().getEditionRoster({ editionId: OTHER }, as(who))],
    ['NewsletterService.ExportEdition', AGENT, (who) => newsletter().exportEdition({ editionId: OTHER, audience: Audience.PUBLIC }, as(who))],
    ['MembershipVerifierService.ListPendingVerifications', VERIFIER, (who) => checks().listPendingVerifications({}, as(who))],
    ['MembershipVerifierService.ListReleasedClaims', VERIFIER, (who) => checks().listReleasedClaims({}, as(who))],
    ['MembershipVerifierService.ReportVerification', VERIFIER, (who) => checks().reportVerification({ requestId: OTHER }, as(who))],
    ['LinkCheckService.ListLinksAwaitingVerdict', LINKCHECK, (who) => links().listLinksAwaitingVerdict({}, as(who))],
    ['LinkCheckService.RecordLinkVerdicts', LINKCHECK, (who) => links().recordLinkVerdicts({}, as(who))],
  ];

  it('has every call the API serves in one of the two lists, once', () => {
    const served = SERVED_SERVICES.flatMap((service) => service.methods.map((method) => `${service.name}.${method.name}`));
    expect(served.length).toBeGreaterThan(100);
    expect([...ROWS, ...NO_POWER].map(([name]) => name.replace(/ \(.*\)$/, '')).sort()).toEqual(served.sort());
    expect([...AS_A_MEMBER].filter((name) => !ROWS.some(([row]) => row === name))).toEqual([]);
  });

  it.each(NO_POWER.filter(([, , call]) => call !== undefined))('%s gives an officer nothing more: %s', async (_name, _why, call) => {
    const powerless = await outcome(() => call!('powerless'));
    for (const who of ['unverified', 'guest', 'verified'] as const) expect(await outcome(() => call!(who)), who).toBe(powerless);
  });

  it.each(ROWS)('%s: no standing gets what the powerless get; standing gets the power', async (_name, call) => {
    const powerless = await outcome(() => call('powerless'));
    expect(await outcome(() => call('unverified'))).toBe(powerless);
    expect(await outcome(() => call('lapsed'))).toBe(powerless);
    expect(await outcome(() => call('verified'))).not.toBe(powerless);
  });

  it('gives an unconfirmed member member-level reading and no power', async () => {
    const read = (who: Who) => outcome(() => content().listPublishedItems({}, as(who)));
    expect(await outcome(() => approval().getApprovalRules({}, as('unconfirmed')))).toBe('PermissionDenied');
    expect(await outcome(() => membership().listSignupRequests({}, as('unconfirmed')))).toBe('PermissionDenied');
    // The members' note in full, the board-only item not at all: between the public and the officers.
    expect(await read('unconfirmed')).toContain('Members only line.');
    expect(await read('unconfirmed')).not.toContain('Board only');
    expect(await read('powerless')).not.toContain('Members only line.');
    expect(await read('verified')).toContain('Board only');
  });

  // A guest member reads what members read; no officer power without the Admin's grant.
  it('gives a guest members-level reading, events included, and no power', async () => {
    expect(await outcome(() => approval().getApprovalRules({}, as('guest')))).toBe('PermissionDenied');
    expect(await outcome(() => membership().listSignupRequests({}, as('guest')))).toBe('PermissionDenied');
    const read = (who: Who) => outcome(() => content().listPublishedItems({}, as(who)));
    expect(await read('guest')).toBe(await read('plainMember'));
    expect(await read('guest')).not.toBe(await read('powerless'));
    await events().saveOccurrence(
      { occurrence: { ...occurrence(), title: 'Members dinner', visibility: EventVisibility.MEMBERS, startsAt: timestampFromDate(new Date('2026-11-21T23:00:00Z')) } },
      as('verified'),
    );
    const titles = async (who: Who) =>
      (await events().listOccurrences({ from: { year: 2026, month: 11, day: 1 }, to: { year: 2026, month: 11, day: 30 } }, as(who))).occurrences.map((o) => o.title);
    expect(await titles('guest')).toContain('Members dinner');
    expect(await titles('unconfirmed')).toContain('Members dinner');
    expect(await titles('powerless')).not.toContain('Members dinner');
  });

  it('keeps the powers of an affiliate (Admin-granted standing) whose check confirmed number, last name and first name', async () => {
    expect(await outcome(() => approval().getApprovalRules({}, as('affiliate')))).toBe(await outcome(() => approval().getApprovalRules({}, as('verified'))));
    expect(await outcome(() => membership().listSignupRequests({}, as('affiliate')))).toMatch(/^ok /);
  });

  // Fix round 3: a power always rests on a full check, so a grant alone, or a check without the first name, gives none.
  it.each(['affiliateUnchecked', 'unnamed'] as const)('gives %s member-level reading and no power', async (who) => {
    expect(await outcome(() => approval().getApprovalRules({}, as(who)))).toBe('PermissionDenied');
    expect(await outcome(() => membership().listSignupRequests({}, as(who)))).toBe('PermissionDenied');
    const read = await outcome(() => content().listPublishedItems({}, as(who)));
    expect(read).toContain('Members only line.');
    expect(read).not.toContain('Board only');
  });

  it.each(ROWS)('%s: a partly checked holder, or a guest, gets what a member with no power group gets', async (name, call) => {
    const member = await outcome(() => call('plainMember'));
    expect(await outcome(() => call('affiliateUnchecked'))).toBe(member);
    expect(await outcome(() => call('unnamed'))).toBe(member);
    expect(await outcome(() => call('guest'))).toBe(member);
    expect((await outcome(() => call('verified'))) === member).toBe(AS_A_MEMBER.has(name));
  });

  it('records the groups actually used: an unverified holder\'s audit rows carry no power group', async () => {
    await outcome(() => membership().submitSignup({ membershipNumber: '1234567', lastName: 'Madeup', firstName: 'Robin' }, as('unverified')));
    const { rows } = await api.pool.query<{ groups: string[] }>(`SELECT actor_groups AS groups FROM audit_event WHERE actor_sub = 'sub-ov-unverified'`);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.groups).toEqual(['nwfl-members']);
  });

  it('switched off (the default), the unverified holder keeps every power, as before', async () => {
    const offApproval = off.client(ApprovalRuleService);
    expect(await outcome(() => offApproval.getApprovalRules({}, as('unverified')))).toMatch(/^ok /);
    expect(await outcome(() => off.client(MembershipService).listSignupRequests({}, as('unverified')))).toMatch(/^ok /);
    expect(await outcome(() => offApproval.getApprovalRules({}, as('powerless')))).toBe('PermissionDenied');
    // Fix round 1: no guest standing either, and no power waits: a guest or unconfirmed holder keeps every power too.
    for (const who of ['guest', 'unconfirmed', 'lapsed', 'affiliateUnchecked', 'unnamed'] as const) expect(await outcome(() => offApproval.getApprovalRules({}, as(who))), who).toMatch(/^ok /);
  });
});
