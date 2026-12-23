// LOAD-OLD: the older issues (nwfl-issue/3) on a migrated database, with the real API, PDF engine and
// search index. Every person here is made up.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { marksSha256 } from '../../src/load/load.js';
import { MEMBER } from '../helpers/api.js';
import { live } from '../helpers/pg.js';
import { type IssueDb, issueDb } from './issue-db.js';
import { MARKS, type V3Options, bundleJson, membersPdf, publicInputHash, publicPdf, sha256 } from './bundle.js';

const hex = (bytes: Uint8Array): string => sha256(bytes).toString('hex');

describe.skipIf(!live)('an older issue', () => {
  let db: IssueDb;
  let made = 0;
  /** A month of its own for each issue. */
  const month = (): string => {
    const n = made++;
    return `${1990 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
  };

  beforeAll(async () => {
    db = await issueDb('nwfl_old');
  }, 60_000);
  afterAll(() => db?.close());

  describe('its title, number and extras', () => {
    it('loads a monthly issue with no number: its title, no summary, its address, and an approval that names them', async () => {
      const period = month();
      const loaded = await db.apply({ period });
      expect(loaded).toMatchObject({ status: 'loaded', marks: MARKS.length });
      expect(await db.item(loaded.itemId)).toEqual({ slug: `pensa-mensa-${period}`, state: 'published' });
      expect(await db.version(loaded.itemId)).toMatchObject({
        title: 'Pensa Mensa, January 1990',
        summary: '',
        visibility: 'public',
        approval_reason:
          `Issue loader, approved as ARCHIVE for everyone: Pensa Mensa, January 1990 (no volume or number), posted as editor: marks sha256 ${marksSha256(MARKS)}, ` +
          `public inputHash ${publicInputHash(await publicPdf(period), MARKS)}, members sha256 ${hex(await membersPdf(period))}`,
      });
      const { item } = await db.content.getPublishedItem({ slug: `pensa-mensa-${period}` }, MEMBER);
      expect(item?.live).toMatchObject({ title: 'Pensa Mensa, January 1990', summary: '' });
    });

    it("loads a month's extras beside its issue, each at an address of its own", async () => {
      const period = month();
      const all: V3Options[] = [{ period, volume: 4 }, { period, extra: { kind: 'flyer' } }, { period, extra: { kind: 'flyer', n: 2 } }];
      const loaded = [];
      for (const [n, options] of all.entries()) loaded.push(await db.apply({ ...options, publicPdf: await publicPdf(`${period} ${n}`), membersPdf: await membersPdf(`${period} ${n}`) }));
      expect(await Promise.all(loaded.map(async ({ itemId }) => (await db.item(itemId)).slug))).toEqual([`pensa-mensa-${period}`, `pensa-mensa-${period}-flyer`, `pensa-mensa-${period}-flyer-2`]);
      expect((await db.version(loaded[2]!.itemId)).title).toBe('Pensa Mensa, February 1990: Flyer 2');
    });

    it('is unchanged when run again, and refused with another title, number or office for the same files', async () => {
      const options: V3Options = { period: month(), volume: 3 };
      const first = await db.apply(options);
      const before = await db.snapshot();
      expect(await db.apply(options)).toEqual({ ...first, status: 'unchanged' });
      expect(await db.snapshot()).toEqual(before);
      for (const other of [{ months: 2 }, { volume: 4 }, { number: 1 }, { office: 'publications' }]) await db.refused({ ...options, ...other }, /already loaded under another approval/);
    });

    it('loads and repeats an issue of the earlier formats beside it, and refuses it in this one: another approval', async () => {
      const period = month();
      for (const format of ['nwfl-issue/1', 'nwfl-issue/2'] as const) {
        const at = format === 'nwfl-issue/1' ? period : month();
        const json = await bundleJson({ format, period: at });
        expect((await db.load(json)).status).toBe('loaded');
        expect((await db.load(json)).status).toBe('unchanged');
        await db.refused({ period: at, months: 2, volume: 30, number: 5 }, /already loaded under another approval/);
      }
    });
  });
});
