// ============================================================================
// What a picture set adds to the workflow every piece takes (content/workflow.ts):
//
//   requireComplete  before a set is made ready, approved or published: the sets
//                    are open, and nothing is missing. The database refuses the
//                    same (picture_set_problems, 0049's triggers); this says it in
//                    sentences first.
//   pictureSetHash   the hash an approval is bound to: everything a reviewer
//                    judges, each picture's copies, texts, answers, order and
//                    places. A form of its own under its own tag, so every other
//                    kind's stored hashes stay as they are.
//   carryPictures    the new version made from the live one gets its pictures.
//
// A set goes to the website only, has no text of its own and no byline.
// ============================================================================
import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { traceId } from '../audit/audit.js';
import type { Caller } from '../auth/caller.js';
import { canonicalJson } from '../content/hash.js';
import type { TxClient } from '../db/tx.js';

export const PICTURE_SET = 'picture_set';

/** The database's words for what a set lacks, as an officer reads them. */
export const PROBLEM_WORDS: Readonly<Record<string, string>> = {
  no_pictures: 'Add at least one picture.',
  officers_only: 'A picture set is for the public or for members, not for officers only.',
  removed: 'This picture was taken down. Take it out of the set.',
  not_stored: 'This picture did not finish uploading. Take it out and add it again.',
  caption_missing: 'Write a caption.',
  alt_text_missing: 'Describe what the picture shows, in 10 letters or more, for people who cannot see it.',
  alt_text_repeats_caption: 'The description repeats the caption. Say what the picture shows.',
  people_not_sure: 'Say whether anyone in it can be recognized.',
  people_not_agreed: 'Someone in it can be recognized and has not said yes to this use.',
  consent_not_recorded: 'Say how, when and to which office the people in it said yes.',
  names_not_sure: 'Say whether the caption or the description names anyone.',
  names_not_allowed: 'Names are not used under public pictures. Take the name out.',
  child_not_sure: 'Say whether a child in it can be recognized.',
  child_shown: 'A picture in which a child can be recognized is not used.',
  home_not_sure: "Say whether it was taken at someone's home.",
  private_details_not_sure: 'Say whether it shows a name badge, a screen, a paper, a house number, a street sign or a car plate.',
  private_details_shown: 'It shows a name badge, a screen, a paper, a house number, a street sign or a car plate. Crop it or use another.',
  rights_not_sure: 'Say who took it and that they agree to its use.',
  credit_missing: 'Say who took it.',
  month_missing: 'Say in which month it was taken.',
  month_in_future: 'The month it was taken has not come yet.',
  public_in_members_set: 'This set is for members only, but the picture is marked for the public.',
};

const precondition = (message: string): ConnectError => new ConnectError(message, Code.FailedPrecondition);
const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);

export function refuseSetText(set: { visibility?: string; body?: string; onBehalfOf?: string }): void {
  if (set.body !== undefined && set.body.trim() !== '') throw invalid('a picture set has no text of its own: write each picture\'s caption');
  if (set.onBehalfOf !== undefined && set.onBehalfOf.trim() !== '') throw invalid('a picture set has no byline: say who took each picture');
  if (set.visibility === 'officers') throw invalid('a picture set is for the public or for members');
}

/** A set goes to the website, never to the newsletter, an edition or email. */
export function refuseSetPrint(asked: { newsletter: boolean; email: boolean; editionId: string | null; printAsIs?: boolean }): void {
  if (asked.newsletter || asked.email || asked.editionId !== null || asked.printAsIs === true) throw invalid('a picture set goes to the website only, not to the newsletter or email');
}

/**
 * No new set while sets are closed, not even a draft: a site from before the sets has no page for one. Whether they are
 * open is held until this ends, so a closing waits for it. A set that is there already is read and withdrawn as ever.
 */
export async function requireOpen(client: TxClient): Promise<void> {
  const open = (await client.query<{ open: boolean }>(`SELECT picture_sets_hold() AS open`)).rows[0]!.open;
  if (!open) throw precondition('Picture sets are not open yet.');
}

/** `publishing`: a picture taken down since the approval is no reason to stop; it is shown to nobody. */
export async function requireComplete(client: TxClient, version: { id: string; visibility: string }, publishing = false): Promise<void> {
  const open = (await client.query<{ open: boolean }>(`SELECT picture_sets_are_open() AS open`)).rows[0]!.open;
  if (!open) throw precondition('Picture sets are not open yet. The set is kept as it is.');
  const { rows } = await client.query<{ problem: string; position: number | null }>(
    `SELECT p.problem, e.position FROM picture_set_problems($1, $2) p LEFT JOIN picture_entry e ON e.version_id = $1 AND e.picture_id = p.picture_id
      WHERE NOT ($3 AND p.problem = 'removed') ORDER BY e.position NULLS FIRST, p.problem`,
    [version.id, version.visibility, publishing],
  );
  if (rows.length === 0) return;
  throw precondition(rows.map((row) => `${row.position === null ? '' : `Picture ${row.position}: `}${PROBLEM_WORDS[row.problem] ?? 'Something is missing.'}`).join(' '));
}

/** `text` holds the rest of what every piece's hash covers (hash.ts HashInput, but for its files). */
export async function pictureSetHash(client: TxClient, versionId: string, text: object): Promise<Buffer> {
  // Every column of an entry but the version's own ids; a date as its text, whatever the session's settings.
  const { rows } = await client.query<{ facts: Record<string, unknown> }>(
    `SELECT to_jsonb(e) - 'version_id' - 'item_id'
            || jsonb_build_object('taken_month', to_char(e.taken_month, 'YYYY-MM-DD'), 'consent_on', to_char(e.consent_on, 'YYYY-MM-DD'),
                 'copies', (SELECT coalesce(jsonb_object_agg(r.rendition, encode(r.sha256, 'hex')), '{}') FROM picture_rendition r WHERE r.picture_id = e.picture_id),
                 'places', (SELECT coalesce(jsonb_agg(l.place || coalesce(':' || l.series_id, '') ORDER BY l.place, l.series_id), '[]') FROM picture_place l
                             WHERE l.version_id = e.version_id AND l.picture_id = e.picture_id)) AS facts
       FROM picture_entry e WHERE e.version_id = $1 ORDER BY e.position`,
    [versionId],
  );
  return createHash('sha256')
    .update(canonicalJson({ v: 'pictures-1', ...text, pictures: rows.map((row) => row.facts) }))
    .digest();
}

export async function carryPictures(client: TxClient, from: string, to: string, caller: Caller): Promise<void> {
  await client.query(`SELECT picture_set_carry($1, $2, $3, $4, $5)`, [from, to, caller.subject, [...caller.groups], traceId()]);
}
