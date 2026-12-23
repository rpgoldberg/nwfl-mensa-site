// An affiliate grant opens an account for the id it is given, and an account's id is kept for good (the audit
// log has it too). So it is taken only in the one form the sign-in server gives, a lowercase UUID: never an email, a name
// or an address typed by mistake. The other calls on an account refuse an id no database can hold. All made up.
import { type Client, Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemberStatus, MembershipService } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { type Api, as, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';

const ID = '3f0c1a52-7b1e-4c1d-9a55-0d5a3b2c1e77';

describe.skipIf(!live)('The account an affiliate grant names', () => {
  let api: Api;
  let membership: Client<typeof MembershipService>;
  beforeAll(async () => {
    api = await startApi('nwfl_grant_subject');
    membership = api.client(MembershipService);
  });
  afterAll(async () => {
    await api?.close();
  });

  it.each([
    ['an email address', 'person.sample@example.org'],
    ['a name and an address', 'Sam Sample, 1 Example Way'],
    ['an id in capitals', ID.toUpperCase()],
    ['an id with a space', `${ID} `],
    ['an id with no hyphens', ID.replaceAll('-', '')],
    ['two ids', `${ID}\n${ID}`],
    ['nothing', ''],
  ])('is refused as %s: nothing is written, and it is not said back', async (_what, subject) => {
    const before = (await api.pool.query(`SELECT (SELECT count(*) FROM member_account) AS a, (SELECT max(id) FROM audit_event) AS e`)).rows;
    const error = ConnectError.from(await membership.grantAffiliate({ subject }, as('admin-token')).catch((e: unknown) => e));
    expect([error.code, error.rawMessage]).toEqual([Code.InvalidArgument, 'subject is not an account id']);
    expect((await api.pool.query(`SELECT (SELECT count(*) FROM member_account) AS a, (SELECT max(id) FROM audit_event) AS e`)).rows).toEqual(before);
  });

  it('is taken as the sign-in server writes it', async () => {
    await expect(membership.grantAffiliate({ subject: ID }, as('admin-token'))).resolves.toMatchObject({ account: { status: MemberStatus.AFFILIATE } });
  });

  it('removing and confirming refuse an id with a character no id holds, as a bad request', async () => {
    for (const call of [membership.removeMember({ subject: 'sub\u0000x' }, as('admin-token')), membership.confirmMember({ subject: 'sub\u0000x' }, as('admin-token'))]) {
      await expect(call).rejects.toMatchObject({ code: Code.InvalidArgument });
    }
  });
});
