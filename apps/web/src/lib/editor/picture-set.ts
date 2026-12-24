// A set's draft, and the changes an officer makes to it. The API takes the whole draft each time, in order, with the base
// the page opened; so every change here gives the whole of it. A picture that was taken down never goes along.
import type { PictureSetVersion, SetPicture } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import { baseToken } from '../api/editor';
import type { PictureEntry, PictureSet } from '../api/officer-pictures';
import type { factsFrom } from './picture-facts';

/** What an officer works on: the draft, or the published version until there is one. */
export const versionIn = (set: PictureSet): PictureSetVersion | undefined => set.working ?? set.live;
/** What the page opened, for the API to compare (editor.ts baseToken). */
export const baseOf = (version: PictureSetVersion): string => (version.stamp?.updatedAt ? baseToken(version.stamp.updatedAt) : '');

const shown = (version: PictureSetVersion): SetPicture[] => version.pictures.filter((p) => !p.removed);
const entry = ({ pictureId, facts, places }: SetPicture): PictureEntry => ({ pictureId, ...(facts ? { facts } : {}), places });

/** The draft with one picture's answers replaced; undefined when the picture is not in it. */
export function answered(version: PictureSetVersion, id: string, said: ReturnType<typeof factsFrom>): PictureEntry[] | undefined {
  const pictures = shown(version);
  return pictures.some((p) => p.pictureId === id) ? pictures.map((p) => (p.pictureId === id ? { pictureId: id, ...said } : entry(p))) : undefined;
}
/** The draft with one picture a place earlier (-1) or later (1); undefined when it cannot go there. */
export function moved(version: PictureSetVersion, id: string, by: -1 | 1): PictureEntry[] | undefined {
  const pictures = shown(version);
  const at = pictures.findIndex((p) => p.pictureId === id);
  const other = pictures[at + by];
  if (at < 0 || other === undefined) return undefined;
  pictures[at + by] = pictures[at]!;
  pictures[at] = other;
  return pictures.map(entry);
}
/** The draft without one picture, one that was taken down too; undefined when it is not in it. */
export const without = (version: PictureSetVersion, id: string): PictureEntry[] | undefined =>
  version.pictures.some((p) => p.pictureId === id) ? shown(version).filter((p) => p.pictureId !== id).map(entry) : undefined;
