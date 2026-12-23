// ============================================================================
// What an officer says about a picture, between the wire and picture_entry. The
// database's words on one side, the proto's enums on the other, in one place.
// Every UNSPECIFIED answer is "not sure": saved as such, it keeps the set from
// being sent (picture_set_problems). Who a picture is for must be said.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { asLf, refuseHidden } from '../content/save-text.js';
import { protoDate } from '../events/zone.js';
import {
  PictureAnswer,
  PictureConsentHow,
  PictureCrop,
  type PictureFacts,
  PictureFactsSchema,
  PictureNames,
  PicturePeople,
  PicturePlace,
  PictureRights,
  PictureShownTo,
  type PlaceChoice,
  PlaceChoiceSchema,
} from '../gen/nwfl/mensa/v1/pictures_pb.js';

export interface EntryRow {
  picture_id: string;
  position: number;
  caption: string | null;
  alt_text: string | null;
  taken_month: string | null;
  series_id: string | null;
  people: string;
  consent_how: string | null;
  consent_on: string | null;
  consent_office_id: string | null;
  names_in_text: string;
  child: string;
  taken_at_home: string;
  private_details: string;
  rights: string;
  credit: string | null;
  crop: string;
  audience: string;
}
export interface PlaceRow {
  place: string;
  series_id: string | null;
}

/** The columns an officer writes, in the order `entryValues` gives them. */
export const FACT_COLUMNS = [
  'caption', 'alt_text', 'taken_month', 'series_id', 'people', 'consent_how', 'consent_on', 'consent_office_id', 'names_in_text', 'child', 'taken_at_home', 'private_details', 'rights', 'credit', 'crop', 'audience',
] as const;

const PEOPLE: Record<string, PicturePeople> = { not_sure: PicturePeople.UNSPECIFIED, nobody: PicturePeople.NOBODY, all_agreed: PicturePeople.ALL_AGREED, not_all_agreed: PicturePeople.NOT_ALL_AGREED };
const HOW: Record<string, PictureConsentHow> = { in_person: PictureConsentHow.IN_PERSON, by_email: PictureConsentHow.BY_EMAIL };
const NAMES: Record<string, PictureNames> = { not_sure: PictureNames.UNSPECIFIED, none: PictureNames.NONE, first_names_agreed: PictureNames.FIRST_NAMES_AGREED };
const ANSWER: Record<string, PictureAnswer> = { not_sure: PictureAnswer.UNSPECIFIED, no: PictureAnswer.NO, yes: PictureAnswer.YES };
const DETAILS: Record<string, PictureAnswer> = { not_sure: PictureAnswer.UNSPECIFIED, none: PictureAnswer.NO, some: PictureAnswer.YES };
const RIGHTS: Record<string, PictureRights> = { not_sure: PictureRights.UNSPECIFIED, own: PictureRights.OWN, agreed: PictureRights.AGREED };
export const CROPS: Record<string, PictureCrop> = {
  top_left: PictureCrop.TOP_LEFT, top: PictureCrop.TOP, top_right: PictureCrop.TOP_RIGHT,
  left: PictureCrop.LEFT, center: PictureCrop.CENTER, right: PictureCrop.RIGHT,
  bottom_left: PictureCrop.BOTTOM_LEFT, bottom: PictureCrop.BOTTOM, bottom_right: PictureCrop.BOTTOM_RIGHT,
};
const SHOWN_TO: Record<string, PictureShownTo> = { public: PictureShownTo.EVERYONE, members: PictureShownTo.MEMBERS };
const PLACES: Record<string, PicturePlace> = { home: PicturePlace.HOME, about_first: PicturePlace.ABOUT_FIRST, about_second: PicturePlace.ABOUT_SECOND, join: PicturePlace.JOIN, event: PicturePlace.EVENT };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);
const wordOf = (table: Record<string, number>, value: number, what: string): string => {
  const word = Object.keys(table).find((key) => table[key] === value);
  if (word === undefined) throw invalid(`${what}: no such answer`);
  return word;
};
const idOrNull = (value: string, what: string): string | null => {
  if (value === '') return null;
  if (!UUID.test(value)) throw invalid(`${what} is not an id`);
  return value;
};

