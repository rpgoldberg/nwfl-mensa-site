import { create } from '@bufbuild/protobuf';
import { describe, expect, it } from 'vitest';
import { PictureSetVersionSchema } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import { answersOf, factsFrom } from './picture-facts';
import { answered, baseOf, moved, versionIn, without } from './picture-set';

const version = create(PictureSetVersionSchema, {
  versionId: 'v', stamp: { updatedAt: { seconds: 1798000000n, nanos: 7 } },
  pictures: [{ pictureId: 'a', facts: { caption: 'A' } }, { pictureId: 'gone', removed: true }, { pictureId: 'b', facts: { caption: 'B' }, places: [{ place: 1 }] }, { pictureId: 'c' }],
});
const ids = (entries: { pictureId?: string }[] | undefined) => entries?.map((e) => e.pictureId);

describe('a change to a set', () => {
  it('works on the draft, else on what is published, with the base that was opened', () => {
    expect(versionIn({ live: version })).toBe(version);
    expect(versionIn({ live: version, working: create(PictureSetVersionSchema, { versionId: 'w' }) })?.versionId).toBe('w');
    expect(baseOf(version)).toBe('1798000000.000000007');
    expect(baseOf(create(PictureSetVersionSchema, {}))).toBe('');
  });
  it('sends the whole draft, the others as they are, and never one that was taken down', () => {
    const said = factsFrom({ ...answersOf(undefined, []), caption: 'New' });
    const sent = answered(version, 'a', said)!;
    expect(ids(sent)).toEqual(['a', 'b', 'c']);
    expect(sent[0]!.facts).toMatchObject({ caption: 'New' });
    expect(sent[1]).toMatchObject({ facts: { caption: 'B' }, places: [{ place: 1 }] });
    expect(answered(version, 'x', said)).toBeUndefined();
    expect(answered(version, 'gone', said)).toBeUndefined();
  });
  it('moves a picture past the next one that is shown, and no further than the ends', () => {
    expect(ids(moved(version, 'b', -1))).toEqual(['b', 'a', 'c']);
    expect(ids(moved(version, 'b', 1))).toEqual(['a', 'c', 'b']);
    for (const [id, by] of [['a', -1], ['c', 1], ['x', 1], ['x', -1], ['gone', 1]] as const) expect(moved(version, id, by), `${id} ${by}`).toBeUndefined();
  });
  it('leaves one out, one that was taken down too', () => {
    expect(ids(without(version, 'b'))).toEqual(['a', 'c']);
    expect(ids(without(version, 'gone'))).toEqual(['a', 'b', 'c']);
    expect(without(version, 'x')).toBeUndefined();
  });
});
