// The approvers' queue as the page says it, the API scripted: a sign-up the membership check has not answered
// has no Approve button in its first day; after that Approve needs the box; an answer that came after an approval by
// hand is shown with what it said, and a button that takes it off the list. Every person is made up.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ queue: {} as object, approve: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()), reject: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()), seen: vi.fn<(as: unknown, id: string) => Promise<void>>(() => Promise.resolve()) }));
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({}) }));
vi.mock('../../src/lib/api/membership', async (actual) => ({
  ...(await actual<object>()),
  sessionReader: () => ({ reader: { bearer: 'x' }, lapsed: false }),
  membershipApi: () => ({ signupQueue: () => Promise.resolve(fake.queue), listRejectedSignups: () => Promise.resolve([]), approveSignup: fake.approve, rejectSignup: fake.reject, markLateCheckSeen: fake.seen }),
}));
import { DecisionRefused, type LateCheck, type PendingSignup } from '../../src/lib/api/membership';
import SignUps from '../../src/pages/officer-area/sign-ups.astro';

const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const session = { sid: 's', name: 'Sunny Madeup', groups: ['nwfl-admin'], enrolee: true, officer: true, exp: 4102444800 };
const SIGNUP: PendingSignup = { requestId: ID, displayName: 'Wren Waiting', email: 'wren@example.org', firstName: 'Wren', lastName: 'Waiting', membershipNumber: '000033001', route: 'signup', verification: 'unchecked', handApproval: 'open' };
const LATE: LateCheck = { requestId: ID, displayName: 'Toni Latecheck', email: 'toni@example.org', firstName: 'Toni', lastName: 'Latecheck', membershipNumber: '000033002', approvedAt: new Date('2026-12-20T18:00:00Z'), verification: 'not_found', reportedOn: '2026-12-21' };

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});
async function open(queue: { requests?: PendingSignup[]; lateChecks?: LateCheck[] }, form?: Record<string, string>) {
  fake.queue = { requests: [], lateChecks: [], ...queue };
  const url = 'https://example.org/officer-area/sign-ups';
  const request = form === undefined ? new Request(url) : new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
  const res = await container.renderToResponse(SignUps, { request, locals: { session } as never });
  const html = await res.text();
  const main = /<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? html;
  return { status: res.status, location: res.headers.get('location'), main, text: main.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim() };
}
const buttons = (main: string) => [...main.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

describe('a sign-up the check has not answered', () => {
  it.each(['open', 'needs_check'] as const)('in its first day: says so, with no Approve button and no box (%s)', async (handApproval) => {
    const { text, main } = await open({ requests: [{ ...SIGNUP, handApproval, awaitingCheck: true }] });
    expect(text).toContain('The membership check has not answered yet. It usually takes a few minutes.');
    expect(buttons(main)).toEqual(['Reject']);
    expect(main).not.toContain('type="checkbox"');
    expect(text).not.toMatch(/Cannot be approved yet|reject it, and/);
  });

  it('after its first day: Approve, with a box that must be ticked and a warning', async () => {
    const { text, main } = await open({ requests: [SIGNUP] });
    expect(text).toContain('Before approving: The membership check has still not answered. Approve this sign-up only if you know this person is a member.');
    expect(main).toMatch(/<input type="checkbox"[^>]*name="confirmed"[^>]*required/);
    expect(text).toContain('I know this person is a member.');
    expect(buttons(main)).toEqual(['Approve', 'Reject']);
  });

  it('with the officer check off (the API says nothing by hand): as before, no warning and no box', async () => {
    const plain = { ...SIGNUP };
    delete plain.handApproval;
    const { text, main } = await open({ requests: [plain] });
    expect(text).not.toContain('Before approving');
    expect(main).not.toContain('type="checkbox"');
    expect(buttons(main)).toEqual(['Approve', 'Reject']);
  });

  it('says why an approval was refused: the check has not answered, or the box was not ticked', async () => {
    fake.approve.mockRejectedValue(new DecisionRefused('closed'));
    const form = { decision: 'approve', request: ID };
    const early = await open({ requests: [{ ...SIGNUP, awaitingCheck: true }] }, form);
    expect(early.status).toBe(409);
    expect(early.text).toContain('Nothing was changed: the membership check has not answered yet, so this sign-up cannot be approved now.');
    expect((await open({ requests: [{ ...SIGNUP, awaitingCheck: true }] }, { ...form, confirmed: 'yes' })).text).toContain('the membership check has not answered yet, so');
    expect((await open({ requests: [SIGNUP] }, form)).text).toContain('Nothing was changed: tick the box by the warning');
  });
});
// A decision is on the sign-up as its card showed it: the page sends the card's own value back with it.
describe('a sign-up that changed after the page was opened', () => {
  const [OLD, NOW] = ['a'.repeat(64), 'b'.repeat(64)];
  const CHANGED = 'This sign-up has changed since you opened the page. Please look at it again.';
  const now: PendingSignup = { ...SIGNUP, verification: 'not_found', verifiedOn: '2026-12-22', seen: NOW };
  beforeEach(() => {
    for (const call of [fake.approve, fake.reject]) call.mockReset().mockResolvedValue(undefined);
  });

  it('each form on a card carries what the card showed, and the decision sends it', async () => {
    const { main } = await open({ requests: [now] });
    expect(main.match(new RegExp(`<input type="hidden" name="shown" value="${NOW}"`, 'g'))).toHaveLength(2);
    await open({ requests: [now] }, { decision: 'approve', request: ID, confirmed: 'yes', shown: NOW });
    expect(fake.approve).toHaveBeenCalledWith({ bearer: 'x' }, ID, { confirmedWarning: true, seen: NOW });
    const step = await open({ requests: [now] }, { decision: 'reject', request: ID, shown: NOW });
    expect(step.text).toContain('Reject this sign-up?');
    expect(step.main).toContain(`name="shown" value="${NOW}"`);
    await open({ requests: [now] }, { decision: 'reject', request: ID, confirmed: 'yes', shown: NOW });
    expect(fake.reject).toHaveBeenCalledWith({ bearer: 'x' }, ID, { seen: NOW });
  });

  it.each(['approve', 'reject'])('%s refused by the API as changed: says so, and shows the card as it is now, no box ticked', async (decision) => {
    for (const call of [fake.approve, fake.reject]) call.mockRejectedValue(new DecisionRefused('changed'));
    const { status, text, main } = await open({ requests: [now] }, { decision, request: ID, confirmed: 'yes', shown: OLD });
    expect(status).toBe(409);
    expect(text).toContain(CHANGED);
    expect(main).toMatch(/<p class="notice" role="alert">This sign-up has changed[^<]*<a href="#signup-0">Wren Waiting<\/a>/);
    expect(text).toContain('The membership verification service did not confirm this person.');
    expect(main).toMatch(/<input type="checkbox"[^>]*name="confirmed"/);
    expect(main).not.toMatch(/<input type="checkbox"[^>]*checked/);
  });

  it('is not even asked about: the step before a rejection shows the change first', async () => {
    const { status, text } = await open({ requests: [now] }, { decision: 'reject', request: ID, shown: OLD });
    expect([status, text.includes(CHANGED), text.includes('Reject this sign-up?')]).toEqual([409, true, false]);
    expect(fake.reject).not.toHaveBeenCalled();
  });

  it('gone from the list by now: the words alone', async () => {
    fake.approve.mockRejectedValue(new DecisionRefused('changed'));
    expect((await open({}, { decision: 'approve', request: ID, shown: OLD })).text).toContain(`${CHANGED} No sign-ups are waiting.`);
  });

  it('a page from before this sends nothing: an unanswered sign-up is not approved by it, and it says to look again', async () => {
    fake.approve.mockRejectedValue(new DecisionRefused('closed'));
    const { text } = await open({ requests: [{ ...SIGNUP, seen: NOW }] }, { decision: 'approve', request: ID, confirmed: 'yes' });
    expect(fake.approve).toHaveBeenCalledWith({ bearer: 'x' }, ID, { confirmedWarning: true });
    expect(text).toContain(CHANGED);
    // It may still reject.
    expect((await open({ requests: [now] }, { decision: 'reject', request: ID })).text).toContain('Reject this sign-up?');
  });

  it('a value no card has is not sent on', async () => {
    expect((await open({ requests: [now] }, { decision: 'approve', request: ID, shown: 'x' })).status).toBe(400);
    expect(fake.approve).not.toHaveBeenCalled();
  });
});

describe('two claims on one membership number', () => {
  const NUMBER = SIGNUP.membershipNumber as string;
  const RIVAL = { displayName: 'Ann First', email: 'first@example.org', firstName: 'Ann', lastName: 'First', membershipNumber: `0${NUMBER}`, verification: 'verified_local' as const, verifiedOn: '2026-12-22' };
  const later: PendingSignup = { ...SIGNUP, verification: 'duplicate_claim', seen: 'a'.repeat(64) };
  const boxes = (main: string) => [...main.matchAll(/<input type="checkbox"[^>]*name="([a-z]+)"[^>]*required/g)].map((m) => m[1]);
  beforeEach(() => {
    fake.approve.mockReset().mockResolvedValue(undefined);
  });

  it('a number another member has: who, what is done first, and no Approve button nor box; it may still be rejected', async () => {
    const { text, main } = await open({ requests: [{ ...later, numberTaken: true, earlierClaim: { ...RIVAL, approved: true } }] });
    expect(text).toContain('Cannot be approved yet: Another member already has this membership number: Ann First, first@example.org. Only one person can have it. The Admin can correct that member’s number or erase their record, on the Member records page. After that this sign-up can be approved.');
    expect(text).toContain('Where it stands Approved member');
    expect(text).toContain('Membership check Confirmed');
    expect([buttons(main), boxes(main)]).toEqual([['Reject'], []]);
    expect(text).not.toContain('Before approving');
  });

  it('another waiting on it: one box, that says the other is rejected with this approval, and it is sent', async () => {
    const requests = [{ ...later, earlierClaim: RIVAL }];
    const { text, main } = await open({ requests });
    expect(text).toContain('One number, one member: Someone else is also waiting with this membership number: Ann First (first@example.org). Only one person can have it. Approving this sign-up rejects the other.');
    expect(text).toContain('This number belongs to this person. Reject the sign-up of Ann First (first@example.org) too.');
    expect(text).toContain('Where it stands Waiting for approval');
    expect([buttons(main), boxes(main)]).toEqual([['Approve', 'Reject'], ['others']]);
    await open({ requests }, { decision: 'approve', request: ID, others: 'yes', shown: later.seen as string });
    expect(fake.approve).toHaveBeenCalledWith({ bearer: 'x' }, ID, { confirmedWarning: false, rejectOthers: true, seen: later.seen });
  });

  it('several, beside a check that did not confirm this person: all named, and a box for each of the two things', async () => {
    const { text, main } = await open({ requests: [{ ...later, verification: 'not_found', otherClaims: [RIVAL, { ...RIVAL, displayName: 'Bo Second', email: 'bo@example.org' }] }] });
    expect(text).toContain('2 other people are also waiting with this membership number: Ann First (first@example.org); Bo Second (bo@example.org). Only one person can have it. Approving this sign-up rejects the others.');
    expect(text).toContain('Reject the sign-ups of Ann First (first@example.org); Bo Second (bo@example.org) too.');
    expect(text.match(/Another claim on this number/g)).toHaveLength(2);
    expect(boxes(main).sort()).toEqual(['confirmed', 'others']);
  });

  it('the earlier card says it as well, though its own check confirmed everything', async () => {
    const { text, main } = await open({ requests: [{ ...SIGNUP, verification: 'verified_local', otherClaims: [{ ...RIVAL, verification: 'duplicate_claim' }] }] });
    expect(text).toContain('Someone else is also waiting with this membership number');
    expect(boxes(main)).toEqual(['others']);
  });

  it('an earlier claim that is closed, or on another number by now, needs no such box', async () => {
    for (const earlierClaim of [{ displayName: '', closed: true as const }, { ...RIVAL, membershipNumber: '000099999' }]) {
      const { text, main } = await open({ requests: [{ ...later, earlierClaim }] });
      expect(text).not.toContain('One number, one member');
      expect(text).toContain('Nobody else waits or is approved with it here now.');
      expect(boxes(main)).toEqual(['confirmed']);
    }
  });

  it('says why an approval was refused: the number is taken, or the box about the other was not ticked', async () => {
    fake.approve.mockRejectedValue(new DecisionRefused('closed'));
    const form = { decision: 'approve', request: ID, confirmed: 'yes', shown: later.seen as string };
    expect((await open({ requests: [{ ...later, numberTaken: true }] }, form)).text).toContain('Nothing was changed: another member already has this membership number.');
    expect((await open({ requests: [{ ...later, earlierClaim: RIVAL }] }, form)).text).toContain('Nothing was changed: tick the box by the warning');
  });
});

describe('a member who has used their three new checks', () => {
  const USED: PendingSignup = { ...SIGNUP, displayName: 'Uri Usedup', verification: 'not_found', freshCheck: true, handApproval: 'needs_check' };

  it('is on the queue with one thing to do: let them ask again, asked once more first', async () => {
    const { text, main } = await open({ requests: [USED] });
    expect(text).toContain('No checks left: Already a member: they asked for three new membership checks');
    expect(text).not.toMatch(/Cannot be approved yet|Before approving/);
    expect(main).not.toContain('type="checkbox"');
    expect(buttons(main)).toEqual(['Let them ask again']);
    const step = await open({ requests: [USED] }, { decision: 'reject', request: ID });
    expect(step.text).toContain('Let this person ask again?');
    expect(step.text).toContain('They can ask for three more checks from their account page.');
    expect(buttons(step.main)).toEqual(['Yes, let them ask again']);
  });
});

describe('an answer that came after an approval by hand', () => {
  it('is shown with who, when it was approved and what the check said, and that nothing changed', async () => {
    const { text, main } = await open({ lateChecks: [LATE] });
    expect(text).toContain('Answers that came after an approval');
    expect(text).toContain('Toni Latecheck toni@example.org');
    expect(text).toContain('Approved on December 20, 2026');
    expect(text).toContain('Not confirmed by the membership verification service, on December 21, 2026');
    expect(text).toContain('Their account has not changed.');
    expect(text).toContain('Ask this person about their membership. If they are not a member, tell the Admin, who can end their access.');
    expect(buttons(main)).toEqual(['I have seen this']);
  });

  it('that confirms the person asks for nothing more', async () => {
    const { text } = await open({ lateChecks: [{ ...LATE, verification: 'verified_local', firstNameMatched: true, localGroup: 'Northwest Florida Mensa', localGroupStanding: 'chapter' }] });
    expect(text).toContain('Local group Northwest Florida Mensa (this chapter)');
    expect(text).not.toContain('Ask this person');
  });

  it('says that the name was changed after the approval, so the answer is about the name before', async () => {
    const { text } = await open({ lateChecks: [{ ...LATE, verification: 'verified_local', nameChanged: true }] });
    expect(text).toContain('The name was changed after the approval. This answer is about the name before that.');
    expect(text).not.toContain('First name check');
    expect((await open({ lateChecks: [LATE] })).text).not.toContain('The name was changed');
  });

  it('for a duplicate claim names the earlier one with its email', async () => {
    const { text } = await open({ lateChecks: [{ ...LATE, verification: 'duplicate_claim', earlierClaim: { displayName: 'Ann First', email: 'first@example.org', firstName: 'Ann' } }] });
    expect(text).toContain('The earlier claim Ann First first@example.org');
  });

  it('shows no such section when there is none', async () => {
    expect((await open({})).text).not.toContain('Answers that came after');
  });

  it('is taken off the list by its button, which goes back to the list', async () => {
    const done = await open({ lateChecks: [LATE] }, { decision: 'seen', request: ID });
    expect([done.status, done.location]).toEqual([303, '/officer-area/sign-ups']);
    expect(fake.seen).toHaveBeenCalledWith({ bearer: 'x' }, ID);
    fake.seen.mockRejectedValueOnce(new DecisionRefused('own'));
    expect((await open({ lateChecks: [LATE] }, { decision: 'seen', request: ID })).text).toContain('Nothing was changed: no one clears the answer about themselves.');
    fake.seen.mockRejectedValueOnce(new DecisionRefused('closed'));
    expect((await open({}, { decision: 'seen', request: ID })).text).toContain('Nothing was changed: another approver has already cleared this answer.');
  });
});

// A person whose account ended signed up again with the same sign-in.
describe('a sign-in that had an account here before', () => {
  it.each<[string, PendingSignup['earlierAccount'], string]>([
    ['a member', { approved: true, decidedAt: new Date('2026-11-02T18:00:00Z'), endedAt: new Date('2026-12-01T18:00:00Z') }, 'This sign-in had an account here before. It was approved on November 2, 2026 and ended on December 1, 2026. The site does not keep the reason.'],
    ['an account by a grant alone', { approved: true, endedAt: new Date('2026-12-01T18:00:00Z') }, 'This sign-in had an account here before. It ended on December 1, 2026. The site does not keep the reason.'],
    ['no dates on file', { approved: true }, 'This sign-in had an account here before. The site does not keep the reason why it ended.'],
    ['a member, and then one not approved', { approved: true, decidedAt: new Date('2026-11-02T18:00:00Z'), endedAt: new Date('2026-12-01T18:00:00Z'), notApprovedAt: new Date('2026-12-05T18:00:00Z') }, 'This sign-in had an account here before. It was approved on November 2, 2026 and ended on December 1, 2026. The site does not keep the reason. A sign-up after that was not approved, on December 5, 2026.'],
    ['one not approved', { approved: false, notApprovedAt: new Date('2026-11-02T18:00:00Z') }, 'An earlier sign-up from this sign-in was not approved, on November 2, 2026. Its details were erased.'],
  ])('%s: the card gives the dates and the decision, and Approve stays', async (_what, earlierAccount, said) => {
    const { text, main } = await open({ requests: [{ ...SIGNUP, verification: 'verified_local', route: 'invite', earlierAccount } as PendingSignup] });
    expect(text).toContain(`Signed up before: ${said} If this person was an officer before: approving makes them a member. The officer tools stay off until the Admin gives them back.`);
    expect(text).not.toContain('Invited by an officer');
    expect(text).toContain(earlierAccount?.endedAt ? 'How they came Came back: had an account until December 2026' : earlierAccount?.approved ? 'How they came Came back: had an account before' : 'How they came Signed up again');
    expect(buttons(main)).toEqual(['Approve', 'Reject']);
  });

  it('says nothing of it on any other card', async () => {
    expect((await open({ requests: [{ ...SIGNUP, verification: 'verified_local' }] })).text).not.toContain('Signed up before');
  });
});

describe('a number another member has', () => {
  it('says how to ask whether it is the same person with a new sign-in, before anything is erased', async () => {
    const { text } = await open({ requests: [{ ...SIGNUP, verification: 'duplicate_claim', numberTaken: true, earlierClaim: { displayName: 'Ann First', email: 'first@example.org', membershipNumber: '000033001', verification: 'verified_local', approved: true } }] });
    expect(text).toContain('If this may be the same person with a new sign-in, ask the member first, at the email address on the old record and not at a new one: somebody else could be asking.');
  });
});

// Three people on one number: every card shows the two others. A screen reader lists the parts of a page by their names,
// so each says whose claim it is and on whose card, never by the display name alone.
describe('several cards with other claims', () => {
  it('gives every claim a name of its own, two people of one display name among them', async () => {
    const who = (n: number) => ({ displayName: n === 3 ? 'Sam Same' : 'Pat Same', email: `p${n}@example.org`, membershipNumber: '000033001', verification: 'not_found' as const });
    const other = (...of: number[]) => ({ otherClaims: of.map(who) });
    const card = (n: number, more: object): PendingSignup => ({ ...SIGNUP, ...who(n), requestId: `6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0${n}`, ...more });
    const { main } = await open({ requests: [card(1, { ...other(3), earlierClaim: who(2) }), card(2, other(1, 3)), card(3, { ...other(2), earlierClaim: who(1) })] });
    const names = [...main.matchAll(/<section class="earlier-claim" aria-label="([^"]*)"/g)].map((m) => m[1]);
    expect(names).toHaveLength(6);
    expect(new Set(names).size).toBe(6);
    expect(names[0]).toBe('The earlier claim on the number of Pat Same, p1@example.org: Pat Same, p2@example.org');
    expect(names[1]).toBe('Another claim on the number of Pat Same, p1@example.org: Sam Same, p3@example.org');
    // What everybody reads stays short.
    expect([...main.matchAll(/<h3[^>]*>([^<]*)<\/h3>/g)].map((m) => m[1])).toEqual(expect.arrayContaining(['The earlier claim', 'Another claim on this number']));
  });
});
