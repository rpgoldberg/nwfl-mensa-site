// What a page says when a save got no clear answer (src/lib/api/saving.ts): that it is not known, and where to look
// before trying again. The link opens a new tab, so what was typed stays on the page.
import { NotConfirmed } from './api/saving';

/** Where the person sees whether it is there. */
export interface Look {
  href: string;
  /** "Look at our events". */
  label: string;
  /** What the look tells, where the page itself does not say it. */
  note?: string;
}

/** `done`: what a step that saves no text does ("approved"). */
export const notConfirmedText = (done = 'saved'): string =>
  `We could not confirm that this was ${done}. Please look first, then try again only if it ${done === 'saved' ? 'is missing' : 'was not'}.`;

/** A page's outcome for a change that may have been made; undefined for any other failure. */
export function unconfirmed(error: unknown, look: Look, done?: string): { status: 503; unavailable: true; notice: string; look: Look } | undefined {
  return error instanceof NotConfirmed ? { status: 503, unavailable: true, notice: notConfirmedText(done), look } : undefined;
}
