// What the stand-in API (e2e/api.mjs) serves, for the specs that check it.
// Kept by hand in step with api.mjs, which is plain Node and loads no TypeScript.

/** Two events the site must never show: a members event sent in full, and one with no status. */
export const CANARIES = { membersInFull: { id: '7c8d9eaf-b0c1-42d3-a4f5-a6b7c8d9e0f1', title: 'MEMBERS-ONLY CANARY PICNIC' }, noStatus: { id: '8d9eafb0-c1d2-43e4-b5a6-b7c8d9e0f1a2', title: 'UNPUBLISHED CANARY' } };

/** Every Sunday, withheld: the public gets its date and area only. */
export const MEMBERS_SERIES = '2d3e4f5a-6b7c-4d8e-9fa0-b1c2d3e4f5a6';

/** Every Wednesday at Sample Bistro; the third Wednesday from today is cancelled. */
export const LUNCH_SERIES = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';

/** Three days from today, at a member's home (the President hosts). */
export const BOARD_GAMES = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';

/** A month with no events at all (api.mjs lists nothing before 2020). */
export const EMPTY_MONTH = '2019-06';

/** Today in Central, YYYY-MM-DD. */
export function centralToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The next Sunday after today, when the members series meets. */
export function nextSunday(): string {
  const today = centralToday();
  return addDays(today, 7 - new Date(`${today}T00:00:00Z`).getUTCDay());
}

