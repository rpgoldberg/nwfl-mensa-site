// ============================================================================
// VET: the earlier sign-up a duplicate claim names, as the approvers see it
// beside the later one (service.ts ListSignupRequests, for a waiting sign-up and
// for a late answer of the check). Fix 1 (N2): once rejected or reopened, only
// that there was one, and when: its name stays with the Admin and the
// Membership Officer (ListRejectedSignups). PROFILE-ERASE: an erased one holds
// no name and reads as closed too. A person chooses their display name, so the
// email always goes with it. NAME-HISTORY: whether its name was changed after
// the check confirmed another; which one, only where `reader` says the caller
// may read earlier names.
// ============================================================================
import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { protoDate } from '../events/zone.js';
import { type EarlierClaimSchema, Verification } from '../gen/nwfl/mensa/v1/membership_pb.js';
import { STILL_CONFIRMED } from './name-history.js';
import { SAME_NUMBER } from './one-number.js';

/** The check's outcomes, as they are stored. */
export const VERIFICATIONS: Record<string, Verification> = {
  unchecked: Verification.UNCHECKED,
  verified_local: Verification.VERIFIED_LOCAL,
  verified_other_group: Verification.VERIFIED_OTHER_GROUP,
  not_found: Verification.NOT_FOUND,
  error: Verification.ERROR,
  email_mismatch: Verification.EMAIL_MISMATCH,
  duplicate_claim: Verification.DUPLICATE_CLAIM,
};

export interface EarlierRow {
  /** Null: no earlier sign-up is named. */
  earlier_at: Date | null;
  earlier_closed: boolean | null;
  earlier_name: string | null;
  earlier_email: string | null;
  earlier_first: string | null;
  earlier_last: string | null;
  earlier_number: string | null;
  earlier_renamed: boolean;
  confirmed_first: string | null;
  confirmed_last: string | null;
  earlier_verification: string | null;
  earlier_verified_on: string | null;
  earlier_approved: boolean | null;
}

/** The columns of EarlierRow; `reader` is the boolean parameter: the caller reads earlier names. */
export const earlierColumns = (reader: string): string => `c.created_at AS earlier_at, c.closed AS earlier_closed,
  ${['display_name AS earlier_name', 'email AS earlier_email', 'first_name AS earlier_first', 'last_name AS earlier_last', 'membership_number AS earlier_number']
    .map((column) => `CASE WHEN NOT c.closed THEN c.${column.replace(' AS', ' END AS')}`)
    .join(', ')},
  CASE WHEN NOT c.closed THEN c.verification END AS earlier_verification, CASE WHEN NOT c.closed THEN c.verified_on::text END AS earlier_verified_on,
  NOT c.closed AND c.decision = 'approved' AS earlier_approved,
  k.id IS NOT NULL AS earlier_renamed, CASE WHEN ${reader}::boolean THEN k.first_name END AS confirmed_first, CASE WHEN ${reader}::boolean THEN k.last_name END AS confirmed_last`;

/** Of an earlier claim `c`: the name the check confirmed last where it now holds another, as `k`. */
const RENAMED = `LEFT JOIN LATERAL (SELECT h.id, h.first_name, h.last_name FROM member_name_history h WHERE h.sub = c.sub AND ${STILL_CONFIRMED} ORDER BY h.id DESC LIMIT 1) k
    ON NOT c.closed AND NOT c.names_confirmed`;

/** Joins the sign-up `named` by, as `c`, and `k`. Closed: not approved, erased, or its account ended, whether or not its person signed up again. */
export const earlierJoin = (named: string): string => `LEFT JOIN (SELECT q.*, q.decision = 'rejected' OR q.erased_at IS NOT NULL OR q.reopened_at IS NOT NULL
      OR (q.decision = 'approved' AND EXISTS (SELECT 1 FROM member_account e WHERE e.sub = q.sub AND e.status = 'removed')) AS closed FROM signup_request q) c ON c.id = ${named}
  ${RENAMED}`;

/** Joins every other person's open sign-up on the number of `s`, as `c` with `k`, but for the one the check named. */
export const OTHER_CLAIMS = `JOIN (SELECT *, false AS closed FROM signup_request) c ON c.id IS DISTINCT FROM s.conflicting_request_id AND ${SAME_NUMBER}
  ${RENAMED}`;

/** The message's field, left out when no earlier sign-up is named. */
export function earlierClaimOf(row: EarlierRow): { earlierClaim?: Claim } {
  return row.earlier_at === null ? {} : { earlierClaim: claimOf(row, row.earlier_at) };
}

type Claim = MessageInitShape<typeof EarlierClaimSchema>;
export const claimOf = (row: EarlierRow, at: Date): Claim => ({
  displayName: row.earlier_name ?? '',
  email: row.earlier_email ?? '',
  signedUpAt: timestampFromDate(at),
  closed: row.earlier_closed === true,
  firstName: row.earlier_first ?? '',
  lastName: row.earlier_last ?? '',
  membershipNumber: row.earlier_number ?? '',
  nameChangedAfterCheck: row.earlier_renamed,
  confirmedFirstName: row.confirmed_first ?? '',
  confirmedLastName: row.confirmed_last ?? '',
  ...(row.earlier_verification !== null ? { verification: VERIFICATIONS[row.earlier_verification] } : {}),
  ...(row.earlier_verified_on !== null ? { verifiedOn: protoDate(row.earlier_verified_on) } : {}),
  approved: row.earlier_approved === true,
});
