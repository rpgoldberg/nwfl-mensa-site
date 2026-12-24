// What an officer says of one picture: the questions (/officer-area/pictures/<set>/<picture>), each answer as the form has
// it and as the API does, and the question each of the API's sentences on what is missing belongs to.
//
// Nothing is answered for the officer: a question without an answer stays without one ("not sure" to the API), and the
// set cannot be sent until it has one. Every value here is a word of the form's own, so a posted one that is none is no answer.
import { create } from '@bufbuild/protobuf';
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
} from '../../gen/nwfl/mensa/v1/pictures_pb.js';

/** The API's limits (pictures.proto PictureFacts). */
export const TEXT_MAX = 200;
export const CREDIT_MAX = 120;

const CHOICES = {
  rights: { own: PictureRights.OWN, agreed: PictureRights.AGREED },
  people: { nobody: PicturePeople.NOBODY, all: PicturePeople.ALL_AGREED, not_all: PicturePeople.NOT_ALL_AGREED },
  how: { in_person: PictureConsentHow.IN_PERSON, by_email: PictureConsentHow.BY_EMAIL },
  names: { none: PictureNames.NONE, first: PictureNames.FIRST_NAMES_AGREED },
  child: { no: PictureAnswer.NO, yes: PictureAnswer.YES },
  home: { no: PictureAnswer.NO, yes: PictureAnswer.YES },
  details: { no: PictureAnswer.NO, yes: PictureAnswer.YES },
  shown: { everyone: PictureShownTo.EVERYONE, members: PictureShownTo.MEMBERS },
  crop: {
    top_left: PictureCrop.TOP_LEFT, top: PictureCrop.TOP, top_right: PictureCrop.TOP_RIGHT,
    left: PictureCrop.LEFT, center: PictureCrop.CENTER, right: PictureCrop.RIGHT,
    bottom_left: PictureCrop.BOTTOM_LEFT, bottom: PictureCrop.BOTTOM, bottom_right: PictureCrop.BOTTOM_RIGHT,
  },
} as const;
export type ChoiceField = keyof typeof CHOICES;
const PLACES = { home: PicturePlace.HOME, about_first: PicturePlace.ABOUT_FIRST, about_second: PicturePlace.ABOUT_SECOND, join: PicturePlace.JOIN } as const;
export type PlaceField = keyof typeof PLACES;

/** One picture's answers, as the form holds them; '' is no answer. */
export interface Answers {
  alt: string;
  caption: string;
  month: string;
  year: string;
  series: string;
  credit: string;
  consentOn: string;
  consentOffice: string;
  choices: Record<ChoiceField, string>;
  /** Where on the site: the pages, and the regular event on whose page it shows ('' for none). */
  places: PlaceField[];
  placeSeries: string;
}

const wordOf = (field: ChoiceField, value: number): string => Object.entries(CHOICES[field]).find(([, v]) => v === value)?.[0] ?? '';
const valueOf = (field: ChoiceField, word: string): number => (Object.hasOwn(CHOICES[field], word) ? (CHOICES[field] as Record<string, number>)[word]! : 0);
const pad = (n: number, to = 2) => String(n).padStart(to, '0');

/** What is saved, as the form shows it. The middle of the picture is no answer anybody gave: it is where a page starts. */
export function answersOf(facts: PictureFacts | undefined, places: readonly PlaceChoice[]): Answers {
  const f = facts ?? create(PictureFactsSchema);
  return {
    alt: f.altText,
    caption: f.caption,
    month: f.takenMonth ? pad(f.takenMonth.month) : '',
    year: f.takenMonth ? String(f.takenMonth.year) : '',
    series: f.seriesId,
    credit: f.credit,
    consentOn: f.consentOn ? `${pad(f.consentOn.year, 4)}-${pad(f.consentOn.month)}-${pad(f.consentOn.day)}` : '',
    consentOffice: f.consentOfficeId,
    choices: {
      rights: wordOf('rights', f.rights),
      people: wordOf('people', f.people),
      how: wordOf('how', f.consentHow),
      names: wordOf('names', f.names),
      child: wordOf('child', f.child),
      home: wordOf('home', f.takenAtHome),
      details: wordOf('details', f.privateDetails),
      shown: wordOf('shown', f.shownTo),
      crop: wordOf('crop', f.crop),
    },
    places: (Object.keys(PLACES) as PlaceField[]).filter((name) => places.some((p) => p.place === PLACES[name])),
    placeSeries: places.find((p) => p.place === PicturePlace.EVENT)?.seriesId ?? '',
  };
}

