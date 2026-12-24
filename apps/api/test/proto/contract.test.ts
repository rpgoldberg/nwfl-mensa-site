// The nwfl.mensa.v1 contract, read from the GENERATED descriptors the server
// will register, so a proto edit that breaks a rule fails here before any
// handler exists. Every file under src/gen/nwfl/mensa/v1 is loaded; a new
// proto file is checked without touching this test.
//
// The rules:
//   - seven services, each with a separate caller (the BFF, the newsletter
//     agent, the membership verifier);
//   - no RPC takes an audience from the caller, except the two issue exports
//     (the agent's ExportEdition, and PR2a's GetEditionIssue for the Editor,
//     which never gives an audience wider than the caller's own), and no
//     read RPC takes a visibility filter either (P17: the audience comes from
//     the verified token);
//   - the membership number reaches only the verifier's pending list (out),
//     the sign-up call (in), the approvers' queue and rejections (out) and the
//     owner's own account (out); PROFILE-ID: nothing takes it back in to change it;
//   - nothing National-sourced has a field: no phone, birthday or home address,
//     and no free-text notes on membership records.
import type { DescEnum, DescField, DescFile, DescMessage, DescMethod, DescService } from '@bufbuild/protobuf';
import { MethodOptions_IdempotencyLevel as Idempotency } from '@bufbuild/protobuf/wkt';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const GEN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/gen/nwfl/mensa/v1');
const PKG = 'nwfl.mensa.v1';

let files: DescFile[] = [];

async function loadFiles(): Promise<DescFile[]> {
  let names: string[];
  try {
    names = readdirSync(GEN).filter((name) => name.endsWith('_pb.ts'));
  } catch {
    return [];
  }
  const modules = await Promise.all(names.map((name) => import(pathToFileURL(path.join(GEN, name)).href) as Promise<Record<string, unknown>>));
  return modules.flatMap((mod) =>
    Object.values(mod).filter((value): value is DescFile => (value as { kind?: unknown } | null)?.kind === 'file'),
  );
}

const services = (): DescService[] => files.flatMap((file) => file.services);
const service = (name: string): DescService | undefined => services().find((s) => s.typeName === `${PKG}.${name}`);
const methods = (): DescMethod[] => services().flatMap((s) => s.methods);
const rpc = (m: DescMethod): string => `${m.parent.name}.${m.name}`;

function allMessages(): DescMessage[] {
  const out: DescMessage[] = [];
  const walk = (message: DescMessage): void => {
    out.push(message);
    message.nestedMessages.forEach(walk);
  };
  files.flatMap((file) => file.messages).forEach(walk);
  return out;
}

function fieldMessage(field: DescField): DescMessage | undefined {
  if (field.fieldKind === 'message') return field.message;
  if (field.fieldKind === 'list' && field.listKind === 'message') return field.message;
  if (field.fieldKind === 'map' && field.mapKind === 'message') return field.message;
  return undefined;
}

function fieldEnum(field: DescField): DescEnum | undefined {
  if (field.fieldKind === 'enum') return field.enum;
  if (field.fieldKind === 'list' && field.listKind === 'enum') return field.enum;
  if (field.fieldKind === 'map' && field.mapKind === 'enum') return field.enum;
  return undefined;
}

/** Every field reachable from a message, through nested and referenced messages, each visited once. */
function reachableFields(root: DescMessage): DescField[] {
  const seen = new Set<string>();
  const out: DescField[] = [];
  const walk = (message: DescMessage): void => {
    if (seen.has(message.typeName)) return;
    seen.add(message.typeName);
    for (const field of message.fields) {
      out.push(field);
      const next = fieldMessage(field);
      if (next !== undefined) walk(next);
    }
  };
  walk(root);
  return out;
}

const fieldNames = (message: DescMessage | undefined): string[] => (message?.fields ?? []).map((f) => f.name);

beforeAll(async () => {
  files = await loadFiles();
});

