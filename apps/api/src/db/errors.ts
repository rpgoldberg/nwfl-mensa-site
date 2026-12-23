// ============================================================================
// A database refusal as a gRPC status, with a FIXED message per kind. The
// driver's message routinely quotes the refused row ("Key (slug)=(...)"), so
// it never reaches the caller or the log. Anything not listed passes through
// unchanged, and the access log masks it as INTERNAL.
//
// A lost or refused connection (checkout.ts) is UNAVAILABLE: ask again. One lost
// after COMMIT was sent is UNKNOWN, which no client library sends again by
// itself: the caller looks first whether the change was made.
// ============================================================================
import { Code, ConnectError } from '@connectrpc/connect';
import { CommitUnanswered, lostCode } from './checkout.js';

const BY_SQLSTATE: Record<string, [Code, string]> = {
  '23505': [Code.AlreadyExists, 'already exists'],
  '23503': [Code.FailedPrecondition, 'refers to something missing or still in use'],
  '23514': [Code.InvalidArgument, 'a value is not allowed'],
  '23502': [Code.InvalidArgument, 'a required value is missing'],
  '22P02': [Code.InvalidArgument, 'a value has the wrong form'],
  '22001': [Code.InvalidArgument, 'a value is too long'],
  '22007': [Code.InvalidArgument, 'a date or time has the wrong form'],
  '22008': [Code.InvalidArgument, 'a date or time is out of range'],
  // object_not_in_prerequisite_state: the workflow triggers (0003, 0007).
  '55000': [Code.FailedPrecondition, 'not allowed in this state'],
  // insufficient_privilege, from a SECURITY DEFINER function's own check (0013, 0023), and
  // invalid_parameter_value from one's argument check: the API checks first, so these are backstops.
  '42501': [Code.PermissionDenied, 'not permitted'],
  '22023': [Code.InvalidArgument, 'a value is not allowed'],
  '40001': [Code.Aborted, 'conflict, try again'],
  '40P01': [Code.Aborted, 'conflict, try again'],
};

export const UNAVAILABLE = 'the database did not answer, please try again';
export const COMMIT_UNKNOWN = 'the database did not say whether the change was saved: check before you try again';

/** What the caller hears of a lost or refused connection, its code for the log beside it; undefined for any other failure. */
export function connectionError(error: unknown): { status: ConnectError; code: string } | undefined {
  const code = lostCode(error);
  if (code === undefined) return undefined;
  const status = error instanceof CommitUnanswered ? new ConnectError(COMMIT_UNKNOWN, Code.Unknown) : new ConnectError(UNAVAILABLE, Code.Unavailable);
  return { status, code };
}

/** What a command says when its COMMIT got no answer; undefined for any other failure. Never "nothing applied": it may have been. */
export function notKnown(command: string, error: unknown): string | undefined {
  return error instanceof CommitUnanswered ? `${command}: ${error.message} (${error.code}); look before you run it again` : undefined;
}

export function dbError(error: unknown): unknown {
  if (error instanceof ConnectError) return error;
  // Left as it is: the access log says it, with its code (grpc/interceptors.ts).
  if (lostCode(error) !== undefined) return error;
  const sqlstate = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  const mapped = typeof sqlstate === 'string' ? BY_SQLSTATE[sqlstate] : undefined;
  return mapped === undefined ? error : new ConnectError(mapped[1], mapped[0]);
}
