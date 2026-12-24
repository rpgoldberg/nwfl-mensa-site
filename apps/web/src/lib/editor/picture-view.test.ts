// A set's picture as the public pages show it, and everything said of it in sentences for the officer who approves. All made up.
import { create } from '@bufbuild/protobuf';
import { describe, expect, it } from 'vitest';
import { PictureAnswer, PictureConsentHow, PictureCrop, PictureNames, PicturePeople, PicturePlace, PictureRights, PictureShownTo, SetPictureSchema } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import { asOnPage, saidOf, shownAt } from './picture-view';

const NAMES = { events: [{ id: 'e1', title: 'Wednesday lunch' }], offices: [{ id: 'o1', title: 'Secretary' }] };
const picture = (facts: object, more: object = {}) => create(SetPictureSchema, { pictureId: 'p', width: 1600, height: 1200, facts, ...more });
const said = (facts: object, more: object = {}) => Object.fromEntries(saidOf(picture(facts, more), NAMES).map(({ about, text }) => [about, text]));
const doubts = (facts: object) => saidOf(picture(facts), NAMES).filter((s) => s.look).map((s) => s.about);

describe('a picture as a page shows it', () => {
  it('has the copies the site makes: by the longer edge, never enlarged', () => {
    const sizes = (width: number, height: number) => asOnPage(picture({}, { width, height })).copies.map((c) => [c.size, c.width, c.height]);
    expect(sizes(1600, 1200)).toEqual([['512', 512, 384], ['1024', 1024, 768], ['1600', 1600, 1200], ['1024-jpeg', 1024, 768]]);
    expect(sizes(900, 1600)[0]).toEqual(['512', 288, 512]);
    expect(sizes(300, 200).every(([, w, h]) => w === 300 && h === 200)).toBe(true);
    expect(sizes(1600, 1)[0]).toEqual(['512', 512, 1]);
  });
  it('has the officer\'s words, the month and the part kept in view', () => {
    expect(asOnPage(picture({ caption: 'Lunch', altText: 'Four eat', takenMonth: { year: 2026, month: 10, day: 1 }, crop: PictureCrop.TOP_LEFT }))).toMatchObject({ id: 'p', caption: 'Lunch', alt: 'Four eat', month: 'October 2026', crop: 'top-left' });
    expect(asOnPage(picture({}))).toMatchObject({ month: undefined, crop: 'center' });
  });
  it('is told where it shows, by the page\'s name', () => {
    const at = (...places: object[]) => shownAt(create(SetPictureSchema, { places }), NAMES.events);
    expect(at({ place: PicturePlace.HOME }, { place: PicturePlace.EVENT, seriesId: 'e1' }, { place: PicturePlace.JOIN })).toEqual([{ page: 'Home', kind: 'home' }, { page: 'the page of Wednesday lunch', kind: 'event', seriesId: 'e1' }, { page: 'Join', kind: 'page' }]);
    expect(at({ place: PicturePlace.EVENT, seriesId: 'gone' })[0]!.page).toBe('the page of a regular event');
    expect(at({ place: PicturePlace.ABOUT_FIRST }, { place: PicturePlace.ABOUT_SECOND }).map((p) => p.page)).toEqual(['About us, the first picture', 'About us, the second picture']);
    expect(at()).toEqual([]);
  });
});

describe('what is said of a picture', () => {
  it('is all there in sentences: people and their yes, names, child, home, private things, who took it', () => {
    expect(said({ people: PicturePeople.ALL_AGREED, consentHow: PictureConsentHow.BY_EMAIL, consentOn: { year: 2026, month: 10, day: 20 }, consentOfficeId: 'o1', names: PictureNames.FIRST_NAMES_AGREED, child: PictureAnswer.NO, takenAtHome: PictureAnswer.YES, privateDetails: PictureAnswer.NO, rights: PictureRights.AGREED, credit: 'Wren Example', shownTo: PictureShownTo.EVERYONE, seriesId: 'e1', takenMonth: { year: 2026, month: 10, day: 1 } })).toEqual({
      'Who may see it': 'Everyone, visitors too.',
      'The people in it': 'Can be recognized, and all of them said yes: in writing, by email, on October 20, 2026, to the Secretary.',
      'Names': 'First names, and each of them said yes to that.',
      'A child': 'No child in it can be recognized.',
      'At somebody’s home': 'Yes, it was taken at somebody’s home.',
      'Something private to read': 'No.',
      'Who took it or gave it to us': 'Wren Example. We may use it.',
      'When': 'October 2026, Wednesday lunch.',
    });
    expect(said({ people: PicturePeople.NOBODY, names: PictureNames.NONE, rights: PictureRights.OWN, shownTo: PictureShownTo.MEMBERS, child: PictureAnswer.YES })).toMatchObject({ 'Who may see it': 'Members only.', 'The people in it': 'Nobody can be recognized.', Names: 'It names nobody.', 'Who took it or gave it to us': 'The officer who added it.', 'A child': 'A child in it can be recognized.' });
    expect(said({ people: PicturePeople.NOT_ALL_AGREED })['The people in it']).toBe('Can be recognized, and not all of them said yes.');
  });
  it('says plainly what nobody answered, and marks what the approver must look at', () => {
    expect(Object.values(said({})).filter((text) => text === 'Not said yet.')).toHaveLength(8);
    expect(said({ people: PicturePeople.ALL_AGREED })['The people in it']).toBe('Can be recognized, and all of them said yes, but how, when and to whom is not said.');
    expect(said({ rights: PictureRights.AGREED })['Who took it or gave it to us']).toBe('Somebody else, and we may use it, but their name is not said.');
    expect(doubts({ people: PicturePeople.NOT_ALL_AGREED, child: PictureAnswer.YES, takenAtHome: PictureAnswer.YES, privateDetails: PictureAnswer.YES, names: PictureNames.FIRST_NAMES_AGREED, shownTo: PictureShownTo.EVERYONE, rights: PictureRights.OWN, takenMonth: { year: 2026, month: 1, day: 1 } })).toEqual(['The people in it', 'Names', 'A child', 'At somebody’s home', 'Something private to read']);
    expect(doubts({ people: PicturePeople.NOBODY, child: PictureAnswer.NO, takenAtHome: PictureAnswer.NO, privateDetails: PictureAnswer.NO, names: PictureNames.NONE, shownTo: PictureShownTo.MEMBERS, rights: PictureRights.OWN, takenMonth: { year: 2026, month: 1, day: 1 } })).toEqual([]);
  });
});