describe(`${PKG}: services`, () => {
  it('declares the ten services and nothing else', () => {
    expect(services().map((s) => s.name).sort()).toEqual(
      ['ApprovalRuleService', 'ContentService', 'EventService', 'LinkCheckService', 'MembershipService', 'MembershipVerifierService', 'NewsletterService', 'PictureService', 'RedactionPolicyService', 'SearchService'].sort(),
    );
  });

  // Two exceptions: ReadFile streams a file of at most 10 MiB in 64 KiB chunks and stops at the drain deadline
  // (content/files.ts); NEWS-RENDER R5a's ReadProof streams a proof of at most 20 MiB the same way (content/proofs.ts).
  // Event pictures: ReadPicture and PreviewPicture stream one copy the same way, and AddPicture takes a file of at most
  // 20 MiB within its minute (grpc/picture-calls.ts).
  it('keeps every RPC unary but the ones that carry a file: no stream holds a drain open', () => {
    const streams: Record<string, string> = {
      'ContentService.ReadFile': 'server_streaming',
      'ContentService.ReadProof': 'server_streaming',
      'PictureService.ReadPicture': 'server_streaming',
      'PictureService.PreviewPicture': 'server_streaming',
      'PictureService.AddPicture': 'client_streaming',
    };
    expect(methods().length).toBeGreaterThan(0);
    for (const m of methods()) expect(m.methodKind, rpc(m)).toBe(streams[rpc(m)] ?? 'unary');
  });

  // EDITOR E1: Preview names a read too (ContentService.PreviewWorkingItem). ARCHIVE-SEARCH S3: so does Search.
  it('marks every List/Get/Export/Read/Preview/Search RPC as a read (NO_SIDE_EFFECTS), and nothing else', () => {
    for (const m of methods()) {
      const isRead = /^(List|Get|Export|Read|Preview|Search)/.test(m.name);
      expect(m.idempotency === Idempotency.NO_SIDE_EFFECTS, rpc(m)).toBe(isRead);
    }
  });
});

describe(`${PKG}: the archive search (ARCHIVE-SEARCH S3)`, () => {
  it('is its own service of one read', () => {
    expect(service('SearchService')?.methods.map((m) => [m.name, m.methodKind, m.idempotency === Idempotency.NO_SIDE_EFFECTS])).toEqual([['Search', 'unary', true]]);
  });

  it('takes the words and a page, and nothing that could name an audience, a table or a filter', () => {
    const search = service('SearchService')?.methods.find((m) => m.name === 'Search');
    expect(fieldNames(search?.input)).toEqual(['query', 'page']);
    expect(search?.input.fields.map((f) => [f.name, f.fieldKind === 'scalar' ? f.scalar : f.fieldKind])).toEqual([
      ['query', 9 /* string */],
      ['page', 5 /* int32 */],
    ]);
  });

  it('answers with hits and whether more follow: no total, and no copy of the query', () => {
    const search = service('SearchService')?.methods.find((m) => m.name === 'Search');
    expect(fieldNames(search?.output)).toEqual(['hits', 'has_more']);
    const hit = search?.output.fields.map(fieldMessage).find((m) => m !== undefined);
    expect(hit?.oneofs.map((o) => [o.name, o.fields.map((f) => f.name)])).toEqual([['hit', ['issue_page', 'news_item']]]);
    expect(hit?.nestedMessages.map((m) => [m.name, fieldNames(m)])).toEqual([
      ['IssuePage', ['file_id', 'issue_label', 'page', 'snippet']],
      ['NewsItem', ['slug', 'title', 'published_on', 'snippet', 'kind']],
    ]);
  });
});

describe(`${PKG}: the approval rule (SOLO-APPROVE)`, () => {
  it('is its own service: two reads for officers and the Admin\'s one write', () => {
    expect(service('ApprovalRuleService')?.methods.map((m) => [m.name, m.idempotency === Idempotency.NO_SIDE_EFFECTS])).toEqual([
      ['GetApprovalRules', true],
      ['SetApprovalRule', false],
      ['ListApprovalRuleChanges', true],
    ]);
  });

  it('sets a scope to a rule with a reason, and says whether anything changed', () => {
    const set = service('ApprovalRuleService')?.methods.find((m) => m.name === 'SetApprovalRule');
    // expected_revision: the revision the Admin read, so a stale form cannot undo a later switch.
    expect(fieldNames(set?.input)).toEqual(['scope', 'rule', 'reason', 'expected_revision']);
    expect(fieldNames(set?.output)).toEqual(['setting', 'changed']);
  });

  it('never names who set the rule in the setting itself: the revision is the switch\'s id, not a person', () => {
    const get = service('ApprovalRuleService')?.methods.find((m) => m.name === 'GetApprovalRules');
    const setting = get?.output.fields.map(fieldMessage).find((m) => m !== undefined);
    expect(fieldNames(setting)).toEqual(['scope', 'rule', 'set_at', 'revision']);
  });
});

