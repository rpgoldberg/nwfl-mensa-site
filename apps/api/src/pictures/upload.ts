// ============================================================================
// A picture on its way in (PictureService.AddPicture). Its size and time are
// bounded before a byte of it is taken:
//
//   - the call gets a place of its own only once its caller was looked at
//     (officers.ts), and has a time limit from its headers on
//     (grpc/picture-calls.ts); one message is at most READ_MAX_BYTES;
//   - the head must come within HEAD_MS; the set it is for is checked on it alone;
//   - the size the head states is refused over 20 MiB, and no more than it states
//     is ever taken;
//   - the bytes are never gathered: each chunk goes on to the store as it comes,
//     and the next is asked for only when the store has taken it.
//
// The caller's own words for each refusal of the store are here too.
// ============================================================================
import { Code, ConnectError } from '@connectrpc/connect';
import type { AddPictureRequest, AddPictureRequest_Head } from '../gen/nwfl/mensa/v1/pictures_pb.js';
import type { StoreError, StoreReason } from './store.js';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_CHUNK = 64 * 1024;
/** How long a sender may take before the head. */
export const HEAD_MS = 5_000;

const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);

export interface Incoming {
  head: AddPictureRequest_Head;
  /** The bytes, once; it ends in an error when they are not what the head states. */
  chunks: AsyncIterable<Uint8Array>;
  /** Why `chunks` ended in an error, if it did: whoever read them may only say that they stopped. */
  problem: () => ConnectError | undefined;
}

export async function incoming(requests: AsyncIterable<AddPictureRequest>, headMs = HEAD_MS): Promise<Incoming> {
  const messages = requests[Symbol.asyncIterator]();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ConnectError('Nothing arrived. Send the picture again.', Code.DeadlineExceeded)), headMs);
  });
  const first = await Promise.race([messages.next(), late]).finally(() => clearTimeout(timer));
  if (first.done === true || first.value.part.case !== 'head') throw invalid('the head comes first');
  const head = first.value.part.value;
  if (head.sizeBytes > BigInt(MAX_UPLOAD_BYTES)) throw invalid(REFUSED.TOO_MANY_BYTES as string);
  if (head.sizeBytes < 1n) throw invalid('This file is empty.');
  if (head.sha256.length !== 32) throw invalid('sha256 is not one');
  const size = Number(head.sizeBytes);
  let problem: ConnectError | undefined;
  const stop = (message: string): ConnectError => (problem = invalid(message));
  async function* chunks(): AsyncGenerator<Uint8Array> {
    let taken = 0;
    for (;;) {
      const next = await messages.next().catch(() => {
        throw (problem = new ConnectError('the sender stopped', Code.Canceled));
      });
      if (next.done === true) break;
      const { part } = next.value;
      if (part.case !== 'chunk' || part.value.length > MAX_CHUNK) throw stop('only chunks of at most 64 KiB follow the head');
      taken += part.value.length;
      if (taken > size) throw stop('there is more than the head states');
      yield part.value;
    }
    if (taken !== size) throw stop('The file did not arrive whole. Send it again.');
  }
  return { head, chunks: chunks(), problem: () => problem };
}

/** What the store says of the file, as the officer who sent it reads it. */
const REFUSED: Partial<Record<StoreReason, string>> = {
  UNSUPPORTED_FORMAT: 'This kind of file cannot be used. Send the picture as a JPEG or PNG file.',
  TOO_MANY_BYTES: 'This file is larger than 20 MB. Send a smaller copy of the picture.',
  TOO_MANY_PIXELS: 'This picture is too large. Send a copy with at most 50 megapixels.',
  UNDECODABLE: 'This file could not be read as a picture. It may be damaged. Try another copy.',
  ANIMATED: 'Moving pictures cannot be used. Send a still picture.',
  HASH_MISMATCH: 'The file did not arrive whole. Send it again.',
  COPY_TOO_LARGE: 'This picture cannot be made small enough for the site. Send a smaller copy of it.',
};

export function uploadError(error: StoreError): ConnectError {
  const words = REFUSED[error.reason];
  if (words !== undefined) return invalid(words);
  if (error.reason === 'LEFT') return new ConnectError('the call is over', Code.Canceled);
  return new ConnectError('The picture could not be stored just now. Try again in a minute.', Code.Unavailable);
}
