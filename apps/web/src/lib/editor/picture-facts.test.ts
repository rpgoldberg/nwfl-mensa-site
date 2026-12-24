// The questions about a picture: nothing is answered for the officer, what is said goes to the API and comes back the same,
// and every sentence of the API's on what is missing leads to its question. Everything here is made up.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PictureAnswer, PictureConsentHow, PictureCrop, PictureNames, PicturePeople, PicturePlace, PictureRights, PictureShownTo } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import { type Answers, PARTS, answersIn, answersOf, everSaved, factsFrom, mistakesIn, missingText, openIn, openText, questionOf } from './picture-facts';

const EVENT = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const OFFICE = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const form = (fields: Record<string, string>) => (name: string) => fields[name];
const WHOLE = {
  alt: 'Four people at a long table', caption: 'Lunch in October', month: '10', year: '2026', series: EVENT, rights: 'agreed', credit: 'Wren Example', people: 'all', how: 'by_email', consentOn: '2026-10-20', consentOffice: OFFICE,
  names: 'none', child: 'no', home: 'no', details: 'no', shown: 'everyone', crop: 'top_left', place_home: 'on', place_join: 'on', place_event: 'on', placeSeries: EVENT,
};

describe('a picture nobody has said anything of', () => {
  const none = answersIn(form({}));
  it('has no answer at all, from the API or from an empty form', () => {
    const fresh = answersOf(undefined, []);
    expect(fresh).toEqual(none);
    expect(Object.values(fresh.choices).every((word) => word === '')).toBe(true);
    expect(PARTS.map((part) => openIn(part, fresh))).toEqual([4, 5, 1]);
  });
  it('goes to the API with every question open, and for members alone', () => {
    const { facts, places } = factsFrom(none);
    expect(facts).toMatchObject({ people: PicturePeople.UNSPECIFIED, names: PictureNames.UNSPECIFIED, child: PictureAnswer.UNSPECIFIED, takenAtHome: PictureAnswer.UNSPECIFIED, privateDetails: PictureAnswer.UNSPECIFIED, rights: PictureRights.UNSPECIFIED, crop: PictureCrop.UNSPECIFIED, shownTo: PictureShownTo.MEMBERS });
    expect(facts.takenMonth).toBeUndefined();
    expect(places).toEqual([]);
  });
});

describe('a picture with everything said', () => {
  const answers = answersIn(form(WHOLE));
  it('goes to the API as said', () => {
    const { facts, places } = factsFrom(answers);
    expect(facts).toMatchObject({
      altText: WHOLE.alt, caption: WHOLE.caption, takenMonth: { year: 2026, month: 10 }, seriesId: EVENT, rights: PictureRights.AGREED, credit: 'Wren Example', people: PicturePeople.ALL_AGREED, consentHow: PictureConsentHow.BY_EMAIL,
      consentOn: { year: 2026, month: 10, day: 20 }, consentOfficeId: OFFICE, names: PictureNames.NONE, child: PictureAnswer.NO, takenAtHome: PictureAnswer.NO, privateDetails: PictureAnswer.NO, crop: PictureCrop.TOP_LEFT, shownTo: PictureShownTo.EVERYONE,
    });
    expect(places.map((p) => [p.place, p.seriesId])).toEqual([[PicturePlace.HOME, ''], [PicturePlace.JOIN, ''], [PicturePlace.EVENT, EVENT]]);
  });
  it('comes back as the form had it, every choice of every question', () => {
    const back = (a: Answers) => {
      const { facts, places } = factsFrom(a);
      return answersOf(facts, places);
    };
    expect(back(answers)).toEqual(answers);
    for (const [field, words] of Object.entries({ rights: ['own', 'agreed'], people: ['nobody', 'all', 'not_all'], how: ['in_person', 'by_email'], names: ['none', 'first'], child: ['no', 'yes'], home: ['no', 'yes'], details: ['no', 'yes'], shown: ['everyone', 'members'], crop: ['top_left', 'top', 'top_right', 'left', 'center', 'right', 'bottom_left', 'bottom', 'bottom_right'] })) {
      for (const word of words) expect((back(answersIn(form({ ...WHOLE, [field]: word }))).choices as Record<string, string>)[field], `${field} ${word}`).toBe(word);
    }
  });
  it('keeps how, when and whom they said yes to only with the yes', () => {
    const { facts } = factsFrom(answersIn(form({ ...WHOLE, people: 'nobody' })));
    expect(facts).toMatchObject({ consentHow: PictureConsentHow.UNSPECIFIED, consentOfficeId: '' });
    expect(facts.consentOn).toBeUndefined();
  });
  it('leaves no question open; each one left out is counted in its part', () => {
    expect(PARTS.map((part) => openIn(part, answers))).toEqual([0, 0, 0]);
    const without = (name: string) => PARTS.map((part) => openIn(part, answersIn(form({ ...WHOLE, [name]: '' }))));
    for (const name of ['alt', 'caption', 'month', 'year', 'rights', 'credit']) expect(without(name), name).toEqual([1, 0, 0]);
    for (const name of ['people', 'how', 'consentOn', 'consentOffice', 'names', 'child', 'home', 'details']) expect(without(name), name).toEqual([0, 1, 0]);
    expect(without('shown')).toEqual([0, 0, 1]);
    expect([0, 1, 3].map((open) => openText(open, true))).toEqual(['All answered.', 'Still open when you last saved: 1.', 'Still open when you last saved: 3.']);
    expect([0, 1, 3].map((open) => openText(open, false))).toEqual(['All answered.', 'Still to answer: 1.', 'Still to answer: 3.']);
  });
});

