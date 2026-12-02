// ============================================================================
// NEWS-RENDER R2 (D3): a business venue's phone, as the printed issue shows it
// beside the venue's events. A US (NANP) number, typed any common way:
// 850-555-0123, (850) 555-0123, 850.555.0123, 8505550123, +1 850 555 0123.
// Stored as 850-555-0123, which 0038's venue_phone_format CHECK also holds.
// An extension, letters or a country other than +1 is refused with a message
// the officer can act on. A member's phone is never stored: only a business
// venue takes one (writes.ts, and 0038's venue_phone_only_for_a_business).
// ============================================================================
import { Code, ConnectError } from '@connectrpc/connect';

export const PHONE_FORMAT = 'The venue phone is not a US phone number. Write it like 850-555-0123.';
export const PHONE_BUSINESS_ONLY = "Only a business venue has a phone. A member's phone is never printed.";

/** A typed number longer than this is no phone: refused before the pattern reads it. */
const TYPED_MAX = 32;
const NANP = /^(?:\+?1[ .-]?)?(?:\(([2-9][0-9]{2})\)|([2-9][0-9]{2}))[ .-]?([2-9][0-9]{2})[ .-]?([0-9]{4})$/;

/** The phone as stored (850-555-0123), or null when none is typed. */
export function venuePhone(typed: string): string | null {
  const phone = typed.trim();
  if (phone === '') return null;
  const match = phone.length > TYPED_MAX ? null : NANP.exec(phone);
  if (match === null) throw new ConnectError(PHONE_FORMAT, Code.InvalidArgument);
  return `${match[1] ?? match[2]}-${match[3]}-${match[4]}`;
}
