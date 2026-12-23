// ============================================================================
// PictureService's rule: the group's answers to the two open questions about
// event pictures (may a picture show people who did not say yes;
// may the text under a public one name anyone). One row, picture_rule;
// the database applies it when a set is made ready, approved, published and
// each time a picture is asked for, so a stricter answer works at once.
//
//   GetPictureRule   officers, the Admin and the Webmaster
//   SetPictureRule   the Admin alone (checked first; the database checks again)
//
// Whether the picture sets are open is told here and changed nowhere in the API:
// a step of the release does that, as the schema's owner.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { traceId } from '../audit/audit.js';
import { callerOf } from '../auth/caller.js';
import { requireAdmin, requireEditorReader } from '../auth/roles.js';
import { dbError } from '../db/errors.js';
import { inTransaction } from '../db/tx.js';
import type { Db } from '../db/pool.js';
import { PictureNamesRule, PicturePeopleRule, type PictureRule, PictureRuleSchema, type PictureService } from '../gen/nwfl/mensa/v1/pictures_pb.js';

const PEOPLE = new Map<PicturePeopleRule, string>([
  [PicturePeopleRule.AGREED_ONLY, 'agreed_only'],
  [PicturePeopleRule.NOT_NEEDED, 'not_needed'],
  [PicturePeopleRule.MEMBERS_UNTIL_AGREED, 'members_until_agreed'],
]);
const NAMES = new Map<PictureNamesRule, string>([
  [PictureNamesRule.NONE, 'none'],
  [PictureNamesRule.FIRST_NAMES_AGREED, 'first_names_agreed'],
]);
const wireOf = <K>(words: Map<K, string>, word: string): K => [...words].find(([, stored]) => stored === word)![0];

export async function readPictureRule(db: Pick<Db, 'query'>): Promise<PictureRule> {
  const { rows } = await db.query<{ people: string; names: string; sets_open: boolean; set_at: Date | null }>(
    `SELECT people, names, sets_open, CASE WHEN set_by_sub IS NOT NULL THEN set_at END AS set_at FROM picture_rule`,
  );
  const row = rows[0]!;
  return create(PictureRuleSchema, {
    people: wireOf(PEOPLE, row.people),
    names: wireOf(NAMES, row.names),
    setsOpen: row.sets_open,
    ...(row.set_at === null ? {} : { setAt: timestampFromDate(row.set_at) }),
  });
}

export function ruleHandlers({ db }: { db: Db }) {
  return {
      getPictureRule: async (_request, ctx) => {
        requireEditorReader(callerOf(ctx.values));
        return { rule: await readPictureRule(db) };
      },
      setPictureRule: async (request, ctx) => {
        const caller = callerOf(ctx.values);
        requireAdmin(caller);
        const [people, names] = [PEOPLE.get(request.people), NAMES.get(request.names)];
        if (people === undefined || names === undefined) throw new ConnectError('answer both: people in pictures, and names under them', Code.InvalidArgument);
        try {
          // Read before it is saved: nothing after that can fail and say that it was not.
          return await inTransaction(db, async (client) => {
            await client.query(`SELECT picture_rule_set($1, $2, $3, $4, $5)`, [people, names, caller.subject, [...caller.groups], traceId()]);
            return { rule: await readPictureRule(client) };
          });
        } catch (error) {
          throw dbError(error);
        }
      },
  } satisfies Partial<ServiceImpl<typeof PictureService>>;
}