describe(`${PKG}: event pictures`, () => {
  it("has these calls, and says of each whether it changes anything", () => {
    expect(service('PictureService')?.methods.map((m) => [m.name, m.idempotency === Idempotency.NO_SIDE_EFFECTS])).toEqual([
      ['GetPictureRule', true],
      ['SetPictureRule', false],
      ['AddPicture', false],
      ['GetPictureSet', true],
      ['SavePictureSet', false],
      ['TakeDownPicture', false],
      ['PreviewPicture', true],
      ['GetPlacedPicture', true],
      ['ReadPicture', true],
    ]);
  });

  it('takes no audience from a reader, and gives a page neither who took a picture nor what was answered about it', () => {
    const of = (name: string) => service('PictureService')?.methods.find((m) => m.name === name);
    expect(fieldNames(of('ReadPicture')?.input)).toEqual(['picture_id', 'size', 'known_sha256']);
    expect(fieldNames(of('GetPlacedPicture')?.input)).toEqual(['place', 'series_id']);
    expect(fieldNames(of('GetPlacedPicture')?.output.fields.map(fieldMessage).find((m) => m !== undefined))).toEqual(['picture_id', 'caption', 'alt_text', 'taken_month', 'crop', 'members_only', 'copies']);
  });

  it('lets nobody open the picture sets, nor says who set the rule', () => {
    const [get, set] = service('PictureService')?.methods ?? [];
    expect(fieldNames(set?.input)).toEqual(['people', 'names']);
    expect(fieldNames(get?.output.fields.map(fieldMessage).find((m) => m !== undefined))).toEqual(['people', 'names', 'set_at', 'sets_open']);
  });
});

describe(`${PKG}: the link checker (L-ITEM)`, () => {
  it('is its own service with exactly ListLinksAwaitingVerdict (a read) and RecordLinkVerdicts', () => {
    expect(service('LinkCheckService')?.methods.map((m) => [m.name, m.idempotency === Idempotency.NO_SIDE_EFFECTS])).toEqual([
      ['ListLinksAwaitingVerdict', true],
      ['RecordLinkVerdicts', false],
    ]);
  });

  it('hands out addresses only: no words, title, where, item or version', () => {
    const list = service('LinkCheckService')?.methods.find((m) => m.name === 'ListLinksAwaitingVerdict');
    expect(fieldNames(list?.input)).toEqual([]);
    expect(fieldNames(list?.output)).toEqual(['urls', 'more']);
  });

  it('takes an address, a verdict and reason codes: never a replacement address, a reviewer answer or a note', () => {
    const record = service('LinkCheckService')?.methods.find((m) => m.name === 'RecordLinkVerdicts');
    expect(fieldNames(record?.input)).toEqual(['verdicts']);
    const verdict = record?.input.fields.map(fieldMessage).find((m) => m !== undefined);
    expect(fieldNames(verdict)).toEqual(['url', 'verdict', 'reasons']);
    expect(verdict?.fields.map(fieldEnum).find((e) => e !== undefined)?.values.map((v) => v.name)).toEqual([
      'MACHINE_VERDICT_UNSPECIFIED',
      'MACHINE_VERDICT_OK',
      'MACHINE_VERDICT_CONFIRM',
      'MACHINE_VERDICT_DROP',
    ]);
    expect(fieldNames(record?.output)).toEqual(['recorded', 'not_awaiting']);
  });
});

