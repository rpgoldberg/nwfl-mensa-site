// S2: the note beside every way in to sign in, where it fits. The site's accounts have their own
// sign-in; the site never asks for, collects or passes on an American Mensa (us.mensa.org) password.
// PASSKEY-NOTE: a member signs in with a passkey, or a password, set up for this site; a lost one is
// handled by the site's admin address (lostHref where the note is a page, lostText where it is text).
const ADDRESS = 'admin@nwflmensa.us';
const LOST = 'Lost your passkey or password? Email';

export const PASSWORD_NOTE = Object.freeze({
  lead: 'This is not your American Mensa password.',
  rest: 'Use what you set up for this site: your passkey, or your password.',
  lost: LOST,
  address: ADDRESS,
  lostText: `${LOST} ${ADDRESS}`,
  lostHref: `mailto:${ADDRESS}`,
});