describe('a form that is not as the page made it', () => {
  it('has no answer where its word is none', () => {
    const odd = answersIn(form({ ...WHOLE, people: 'constructor', child: 'maybe', month: '13', year: '20x6', series: 'nonsense', consentOffice: '1', crop: '__proto__', shown: 'officers' }));
    expect(odd.choices).toMatchObject({ people: '', child: '', crop: '', shown: '' });
    expect(odd).toMatchObject({ month: '', year: '', series: '', consentOffice: '' });
  });
  it('is told what it has wrong, by the field', () => {
    const wrong = (fields: Record<string, string>) => mistakesIn(answersIn(form({ ...WHOLE, ...fields })), form({ ...WHOLE, ...fields }));
    expect(wrong({})).toEqual({});
    expect(Object.keys(wrong({ alt: 'x'.repeat(201), caption: 'x'.repeat(201), credit: 'x'.repeat(121) }))).toEqual(['alt', 'caption', 'credit']);
    // By letters as people count them, and as the API does.
    expect(wrong({ alt: '😀'.repeat(200) })).toEqual({});
    expect(wrong({ year: '' })).toEqual({ month: 'Choose both the month and the year.' });
    for (const day of ['2026-02-30', 'yesterday', '2026-13-01']) expect(wrong({ consentOn: day }), day).toHaveProperty('consentOn');
    expect(wrong({ placeSeries: '' })).toHaveProperty('placeSeries');
  });
});

describe('what the API says is missing', () => {
  const source = readFileSync(new URL('../../../../api/src/pictures/set.ts', import.meta.url), 'utf8');
  const block = /PROBLEM_WORDS[^{]*\{([\s\S]*?)\n\};/.exec(source)![1]!;
  const words = [...block.matchAll(/^\s+(\w+): (?:'((?:[^'\\]|\\.)*)'|"([^"]*)"),$/gm)].map(([, key, one, two]) => [key!, (one ?? two)!.replace(/\\'/g, "'")] as const);
  const WHERE: Record<string, string | undefined> = {
    no_pictures: undefined, officers_only: undefined, removed: undefined, not_stored: undefined,
    caption_missing: 'caption', alt_text_missing: 'alt', alt_text_repeats_caption: 'alt', people_not_sure: 'people', people_not_agreed: 'people', consent_not_recorded: 'people', names_not_sure: 'names', names_not_allowed: 'names',
    child_not_sure: 'child', child_shown: 'child', home_not_sure: 'home', private_details_not_sure: 'details', private_details_shown: 'details', rights_not_sure: 'rights', credit_missing: 'rights', month_missing: 'month', month_in_future: 'month', public_in_members_set: 'shown',
  };
  it('is every sentence the API has', () => expect(words.map(([key]) => key).sort()).toEqual(Object.keys(WHERE).sort()));
  it.each(words)('%s leads to its question', (key, sentence) => expect(questionOf(sentence), sentence).toBe(WHERE[key]));
});

it('knows a picture nobody has answered anything for: a new one is for members only without anybody saying so', () => {
  const fresh = answersOf(undefined, []);
  expect(everSaved(fresh)).toBe(false);
  expect(everSaved({ ...fresh, choices: { ...fresh.choices, shown: 'members' } })).toBe(false);
  for (const said of [{ caption: 'Lunch' }, { month: '10' }, { places: ['home' as const] }, { choices: { ...fresh.choices, shown: 'everyone' } }, { choices: { ...fresh.choices, crop: 'top' } }]) expect(everSaved({ ...fresh, ...said }), JSON.stringify(said)).toBe(true);
});

it('says who took it or gave it to us, where the API speaks only of who took it; every other sentence as it is', () => {
  const [both, name] = ['Say who took it and that they agree to its use.', 'Say who took it.'];
  expect([both, name].map(missingText)).toEqual(['Say who took it or gave it to us, and that we may use it.', 'Say who took it or gave it to us.']);
  // Its link goes to the same question.
  expect([both, name].map((text) => [questionOf(text), questionOf(missingText(text))])).toEqual([['rights', 'rights'], ['rights', 'rights']]);
  expect(missingText('Write a caption.')).toBe('Write a caption.');
});
