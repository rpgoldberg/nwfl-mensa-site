// Taking one picture down for good (pictures.proto TakeDownPicture): the reasons, in an officer's words, and who may give which.
// The API decides; the page offers only what it would take.
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { PictureRemovalReason, type SetPicture } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import type { Session } from '../../../server/session.mjs';
import { editorAdmits } from '../api/editor';
import { formatSetDate } from '../approval-rules';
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
/** Each reason, as the API has it. */
export const REMOVAL: Record<RemovalReason, PictureRemovalReason> = {
  asked: PictureRemovalReason.ASKED,
  no_yes: PictureRemovalReason.NO_YES,
  private_detail: PictureRemovalReason.PRIVATE_DETAIL,
  rights: PictureRemovalReason.RIGHTS,
  wrong_picture: PictureRemovalReason.WRONG_PICTURE,
  other: PictureRemovalReason.OTHER,
};
/** What an officer of any other office may say: the reasons that are about a person. */
const ANYBODYS: readonly RemovalReason[] = ['asked', 'no_yes', 'private_detail'];

export const reasonsFor = (whole: boolean) => REASONS.filter(({ value }) => whole || ANYBODYS.includes(value));
export const runsTheSite = (session: Pick<Session, 'groups'>): boolean => session.groups.some((group) => group === 'nwfl-admin' || group === 'nwfl-webmaster');

/** Where an officer takes a picture on the site down; undefined for everybody else. */
export const takeDownLink = (session: Session | undefined, pictureId: string): string | undefined => (editorAdmits(session) ? PICTURE_LINKS.takeDown(pictureId) : undefined);

/** What a set says of a picture that is gone: when it was taken down, by which office and why; or, when nobody did, only that. */
export function goneText({ takenDownAt, takenDownByOfficeId, takenDownReason }: SetPicture, offices: readonly { id: string; title: string }[]): string {
  const nobody = 'Nobody sees it any more.';
  if (takenDownAt === undefined) return `This picture is no longer there. ${nobody}`;
  const office = offices.find((o) => o.id === takenDownByOfficeId)?.title;
  const by = office !== undefined ? `the ${office}` : takenDownByOfficeId === '' ? 'the Admin or the Webmaster' : 'an office that is no longer listed';
  const label = REASONS.find(({ value }) => REMOVAL[value] === takenDownReason)?.label;
  return `This picture was taken down on ${formatSetDate(timestampDate(takenDownAt))} by ${by}.${label === undefined ? '' : ` The reason: ${label[0]!.toLowerCase()}${label.slice(1)}.`} ${nobody}`;
}