describe(`${PKG}: the membership verifier`, () => {
  it('is its own service with exactly ListPendingVerifications, ReportVerification and ListReleasedClaims', () => {
    expect(service('MembershipVerifierService')?.methods.map((m) => m.name)).toEqual([
      'ListPendingVerifications',
      'ReportVerification',
      'ListReleasedClaims',
    ]);
  });

  // OFFICER-VERIFY (D): and the first name the sign-up typed, so the check can compare it too.
  it('lists a pending verification as request id, membership number, last name, the sign-up\'s email, first name and the question\'s id only, a page at a time', () => {
    const list = service('MembershipVerifierService')?.methods.find((m) => m.name === 'ListPendingVerifications');
    expect(fieldNames(list?.input)).toEqual(['page_size']);
    const item = list?.output.fields.map(fieldMessage).find((m) => m !== undefined);
    expect(fieldNames(item)).toEqual(['request_id', 'membership_number', 'last_name', 'email', 'first_name', 'check_id']);
  });

  // OFFICER-VERIFY: and whether the first name matched, and the local group the check found.
  it('takes back a request id, an outcome, for a duplicate claim the earlier sign-up, the first-name answer, the local group and the id of the question it answers: nothing else', () => {
    const report = service('MembershipVerifierService')?.methods.find((m) => m.name === 'ReportVerification');
    expect(fieldNames(report?.input)).toEqual(['request_id', 'outcome', 'conflicting_request_id', 'first_name_matched', 'local_group', 'check_id']);
    expect(report?.input.fields.find((f) => f.name === 'first_name_matched')?.proto.proto3Optional).toBe(true);
    expect(fieldNames(report?.output)).toEqual([]);
    const outcome = report?.input.fields.map(fieldEnum).find((e) => e !== undefined);
    expect(outcome?.values.map((v) => v.name)).toEqual([
      'VERIFICATION_OUTCOME_UNSPECIFIED',
      'VERIFICATION_OUTCOME_VERIFIED_LOCAL',
      'VERIFICATION_OUTCOME_VERIFIED_OTHER_GROUP',
      'VERIFICATION_OUTCOME_NOT_FOUND',
      'VERIFICATION_OUTCOME_ERROR',
      'VERIFICATION_OUTCOME_EMAIL_MISMATCH',
      'VERIFICATION_OUTCOME_DUPLICATE_CLAIM',
    ]);
  });

  it('VET: lists released claims as sign-up ids, times and kinds after a cursor, never a number, a name or an email', () => {
    const list = service('MembershipVerifierService')?.methods.find((m) => m.name === 'ListReleasedClaims');
    expect(list?.idempotency).toBe(Idempotency.NO_SIDE_EFFECTS);
    expect(fieldNames(list?.input)).toEqual(['after', 'page_size']);
    expect(fieldNames(list?.output)).toEqual(['released', 'next_cursor']);
    const item = list?.output.fields.map(fieldMessage).find((m) => m !== undefined);
    expect(fieldNames(item)).toEqual(['request_id', 'released_at', 'kind']);
    const kind = item?.fields.map(fieldEnum).find((e) => e !== undefined);
    expect(kind?.values.map((v) => v.name)).toEqual([
      'CLAIM_RELEASE_KIND_UNSPECIFIED',
      'CLAIM_RELEASE_KIND_REJECTED',
      'CLAIM_RELEASE_KIND_REOPENED',
      'CLAIM_RELEASE_KIND_ACCOUNT_DELETED',
      // Fix 1 (N3): a reported pending sign-up the database owner deleted.
      'CLAIM_RELEASE_KIND_DELETED',
    ]);
    const names = list === undefined ? [] : reachableFields(list.output).map((f) => f.name);
    expect(names.filter((n) => /number|name|email/.test(n))).toEqual([]);
  });

  it('VET: lets the approver see the two new outcomes and the earlier claim by its display name, date and typed values', () => {
    const verification = files.flatMap((file) => file.enums).find((e) => e.typeName === `${PKG}.Verification`);
    expect(verification?.values.map((v) => v.name).slice(-2)).toEqual(['VERIFICATION_EMAIL_MISMATCH', 'VERIFICATION_DUPLICATE_CLAIM']);
    const request = allMessages().find((m) => m.typeName === `${PKG}.SignupRequest`);
    const earlier = request?.fields.find((f) => f.name === 'earlier_claim');
    expect(earlier?.number).toBe(8);
    // Fix 1 (N2): closed, with no display name, when the earlier sign-up was rejected or reopened.
    // PROFILE-ID: and the names and number it typed, so the approver can compare.
    expect(fieldNames(earlier === undefined ? undefined : fieldMessage(earlier))).toEqual([
      'display_name', 'signed_up_at', 'closed', 'first_name', 'last_name', 'membership_number',
      // NAME-HISTORY: whether the name was changed after the check, and (two roles alone) the name it confirmed.
      'name_changed_after_check', 'confirmed_first_name', 'confirmed_last_name',
      // Beside the display name, which a person chooses.
      'email',
      // What the check answered on that sign-up, and whether it is approved.
      'verification', 'verified_on', 'approved',
    ]);
  });

  it('PROFILE-ID: shows the approvers what each sign-up typed, pending or rejected', () => {
    const message = (name: string) => allMessages().find((m) => m.typeName === `${PKG}.${name}`);
    // OFFICER-VERIFY: then the check's first-name answer and local group, what an approver may do by hand, and
    // (ruling 3) whether it is an approved member's fresh check held for an approver. SIGNUP-RETRY: which try it is.
    // Whether the check may still answer. The card's own digest, which a decision sends back.
    expect(fieldNames(message('SignupRequest')).slice(-15)).toEqual(['first_name', 'last_name', 'membership_number', 'first_name_matched', 'local_group', 'local_group_standing', 'hand_approval', 'fresh_check', 'try_number', 'tries_allowed', 'awaiting_check', 'seen', 'other_claims', 'number_taken', 'earlier_account']);
    // Of an account that ended: dates and the decision, nothing that was erased.
    expect(fieldNames(message('EarlierAccount'))).toEqual(['approved', 'decided_at', 'ended_at', 'not_approved_at']);
    expect(fieldNames(message('RejectedSignup')).slice(-3)).toEqual(['first_name', 'last_name', 'membership_number']);
    expect(fieldNames(message('SubmitSignupRequest'))).toEqual(['last_name', 'membership_number', 'first_name', 'retry_of']);
    // SIGNUP-RETRY: the owner learns that a try was not confirmed and how many are left, never which detail or why.
    expect(fieldNames(message('SignupTry'))).toEqual(['state', 'request_id', 'tries_left']);
  });

  it("NAME-HISTORY: gives earlier names in the member's record alone, never in the owner's account, a list of members or a sign-up", () => {
    const carriers = allMessages().filter((m) => m.fields.some((f) => fieldMessage(f)?.typeName === `${PKG}.EarlierName`));
    expect(carriers.map((m) => m.typeName).sort()).toEqual([`${PKG}.GetMemberResponse`, `${PKG}.SignupRecord`]);
    expect(fieldNames(allMessages().find((m) => m.typeName === `${PKG}.EarlierName`))).toEqual(['first_name', 'last_name', 'confirmed_by_check', 'changed_at']);
  });

  it('PROFILE-ID: gives the owner a profile to read, and a change that takes the two names and nothing else', () => {
    const membership = service('MembershipService');
    const mine = membership?.methods.find((m) => m.name === 'GetMyAccount');
    const profile = mine?.output.fields.find((f) => f.name === 'profile');
    // OFFICER-VERIFY: and the local group the check reported, read only. NAME-LOCK: and whether the names may change.
    expect(fieldNames(profile === undefined ? undefined : fieldMessage(profile))).toEqual(['first_name', 'last_name', 'membership_number', 'local_group', 'name_lock']);
    const update = membership?.methods.find((m) => m.name === 'UpdateMyProfile');
    expect(update?.idempotency).not.toBe(Idempotency.NO_SIDE_EFFECTS);
    expect(fieldNames(update?.input)).toEqual(['first_name', 'last_name']);
    expect(fieldNames(update?.output)).toEqual([]);
    // The account the approvers' calls return carries no profile: only GetMyAccount does.
    expect(fieldNames(allMessages().find((m) => m.typeName === `${PKG}.MemberAccount`))).toEqual(['status', 'route', 'verified_on', 'local_group_standing']);
    expect(fieldNames(allMessages().find((m) => m.typeName === `${PKG}.Member`))).not.toContain('membership_number');
  });

  it('VET fix 1: an approval of a warning outcome carries the approver\'s confirmation; it, a rejection and a grant carry what the card showed; nothing else new', () => {
    const approve = service('MembershipService')?.methods.find((m) => m.name === 'ApproveSignup');
    expect(fieldNames(approve?.input)).toEqual(['request_id', 'confirmed_warning', 'seen', 'reject_other_claims']);
    for (const [name, id] of [['RejectSignup', 'request_id'], ['GrantAffiliate', 'subject']]) {
      expect(fieldNames(service('MembershipService')?.methods.find((m) => m.name === name)?.input)).toEqual([id, 'seen']);
    }
    expect(approve?.input.fields.find((f) => f.name === 'confirmed_warning')?.fieldKind).toBe('scalar');
  });

  // PROFILE-ID: the owner (GetMyAccount) and the approvers (the queue and the rejections) see it too.
  // PROFILE-ERASE: the Admin's list of decided sign-ups shows them (ListSignupRecords out); the names never go
  // in there, and only the number goes in, by the Admin's correction (CorrectMembershipNumber in, below).
  // MEMBERS-PAGE: and one member's profile, which the API gives the Admin and the Membership Officer alone.
  const NUMBER_CARRIERS = [
    'MembershipService.GetMember out',
    'MembershipService.GetMyAccount out',
    'MembershipService.ListRejectedSignups out',
    'MembershipService.ListSignupRecords out',
    'MembershipService.ListSignupRequests out',
    'MembershipService.SubmitSignup in',
    'MembershipVerifierService.ListPendingVerifications out',
  ];
  const carriersOf = (name: string): string[] =>
    methods()
      .flatMap((m) => [
        ...(reachableFields(m.input).some((f) => f.name === name) ? [`${rpc(m)} in`] : []),
        ...(reachableFields(m.output).some((f) => f.name === name) ? [`${rpc(m)} out`] : []),
      ])
      .sort();

  it('lets the membership number reach only the pending list, the sign-up call, the owner and the approvers\' two lists, and the Admin\'s list and correction', () => {
    expect(carriersOf('membership_number')).toEqual([...NUMBER_CARRIERS, 'MembershipService.CorrectMembershipNumber in'].sort());
  });

  it('lets the last name reach the same places, and the owner\'s change of name (in)', () => {
    expect(carriersOf('last_name')).toEqual([...NUMBER_CARRIERS, 'MembershipService.UpdateMyProfile in'].sort());
  });

  // OFFICER-VERIFY (D) replaces PROFILE-ID's "but the verifier's": the check now compares the first name too.
  it('PROFILE-ID, OFFICER-VERIFY: lets the first name reach the same places, the verifier\'s pending list included', () => {
    expect(carriersOf('first_name')).toEqual([...NUMBER_CARRIERS, 'MembershipService.UpdateMyProfile in'].sort());
  });
});

