// Taking one picture down for good (pictures.proto TakeDownPicture): the reasons, in an officer's words, and who may give which.
// The API decides; the page offers only what it would take.
import type { Session } from '../../../server/session.mjs';
import { editorAdmits } from '../api/editor';
import { officerPicturesApi } from '../api/officer-pictures';
import { PICTURE_LINKS } from './picture-links';

export const REASONS = [
  { value: 'asked', label: 'Somebody in it asked for it' },
  { value: 'no_yes', label: 'It was shown though somebody in it had not said yes' },
  { value: 'private_detail', label: 'Something private can be seen in it' },
  { value: 'rights', label: 'We have no right to show it' },
  { value: 'wrong_picture', label: 'It is the wrong picture' },
  { value: 'other', label: 'Another reason' },
] as const;
export type RemovalReason = (typeof REASONS)[number]['value'];
/** What an officer of any other office may say: the reasons that are about a person. */
const ANYBODYS: readonly RemovalReason[] = ['asked', 'no_yes', 'private_detail'];

export const reasonsFor = (whole: boolean) => REASONS.filter(({ value }) => whole || ANYBODYS.includes(value));
export const runsTheSite = (session: Pick<Session, 'groups'>): boolean => session.groups.some((group) => group === 'nwfl-admin' || group === 'nwfl-webmaster');

/** Where an officer takes a picture on the site down; undefined for everybody else, and while the API has no such call. */
export const takeDownLink = (session: Session | undefined, pictureId: string): string | undefined => (editorAdmits(session) && officerPicturesApi()?.takesDown === true ? PICTURE_LINKS.takeDown(pictureId) : undefined);