/** A real calendar date as YYYY-MM-DD, or null when none is given. */
function dateText(date: { year: number; month: number; day: number } | undefined, what: string): string | null {
  if (date === undefined) return null;
  const { year, month, day } = date;
  const at = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || year > 9999 || at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) throw invalid(`${what} is no date`);
  return at.toISOString().slice(0, 10);
}

/** A line of text as it is saved: one space for a line break, none around it; null when empty. */
function line(field: 'caption' | 'altText' | 'credit', value: string, most: number, where: string): string | null {
  const text = asLf(value).replace(/\s*\n\s*/g, ' ').trim();
  refuseHidden([[field, text]]);
  const words = { caption: 'the caption', altText: 'the description', credit: 'the name of who took it' }[field];
  if ([...text].length > most) throw invalid(`${where}: ${words} is longer than ${most} characters`);
  return text === '' ? null : text;
}

/** The facts as the row's values, in FACT_COLUMNS' order. `where` names the picture in a refusal. */
export function entryValues(facts: PictureFacts | undefined, where: string): (string | null)[] {
  if (facts === undefined || facts.shownTo === PictureShownTo.UNSPECIFIED) throw invalid(`${where}: say whether it is for everyone or for members`);
  const month = facts.takenMonth === undefined ? undefined : { ...facts.takenMonth, day: 1 };
  return [
    line('caption', facts.caption, 200, where),
    line('altText', facts.altText, 200, where),
    dateText(month, `${where}: the month it was taken`),
    idOrNull(facts.seriesId, 'series_id'),
    wordOf(PEOPLE, facts.people, 'people'),
    facts.consentHow === PictureConsentHow.UNSPECIFIED ? null : wordOf(HOW, facts.consentHow, 'consent_how'),
    dateText(facts.consentOn, `${where}: the day they said yes`),
    idOrNull(facts.consentOfficeId, 'consent_office_id'),
    wordOf(NAMES, facts.names, 'names'),
    wordOf(ANSWER, facts.child, 'child'),
    wordOf(ANSWER, facts.takenAtHome, 'taken_at_home'),
    wordOf(DETAILS, facts.privateDetails, 'private_details'),
    wordOf(RIGHTS, facts.rights, 'rights'),
    line('credit', facts.credit, 120, where),
    facts.crop === PictureCrop.UNSPECIFIED ? 'center' : wordOf(CROPS, facts.crop, 'crop'),
    wordOf(SHOWN_TO, facts.shownTo, 'shown_to'),
  ];
}

/** A place and its event, checked together: an event's place names its series, no other does. */
export function placeOf(choice: { place: PicturePlace; seriesId: string }): PlaceRow {
  const place = wordOf(PLACES, choice.place, 'place');
  const series = idOrNull(choice.seriesId, 'series_id');
  if ((place === 'event') !== (series !== null)) throw invalid('an event\'s place names the event, and no other place does');
  return { place, series_id: series };
}
export const placeMessage = (row: PlaceRow): PlaceChoice => create(PlaceChoiceSchema, { place: PLACES[row.place] as PicturePlace, seriesId: row.series_id ?? '' });

/** The row as an officer sees it; `text` is their lens. */
export const factsMessage = (row: EntryRow, text: (value: string) => string): PictureFacts =>
  create(PictureFactsSchema, {
    caption: text(row.caption ?? ''),
    altText: text(row.alt_text ?? ''),
    ...(row.taken_month === null ? {} : { takenMonth: protoDate(row.taken_month) }),
    seriesId: row.series_id ?? '',
    people: PEOPLE[row.people] as PicturePeople,
    ...(row.consent_how === null ? {} : { consentHow: HOW[row.consent_how] as PictureConsentHow }),
    ...(row.consent_on === null ? {} : { consentOn: protoDate(row.consent_on) }),
    consentOfficeId: row.consent_office_id ?? '',
    names: NAMES[row.names_in_text] as PictureNames,
    child: ANSWER[row.child] as PictureAnswer,
    takenAtHome: ANSWER[row.taken_at_home] as PictureAnswer,
    privateDetails: DETAILS[row.private_details] as PictureAnswer,
    rights: RIGHTS[row.rights] as PictureRights,
    credit: text(row.credit ?? ''),
    crop: CROPS[row.crop] as PictureCrop,
    shownTo: SHOWN_TO[row.audience] as PictureShownTo,
  });
