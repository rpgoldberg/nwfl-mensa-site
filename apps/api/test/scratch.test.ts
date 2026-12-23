import { expect, it } from 'vitest';

it('fails on purpose, to see the last job fail', () => {
  expect(1).toBe(2);
});
