// The tests and the migration image run on the PostgreSQL major the site uses: LIVE_PG_MAJOR in
// scripts/live-pg.sh, the one place that names it. When the site's cluster moves to a new major, change it
// there; the tests below then fail until the database image and Dockerfile.migrate have followed.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { asSuper, dropDatabase, freshDatabase, live } from '../helpers/pg.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8');

/** A value scripts/live-pg.sh sets, exactly once and as a plain literal. */
function setting(name: string): string {
  const found = [...read('apps/api/scripts/live-pg.sh').matchAll(new RegExp(`^${name}=(\\S+)$`, 'gm'))].map((m) => m[1]!);
  expect(found, `${name} is set once in scripts/live-pg.sh`).toHaveLength(1);
  return found[0]!;
}

/** Every PostgreSQL server image a text names, as { ref, major }. */
const images = (text: string): { ref: string; major: string }[] =>
  [...text.matchAll(/(?:(?<![\w./-])postgres|cloudnative-pg\/postgresql):(\d+)[\w.-]*(?:@sha256:[0-9a-f]{64})?/g)].map((m) => ({ ref: m[0], major: m[1]! }));

describe('the PostgreSQL the tests run on', () => {
  it('finds an image by its tag, and no connection string', () => {
    expect(images('FROM postgres:16.1-alpine')).toEqual([{ ref: 'postgres:16.1-alpine', major: '16' }]);
    expect(images('ghcr.io/cloudnative-pg/postgresql:16.1-x')).toEqual([{ ref: 'cloudnative-pg/postgresql:16.1-x', major: '16' }]);
    expect(images('postgres://u:p@h:5432/d postgres:$pw@127.0.0.1')).toEqual([]);
  });

  it('is the live major, on the image the site\'s cluster runs, pinned by digest', () => {
    const major = setting('LIVE_PG_MAJOR');
    expect(major).toMatch(/^\d+$/);
    expect(setting('LIVE_PG_IMAGE')).toMatch(new RegExp(`^ghcr\\.io/cloudnative-pg/postgresql:${major}\\.\\d+-\\d{12}-minimal-trixie@sha256:[0-9a-f]{64}$`));
  });

  it('is the live major in every tracked file that names a PostgreSQL image, each pinned by digest', () => {
    const major = setting('LIVE_PG_MAJOR');
    const files = execFileSync('git', ['-C', ROOT, 'grep', '-lIE', 'postgres(ql)?:[0-9]'], { encoding: 'utf8' }).trim().split('\n');
    const named = files.filter((file) => !/\.test\.ts$/.test(file)).flatMap((file) => images(read(file)).map((image) => ({ file, ...image })));
    expect(named.map(({ file }) => file)).toEqual(expect.arrayContaining(['apps/api/Dockerfile.migrate', 'apps/api/scripts/live-pg.sh']));
    for (const { file, ref, major: found } of named) {
      expect(found, `${file}: ${ref}`).toBe(major);
      expect(ref, `${file} pins it by digest`).toMatch(/@sha256:[0-9a-f]{64}$/);
    }
  });

  it('is started by the one function both scripts share', () => {
    for (const script of ['test-db.sh', 'smoke-migrate-image.sh']) {
      const text = read(`apps/api/scripts/${script}`);
      expect(text, script).toMatch(/^\. "\$ROOT\/scripts\/live-pg\.sh"$/m);
      expect(text, script).toMatch(/live_pg_run /);
      expect(images(text), script).toEqual([]);
    }
  });

  it.skipIf(!live)('answers with the live major, and sorts and classes characters as the site\'s database does', async () => {
    const name = await freshDatabase('nwfl_livepg');
    try {
      const { rows } = await asSuper((client) =>
        client.query(
          `SELECT (current_setting('server_version_num')::int / 10000)::text AS major, pg_encoding_to_char(encoding) AS encoding,
                  datlocprovider::text AS provider, datcollate, datctype, current_setting('TimeZone') AS timezone
             FROM pg_database WHERE datname = $1`,
          [name],
        ),
      );
      // The locale is the one the site's cluster was made with: C.UTF-8 from libc.
      expect(rows).toEqual([{ major: setting('LIVE_PG_MAJOR'), encoding: 'UTF8', provider: 'c', datcollate: 'C.UTF-8', datctype: 'C.UTF-8', timezone: 'UTC' }]);
    } finally {
      await dropDatabase(name);
    }
  });
});
