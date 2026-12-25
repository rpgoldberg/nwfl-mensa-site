// The hint for a link to the group's earlier site in a piece's text: one for each address, at the line it first stands on.
import { describe, expect, it } from 'vitest';
import { oldLinkHints } from './old-links.js';

const A = 'https://www.nwflorida.us/a';
const hints = (source: string) => oldLinkHints(source).map(({ line, message }) => [line, /^the address "([^"]+)" is not linked on the site/.exec(message)?.[1]]);

describe('oldLinkHints', () => {
  it('names each address once, at its own line, also when one begins like another', () => {
    expect(hints(`See [one](${A}b).\n\nAnd [two](${A}).\n\nAgain [one](${A}b), [two](${A}).`)).toEqual([[1, `${A}b`], [3, A]]);
  });

  it('says nothing of an address in plain text, of an email address or of another site', () => {
    expect(hints(`${A} or [write](mailto:games@nwflorida.us) or [events](https://nwflmensa.us/events)`)).toEqual([]);
  });
});