describe(`${PKG}: the audience comes from the token`, () => {
  const AUDIENCE = `${PKG}.Audience`;
  const VISIBILITY = new Set([AUDIENCE, `${PKG}.ItemVisibility`, `${PKG}.EventVisibility`, `${PKG}.FileAudience`]);
  const enumsIn = (message: DescMessage): string[] =>
    reachableFields(message).flatMap((f) => fieldEnum(f)?.typeName ?? []);

  // NEWS-RENDER R5a: BuildProof names the copy its proof shows, checked against the token as GetEditionIssue's is
  // (content/proofs.ts: never a copy wider than the caller's own); it is a write, so not a read below.
  it('lets only the two issue exports and BuildProof take an Audience: NewsletterService.ExportEdition, ContentService.GetEditionIssue, ContentService.BuildProof', () => {
    const takers = methods()
      .filter((m) => enumsIn(m.input).includes(AUDIENCE))
      .map(rpc);
    expect(takers.sort()).toEqual(['ContentService.BuildProof', 'ContentService.GetEditionIssue', 'NewsletterService.ExportEdition']);
    const build = service('ContentService')?.methods.find((m) => m.name === 'BuildProof');
    expect(fieldNames(build?.input)).toEqual(['edition_id', 'audience']);
    const exportEdition = service('NewsletterService')?.methods.find((m) => m.name === 'ExportEdition');
    expect(fieldNames(exportEdition?.input)).toEqual(['edition_id', 'audience']);
    const issue = service('ContentService')?.methods.find((m) => m.name === 'GetEditionIssue');
    expect(fieldNames(issue?.input)).toEqual(['edition_id', 'audience']);
  });

  it('gives no other read RPC a visibility or audience filter', () => {
    const offenders = methods()
      .filter((m) => m.idempotency === Idempotency.NO_SIDE_EFFECTS && !['NewsletterService.ExportEdition', 'ContentService.GetEditionIssue'].includes(rpc(m)))
      .filter((m) => enumsIn(m.input).some((name) => VISIBILITY.has(name)))
      .map(rpc);
    expect(offenders).toEqual([]);
  });
});