export function monthAfter(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function monthLabel(month: string): string {
  return `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;
}

/**
 * The newsletter, as the issue loader publishes it: each issue one public DOCUMENT holding a public
 * PDF and a members PDF. api.mjs sends each members file in the list too, as a buggy API might, and
 * every file's hash and size: the site must show none of them. Newest issue first, as /news lists
 * them; the API's own order is by approval, and the August issue was approved last.
 */
export const NEWSLETTER = {
  issues: [
    { title: 'Pensa Mensa, October-November 2026', summary: 'Volume 30, Number 5', id: 'd0c00000-0000-4000-8000-000000000010', publicPdf: 'f0000000-0000-4000-8000-000000000010', membersPdf: 'f1000000-0000-4000-8000-000000000010' },
    // The API gives this one's id in its slug field, as it does when anything in an item is withheld.
    { title: 'Pensa Mensa, August-September 2026', summary: 'Volume 30, Number 4', id: 'd0c00000-0000-4000-8000-000000000008', publicPdf: 'f0000000-0000-4000-8000-000000000008', membersPdf: 'f1000000-0000-4000-8000-000000000008' },
    { title: 'Pensa Mensa, June-July 2026', summary: 'Volume 30, Number 3', id: 'd0c00000-0000-4000-8000-000000000006', publicPdf: 'f0000000-0000-4000-8000-000000000006', membersPdf: 'f1000000-0000-4000-8000-000000000006' },
    { title: 'Pensa Mensa, February-March 2025', summary: 'Volume 29, Number 2', id: 'd0c00000-0000-4000-8000-000000000002', publicPdf: 'f0000000-0000-4000-8000-000000000002', membersPdf: 'f1000000-0000-4000-8000-000000000002' },
  ],
  /** A members item in an issue's shape, sent in full: never listed for the public. */
  membersOnly: { title: 'Pensa Mensa, April-May 2026', id: 'd0c00000-0000-4000-8000-000000000004', publicPdf: 'f0000000-0000-4000-8000-000000000004', membersPdf: 'f1000000-0000-4000-8000-000000000004' },
  /** A public document that is not an issue, with its PDF: not on /news. */
  other: { title: 'Our bylaws', id: 'd0c00000-0000-4000-8000-0000000000b1', publicPdf: 'f0000000-0000-4000-8000-0000000000b1' },
  /** The hash every file carries, in hex, and its size in bytes. */
  sha256Hex: 'ab'.repeat(32),
  sizeBytes: 987_654,
};

/**
 * The older issues the stand-in API gives to a read that names years (api.mjs OLDER): the lines of
 * /news/2010, newest first, as the public has them and as a member does.
 */
export const OLDER = {
  year: 2010,
  public: ['Pensa Mensa, December 2010', 'Pensa Mensa, October 2010', 'September 2010', 'Pensa Mensa, August 2010', 'Pensa Mensa, June 2010', 'Pensa Mensa, May 2010', 'Pensa Mensa, April 2010', 'Pensa Mensa, February 2010'],
  members: ['Pensa Mensa, December 2010', 'Pensa Mensa, October 2010', 'September 2010', 'Pensa Mensa, August 2010', 'July 2010', 'Pensa Mensa, June 2010', 'Pensa Mensa, May 2010', 'Pensa Mensa, April 2010', 'Pensa Mensa, March 2010', 'Pensa Mensa, February 2010', 'January 2010'],
  membersOnly: 'Pensa Mensa, March 2010',
  /** An extra with its issue, and one of a month with no issue. */
  extras: { 'Pensa Mensa, December 2010': 'Pensa Mensa, December 2010: Party notice', 'September 2010': 'Pensa Mensa, September 2010: Calendar' },
} as const;

/** A14: the test identity provider's people (e2e/idp.mjs), by login, with their subjects. */
export const ACCOUNTS = {
  officer: '00000000-0000-4000-8000-0000000000a1',
  member: '00000000-0000-4000-8000-0000000000b2',
  mixed: '00000000-0000-4000-8000-0000000000b3',
  pending: '00000000-0000-4000-8000-0000000000c3',
  refused: '00000000-0000-4000-8000-0000000000e5',
  lapsed: '00000000-0000-4000-8000-0000000000f6',
  'articles-down': '00000000-0000-4000-8000-0000000000a7',
  stale: '00000000-0000-4000-8000-0000000000b8',
  'officer-only': '00000000-0000-4000-8000-0000000000a9',
  enrolee: '00000000-0000-4000-8000-0000000000c1',
  'enrolee-pending': '00000000-0000-4000-8000-0000000000c2',
  'lapsed-outsider': '00000000-0000-4000-8000-0000000000c4',
  admin: '00000000-0000-4000-8000-0000000000ad',
  webmaster: '00000000-0000-4000-8000-0000000000eb',
  'lone-admin': '00000000-0000-4000-8000-0000000000ae',
  'lapsed-admin': '00000000-0000-4000-8000-0000000000af',
  newcomer: '00000000-0000-4000-8000-0000000000d1',
  invitee: '00000000-0000-4000-8000-0000000000d2',
  approver: '00000000-0000-4000-8000-0000000000d3',
  'turned-down': '00000000-0000-4000-8000-0000000000d5',
  ended: '00000000-0000-4000-8000-0000000000d9',
  returned: '00000000-0000-4000-8000-0000000000dc',
  'lone-approver': '00000000-0000-4000-8000-0000000000d6',
  'lone-webmaster': '00000000-0000-4000-8000-0000000000d7',
  'writer-lapsing': '00000000-0000-4000-8000-0000000000f7',
  treasurer: '00000000-0000-4000-8000-0000000000f8',
  'two-seats': '00000000-0000-4000-8000-0000000000f9',
  'officer-unverified': '00000000-0000-4000-8000-0000000000fa',
  'officer-recheck': '00000000-0000-4000-8000-0000000000fb',
  'officer-guest': '00000000-0000-4000-8000-0000000000fc',
  editor: '00000000-0000-4000-8000-0000000000fd',
  unconfirmed: '00000000-0000-4000-8000-000000000101',
  'check-failed': '00000000-0000-4000-8000-000000000102',
  'name-confirmed': '00000000-0000-4000-8000-000000000103',
  'name-checking': '00000000-0000-4000-8000-000000000104',
  'officer-confirmed': '00000000-0000-4000-8000-000000000105',
  'pictures-officer': '00000000-0000-4000-8000-000000000201',
  'pictures-approver': '00000000-0000-4000-8000-000000000202',
  'pictures-admin': '00000000-0000-4000-8000-000000000203',
};

/** SIGNUP-RETRY: numbers the stand-in's check answers at once, not confirmed; any other stays being checked. */
export const UNCONFIRMED_NUMBER = '000099999';

/**
 * W-SIGNUP: the sign-ups waiting in api.mjs's queue (SIGNUP_QUEUE there), oldest first. The stand-in
 * keeps sign-ups and decisions per sign-in (the access token's jti), so tests in parallel cannot
 * disturb each other. "Blair Example" is the approver's own sign-up, which they may not decide;
 * "Harper Placeholder" was found in another local group, so it is approved as a guest member
 * (OFFICER-VERIFY); "Indy Unconfirmed" is an invited sign-up the check did not confirm, so it has no
 * Approve; "Lou Unlisted" reported a local group name the site does not know; "Remy Incomplete" is a
 * plain sign-up whose check could not be completed.
 * The member accounts were last checked on October 20, 2026.
 */
export const SIGNUP_QUEUE = [
  { name: 'Jesse Example', first: 'Jesse', last: 'Example', number: '000011001', email: 'jesse@example.org', route: 'Invited by an officer', check: 'Confirmed by the membership verification service, on November 2, 2026' },
  { name: 'Kendall Sample', first: 'Kendall', last: 'Sample', number: '000011002', email: 'kendall@example.org', route: 'Signed up on the site', check: 'Not confirmed by the membership verification service, on November 2, 2026' },
  { name: 'Harper Placeholder', first: 'Harper', last: 'Placeholder', number: '000011003', email: 'harper@example.org', route: 'Signed up on the site', check: 'Confirmed by the membership verification service as a member of another local group, on November 3, 2026' },
  { name: 'Blair Example', first: 'Blair', last: 'Example', number: '000011004', email: 'blair@example.org', route: 'Signed up on the site', check: 'Not checked yet' },
  { name: 'Dana Mismatch', first: 'Dana', last: 'Mismatch', number: '000011005', email: 'dana@example.org', route: 'Signed up on the site', check: 'Number and last name confirmed by the membership verification service, but the email differs, on November 4, 2026' },
  { name: 'Drew Secondclaim', first: 'Drew', last: 'Secondclaim', number: '000011006', email: 'drew@example.org', route: 'Signed up on the site', check: 'This membership number was already claimed by another account, on November 4, 2026' },
  { name: 'Eli Thirdclaim', first: 'Eli', last: 'Thirdclaim', number: '000011007', email: 'eli@example.org', route: 'Signed up on the site', check: 'This membership number was already claimed by another account, on November 5, 2026' },
  { name: 'Indy Unconfirmed', first: 'Indy', last: 'Unconfirmed', number: '000011008', email: 'indy@example.org', route: 'Invited by an officer', check: 'Not confirmed by the membership verification service, on November 6, 2026' },
  { name: 'Lou Unlisted', first: 'Lou', last: 'Unlisted', number: '000011009', email: 'lou@example.org', route: 'Came back: had an account until October 2026', check: 'Confirmed by the membership verification service, on November 6, 2026' },
  { name: 'Remy Incomplete', first: 'Remy', last: 'Incomplete', number: '000011010', email: 'remy@example.org', route: 'Signed up on the site', check: 'The membership verification service could not complete the check, on November 7, 2026' },
  { name: 'Wren Waiting', first: 'Wren', last: 'Waiting', number: '000011011', email: 'wren@example.org', route: 'Signed up on the site', check: 'Not checked yet' },
  { name: 'Zuri Unanswered', first: 'Zuri', last: 'Unanswered', number: '000011012', email: 'zuri@example.org', route: 'Signed up on the site', check: 'Not checked yet' },
  { name: 'Tess Firsttwin', first: 'Tess', last: 'Firsttwin', number: '000011013', email: 'tess@example.org', route: 'Signed up on the site', check: 'Confirmed by the membership verification service, on November 8, 2026' },
  { name: 'Ty Secondtwin', first: 'Ty', last: 'Secondtwin', number: '000011013', email: 'ty@example.org', route: 'Signed up on the site', check: 'This membership number was already claimed by another account, on November 9, 2026' },
  { name: 'Uma Usedup', first: 'Uma', last: 'Usedup', number: '000011015', email: 'uma@example.org', route: 'Signed up on the site', check: 'Not confirmed by the membership verification service' },
] as const;

/** The answer that came after an approval by hand (api.mjs LATE_CHECK). */
export const LATE_CHECK = { id: 'b2000000-0000-4000-8000-000000000001', name: 'Toni Latecheck', email: 'toni@example.org', number: '000055001', approved: 'November 9, 2026', check: 'Not confirmed by the membership verification service, on November 10, 2026' } as const;

/** OFFICER-VERIFY: the request ids (api.mjs) of the queue's sign-ups the tests below decide or name. */
export const QUEUE_IDS = {
  'Jesse Example': 'b1000000-0000-4000-8000-000000000001',
  'Kendall Sample': 'b1000000-0000-4000-8000-000000000002',
  'Harper Placeholder': 'b1000000-0000-4000-8000-000000000003',
  'Dana Mismatch': 'b1000000-0000-4000-8000-000000000005',
  'Indy Unconfirmed': 'b1000000-0000-4000-8000-000000000008',
  'Remy Incomplete': 'b1000000-0000-4000-8000-00000000000a',
  'Wren Waiting': 'b1000000-0000-4000-8000-00000000000b',
  'Zuri Unanswered': 'b1000000-0000-4000-8000-00000000000c',
  'Tess Firsttwin': 'b1000000-0000-4000-8000-00000000000d',
  'Ty Secondtwin': 'b1000000-0000-4000-8000-00000000000e',
  'Drew Secondclaim': 'b1000000-0000-4000-8000-000000000006',
  'Eli Thirdclaim': 'b1000000-0000-4000-8000-000000000007',
} as const;

/** OFFICER-VERIFY: what each card says of the first-name check and the local group (api.mjs), by name. */
export const CHECK_FACTS = {
  'Jesse Example': [['First name check', 'Confirmed'], ['Local group', 'Northwest Florida Mensa (this chapter)']],
  'Lou Unlisted': [['First name check', 'Did not match'], ['Local group', 'Atlantis Mensa (guest member; not a known local group name: check it)']],
} as const;

/**
 * VET: what the queue says before approving a sign-up that needs a confirmation: an email the membership
 * verification service did not confirm, a number somebody claimed before whose claim is closed, and (SITE-ERROR-CONFIRM) a check it could not complete
 * or that did not confirm the person.
 */
export const VET_WARNINGS = {
  'Kendall Sample': 'The membership verification service did not confirm this person. Confirm the membership another way before approving.',
  'Dana Mismatch': 'The membership verification service did not confirm this email. Confirm with the member that this sign-up is theirs, from your own mailbox, before approving.',
  // Fix 1 (N2): an earlier claim since rejected is named only as closed, with its date.
  'Eli Thirdclaim': 'Another account claimed this number before: an earlier claim (since closed), October 20, 2026. Nobody else waits or is approved with it here now. Confirm with the member that the number is theirs before approving.',
  'Remy Incomplete': 'The membership check could not be completed. Confirm the membership another way before approving.',
  'Zuri Unanswered': 'The membership check has still not answered. Approve this sign-up only if you know this person is a member.',
} as const;

/** The cards that say something else: no Approve for now, two on one number (one-number.spec.ts), no checks left, and an account before (sign-up-again.spec.ts). */
export const OTHER_NOTES = ['Indy Unconfirmed', 'Drew Secondclaim', 'Tess Firsttwin', 'Ty Secondtwin', 'Uma Usedup', 'Lou Unlisted'];

/** VET fix 1: the box by each warning that approving needs ticked, worded for its outcome. */
export const VET_CONFIRMS = {
  'Kendall Sample': 'The service did not confirm this person, so I confirmed the membership another way.',
  'Dana Mismatch': 'I confirmed with the member that this sign-up is theirs.',
  'Eli Thirdclaim': 'I confirmed with the member that this number is theirs.',
  'Remy Incomplete': 'The check could not be completed, so I confirmed the membership another way.',
  'Zuri Unanswered': 'I know this person is a member.',
} as const;
export const MEMBER_CHECKED_ON = 'October 20, 2026';



/**
 * REOPEN: the rejections api.mjs lists to the Admin and the Membership Officer (REJECTED there),
 * newest first. One per browser project, which its own run reopens (the stand-in keeps a reopening
 * for everyone, as the API does, so the person's /account sees it), and one no test reopens.
 */
export const REJECTED = {
  'reopen-desktop': { name: 'Ari Example', first: 'Ari', last: 'Example', number: '000022001', email: 'ari@example.org', check: 'Not confirmed by the membership verification service, on November 3, 2026', rejected: 'November 4, 2026' },
  'reopen-phone': { name: 'Bo Sample', first: 'Bo', last: 'Sample', number: '000022002', email: 'bo@example.org', check: 'Not checked yet', rejected: 'November 4, 2026' },
  'reopen-iphone': { name: 'Cam Placeholder', first: 'Cam', last: 'Placeholder', number: '000022003', email: 'cam@example.org', check: 'Not checked yet', rejected: 'November 4, 2026' },
  kept: { name: 'Harley Sample', first: 'Harley', last: 'Sample', number: '000022004', email: 'harley@example.org', check: 'Confirmed by the membership verification service as a member of another local group, on November 2, 2026', rejected: 'November 3, 2026' },
} as const;

/**
 * PROFILE-ERASE: the decided sign-ups api.mjs lists to the Admin (RECORDS there), newest first: an approved
 * member, a removed member whose profile the removal erased, a rejected sign-up and one rejected then
 * reopened. The Admin's own (ownId) is never listed. The stand-in keeps an erasure or a correction per
 * sign-in, so browsers in parallel never disturb each other.
 */
export const RECORDS = {
  member: { id: 'd1000000-0000-4000-8000-000000000001', name: 'Robin Member', email: 'robin@example.org', first: 'Robin', last: 'Member', number: '000044001', decision: 'Approved on November 6, 2026', account: 'Member',
    earlier: ['Bobbie MemberChanged on December 20, 2026.', 'Roberta BeforeChanged on December 19, 2026. Confirmed by the membership check.'], earlierNames: 'Bobbie Member; Roberta Before' },
  removed: { id: 'd1000000-0000-4000-8000-000000000002', name: 'Sage Leaver', email: 'sage@example.org', decision: 'Approved on November 5, 2026', account: 'Removed' },
  rejected: { id: 'd1000000-0000-4000-8000-000000000003', name: 'Toby Declined', email: 'toby@example.org', first: 'Toby', last: 'Declined', number: '000044003', decision: 'Rejected on November 4, 2026', account: 'Removed' },
  reopened: { id: 'd1000000-0000-4000-8000-000000000004', name: 'Uma Again', email: 'uma@example.org', first: 'Uma', last: 'Again', number: '000044004', decision: 'Rejected on November 3, 2026, then reopened', account: 'None' },
  /** For the "lone-admin" alone: a person who came back, with the record they have now and the old one. */
  returned: { id: 'd1000000-0000-4000-8000-000000000005', name: 'Casey Returned-Featherstonehaugh', email: 'casey.returned.featherstonehaugh@example.org', first: 'Casey', last: 'Returned-Featherstonehaugh', number: '000044005', decision: 'Approved on December 14, 2026', account: 'Member' },
  returnedOld: { id: 'd1000000-0000-4000-8000-000000000006', name: 'Casey Before', email: 'casey.before@example.org' },
  ownId: 'd1000000-0000-4000-8000-00000000000a',
  ownNumber: '000044010',
} as const;

/** PROFILE-ID: what the duplicate claim's earlier claim typed (api.mjs), shown beside it; none for a claim since closed. */
export const EARLIER_CLAIM = { 'Drew Secondclaim': { name: 'Jordan Firstclaim', email: 'jordan.first@example.org', first: 'Jordie', last: 'Firstclaim', number: '000011006', confirmed: 'Jordan Firstclaim' } } as const;

/** PROFILE-ID: the member "member" login's profile as approved (api.mjs MEMBER_PROFILE); no other member has one. */
export const MEMBER_PROFILE = { first: 'Jordan', last: 'Example', number: '000033001' } as const;

/** PROFILE-ID: every membership number the stand-in holds, none of which another member may ever see. */
export const ALL_NUMBERS = [
  ...SIGNUP_QUEUE.map((s) => s.number),
  ...Object.values(REJECTED).map((r) => r.number),
  MEMBER_PROFILE.number,
  RECORDS.member.number,
  RECORDS.rejected.number,
  RECORDS.reopened.number,
  RECORDS.returned.number,
  RECORDS.ownNumber,
];

/**
 * SOLO-APPROVE: the approval rule as api.mjs answers each officer. The real API holds one setting for
 * everyone; the stand-in keeps one per signed-in subject, so tests in parallel cannot disturb each
 * other: "officer" reads publishing content as set to one approver (by the Admin on November 3, 2026),
 * "long-name" reads two approvers, and the Admin's own setting starts at two approvers and is the one
 * the Admin's switch changes.
 */
export const APPROVAL = {
  oneApproverNote: "One approver: a second person's approval is not required right now (set by the Admin on November 3, 2026).",
  /** src/lib/approval-rules.ts NOTE_UNKNOWN: what an officer reads when the setting could not be read. */
  unknownNote: 'We could not check the approval setting just now.',
};

/**
 * EDITOR E2: the publishing workflow's seeds (api.mjs WORKFLOW.seed, e2e/workflow.mjs), for reading only:
 * a test that changes an item creates its own, with its own title. "withheld" is a draft whose markup the
 * officers' lens holds back (body_markup_withheld): the edit form must refuse it, and the canary must
 * never show. "waiting" is ready, with a members block the public preview must not show. "published" is
 * live, with no change waiting. "cleared" (E3) is approved and waiting to be published. None of them is listed on Home or /news.
 */
export const WORKFLOW = {
  withheld: { id: 'c0e20000-0000-4000-8000-000000000001', title: 'Seeded: part held back', canary: 'HELD BACK CANARY', officeId: '11111111-1111-4111-8111-111111111111' },
  waiting: { id: 'c0e20000-0000-4000-8000-000000000002', title: 'Seeded: waiting for approval', membersPassage: 'The gate code is 1234.', officeId: '22222222-2222-4222-8222-222222222222' },
  published: { id: 'c0e20000-0000-4000-8000-000000000003', title: 'Seeded: published', officeId: '11111111-1111-4111-8111-111111111111' },
  /** EDITOR E3: the President's, approved and waiting to be published (A1's VERSION_STATUS_CLEARED). */
  cleared: { id: 'c0e20000-0000-4000-8000-000000000004', title: 'Seeded: approved, ready to publish', officeId: '11111111-1111-4111-8111-111111111111' },
  /** E3 fix 1: the President's, published with a change waiting for approval (its working title ends ", changed"); and one taken down. */
  changing: { id: 'c0e20000-0000-4000-8000-000000000005', title: 'Seeded: published, change waiting', officeId: '11111111-1111-4111-8111-111111111111' },
  takenDown: { id: 'c0e20000-0000-4000-8000-000000000006', title: 'Seeded: taken down', officeId: '11111111-1111-4111-8111-111111111111' },
} as const;

const reviewId = (n: number) => `c0e40000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * EDITOR E4: the approver's and publisher's seeds (api.mjs). Shared, and only ever refused: "links" (the
 * President wrote it: a page link, a printed map address, a Facebook link), "adminWrote", "frozen"
 * (approved for an edition frozen for print), "selfApproved" (the Admin approved their own change by
 * break-glass). Each browser project changes only its own (own(project)): links to answer and approve, one
 * approved to publish, one to send back, one published to take down, one taken down with a change approved.
 */
export const REVIEW = {
  links: { id: reviewId(1), title: 'Seeded: links to check' },
  adminWrote: { id: reviewId(2), title: 'Seeded: the Admin wrote this' },
  frozen: { id: reviewId(3), title: 'Seeded: for a frozen issue', edition: 'October–November 2026' },
  selfApproved: { id: reviewId(4), title: 'Seeded: the Admin approved their own change' },
  /** Taken down, with a change approved: its Publish confirm, with the tick, is only looked at. */
  takenDown: { id: reviewId(5), title: 'Seeded: taken down, change approved' },
  /** A sign-in link in a members passage marked for officers only: hidden from a reviewer outside the officers group. */
  membersLink: { id: reviewId(6), title: 'Seeded: an officers-only sign-in link', url: 'https://www.facebook.com/groups/nwfl-members-sample' },
  /** E4 round 4: a members passage marked for officers only, no link in it; waiting, and approved. Only ever refused. */
  partialWaiting: { id: reviewId(8), title: 'Seeded: part hidden, waiting' },
  partialApproved: { id: reviewId(9), title: 'Seeded: part hidden, approved' },
  /** E4 fix round 1 (S5): a mail link beside a web link. */
  mailLink: { id: reviewId(7), title: 'Seeded: a mail link', address: 'events@example.org' },
  urls: { picnic: 'https://club.example/picnic', map: 'https://club.example/map', facebook: 'https://www.facebook.com/groups/nwfl-sample' },
  own: (project: string) => {
    const p = ['chromium-desktop', 'chromium-phone', 'webkit-iphone'].indexOf(project);
    if (p < 0) throw new Error(`no E4 seeds for ${project}`);
    const own = (n: number) => reviewId(100 * (p + 1) + n);
    return {
      links: { id: own(1), title: `Links to answer (${project})` },
      toPublish: { id: own(2), title: `Approved, to publish (${project})` },
      sendBack: { id: own(3), title: `To send back (${project})` },
      live: { id: own(4), title: `Published, to take down (${project})` },
      putBack: { id: own(5), title: `Taken down, change approved (${project})` },
      /** The President's, with links: sent for approval again while a reviewer has it open. */
      readyAgain: { id: own(6), title: `Sent again (${project})` },
      /** E4 fix round 1 (S1): 200 links; 40 of 2,048 characters; each to save and approve, and to send back. */
      many: { id: own(7), title: `Two hundred links (${project})`, count: 200 },
      manyBack: { id: own(8), title: `Two hundred links, to send back (${project})`, count: 200 },
      long: { id: own(9), title: `Forty long links (${project})`, count: 40 },
      longBack: { id: own(10), title: `Forty long links, to send back (${project})`, count: 40 },
      /** (S2) a link of 2,049 characters beside the picnic page: its answer is not kept (not_in_piece). */
      tooLong: { id: own(11), title: `A link too long to keep (${project})` },
      /** (N5) one waiting and one approved, for posts from another site. */
      forgedBack: { id: own(12), title: `Forged send back (${project})` },
      forgedPublish: { id: own(13), title: `Forged publish (${project})` },
    };
  },
};

/**
 * A14: the newsletter's articles (api.mjs ARTICLES). The public article carries a members passage and a
 * members PDF; the members and officers articles are listed for the public too, in full, as a buggy API
 * might. A member sees the passage, the members article and the members PDF; nobody sees the officers
 * article on /news; the public sees the members articles by title and summary only (D1 teasers), and none of the rest. A member's answer also carries redacted nodes, as the API
 * sends a member a privacy mark its members lens withholds: one beside the passage, one in the members
 * article, and a members article withheld whole (a lone redacted node), which a member sees by its title.
 */
export const ARTICLES = {
  open: { title: 'A new home for the Wednesday lunch', plain: 'The new place has a quiet back room.', passage: 'MEMBERS PASSAGE CANARY: the side gate code is 4321.', publicPdf: 'e0f00000-0000-4000-8000-000000000001', membersPdf: 'e1f00000-0000-4000-8000-000000000001', sourcePdf: 'e3f00000-0000-4000-8000-000000000001' },
  members: { title: 'Members picnic sign-up', summary: 'Bring a dish to share.', body: 'MEMBERS ARTICLE CANARY: the picnic is at the north shelter.' },
  officers: { title: 'OFFICERS ARTICLE CANARY', body: 'OFFICERS BODY CANARY', pdf: 'e2f00000-0000-4000-8000-000000000003' },
  withheld: { title: 'Members trip notes, withheld whole', summary: 'Notes from the trip.' },
};

/** A14: the members source files api.mjs lists before each members copy, to anyone but the public (api.mjs sourceOf): never linked. */
export const SOURCE_PDFS = [...NEWSLETTER.issues.map((i) => `f3${i.membersPdf.slice(2)}`), ARTICLES.open.sourcePdf];

/**
 * PDFVIEW fix 2: the issues the stand-in API lists as a public copy alone to the "mixed" member (api.mjs
 * MIXED_PUBLIC_ONLY): the newest, which is the card, and the oldest, which is a row. The other issues
 * keep their members copies for that member.
 */
export const MIXED = { card: NEWSLETTER.issues[0]!, row: NEWSLETTER.issues[3]! };

/** The marker line in a members copy's bytes (api.mjs MEMBERS_PDF). */
export const MEMBERS_PDF_MARK = '% members copy';

/**
 * LINKS L4: the links the stand-in API resolves (e2e/api.mjs LINKS), all on the newest issue's public PDF,
 * last checked (or turned off) on November 4, 2026. `members`: for a member only. The last three are what
 * a buggy API might send, and the site must refuse to render: each is the leaving page's 404.
 */
export const LINKS = {
  web: { id: 'outwebaaaaaaaaaaaaaaaaaaaa', url: 'https://club.example/picnic?day=sat', host: 'club.example', page: 2 },
  social: { id: 'outsocialaaaaaaaaaaaaaaaaa', url: 'https://www.facebook.com/groups/nwfl-sample', host: 'www.facebook.com', page: 1 },
  mail: { id: 'outmailaaaaaaaaaaaaaaaaaaa', url: 'mailto:events@example.org', host: 'example.org', page: 1 },
  off: { id: 'outoffaaaaaaaaaaaaaaaaaaaa', url: 'https://parked.example/', host: 'parked.example', page: 3 },
  members: { id: 'outmembersaaaaaaaaaaaaaaaa', url: 'https://club.example/members-night', host: 'club.example', page: 1 },
  long: { id: 'outlongaaaaaaaaaaaaaaaaaaa', host: 'club.example', page: 1 },
  script: { id: 'outscriptaaaaaaaaaaaaaaaaa' },
  angles: { id: 'outanglesaaaaaaaaaaaaaaaaa' },
  rtl: { id: 'outrtlaaaaaaaaaaaaaaaaaaaa' },
  /** No link at all. */
  unknown: { id: 'outnoneaaaaaaaaaaaaaaaaaaa' },
  file: 'f0000000-0000-4000-8000-000000000010',
  checked: 'November 4, 2026',
} as const;

/**
 * EDITOR E6: what the event screens' tests change on the stand-in's calendar (e2e/events-model.mjs), each
 * browser project its own, so runs in parallel, and the other specs' dates, are never disturbed. The
 * lunch (the President's, every Wednesday) is cancelled on a Wednesday 9 to 11 weeks ahead, past what any
 * other spec reads and inside S10's 90 days; each new one-off has a title of its project's own.
 */
export const EVENT_EDITS = {
  /** The President's series: Wednesday Lunchers. */
  lunchSeries: '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20',
  /** The Social Chair's one-off, Board games afternoon. */
  socialOneOff: '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7',
  /** Weeks ahead of the next Wednesday, by project. */
  lunchWeeks: { 'chromium-desktop': 9, 'chromium-phone': 10, 'webkit-iphone': 11 } as Record<string, number>,
  venues: { bistro: 'Sample Bistro', diner: 'Placeholder Diner' },
} as const;

