// A picture of a set as the public pages show it, for the preview, and everything said of it in sentences, for the officer who
// approves. The copies are the ones the site makes (1600, 1024 and 512 along the longer edge, never enlarged; apps/api/src/pictures/store.ts).
import { PictureAnswer, PictureConsentHow, PictureNames, PicturePeople, PicturePlace, PictureRights, PictureShownTo, PictureSize, PlacedPictureSchema, type SetPicture } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import { create } from '@bufbuild/protobuf';
import { type PagePicture, pagePicture } from '../page-pictures';

export interface Named {
  id: string;
  title: string;
}

const EDGES = [[PictureSize.WEBP_512, 512], [PictureSize.WEBP_1024, 1024], [PictureSize.WEBP_1600, 1600], [PictureSize.JPEG_1024, 1024]] as const;

/** Through the public page's own function, so that the preview is what the page would make of it. */
export function asOnPage({ pictureId, facts, width, height }: SetPicture): PagePicture {
  const [w, h] = [width || 4, height || 3];
  const copies = EDGES.map(([size, edge]) => {
    const part = Math.min(1, edge / Math.max(w, h));
    return { size, width: Math.max(1, Math.round(w * part)), height: Math.max(1, Math.round(h * part)) };
  });
  return pagePicture(create(PlacedPictureSchema, { pictureId, caption: facts?.caption ?? '', altText: facts?.altText ?? '', ...(facts?.takenMonth ? { takenMonth: facts.takenMonth } : {}), crop: facts?.crop ?? 0, membersOnly: facts?.shownTo !== PictureShownTo.EVERYONE, copies }))!;
}

export interface Shown {
  page: string;
  /** Home crops it; an event's page says when it was taken. */
  kind: 'home' | 'event' | 'page';
  seriesId?: string;
}
const PAGES: Partial<Record<PicturePlace, string>> = { [PicturePlace.HOME]: 'Home', [PicturePlace.ABOUT_FIRST]: 'About us, the first picture', [PicturePlace.ABOUT_SECOND]: 'About us, the second picture', [PicturePlace.JOIN]: 'Join' };

export const shownAt = ({ places }: SetPicture, events: readonly Named[]): Shown[] =>
  places.flatMap(({ place, seriesId }): Shown[] => {
    if (place === PicturePlace.EVENT) return [{ page: `the page of ${events.find((e) => e.id === seriesId)?.title ?? 'a regular event'}`, kind: 'event', seriesId }];
    const page = PAGES[place];
    return page === undefined ? [] : [{ page, kind: place === PicturePlace.HOME ? 'home' : 'page' }];
  });

export interface Said {
  about: string;
  text: string;
  /** Not the usual answer: the approver looks twice. */
  look: boolean;
}
const OPEN = 'Not said yet.';
const DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });

export function saidOf(picture: SetPicture, { events, offices }: { events: readonly Named[]; offices: readonly Named[] }): Said[] {
  const f = picture.facts;
  const say = (about: string, text: string | undefined, look = false): Said => ({ about, text: text ?? OPEN, look: look || text === undefined });
  const answer = (value: PictureAnswer | undefined, no: string, yes: string) => (value === PictureAnswer.NO ? no : value === PictureAnswer.YES ? yes : undefined);
  const office = offices.find((o) => o.id === f?.consentOfficeId)?.title;
  const how = f?.consentHow === PictureConsentHow.IN_PERSON ? 'in person or by phone' : f?.consentHow === PictureConsentHow.BY_EMAIL ? 'in writing, by email' : undefined;
  const on = f?.consentOn && DAY.format(Date.UTC(f.consentOn.year, f.consentOn.month - 1, f.consentOn.day));
  const agreed = how && on && f?.consentOfficeId ? `: ${how}, on ${on}, to ${office ? `the ${office}` : 'an office no longer listed'}.` : ', but how, when and to whom is not said.';
  const people = f?.people === PicturePeople.NOBODY ? 'Nobody can be recognized.' : f?.people === PicturePeople.ALL_AGREED ? `Can be recognized, and all of them said yes${agreed}` : f?.people === PicturePeople.NOT_ALL_AGREED ? 'Can be recognized, and not all of them said yes.' : undefined;
  const taken = f?.rights === PictureRights.OWN ? 'The officer who added it.' : f?.rights === PictureRights.AGREED ? (f.credit === '' ? 'Somebody else, and we may use it, but their name is not said.' : `${f.credit}. We may use it.`) : undefined;
  const month = asOnPage(picture).month;
  const event = events.find((e) => e.id === f?.seriesId)?.title;
  return [
    say('Who may see it', f?.shownTo === PictureShownTo.EVERYONE ? 'Everyone, visitors too.' : f?.shownTo === PictureShownTo.MEMBERS ? 'Members only.' : undefined),
    say('The people in it', people, people !== undefined && (f?.people === PicturePeople.NOT_ALL_AGREED || people.includes('is not said'))),
    say('Names', f?.names === PictureNames.NONE ? 'It names nobody.' : f?.names === PictureNames.FIRST_NAMES_AGREED ? 'First names, and each of them said yes to that.' : undefined, f?.names === PictureNames.FIRST_NAMES_AGREED),
    say('A child', answer(f?.child, 'No child in it can be recognized.', 'A child in it can be recognized.'), f?.child === PictureAnswer.YES),
    say('At somebody’s home', answer(f?.takenAtHome, 'No.', 'Yes, it was taken at somebody’s home.'), f?.takenAtHome === PictureAnswer.YES),
    say('Something private to read', answer(f?.privateDetails, 'No.', 'Yes: a name badge, a screen, a paper, a house number, a street sign or a car plate.'), f?.privateDetails === PictureAnswer.YES),
    say('Who took it or gave it to us', taken, taken?.includes('is not said')),
    say('When', month === undefined ? undefined : `${month}${event ? `, ${event}` : ''}.`),
  ];
}