describe(`${PKG}: nothing National-sourced has a field`, () => {
  it('has no phone, birthday, Mensaversary or home-address field anywhere, but a business venue\'s phone', () => {
    const banned = /phone|birth|dob|mensaversary|home_address|street/;
    // NEWS-RENDER R2 (D3): Venue.phone is a BUSINESS venue's phone, printed with its events, typed by an officer,
    // never National-sourced: 0038's venue_phone_only_for_a_business and SaveVenue refuse it on a member's home.
    const allowed = new Set(['Venue.phone']);
    const offenders = allMessages().flatMap((m) => m.fields.filter((f) => banned.test(f.name)).map((f) => `${m.name}.${f.name}`));
    expect(offenders.filter((name) => !allowed.has(name))).toEqual([]);
    expect(offenders).toEqual(['Venue.phone']);
  });

  it('stores a venue by area and host office, with an address only for a business', () => {
    const venue = allMessages().find((m) => m.typeName === `${PKG}.Venue`);
    expect(fieldNames(venue)).toEqual(expect.arrayContaining(['kind', 'area', 'host_office_id', 'business_address']));
  });

  it('gives membership records no free-text note field', () => {
    const membershipFiles = files.filter((f) => /membership|verifier/.test(f.name));
    expect(membershipFiles.length).toBeGreaterThanOrEqual(2);
    const offenders = membershipFiles
      .flatMap((f) => f.messages)
      // PROFILE-ERASE fix 1: a correction's reason is a fixed choice (an enum), not free text; any other kind still fails.
      .flatMap((m) => m.fields.filter((f) => /note|comment|remark|reason/.test(f.name) && f.fieldKind !== 'enum').map((f) => `${m.name}.${f.name}`));
    expect(offenders).toEqual([]);
    const reason = allMessages().find((m) => m.typeName === `${PKG}.CorrectMembershipNumberRequest`)?.fields.find((f) => f.name === 'reason');
    expect(reason?.fieldKind === 'enum' ? reason.enum.typeName : reason?.fieldKind).toBe(`${PKG}.CorrectionReason`);
  });
});

