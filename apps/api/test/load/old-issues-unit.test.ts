// LOAD-OLD: the nwfl-issue/3 bundle, for the older issues, and what it says that /1 and /2 do not.
// Every rule here needs no database. Every person here is made up.
import { describe, expect, it } from 'vitest';
import { LoadError, parseBundle } from '../../src/load/load.js';
import { LINKS, bundleJson, v3Json } from './bundle.js';

type Json = Record<string, unknown>;

/** The bundle's JSON with fields of one of its objects set, or taken out with undefined. */
function withIn(json: Json, at: string, fields: Json): Json {
  const copy = structuredClone(json);
  const target = at === '' ? copy : (copy[at] as Json);
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) delete target[key];
    else target[key] = value;
  }
  return copy;
}

const refusal = (json: Json): string => {
  try {
    parseBundle(json);
  } catch (error) {
    expect(error).toBeInstanceOf(LoadError);
    return (error as Error).message;
  }
  return 'not refused';
};

describe('the format nwfl-issue/3', () => {
  it('is read, with links or without them', async () => {
    expect(parseBundle(await v3Json())).toMatchObject({ format: 'nwfl-issue/3', issue: { period: '2015-03' }, office: 'editor' });
    expect(parseBundle(await v3Json()).links).toBeUndefined();
    expect(parseBundle(await v3Json({ links: LINKS })).links).toEqual(LINKS);
  });

  it('refuses links without their hash, and a hash without links', async () => {
    const json = await v3Json({ links: LINKS });
    expect(refusal(withIn(json, 'approval', { linksSha256: undefined }))).toMatch(/approval\.linksSha256 must be/);
    expect(refusal(withIn(json, '', { links: undefined }))).toBe('approval: unknown field linksSha256');
  });

  it('refuses the replacing fields of the earlier formats, which name one file only', async () => {
    const json = await v3Json();
    expect(refusal(withIn(json, 'approval', { revises: 'a'.repeat(64) }))).toBe('approval: unknown field revises');
  });

  it('leaves the earlier formats as they were: neither takes a field of this one', async () => {
    for (const format of ['nwfl-issue/1', 'nwfl-issue/2'] as const) {
      const json = await bundleJson({ format });
      expect(parseBundle(json).format).toBe(format);
      expect(refusal(withIn(json, '', { audience: 'members' }))).toBe('the bundle: unknown field audience');
      expect(refusal(withIn(json, 'issue', { months: 1 }))).toBe('issue: unknown field months');
      expect(refusal(withIn(json, 'approval', { nothingToMark: 'x' }))).toBe('approval: unknown field nothingToMark');
      expect(refusal(withIn(json, 'approval', { replaces: {} }))).toBe('approval: unknown field replaces');
    }
  });
});