type Field = (name: string) => string | undefined;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A posted form's answers, as typed. */
export function answersIn(field: Field): Answers {
  const text = (name: string) => field(name) ?? '';
  const choice = (name: ChoiceField) => (valueOf(name, text(name)) === 0 ? '' : text(name));
  const id = (name: string) => (UUID.test(text(name)) ? text(name) : '');
  return {
    alt: text('alt'),
    caption: text('caption'),
    month: /^(?:0[1-9]|1[0-2])$/.test(text('month')) ? text('month') : '',
    year: /^20\d\d$|^19\d\d$/.test(text('year')) ? text('year') : '',
    series: id('series'),
    credit: text('credit'),
    consentOn: text('consentOn').trim(),
    consentOffice: id('consentOffice'),
    choices: Object.fromEntries((Object.keys(CHOICES) as ChoiceField[]).map((name) => [name, choice(name)])) as Record<ChoiceField, string>,
    places: (Object.keys(PLACES) as PlaceField[]).filter((name) => field(`place_${name}`) === 'on'),
    placeSeries: field('place_event') === 'on' ? id('placeSeries') : '',
  };
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const realDate = (text: string): { year: number; month: number; day: number } | undefined => {
  const [, year, month, day] = DATE.exec(text)?.map(Number) ?? [];
  const at = new Date(Date.UTC(year!, month! - 1, day));
  return at.getUTCMonth() === month! - 1 && at.getUTCDate() === day ? { year: year!, month: month!, day: day! } : undefined;
};

/** What the form itself can say is wrong, by its field. The API judges the rest. */
export function mistakesIn(answers: Answers, field?: Field): Partial<Record<'alt' | 'caption' | 'credit' | 'month' | 'consentOn' | 'placeSeries', string>> {
  const long = (text: string, most: number) => [...text.trim()].length > most;
  return {
    ...(long(answers.alt, TEXT_MAX) ? { alt: `Use at most ${TEXT_MAX} letters.` } : {}),
    ...(long(answers.caption, TEXT_MAX) ? { caption: `Use at most ${TEXT_MAX} letters.` } : {}),
    ...(long(answers.credit, CREDIT_MAX) ? { credit: `Use at most ${CREDIT_MAX} letters.` } : {}),
    ...((answers.month === '') === (answers.year === '') ? {} : { month: 'Choose both the month and the year.' }),
    ...(answers.consentOn === '' || realDate(answers.consentOn) ? {} : { consentOn: 'This is no date. Use month, day and year.' }),
    ...(field?.('place_event') === 'on' && answers.placeSeries === '' ? { placeSeries: 'Choose the event on whose page it shows.' } : {}),
  };
}

/** The answers as the API takes them. What only a yes needs goes along only with the yes. */
export function factsFrom(answers: Answers): { facts: PictureFacts; places: PlaceChoice[] } {
  const { choices } = answers;
  const agreed = choices.people === 'all';
  const on = agreed ? realDate(answers.consentOn) : undefined;
  return {
    facts: create(PictureFactsSchema, {
      altText: answers.alt.trim(),
      caption: answers.caption.trim(),
      ...(answers.month === '' || answers.year === '' ? {} : { takenMonth: { year: Number(answers.year), month: Number(answers.month), day: 1 } }),
      seriesId: answers.series,
      rights: valueOf('rights', choices.rights),
      credit: answers.credit.trim(),
      people: valueOf('people', choices.people),
      consentHow: agreed ? valueOf('how', choices.how) : PictureConsentHow.UNSPECIFIED,
      ...(on ? { consentOn: on } : {}),
      consentOfficeId: agreed ? answers.consentOffice : '',
      names: valueOf('names', choices.names),
      child: valueOf('child', choices.child),
      takenAtHome: valueOf('home', choices.home),
      privateDetails: valueOf('details', choices.details),
      // The API will have this one said; its own start is the members alone.
      shownTo: valueOf('shown', choices.shown) || PictureShownTo.MEMBERS,
      crop: valueOf('crop', choices.crop),
    }),
    places: [
      ...answers.places.map((name) => create(PlaceChoiceSchema, { place: PLACES[name] })),
      ...(answers.placeSeries === '' ? [] : [create(PlaceChoiceSchema, { place: PicturePlace.EVENT, seriesId: answers.placeSeries })]),
    ],
  };
}

/** The page's three parts, in order, with the questions that must have an answer before the set can be sent. */
export const PARTS = [
  { key: 'what', title: 'What it shows', asks: ['alt', 'caption', 'month', 'rights'] },
  { key: 'who', title: 'The people in it', asks: ['people', 'names', 'child', 'home', 'details'] },
  { key: 'where', title: 'Where it goes', asks: ['shown'] },
] as const;
export type Part = (typeof PARTS)[number];

/** How many of a part's questions are still open. */
export function openIn(part: Part, answers: Answers): number {
  const { choices } = answers;
  return part.asks.filter((ask) => {
    switch (ask) {
      case 'alt':
      case 'caption':
        return answers[ask].trim() === '';
      case 'month':
        return answers.month === '' || answers.year === '';
      case 'rights':
        return choices.rights === '' || (choices.rights === 'agreed' && answers.credit.trim() === '');
      case 'people':
        return choices.people === '' || (choices.people === 'all' && (choices.how === '' || answers.consentOn === '' || answers.consentOffice === ''));
      default:
        return choices[ask] === '';
    }
  }).length;
}
/** Whether anybody answered anything: a new picture is for members only without anybody saying so. */
export const everSaved = ({ choices: { shown, ...choices }, places, ...texts }: Answers): boolean =>
  places.length > 0 || shown === 'everyone' || [...Object.values(choices), ...Object.values(texts)].some((said) => said !== '');
/** Of the answers that are saved: what stands in the form now may be more, and is not counted. */
export const openText = (open: number, saved: boolean): string => (open === 0 ? 'All answered.' : `${saved ? 'Still open when you last saved' : 'Still to answer'}: ${open}.`);

/** Which question a sentence of the API's (apps/api/src/pictures/set.ts) belongs to, by what it speaks of; undefined for one about the picture itself. */
const ABOUT: readonly [RegExp, string][] = [
  [/^(?:Describe what|The description)/, 'alt'],
  [/caption or the description names|^Names are not used|first names/i, 'names'],
  [/caption/i, 'caption'],
  [/month/i, 'month'],
  [/child/i, 'child'],
  [/name badge/i, 'details'],
  [/anyone in it can be recognized|has not said yes|the people in it said yes/i, 'people'],
  [/at (?:somebody|someone|a member)['’]s home|taken at/i, 'home'],
  [/who took it/i, 'rights'],
  [/for members only|marked for the public/i, 'shown'],
];
/** The API asks who took it; the form also takes who gave it to us, and what is missing says the same. */
const OURS: Record<string, string> = {
  'Say who took it and that they agree to its use.': 'Say who took it or gave it to us, and that we may use it.',
  'Say who took it.': 'Say who took it or gave it to us.',
};
/** One of the API's sentences on what is missing, in the words of the form. */
export const missingText = (sentence: string): string => OURS[sentence] ?? sentence;
/** The part of the questions page a question stands in, and its id there. */
export const questionId = (key: string): string => `q-${key}`;
export const questionOf = (sentence: string): string | undefined => ABOUT.find(([words]) => words.test(sentence))?.[1];
