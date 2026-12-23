// A call that saves and got no clear answer. The API saves whole or not at all, and says so, unless the answer is
// lost on the way: its database did not say (UNKNOWN), the site stopped waiting (API_TIMEOUT_MS), the connection was
// cut, or the answer cannot be read. The change may then be made, so the page says to look first
// (src/lib/not-confirmed.ts), and never "Nothing was saved".
//
// Which calls save is read from the API's own definition: every one it does not mark as a read (NO_SIDE_EFFECTS).
import type { DescService } from '@bufbuild/protobuf';
import { MethodOptions_IdempotencyLevel } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { ApiUnavailable } from './client';

/** The change may have been made: an ApiUnavailable whose page says to look first. */
export class NotConfirmed extends ApiUnavailable {
  constructor(rpc: string) {
    super(rpc);
    this.name = 'NotConfirmed';
  }
}

/** The API's own words for a change it did not make (its db/errors.ts and grpc/interceptors.ts). */
export const API_NOT_MADE: Partial<Record<Code, string>> = {
  [Code.Unavailable]: 'the database did not answer, please try again',
  [Code.Internal]: 'internal error',
};
/** Node's codes for a connection that was never made. */
const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
const LOST: readonly Code[] = [Code.Unknown, Code.DeadlineExceeded, Code.Canceled, Code.DataLoss];

function mayBeMade(error: unknown): boolean {
  const failure = ConnectError.from(error);
  if (LOST.includes(failure.code)) return true;
  const said = API_NOT_MADE[failure.code];
  if (said === undefined || failure.rawMessage === said) return false;
  const cause = failure.cause as { code?: unknown } | undefined;
  return !(typeof cause?.code === 'string' && NEVER_CONNECTED.has(cause.code));
}

/** What a client throws for a failed call no refusal of its own names. */
export function failureOf(services: readonly DescService[], rpc: string, error: unknown): ApiUnavailable {
  const saves = services.some((service) => service.methods.some((m) => m.name === rpc && m.idempotency !== MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS));
  return saves && mayBeMade(error) ? new NotConfirmed(rpc) : new ApiUnavailable(rpc);
}
