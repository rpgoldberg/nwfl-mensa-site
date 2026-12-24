// OFFICER-VERIFY end to end, with the switch on: an officer power needs member standing as well as its
// group. For every RPC that checks a power, a token holding EVERY power group but no member standing
// gets exactly what a powerless caller gets (the same code, or the same answer), and the same groups
// WITH standing get something else, so each row proves the power is real and is withheld. Switched off
// (the default), the unverified holder keeps every power, as before. Every name is made up.
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TokenVerifier, VerifiedToken } from '../../src/auth/caller.js';
import { ApprovalRule, ApprovalRuleService, ApprovalScope } from '../../src/gen/nwfl/mensa/v1/approval_pb.js';
import { PictureNamesRule, PicturePeopleRule, PictureService, PictureSize } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { Area, EventCategory, EventService, EventVisibility, OccurrenceStatus, VenueKind } from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import { MembershipService } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import {
  LedgerSubjectKind,
  MarkField,
  MarkSubjectKind,
  RedactionAction,
  RedactionAudience,
  RedactionCategory,
  RedactionPolicyService,
} from '../../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { type Api, insertId, startApi } from '../helpers/api.js';
import { membersSpan, paragraph, publishItem, text } from '../helpers/content.js';
import { live } from '../helpers/pg.js';
import { openSets } from '../helpers/picture-sets.js';
import { seedAccount } from '../helpers/standing.js';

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
];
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

  beforeAll(async () => {
    api = await startApi('nwfl_officer_verify', { verifier, officerVerify: true });
    off = await startApi('nwfl_officer_verify_off', { verifier });
    for (const db of [api, off]) {
      // Chapter or guest by the group the approved sign-up's check reported (decided when read, auth/standing.ts).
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
    await publishItem(api.pool, { slug: 'board-only', officeId: publications, visibility: 'officers', title: 'Board only', body: { blocks: [paragraph(text('For the board.'))] } });
    await publishItem(api.pool, { slug: 'members-note', officeId: publications, visibility: 'members', title: 'Members note', body: { blocks: [paragraph(membersSpan('Members only line.'))] } });
    await openSets(api.db);
    pictureSet = (await api.client(ContentService).createItem({ kind: ContentKind.PICTURE_SET, officeId: publications, slug: 'ov-pictures', title: 'Pictures' }, as('verified'))).item!.id;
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
  ];

  it('has every call of PictureService but the two that anyone may make', () => {
    const open = ['PictureService.GetPlacedPicture', 'PictureService.ReadPicture'];
    const named = ROWS.map(([name]) => name).filter((name) => name.startsWith('PictureService.'));
    expect([...named, ...open].sort()).toEqual(PictureService.methods.map((method) => `PictureService.${method.name}`).sort());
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

  it.each(ROWS)('%s: a partly checked holder, or a guest, gets what a member with no power group gets', async (_name, call) => {
    const member = await outcome(() => call('plainMember'));
    expect(await outcome(() => call('affiliateUnchecked'))).toBe(member);
    expect(await outcome(() => call('unnamed'))).toBe(member);
    expect(await outcome(() => call('guest'))).toBe(member);
    expect(await outcome(() => call('verified'))).not.toBe(member);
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
