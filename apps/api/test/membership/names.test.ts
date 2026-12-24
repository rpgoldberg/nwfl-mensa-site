// The one rule for a person's name, typed or taken from the sign-in token, held to the list both apps
// read (test/fixtures/name-rules.json; the web's side is apps/web/server/__tests__/names.test.ts). Then through the API:
// a sign-up and a profile change refuse the names, in words that never give one back, and a sign-in name is cleaned.
import { readFileSync } from 'node:fs';
import { type Client, Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MembershipService } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { cleanName, nameProblem } from '../../src/membership/names.js';
import { type Api, PEOPLE, as, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';

interface Rules {
  taken: { name: string; what: string }[];
  refused: { name: string; what: string; problem: 'hidden' | 'blank' }[];
  cleaned: { given: string; kept: string }[];
}
const RULES = JSON.parse(readFileSync(new URL('../fixtures/name-rules.json', import.meta.url), 'utf8')) as Rules;

describe('the rule for a name', () => {
  it.each(RULES.taken)('takes $what', ({ name }) => {
    expect(nameProblem(name)).toBeUndefined();
    expect(cleanName(name)).toBe(name);
  });

  it.each(RULES.refused)('refuses $what', ({ name, problem }) => {
    expect(nameProblem(name)).toBe(problem);
  });

  it('keeps of a sign-in name only what a typed one could hold', () => {
    for (const { given, kept } of RULES.cleaned) expect(cleanName(given), JSON.stringify(given)).toBe(kept);
    for (const { name } of RULES.refused) {
      const kept = cleanName(name);
      expect(kept === '' || nameProblem(kept) === undefined, JSON.stringify(name)).toBe(true);
    }
  });
});

describe.skipIf(!live)('through the API', () => {
  let api: Api;
  let membership: Client<typeof MembershipService>;
  const APPROVER = as('approver-token');

  beforeAll(async () => {
    api = await startApi('nwfl_names');
    membership = api.client(MembershipService);
    PEOPLE['nm-hidden-token'] = { client: 'site', subject: 'sub-nm-hidden', groups: ['nwfl-users'], scopes: [], name: '\u202eSam\u200b Sample', email: 'sam@example.org' };
    PEOPLE['nm-blank-token'] = { client: 'site', subject: 'sub-nm-blank', groups: ['nwfl-users'], scopes: [], name: '\u200b\u3164', email: 'blank@example.org' };
  });
  afterAll(async () => {
    delete PEOPLE['nm-hidden-token'];
    delete PEOPLE['nm-blank-token'];
    await api?.close();
  });

  it('a sign-up and a profile change refuse each such name, first or last, and say no name back', async () => {
    const joiner = as('joiner-token');
    const words = { hidden: 'has a hidden character', blank: 'is needed' };
    const refused = async (call: Promise<unknown>, which: string, problem: 'hidden' | 'blank', name: string) => {
      const error = await call.then(() => undefined, (e: unknown) => e as { code: Code; rawMessage: string });
      expect(error?.code, JSON.stringify(name)).toBe(Code.InvalidArgument);
      expect(error?.rawMessage).toBe(`a ${which} ${words[problem]}`);
    };
    for (const { name, problem } of RULES.refused) {
      await refused(membership.submitSignup({ firstName: 'Ann', lastName: name, membershipNumber: '770001' }, joiner), 'last name', problem, name);
      // A first name is optional on a plain sign-up: only an empty one is left out.
      if (name.trim() !== '') await refused(membership.submitSignup({ firstName: name, lastName: 'Sample', membershipNumber: '770001' }, joiner), 'first name', problem, name);
    }
    const { requestId } = await membership.submitSignup({ firstName: 'Ann', lastName: 'O\u2019Example', membershipNumber: '770001' }, joiner);
    await membership.approveSignup({ requestId }, APPROVER);
    for (const { name, problem } of RULES.refused) await refused(membership.updateMyProfile({ firstName: name, lastName: 'Sample' }, joiner), 'first name', problem, name);
    expect((await membership.getMyAccount({}, joiner)).profile).toMatchObject({ firstName: 'Ann', lastName: 'O\u2019Example' });
  });

  it('a sign-in name is stored cleaned; one with nothing to see is no name', async () => {
    const { requestId } = await membership.submitSignup({ firstName: 'Sam', lastName: 'Sample', membershipNumber: '770002' }, as('nm-hidden-token'));
    expect((await membership.listSignupRequests({}, APPROVER)).requests.find((r) => r.requestId === requestId)?.displayName).toBe('Sam Sample');
    await expect(membership.submitSignup({ firstName: 'Sam', lastName: 'Sample', membershipNumber: '770003' }, as('nm-blank-token'))).rejects.toMatchObject({ code: Code.FailedPrecondition });
  });
});
