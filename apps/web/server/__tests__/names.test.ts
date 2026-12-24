// The web's copy of the rule for a person's name, held to the API's own list of examples
// (apps/api/test/fixtures/name-rules.json, which apps/api/test/membership/names.test.ts holds its copy to), in the two
// places that use it: the forms (src/lib/signup.ts) and the names taken from the sign-in (server/session.mjs).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseProfileForm, parseSignupForm } from '../../src/lib/signup';
import { cleanName, nameProblem } from '../names.mjs';
import { newSession } from '../session.mjs';

interface Rules {
  taken: { name: string; what: string }[];
  refused: { name: string; what: string; problem: 'hidden' | 'blank' }[];
  cleaned: { given: string; kept: string }[];
}
const RULES = JSON.parse(readFileSync(new URL('../../../api/test/fixtures/name-rules.json', import.meta.url), 'utf8')) as Rules;
const form = (values: Record<string, string>) => (name: string) => values[name];

describe('the rule for a name, on the list the API holds too', () => {
  it.each(RULES.taken)('takes $what, in a sign-up, a profile and a sign-in', ({ name }) => {
    expect(nameProblem(name)).toBeUndefined();
    expect(parseProfileForm(form({ firstName: name, lastName: name }))).toEqual({ ok: true, value: { firstName: name, lastName: name } });
    expect(parseSignupForm(form({ firstName: name, lastName: name, membershipNumber: '770001' })).ok).toBe(true);
    expect(newSession({ sub: 's', groups: [], name, given_name: name }, 1)).toMatchObject({ name, givenName: name });
  });

  it.each(RULES.refused)('refuses $what', ({ name, problem }) => {
    expect(nameProblem(name)).toBe(problem);
    const words = problem === 'blank' ? 'Enter your last name.' : 'Type your last name again: it has a hidden character that cannot be kept.';
    expect(parseProfileForm(form({ firstName: 'Ann', lastName: name }))).toMatchObject({ ok: false, errors: { lastName: words } });
  });

  it('keeps of a sign-in name only what a typed one could hold; with nothing left, the next one', () => {
    for (const { given, kept } of RULES.cleaned) {
      expect(cleanName(given), JSON.stringify(given)).toBe(kept);
      expect(newSession({ sub: 's', groups: [], name: given, preferred_username: 'ann' }, 1).name).toBe(kept === '' ? 'ann' : kept);
    }
    expect(newSession({ sub: 's', groups: [], name: '\u200b', preferred_username: '\u3164' }, 1).name).toBe('Member');
  });

  it('never cuts a character in two at the length limit', () => {
    const { name } = newSession({ sub: 's', groups: [], name: '\u{1e900}'.repeat(100) }, 1);
    expect([...name]).toHaveLength(80);
    expect(name).not.toMatch(/[\ud800-\udfff]/u);
  });
});
