// PictureService's rule (pictures/rule.ts): officers read the group's answers about people and names, the Admin
// alone changes them, and nobody opens the picture sets from here. Every person is made up.
import { type Client, Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PictureNamesRule, PicturePeopleRule, PictureService } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { type Api, as, startApi } from '../helpers/api.js';
import { grantRemovals } from '../helpers/picture-grants.js';
import { MIGRATOR, MIGRATOR_PW, live, urlFor, withClient } from '../helpers/pg.js';

const ADMIN = as('admin-token');

describe.skipIf(!live)('PictureService: the rule', () => {
  let api: Api;
  let pictures: Client<typeof PictureService>;
  beforeAll(async () => {
    api = await startApi('nwfl_picture_rule');
    await grantRemovals(api.db);
    pictures = api.client(PictureService);
  });
  afterAll(async () => {
    await api?.close();
  });

  it('starts at the stricter answers, with the sets closed and no time', async () => {
    const { rule } = await pictures.getPictureRule({}, as('officer-token'));
    expect(rule).toMatchObject({ people: PicturePeopleRule.AGREED_ONLY, names: PictureNamesRule.NONE, setsOpen: false });
    expect(rule?.setAt).toBeUndefined();
  });

  it('is read by officers, the Admin and the Webmaster, and by nobody else', async () => {
    for (const token of ['officer-token', 'lone-admin-token', 'lone-webmaster-token'] as const) await expect(pictures.getPictureRule({}, as(token)), token).resolves.toBeDefined();
    for (const token of ['member-token', 'agent-token', 'stray-admin-token'] as const) {
      const call = pictures.getPictureRule({}, as(token));
      if (token === 'stray-admin-token') await expect(call, token).resolves.toBeDefined(); // an officer; the stray group gives nothing more
      else await expect(call, token).rejects.toMatchObject({ code: Code.PermissionDenied });
    }
    await expect(pictures.getPictureRule({})).rejects.toMatchObject({ code: Code.Unauthenticated });
  });

  it('is changed by the Admin alone, with every pair of answers, audited, and read back with its time', async () => {
    const answers = { people: PicturePeopleRule.NOT_NEEDED, names: PictureNamesRule.FIRST_NAMES_AGREED };
    for (const token of ['officer-token', 'webmaster-token', 'pub-token', 'stray-admin-token', 'member-token'] as const) await expect(pictures.setPictureRule(answers, as(token)), token).rejects.toMatchObject({ code: Code.PermissionDenied });
    for (const people of [PicturePeopleRule.NOT_NEEDED, PicturePeopleRule.MEMBERS_UNTIL_AGREED, PicturePeopleRule.AGREED_ONLY]) {
      for (const names of [PictureNamesRule.FIRST_NAMES_AGREED, PictureNamesRule.NONE]) {
        expect((await pictures.setPictureRule({ people, names }, ADMIN)).rule).toMatchObject({ people, names, setsOpen: false });
        const { rule } = await pictures.getPictureRule({}, ADMIN);
        expect(rule).toMatchObject({ people, names });
        expect(rule?.setAt).toBeDefined();
      }
    }
    expect((await api.pool.query(`SELECT DISTINCT actor_sub, actor_kind FROM audit_event WHERE action = 'picture_rule_set'`)).rows).toEqual([{ actor_sub: 'sub-admin', actor_kind: 'user' }]);
  });

  it('wants both answers', async () => {
    for (const half of [{ people: PicturePeopleRule.NOT_NEEDED }, { names: PictureNamesRule.NONE }, { people: 99 as PicturePeopleRule, names: PictureNamesRule.NONE }]) {
      await expect(pictures.setPictureRule(half, ADMIN)).rejects.toMatchObject({ code: Code.InvalidArgument });
    }
  });

  it('says so once the sets are open, and changing the rule leaves them open', async () => {
    await withClient(urlFor(MIGRATOR, MIGRATOR_PW, api.db), (owner) => owner.query(`SELECT picture_sets_open(true, 'system:made-up', NULL)`));
    expect((await pictures.setPictureRule({ people: PicturePeopleRule.NOT_NEEDED, names: PictureNamesRule.NONE }, ADMIN)).rule?.setsOpen).toBe(true);
  });
});
