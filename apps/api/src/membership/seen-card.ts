// ============================================================================
// A decision on a sign-up rests on what its card showed the approver. `seen`
// (SignupRequest) is a digest of all of that: the very message the list sends,
// so nothing can be shown and left out here, and what the decision rests on
// beside it (`more`: which earlier sign-up, how that one stands, the account,
// the fresh check, the last change on record). A decision sends it back, and
// the service compares it with the sign-up as it is, under its row's lock and
// in the decision's own transaction. It is no secret and proves nothing about
// the caller: only that they decide on the sign-up as it is now.
// ============================================================================
import { createHash } from 'node:crypto';
import { type MessageShape, toBinary } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { SignupRequestSchema } from '../gen/nwfl/mensa/v1/membership_pb.js';

export type Card = MessageShape<typeof SignupRequestSchema>;

/** The card with its `seen`. */
export function withSeen(card: Card, more: readonly (string | number | boolean | null)[]): Card {
  card.seen = '';
  card.seen = createHash('sha256').update(toBinary(SignupRequestSchema, card)).update(JSON.stringify(more)).digest('hex');
  return card;
}

/** Refuses a decision made on a card that has changed since, or is gone. `now` is read under the row's lock. */
export function requireAsSeen(now: Card | undefined, seen: string): void {
  if (now?.seen !== seen) throw new ConnectError('this sign-up has changed since it was shown: look at it again', Code.Aborted);
}
