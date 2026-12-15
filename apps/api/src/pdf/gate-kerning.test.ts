// CODEQL-FIX (js/redos): the gate joins the pieces of a kerning-split string, `(Wa) -80 (ter)`, before it
// looks for withheld text. Its pattern must take time in step with the input: a copy is untrusted bytes,
// and a `)` followed by a long run of digits or dots with no `(` after it once made it backtrack
// exponentially (24 dots took about 70 ms, each two more four times as long).
import { describe, expect, it } from 'vitest';
import { joinKerned } from './gate.js';

describe('joining kerning-split strings', () => {
  it('joins pieces split by numbers, signs and spaces, and nothing else', () => {
    expect(joinKerned('[(Wa) -80 (ter)] TJ')).toBe('[(Water)] TJ');
    expect(joinKerned('(A)(B)')).toBe('(AB)');
    expect(joinKerned('(A) 12.5 -3 +.4\n(B)')).toBe('(AB)');
    expect(joinKerned('(A)1-2(B)')).toBe('(AB)');
    expect(joinKerned('(A) - (B)')).toBe('(A) - (B)');
    expect(joinKerned('(A) +-1 (B)')).toBe('(A) +-1 (B)');
    expect(joinKerned('(A) 1- (B)')).toBe('(A) 1- (B)');
    expect(joinKerned('(A) x (B)')).toBe('(A) x (B)');
    expect(joinKerned('(A) 1 (B) 2 (C)')).toBe('(ABC)');
  });

  // Short first: a regression fails here on time, in about a second, before the long input could hang the run.
  it('takes no time over a crafted input of 28 characters', () => {
    for (const run of ['.', '1']) {
      const crafted = `)${run.repeat(28)}`;
      const start = performance.now();
      expect(joinKerned(crafted)).toBe(crafted);
      expect(performance.now() - start).toBeLessThan(50);
    }
  });

  it('takes time in step with a crafted input of 10,000 characters', () => {
    for (const run of ['.', '1', '1.', ' 1', '-1', '1 ']) {
      const crafted = `)${run.repeat(Math.ceil(10_000 / run.length))}`;
      const start = performance.now();
      expect(joinKerned(crafted)).toBe(crafted);
      expect(performance.now() - start).toBeLessThan(50);
    }
  });
});