// A2-FIX: the same rules by NAME as well as by type, so a bool or string
// "audience", an extra field beside the verifier's list, or another spelling of
// the membership number cannot slip past.
describe(`${PKG}: rules by name as well as by type`, () => {
  const AUDIENCE_LIKE = /audience|visibility|member|officer|role|redact|public|private|as_/;
  const NUMBER_LIKE = /^(member(ship)?_?(number|num|no|nr|id)|mensa_?(number|num|no|id)|aml_?(number|id))$/;

  it('gives no read RPC an audience-like field of any type, except the two issue exports\' audience', () => {
    const offenders = methods()
      .filter((m) => m.idempotency === Idempotency.NO_SIDE_EFFECTS)
      .flatMap((m) => reachableFields(m.input).filter((f) => AUDIENCE_LIKE.test(f.name)).map((f) => `${rpc(m)}.${f.name}`));
    expect(offenders.sort()).toEqual(['ContentService.GetEditionIssue.audience', 'NewsletterService.ExportEdition.audience']);
  });

  it('returns the verifier exactly its pending list of six fields (VET: the email; OFFICER-VERIFY: the first name; the question\'s id), nothing reachable besides', () => {
    const list = service('MembershipVerifierService')?.methods.find((m) => m.name === 'ListPendingVerifications');
    expect(list === undefined ? [] : reachableFields(list.output).map((f) => f.name)).toEqual(['pending', 'request_id', 'membership_number', 'last_name', 'email', 'first_name', 'check_id']);
  });

  it('lets a membership number under any name reach only the places it is shown (PROFILE-ID), and never in to change it', () => {
    const carriers = methods().flatMap((m) => [
      ...(reachableFields(m.input).some((f) => NUMBER_LIKE.test(f.name)) ? [`${rpc(m)} in`] : []),
      ...(reachableFields(m.output).some((f) => NUMBER_LIKE.test(f.name)) ? [`${rpc(m)} out`] : []),
    ]);
    // PROFILE-ERASE: "never in to change it" now has one exception, the Admin's correction (PID-S1).
    expect(carriers.sort()).toEqual([
      'MembershipService.CorrectMembershipNumber in',
      'MembershipService.GetMember out',
      'MembershipService.GetMyAccount out',
      'MembershipService.ListRejectedSignups out',
      'MembershipService.ListSignupRecords out',
      'MembershipService.ListSignupRequests out',
      'MembershipService.SubmitSignup in',
      'MembershipVerifierService.ListPendingVerifications out',
    ]);
  });
});

