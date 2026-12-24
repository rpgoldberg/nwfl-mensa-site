// ARCH-SCALE with "Give members a prepared copy of every file": an issue with nothing hidden from members, under a members
// policy that shows everything. Members used to be given the original then, which has no text in the index. Now they are
// given a copy, the ledger says so, and the members' search, the copies it checks and the copies hashed ahead must all
// read that same copy. The real engine and the real reader make and read it. Every word is made up.
import type { Client } from '@connectrpc/connect';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { servedCopies } from '../../src/content/files.js';
import { type SearchResponse, SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { textReply } from '../../src/pdf/gate-text.js';
import { drain } from '../../src/pdf/regenerate.js';
import { readPdf, storeOriginal } from '../../src/pdf/store.js';
import { copyShas } from '../../src/search/copy-shas.js';
import { indexFile } from '../../src/search/pages.js';
import { type Api, MEMBER, OFFICER, insertId, startApi } from '../helpers/api.js';
import { superuser } from '../helpers/archive.js';
import { publishItem } from '../helpers/content.js';
import { live } from '../helpers/pg.js';
import { pagesPdf } from './synthetic.js';

const STORER = { sub: 'sub-officer', groups: ['nwfl-members', 'nwfl-officers'] };

describe.skipIf(!live)('search of an issue with nothing hidden from members', () => {
  let api: Api;
  let owner: pg.Client;
  let search: Client<typeof SearchService>;
  const files: Record<'public' | 'members', string> = { public: '', members: '' };

  const pages = (response: SearchResponse) => response.hits.flatMap((hit) => (hit.hit.case === 'issuePage' ? [[hit.hit.value.fileId, hit.hit.value.page]] : []));

  beforeAll(async () => {
    api = await startApi('nwfl_memberssearch', { search: { perSecond: 100_000, burst: 100_000 } });
    owner = await superuser(api);
    search = api.client(SearchService);
    await owner.query(`UPDATE redaction_policy SET action = 'show' WHERE tenant_id = 'nwflorida' AND audience = 'members'`);
    const office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    const bytes = { public: await pagesPdf([['Regatta news for everyone']]), members: await pagesPdf([['Regatta news for everyone'], ['Members: the hayride leaves at dusk']]) };
    const { versionId } = await publishItem(api.pool, {
      slug: 'pensa-mensa-2012-03', kind: 'document', officeId: office, title: 'Pensa Mensa, March-April 2012', body: { blocks: [] },
      files: (['public', 'members'] as const).map((audience) => ({ objectKey: `march-${audience}.pdf`, audience, bytes: bytes[audience] })),
    });
    for (const audience of ['public', 'members'] as const) {
      files[audience] = (await api.pool.query<{ id: string }>(`SELECT id FROM stored_file WHERE version_id = $1 AND audience = $2`, [versionId, audience])).rows[0]!.id;
      await storeOriginal(api.pool, { fileId: files[audience], bytes: bytes[audience], ...STORER });
    }
    expect(await drain(api.worker, { index: (fileId) => indexFile(api.worker, fileId, { text: ({ copy, quotes }) => textReply({ kind: 'text', copy, quotes }) }) })).toBe(2);
  }, 180_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  it('members are given a copy, the ledger says a copy was served, and its hash is the one the search checks', async () => {
    const read = await readPdf(api.pool, files.members, 'members');
    expect(read).toMatchObject({ kind: 'pdf', original: false });
    const row = (await owner.query<{ served: string; output: Buffer; hash: string }>(
      `SELECT inputs ->> 'served' AS served, output_sha256 AS output, inputs ->> 'input_hash' AS hash FROM publication_ledger
        WHERE subject_kind = 'stored_file' AND subject_id = $1 AND audience = 'members' AND current_to IS NULL`,
      [files.members],
    )).rows[0]!;
    expect(row.served).toBe('copy');
    const served = await servedCopies(api.pool, [files.members, files.public], 'members');
    expect(served.get(files.members)?.toString('hex')).toBe(row.hash);
    expect(served.size).toBe(2);
    const shas = await copyShas().of(api.pool, [{ fileId: files.members, hash: served.get(files.members)! }]);
    expect(shas.get(files.members)).toEqual(row.output);
  });

  it('members and officers find both its pages in the members file; the public finds the public file alone', async () => {
    for (const who of [MEMBER, OFFICER]) {
      expect(pages(await search.search({ query: 'regatta' }, who))).toEqual([[files.members, 1]]);
      expect(pages(await search.search({ query: 'hayride' }, who))).toEqual([[files.members, 2]]);
    }
    expect(pages(await search.search({ query: 'regatta' }))).toEqual([[files.public, 1]]);
    expect(pages(await search.search({ query: 'hayride' }))).toEqual([]);
  });

  it('the copies hashed ahead hold the members\' copies too, so the search then hashes none', async () => {
    const shas = copyShas();
    const copies = (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM pdf_copy WHERE status = 'ready' AND NOT stale`)).rows[0]!.n;
    expect(await shas.warm(api.pool, () => Promise.resolve(true))).toBe(copies);
    const served = await servedCopies(api.pool, [files.members, files.public], 'members');
    const asked = [...served].map(([fileId, hash]) => ({ fileId, hash }));
    expect((await shas.of(api.pool, asked, () => expect.fail('a copy was hashed again'))).size).toBe(2);
  });
});