// EDITOR A3b: the link gate's messages carry the numbers SPEC-v3 1.5 fixed for the units built in
// parallel (E4 builds its screens on them), and the confirmed_links number v2 planned stays unused.
describe(`${PKG}: the link gate (EDITOR A3b)`, () => {
  const numbered = (message: DescMessage | undefined): Array<[string, number]> => (message?.fields ?? []).map((f) => [f.name, f.number]);
  const method = (name: string): DescMethod | undefined => service('ContentService')?.methods.find((m) => m.name === name);

  it('reads the links with GetItemLinks and takes the answers with ConfirmLinks', () => {
    expect(numbered(method('GetItemLinks')?.input)).toEqual([['item_id', 1]]);
    expect(numbered(method('GetItemLinks')?.output)).toEqual([
      ['links_sha256', 1],
      ['links', 2],
      ['ready_at', 3],
    ]);
    expect(numbered(method('ConfirmLinks')?.input)).toEqual([
      ['item_id', 1],
      ['links_sha256', 2],
      ['answers', 3],
      ['acting_as_office_id', 4],
    ]);
    expect(numbered(method('ConfirmLinks')?.output)).toEqual([
      ['links', 1],
      ['not_in_piece', 2],
    ]);
    const answer = method('ConfirmLinks')?.input.fields.find((f) => f.name === 'answers');
    expect(numbered(answer === undefined ? undefined : fieldMessage(answer))).toEqual([
      ['url', 1],
      ['yes', 2],
      ['note', 3],
    ]);
    const link = method('GetItemLinks')?.output.fields.find((f) => f.name === 'links');
    expect(numbered(link === undefined ? undefined : fieldMessage(link))).toEqual([
      ['url', 1],
      ['label', 2],
      ['where', 3],
      ['login_walled', 4],
      ['machine_verdict', 5],
      ['reasons', 6],
      ['fix', 7],
      ['answered_by_label', 8],
      ['accepted', 9],
      // L-ITEM: the reviewer's answer apart from the gate's, and when the link checker gave its verdict.
      ['reviewer_answer', 10],
      ['machine_checked_at', 11],
      // Fix round 2: the checker never requests the link's site, so the panel does not word its OK as aged out.
      ['never_fetched', 12],
    ]);
  });

  it('keeps ApproveRequest field 8 (v2 confirmed_links) reserved, number and name', () => {
    const approve = method('Approve')?.input;
    expect(approve?.fields.some((f) => f.number === 8)).toBe(false);
    expect(approve?.proto.reservedRange.map((r) => [r.start, r.end])).toEqual([[8, 9]]);
    expect(approve?.proto.reservedName).toEqual(['confirmed_links']);
  });
});
