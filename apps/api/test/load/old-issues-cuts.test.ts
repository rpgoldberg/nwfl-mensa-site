// What the loader itself finds in the two PDFs, whatever the bundle says of them: on every page the public
// words are the members words without exactly the claimed cuts; and a bundle never undoes a later one.
// On a migrated database, each refusal with nothing written. Every person and number here is made up.
import { PDFDocument, PDFName, type PDFPage, PDFString } from '@cantoo/pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { maskedSizes } from '../../src/load/files.js';
import { NOTHING_CUT, NOTHING_TO_MARK } from '../../src/load/load.js';
import { as } from '../helpers/api.js';
import { live } from '../helpers/pg.js';
import { linesPdf } from '../pdf/fixtures.js';
import { ADDRESS, EMAIL, KEPT, MARKS, MEMBERS_ONLY, NAME, PHONE, type V3Options, bundleJson, claimOf, membersPdf, publicPdf, resaved, sha256 } from './bundle.js';
import { type IssueDb, issueDb } from './issue-db.js';

const WEBMASTER = as('webmaster-token');
const hex = (bytes: Uint8Array): string => sha256(bytes).toString('hex');
const SHARED = [`Game night host: ${NAME}`, `Rides: call ${PHONE} by Friday.`, `Potluck at ${ADDRESS} on Sunday.`, `Write to ${EMAIL} to join.`, KEPT];
const SECTION = ['Treasurer report', 'Balance is four hundred dollars', 'Dues owed by Tamsin Oakhollow', 'Call Tamsin at 850-555-0177'];
const LAST = ['Games on Friday at the library.'];
/** What the cutting tool writes where a section was. */
const NOTE = 'For members only. Sign in to the site to read this report.';
const pages = async (...all: string[][]): Promise<Uint8Array> => {
  const doc = await PDFDocument.create({ updateMetadata: false });
  for (const lines of all) {
    const [page] = await doc.copyPages(await PDFDocument.load(await linesPdf(lines)), [0]);
    doc.addPage(page);
  }
  return doc.save({ useObjectStreams: false });
};

/** The PDF with a picture of 64 by 64 gray pixels drawn on this page (from 0), painted over in these areas, each in one gray. */
const pictured = async (pdf: Uint8Array, index: number, seed = 37, painted: number[][] = [], edit: (samples: Uint8Array) => void = () => undefined, height = 64): Promise<Uint8Array> => {
  const doc = await PDFDocument.load(pdf);
  const samples = Uint8Array.from({ length: 64 * height }, (_v, i) => (i * seed) % 251);
  for (const [x0, y0, x1, y1] of painted as Array<[number, number, number, number]>) for (let y = y0; y < y1; y++) samples.fill(255, y * 64 + x0, y * 64 + x1);
  edit(samples);
  const page = doc.getPage(index);
  page.node.setXObject(PDFName.of(`Im${seed}`), doc.context.register(doc.context.flateStream(samples, { Type: 'XObject', Subtype: 'Image', Width: 64, Height: height, ColorSpace: 'DeviceGray', BitsPerComponent: 8 })));
  page.node.addContentStream(doc.context.register(doc.context.stream(`q 200 0 0 40 60 300 cm /Im${seed} Do Q`)));
  return doc.save({ useObjectStreams: false });
};

describe.skipIf(!live)('what the loader looks for in both PDFs', () => {
  let db: IssueDb;
  let made = 0;
  const month = (): string => {
    const n = made++;
    return `${1990 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
  };
  beforeAll(async () => {
    db = await issueDb('nwfl_old_cuts');
  }, 60_000);
  afterAll(() => db?.close());

  /** An issue of three pages with a section cut from the second, and its claim. */
  const issue = async (period = month()) => {
    const publicPdf = await pages([`Pensa Mensa ${period}`, ...SHARED], ['Letters', NOTE], LAST);
    const membersPdf = await pages([`Pensa Mensa ${period}`, ...SHARED], ['Letters', ...SECTION], LAST);
    return { period, publicPdf, membersPdf, cuts: [(await claimOf(membersPdf, SECTION.join(' ')))!], captions: 1 };
  };
  /** The same with another public file: this page in place of the one that is there. */
  const shown = async (good: Awaited<ReturnType<typeof issue>>, page: 1 | 2 | 3, lines: string[]) => {
    const all = [[`Pensa Mensa ${good.period}`, ...SHARED], ['Letters', NOTE], LAST];
    all[page - 1] = lines;
    return { ...good, publicPdf: await pages(...all) };
  };

  it('loads an issue whose public words are the members words without the claimed ones, and says how many cuts', async () => {
    const good = await issue();
    const result = await db.apply(good);
    expect(result).toMatchObject({ status: 'loaded', cuts: { ranges: 1, pictures: 0, noWords: 0 }, notInPublic: {} });
    expect((await db.version(result.itemId)).approval_reason).toMatch(/, cuts sha256 [0-9a-f]{64} \(ranges of words 1, pictures 0, pictures painted over 0, pages with no word 0\), captions 1$/);
    expect((await db.apply(good)).status).toBe('unchanged');
  });

  it('loads one whose words are read in another order, or with other punctuation beside a cut', async () => {
    const good = await issue();
    expect((await db.apply(await shown(good, 2, [NOTE, 'Letters:', '.']))).status).toBe('loaded');
  });

  it('loads a cut in the middle of a line, two cuts on a page, and words that also stand elsewhere', async () => {
    const period = month();
    const line = 'Treasurer: ask Tamsin Oakhollow or the editor. Treasurer again.';
    const membersPdf = await linesPdf([`Pensa Mensa ${period}`, ...SHARED, line]);
    const publicPdf = await linesPdf([`Pensa Mensa ${period}`, ...SHARED, 'Treasurer: ask            or the editor.']);
    const cuts = [(await claimOf(membersPdf, 'Tamsin Oakhollow'))!, (await claimOf(membersPdf, 'Treasurer again'))!];
    expect(await db.apply({ period, publicPdf, membersPdf, cuts })).toMatchObject({ status: 'loaded', cuts: { ranges: 2 } });
  });

  describe('refuses, with nothing written', () => {
    const more = (page: number, n: number) => new RegExp(`^page ${page} of the public PDF has ${n} words? that the members page without its cuts does not have$`);
    const fewer = (page: number, n: number) => new RegExp(`^page ${page} of the public PDF lacks ${n} words? of the members page that no cut claims$`);

    it('the two PDFs swapped before the hashes were made', async () => {
      const good = await issue();
      const swapped = { ...good, publicPdf: good.membersPdf, membersPdf: good.publicPdf };
      await db.refused(swapped, /^cuts\[0\]: page 2 of the members PDF has 13 words, and the cut goes to word \d+$/);
      await db.refused({ ...swapped, cuts: null, captions: 0, nothingCut: NOTHING_CUT }, more(2, 17));
    });
    it('the members PDF with one more byte as the public one', async () => {
      const good = await issue();
      await db.refused({ ...good, publicPdf: resaved(good.membersPdf) }, more(2, 18));
      await db.refused({ ...good, publicPdf: resaved(good.membersPdf), cuts: null }, /says of nothing that it was cut/);
    });
    it('the members PDF with one word more', async () => {
      const good = await issue();
      const publicPdf = await pages([`Pensa Mensa ${good.period}`, ...SHARED], ['Letters', ...SECTION], [...LAST, 'Public']);
      await db.refused({ ...good, publicPdf }, more(2, 18));
      await db.refused({ ...good, publicPdf, cuts: null, captions: 0, nothingCut: NOTHING_CUT }, more(3, 1));
    });
    it("another issue's file, and a page of one behind the right pages", async () => {
      const good = await issue();
      await db.refused({ ...good, publicPdf: await pages(['Pensa Mensa April 2015', ...SHARED], ['Dues owed by Corwin Thistledown'], ['Call 850-555-0188']) }, more(1, 2));
      const behind = await pages([`Pensa Mensa ${good.period}`, ...SHARED], ['Letters', NOTE], LAST, ['Call Corwin at 850-555-0188']);
      await db.refused({ ...good, publicPdf: behind }, /^the public PDF has 4 pages and the members PDF 3$/);
    });
    it('a claimed cut done but for its last line, or one word of it', async () => {
      const good = await issue();
      await db.refused(await shown(good, 2, ['Letters', NOTE, SECTION.at(-1)!]), more(2, 6));
      await db.refused(await shown(good, 2, ['Letters', NOTE, 'Oakhollow']), more(2, 1));
    });
    it('a claimed cut that was not done, with a word that reads otherwise', async () => {
      const good = await issue();
      await db.refused(await shown(good, 2, ['Letters', NOTE, SECTION[0]!, 'Balance is four hun- dred dollars', ...SECTION.slice(2)]), more(2, 19));
    });
    it('the cut words on another page', async () => {
      const good = await issue();
      await db.refused(await shown(good, 3, [...LAST, ...SECTION]), more(3, 18));
    });
    it('a marked number torn apart, counted or not, with new words between or in another order', async () => {
      const period = month();
      const lines = [`Pensa Mensa ${period}`, ...SHARED.filter((text) => !text.includes(PHONE))];
      const membersPdf = await linesPdf([...lines, `Rides: call ${PHONE} now`, MEMBERS_ONLY]);
      for (const notInPublic of [{}, { member_phone: 1 }]) {
        await db.refused({ period, membersPdf, publicPdf: await linesPdf([...lines, 'Rides: call 850-555, then 0142 now']), notInPublic }, more(1, 1));
        await db.refused({ period, membersPdf, publicPdf: await linesPdf([...lines, 'Rides: 850-555, call 0142 now']), notInPublic }, /^page 1 of the public PDF has 3 words of a marked passage, and not as that passage$/);
      }
    });
    it('a cut that nobody claimed', async () => {
      const good = await issue();
      await db.refused(await shown(good, 3, ['Games']), fewer(3, 5));
    });
    it('a claim that goes past the end of its page, or names a page that is not there', async () => {
      const good = await issue();
      await db.refused({ ...good, cuts: [...good.cuts, { page: 3, start: 5, words: 2 }] }, /^cuts\[1\]: page 3 of the members PDF has 6 words, and the cut goes to word 7$/);
      await db.refused({ ...good, cuts: [...good.cuts, { page: 4, picture: 0 }] }, /^cuts\[1\]: the members PDF has no page 4$/);
    });
    it("lines of the cutting tool that the approval does not count, and the tool's words in other lines", async () => {
      const good = await issue();
      await db.refused({ ...good, captions: 0 }, /^lines of the cutting tool in the public PDF: approved 0, found 1$/);
      await db.refused({ ...good, captions: 2 }, /approved 2, found 1$/);
      await db.refused(await shown(good, 2, ['Letters', 'For members only. Sign in here.']), more(2, 3));
    });
    it('a PDF that does not open, and two PDFs of different length', async () => {
      const good = await issue();
      const junk = new Uint8Array(Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(3000, 0x41)]));
      await db.refused({ ...good, publicPdf: junk }, /^the public PDF cannot be opened$/);
      await db.refused({ ...good, membersPdf: junk }, /^the members PDF cannot be opened$/);
      await db.refused({ period: good.period, audience: 'members', membersPdf: junk }, /^the members PDF cannot be opened$/);
      await db.refused({ ...good, publicPdf: await pages([`Pensa Mensa ${good.period}`, ...SHARED]) }, /^the public PDF has 1 page and the members PDF 3$/);
    });
    it('a public page that is only a picture, or one with no word, unless the bundle says so', async () => {
      const good = await issue();
      await db.refused(await withPicture(good, 3, []), /^page 3 has no word in one of the PDFs, and no cut says so \(noWords\)$/);
      await db.refused({ ...(await withPicture(good, 3, [])), cuts: [...good.cuts, { page: 3, noWords: true }] }, fewer(3, 6));
      await db.refused({ ...good, cuts: [...good.cuts, { page: 3, noWords: true }] }, /^cuts\[1\]: page 3 has words in both PDFs$/);
    });
    it('a picture that is cut and claimed by nobody, claimed and still there, or new', async () => {
      const good = await issue();
      const [one, two] = [await withPicture(good, 3, LAST), await withPicture(good, 3, LAST, LAST, 38)];
      await db.refused({ ...one, publicPdf: good.publicPdf }, /^page 3 of the public PDF lacks 1 picture of the members page that no cut claims$/);
      await db.refused({ ...one, cuts: [...good.cuts, { page: 3, picture: 0 }] }, /^page 3 of the public PDF still has 1 picture claimed as cut$/);
      await db.refused({ ...one, publicPdf: two.publicPdf }, /^page 3 of the public PDF has 1 picture that the members page does not have$/);
      await db.refused({ ...one, publicPdf: two.publicPdf, cuts: [...good.cuts, { page: 3, picture: 0 }] }, /^page 3 of the public PDF has 1 picture that the members page does not have$/);
      await db.refused({ ...one, cuts: [...good.cuts, { page: 3, picture: 1 }] }, /^cuts\[1\]: page 3 of the members PDF has 1 picture, and none with number 1$/);
    });
    it('the cut words kept as a small picture beside the text', async () => {
      const good = await issue();
      await db.refused({ ...good, publicPdf: await pictured(good.publicPdf, 1) }, /^page 2 of the public PDF has 1 picture that the members page does not have$/);
    });
  });

  /** The bundle with a picture on this page of both files, over these lines. */
  const withPicture = async (good: Awaited<ReturnType<typeof issue>>, page: 1 | 2 | 3, publicLines: string[], membersLines = LAST, seed = 37) => {
    const first = [`Pensa Mensa ${good.period}`, ...SHARED];
    return {
      ...good,
      publicPdf: await pictured(await pages(first, ['Letters', NOTE], publicLines), page - 1, seed),
      membersPdf: await pictured(await pages(first, ['Letters', ...SECTION], membersLines), page - 1, seed),
    };
  };

  it('loads an issue with a picture that stays, and one with a picture that was cut and claimed', async () => {
    const good = await issue();
    expect((await db.apply(await withPicture(good, 3, LAST))).status).toBe('loaded');
    const other = await issue();
    const cut = await db.apply({ ...(await withPicture(other, 3, LAST)), publicPdf: other.publicPdf, cuts: [...other.cuts, { page: 3, picture: 0 }] });
    expect(cut).toMatchObject({ status: 'loaded', cuts: { ranges: 1, pictures: 1, noWords: 0 } });
  });

  describe('a picture painted over in part', () => {
    const AREAS = [[4, 8, 60, 20], [0, 40, 10, 64]];
    /** Page 3 has the picture; the public one is painted over, and more is done to it. */
    const painted = async (claimed: number[][] = AREAS, edit?: (samples: Uint8Array) => void, done = AREAS) => {
      const good = await issue();
      return { ...good, membersPdf: await pictured(good.membersPdf, 2), publicPdf: await pictured(good.publicPdf, 2, 37, done, edit), cuts: [...good.cuts, { page: 3, picture: 0, painted: claimed }] };
    };
    const says = (what: string) => new RegExp(`^cuts\\[1\\]: page 3 of the public PDF has no picture painted so: ${what}$`);

    it('is loaded where the claimed areas are one colour and the rest is as it was, and is counted by itself', async () => {
      const result = await db.apply(await painted());
      expect(result).toMatchObject({ status: 'loaded', cuts: { ranges: 1, pictures: 0, painted: 1, noWords: 0 } });
      expect((await db.version(result.itemId)).approval_reason).toContain('(ranges of words 1, pictures 0, pictures painted over 1, pages with no word 0)');
      // As much as two decoders of one picture may differ.
      const near = (samples: Uint8Array) => samples.forEach((value, i) => (samples[i] = value === 255 ? 255 - (i % 3) : value > 8 ? value - 8 : value));
      expect((await db.apply(await painted(AREAS, near))).status).toBe('loaded');
    });
    it('is refused when it was not painted, not all of it, or the claim is larger than the paint', async () => {
      await db.refused(await painted(AREAS, undefined, []), /^page 3 of the public PDF still has 1 picture claimed as cut$/);
      await db.refused(await painted(AREAS, undefined, AREAS.slice(0, 1)), says('area 1 is not one colour'));
      await db.refused(await painted([[4, 8, 61, 20]]), says('area 0 is not one colour'));
      await db.refused(await painted(AREAS, (samples) => (samples[10 * 64 + 30] = 252)), says('area 0 is not one colour'));
      await db.refused(await painted([[4, 8, 65, 20]]), says('area 0 goes past its 64 by 64 pixels'));
    });
    it('is refused when anything else of it changed, or paint is there that nobody claimed', async () => {
      await db.refused(await painted(AREAS, (samples) => (samples[63 * 64 + 63] = (samples[63 * 64 + 63]! + 9) % 256)), says('it differs outside the claimed areas'));
      await db.refused(await painted(AREAS.slice(0, 1)), says('it differs outside the claimed areas'));
    });
    it('is refused with no new picture, with another one beside it, or with one of another size', async () => {
      const good = await painted();
      const bare = await issue(good.period);
      await db.refused({ ...good, publicPdf: bare.publicPdf }, says('it has no new picture'));
      await db.refused({ ...good, publicPdf: await pictured(good.publicPdf, 2, 41) }, says('area 0 is not one colour on the page as it is drawn'));
      // As wide, and not as high.
      await db.refused({ ...good, publicPdf: await pictured(bare.publicPdf, 2, 37, [], undefined, 72) }, says('the new picture is 64 by 72 pixels, not 64 by 64'));
    });
  });

  describe('a picture painted over, looked at again', () => {
    const AREA = [4, 8, 60, 20];
    type Drawing = { stencil?: boolean; mask?: boolean; key?: boolean; cut?: boolean; note?: boolean; state?: boolean; inForm?: boolean; twice?: 'here' | 'on page 1'; turned?: boolean; over?: string };
    /** Both files with the picture of page 3 drawn so; the public one is painted over in AREA. */
    const both = async (members: Drawing, shown: Drawing = members, claimed = AREA, done = [AREA]) => {
      const good = await issue();
      const draw = async (pdf: Uint8Array, { stencil = false, mask = false, key = false, cut = false, note = false, state = false, inForm = false, twice, turned = false, over = '' }: Drawing, paint: number[][]) => {
        const doc = await PDFDocument.load(pdf);
        const { context } = doc;
        const gray = (seed: number, areas: number[][]) => {
          const samples = Uint8Array.from({ length: 4096 }, (_v, i) => (i * seed) % 251);
          for (const [x0, y0, x1, y1] of areas as Array<[number, number, number, number]>) for (let y = y0; y < y1; y++) samples.fill(255, y * 64 + x0, y * 64 + x1);
          return samples;
        };
        const image = { Type: 'XObject', Subtype: 'Image', Width: 64, Height: 64, ColorSpace: 'DeviceGray', BitsPerComponent: 8 };
        const bits = Uint8Array.from({ length: 512 }, (_v, i) => (paint.length > 0 && i >= 64 && i < 160 ? 255 : (i * 37) % 251));
        const picture = (areas: number[][]) => context.register(
          stencil
            ? context.flateStream(bits, { Type: 'XObject', Subtype: 'Image', Width: 64, Height: 64, ImageMask: true, BitsPerComponent: 1 })
            : context.flateStream(gray(37, areas), { ...image, ...(mask ? { SMask: context.register(context.flateStream(gray(41, []), image)) } : {}), ...(key ? { Mask: [0, 0] } : {}), ...(cut ? { Mask: context.register(context.flateStream(bits, { Type: 'XObject', Subtype: 'Image', Width: 64, Height: 64, ImageMask: true, BitsPerComponent: 1 })) } : {}) }),
        );
        for (const index of twice === 'on page 1' ? [2, 0] : [2]) {
          const page = doc.getPage(index);
          // On page 1 it stays as it was: the place that was forgotten.
          const drawn = picture(index === 0 ? [] : paint);
          // In a form of its own, as some programs put every picture.
          const form = () => context.register(context.stream('/In Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1], Resources: { XObject: { In: drawn } } }));
          page.node.setXObject(PDFName.of('Pic'), inForm ? form() : drawn);
          // The picture in a stamp, and not on the page itself, though the page names it too.
          if (note) {
            const look = context.register(context.stream('q 200 0 0 40 0 0 cm /In Do Q', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 40], Resources: { XObject: { In: drawn } } }));
            page.node.addAnnot(context.register(context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [60, 300, 260, 340], F: 4, AP: { N: look } })));
            continue;
          }
          // A soft mask set for all that is drawn after it, not one of the picture's own.
          if (state) {
            const group = context.register(context.stream('0.5 g 60 300 200 40 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 612, 792], Group: { S: 'Transparency', CS: 'DeviceGray' } }));
            page.node.setExtGState(PDFName.of('Gs'), context.obj({ Type: 'ExtGState', SMask: { Type: 'Mask', S: 'Luminosity', G: group } }));
          }
          // Turned a quarter: up the page instead of along it.
          const place = turned ? '0 200 -40 0 200 200 cm' : '200 0 0 40 60 300 cm';
          page.node.addContentStream(context.register(context.stream(`q ${state ? '/Gs gs ' : ''}${place} /Pic Do Q${twice === 'here' ? ' q 200 0 0 40 60 200 cm /Pic Do Q' : ''} ${over}`)));
        }
        return doc.save({ useObjectStreams: false });
      };
      return { ...good, membersPdf: await draw(good.membersPdf, members, []), publicPdf: await draw(good.publicPdf, shown, done), cuts: [...good.cuts, { page: 3, picture: 0, painted: [claimed] }] };
    };
    /** Lines of a drawing over the painted area: no word, and no picture. */
    const LINES = 'q 2 w 80 329 m 90 333 l 100 329 l 110 333 l S Q';

    it('is loaded as it lies on the page, or turned, and with words over the paint', async () => {
      for (const drawing of [{}, { turned: true }, { inForm: true }]) expect((await db.apply(await both(drawing))).status).toBe('loaded');
      const good = await both({});
      const doc = await PDFDocument.load(good.publicPdf);
      doc.getPage(2).drawText('For members only.', { x: 90, y: 328, size: 6 });
      expect((await db.apply({ ...good, publicPdf: await doc.save({ useObjectStreams: false }), captions: 2 })).status).toBe('loaded');
    });
    it('is refused when the claimed area was one colour before, though the picture was saved otherwise', async () => {
      // One pixel of it is another gray, so it is not the same picture; the claimed area was painted in both.
      const good = await issue();
      const blank = (samples: Uint8Array) => samples.fill(255, 8 * 64, 20 * 64);
      const membersPdf = await pictured(good.membersPdf, 2, 37, [], blank);
      const publicPdf = await pictured(good.publicPdf, 2, 37, [], (samples) => (blank(samples)[0] = 5));
      await db.refused({ ...good, membersPdf, publicPdf, cuts: [...good.cuts, { page: 3, picture: 0, painted: [AREA] }] }, /^cuts\[1\]: page 3 of the public PDF has no picture painted so: area 0 is as it was before$/);
    });
    it('is refused with a mask of any kind, in either file: what was there could still show', async () => {
      for (const drawing of [{ mask: true }, { mask: true, inForm: true }, { key: true }, { cut: true }, { state: true }, { stencil: true }]) await db.refused(await both(drawing), /^cuts\[1\]: picture 0 of page 3 has a mask, or cannot be told from one that has: take it out whole$/);
      for (const drawing of [{ key: true }, { cut: true }, { state: true }]) await db.refused(await both({}, drawing), /has no picture painted so: the new picture has a mask, or cannot be told from one that has$/);
      await db.refused(await both({}, { mask: true }), /^cuts\[1\]: page 3 of the public PDF has no picture painted so: the new picture has a mask, or cannot be told from one that has$/);
    });
    it('is refused in an annotation, with a mask or without: such a picture is taken out whole', async () => {
      for (const drawing of [{ note: true, mask: true }, { note: true }]) await db.refused(await both(drawing), /^cuts\[1\]: picture 0 of page 3 has a mask, or cannot be told from one that has: take it out whole$/);
      const gone = await both({ note: true, mask: true });
      const bare = await issue(gone.period);
      expect(await db.apply({ ...gone, publicPdf: bare.publicPdf, cuts: [...bare.cuts, { page: 3, picture: 0 }] })).toMatchObject({ status: 'loaded', cuts: { pictures: 1 } });
    });
    it('is refused while the picture as it was stands on any public page, and loaded once every place of it is painted', async () => {
      await db.refused(await both({ twice: 'on page 1' }), /^cuts\[1\]: picture 0 of page 3, claimed as painted over, still stands unpainted in the public PDF: picture 0 of page 1$/);
      const twice = await both({ twice: 'here' });
      await db.refused(twice, /^page 3 of the public PDF has 1 picture that the members page does not have$/);
      const cuts = [...twice.cuts, { page: 3, picture: 1, painted: [AREA] }];
      expect(await db.apply({ ...twice, cuts })).toMatchObject({ status: 'loaded', cuts: { painted: 2 } });
    });
    it('is refused when the page shows something else over the paint, also on a turned picture', async () => {
      const seen = /has no picture painted so: area 0 is not one colour on the page as it is drawn$/;
      await db.refused(await both({}, { over: LINES }), seen);
      await db.refused(await both({ turned: true }, { turned: true, over: 'q 2 w 168 240 m 172 250 l 168 260 l S Q' }), seen);
    });
  });

  it('loads an issue whose picture was taken out of one page and stays on another: a logo on a page that is cut', async () => {
    const good = await issue();
    const membersPdf = await pictured(await pictured(good.membersPdf, 2), 0);
    const publicPdf = await pictured(good.publicPdf, 0);
    expect(await db.apply({ ...good, membersPdf, publicPdf, cuts: [...good.cuts, { page: 3, picture: 0 }] })).toMatchObject({ status: 'loaded', cuts: { pictures: 1 } });
  });

  it('knows a JPEG 2000 picture that carries its mask in itself', async () => {
    const doc = await PDFDocument.create({ updateMetadata: false });
    const add = (width: number, more: object) => {
      const page = doc.addPage([200, 200]);
      page.node.setXObject(PDFName.of('Jpx'), doc.context.register(doc.context.stream(new Uint8Array(8), { Type: 'XObject', Subtype: 'Image', Width: width, Height: 9, Filter: 'JPXDecode', ...more })));
    };
    add(5, {});
    add(6, { SMaskInData: 0 });
    add(7, { SMaskInData: 1 });
    expect((await maskedSizes(await doc.save({ useObjectStreams: false }))).map((sizes) => [...sizes])).toEqual([[], [], ['7x9']]);
  });

  it('refuses a scan claimed as cut out with another in its place, noWords or not', async () => {
    const good = await issue();
    const scan = await withPicture(good, 3, [], []);
    const publicPdf = (await withPicture(good, 3, [], [], 38)).publicPdf;
    await db.refused({ ...scan, publicPdf, cuts: [...good.cuts, { page: 3, picture: 0 }, { page: 3, noWords: true }] }, /^page 3 of the public PDF has 1 picture that the members page does not have$/);
  });

  it('refuses a page of words given as one picture, whatever the bundle says of it', async () => {
    const good = await issue();
    const membersPdf = await pictured(good.membersPdf, 2);
    const publicPdf = await pictured(await pages([`Pensa Mensa ${good.period}`, ...SHARED], ['Letters', NOTE], []), 2, 38);
    await db.refused({ ...good, membersPdf, publicPdf, cuts: [...good.cuts, { page: 3, start: 0, words: 6 }, { page: 3, noWords: true }] }, /^page 3 of the public PDF has 1 picture that the members page does not have$/);
  });

  describe('refuses what else a public page can show', () => {
    /** Three words drawn on page 3 of the public PDF, in one of the ways a page can hold them. */
    const drawn = async (draw: (doc: PDFDocument, page: PDFPage) => void) => {
      const good = await issue();
      const doc = await PDFDocument.load(good.publicPdf);
      draw(doc, doc.getPage(2));
      return { ...good, publicPdf: await doc.save({ useObjectStreams: false }) };
    };
    const HELVETICA = { Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' };

    it('words in an annotation, drawn over the page', async () => {
      const bundle = await drawn((doc, page) => {
        const { context } = doc;
        const look = context.register(context.stream('BT /F1 12 Tf 2 4 Td (Corwin 555 0188) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 20], Resources: { Font: { F1: HELVETICA } } }));
        page.node.addAnnot(context.register(context.obj({ Type: 'Annot', Subtype: 'FreeText', Rect: [72, 300, 372, 320], F: 4, DA: PDFString.of('/F1 12 Tf 0 g'), Contents: PDFString.of('Corwin 555 0188'), AP: { N: look } })));
      });
      await db.refused(bundle, /^page 3 of the public PDF has 3 words that the members page/);
    });
    it('glyphs of a font that says nothing of what they are, drawn as a sign that is no letter', async () => {
      const bundle = await drawn((doc, page) => {
        const { context } = doc;
        const glyph = context.register(context.flateStream('500 0 0 0 500 700 d1 0 0 500 700 re f'));
        const font = { Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 500, 700], FontMatrix: [0.001, 0, 0, 0.001, 0, 0], CharProcs: { g1: glyph }, Encoding: { Type: 'Encoding', Differences: [33, 'g1'] }, FirstChar: 33, LastChar: 33, Widths: [500], Resources: {} };
        page.node.setFontDictionary(PDFName.of('F9'), context.register(context.obj(font)));
        page.node.addContentStream(context.register(context.stream('BT /F9 12 Tf 72 300 Td (!!!!) Tj ET')));
      });
      await db.refused(bundle, /^page 3 of the public PDF has 1 word that the members page/);
    });
    it('letters whose text the file does not give: they count as words, and are never passed over', async () => {
      const bundle = await drawn((doc, page) => {
        const { context } = doc;
        const map = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <41> <5A> <E041> endbfrange endcmap end end';
        page.node.setFontDictionary(PDFName.of('F9'), context.register(context.obj({ ...HELVETICA, ToUnicode: context.register(context.stream(map)) })));
        page.node.addContentStream(context.register(context.stream('BT /F9 12 Tf 72 300 Td (CORWIN) Tj ET')));
      });
      await db.refused(bundle, /^page 3 of the public PDF has 1 word that the members page/);
    });
  });

  it('loads a page that is one scan and no word, the same or painted over, only when the bundle says so', async () => {
    const good = await issue();
    const scan = await withPicture(good, 3, [], []);
    const painted = { ...scan, publicPdf: (await withPicture(good, 3, [], [], 38)).publicPdf };
    await db.refused(painted, /^page 3 has no word in one of the PDFs, and no cut says so \(noWords\)$/);
    const cuts = [...good.cuts, { page: 3, noWords: true as const }];
    await db.refused({ ...painted, publicPdf: await pictured(painted.publicPdf, 2, 39), cuts }, /^page 3 of the public PDF has 2 pictures that the members page does not have$/);
    const result = await db.apply({ ...painted, cuts });
    expect(result).toMatchObject({ status: 'loaded', cuts: { ranges: 1, pictures: 0, noWords: 1 } });
    expect((await db.version(result.itemId)).approval_reason).toContain('(ranges of words 1, pictures 0, pictures painted over 0, pages with no word 1)');
    const other = await issue();
    expect((await db.apply({ ...(await withPicture(other, 3, [], [])), cuts: [...other.cuts, { page: 3, noWords: true }] })).status).toBe('loaded');
  });

  it('does not see a passage that nobody claimed and nobody cut, and does not claim to', async () => {
    const { period } = await issue();
    const last = [...LAST, 'Call Corwin at 850-555-0188'];
    const membersPdf = await pages([`Pensa Mensa ${period}`, ...SHARED], ['Letters', ...SECTION], last);
    const publicPdf = await pages([`Pensa Mensa ${period}`, ...SHARED], ['Letters', NOTE], last);
    expect((await db.apply({ period, membersPdf, publicPdf, cuts: [(await claimOf(membersPdf, SECTION.join(' ')))!], captions: 1 })).status).toBe('loaded');
  });

  describe('two files with nothing cut', () => {
    it('are loaded when the approval says so and every page has the same words, as one PDF or two', async () => {
      const period = month();
      const membersPdf = await pages([`Pensa Mensa ${period}`, ...SHARED, NOTE], LAST);
      const said = { period, membersPdf, nothingCut: NOTHING_CUT };
      await db.refused({ ...said, publicPdf: await pages([`Pensa Mensa ${period}`, ...SHARED, NOTE], ['Games on Friday']) }, /^page 2 of the public PDF lacks 3 words of the members page that no cut claims$/);
      const result = await db.apply({ ...said, publicPdf: resaved(membersPdf) });
      expect((await db.version(result.itemId)).approval_reason).toContain(`, ${NOTHING_CUT}`);
      const one = await issue();
      expect((await db.apply({ period: one.period, membersPdf: one.membersPdf, publicPdf: one.membersPdf, nothingCut: NOTHING_CUT })).status).toBe('loaded');
    });
  });

  describe('a marked passage that was cut, on a first load', () => {
    const cut = async (quote: string) => {
      const period = month();
      const lines = [`Pensa Mensa ${period}`, ...SHARED];
      const membersPdf = await linesPdf(lines);
      return { period, membersPdf, publicPdf: await linesPdf(lines.filter((text) => !text.includes(quote))), cuts: [(await claimOf(membersPdf, lines.find((text) => text.includes(quote))!))!] };
    };
    it('is refused until the approval counts it, when the public policy withholds it', async () => {
      const options: V3Options = await cut(PHONE);
      await db.refused(options, /marks not in the public file: approved none, found member_phone 1$/);
      await db.refused({ ...options, notInPublic: { member_phone: 2 } }, /approved member_phone 2, found member_phone 1$/);
      const result = await db.apply({ ...options, notInPublic: { member_phone: 1 } });
      expect(result).toMatchObject({ status: 'loaded', notInPublic: { member_phone: 1 } });
      expect((await db.version(result.itemId)).approval_reason).toContain(', marks not in public: member_phone 1');
    });
    it('is not counted when the public may read it: a name', async () => {
      expect(await db.apply(await cut(NAME))).toMatchObject({ status: 'loaded', notInPublic: {} });
    });
  });

  describe('a PDF an item at another address already holds', () => {
    it('is refused, live or taken down, as either file; the set-aside items of its own address do not count', async () => {
      const good = await issue();
      const first = await db.apply(good);
      const elsewhere = /the (public|members) PDF is already stored at another address: pensa-mensa-[0-9-]{7}$/;
      await db.refused({ ...good, period: month() }, elsewhere);
      await db.refused({ ...good, extra: { kind: 'flyer' } }, elsewhere);
      await db.refused({ period: month(), audience: 'members', membersPdf: good.publicPdf }, elsewhere);
      await db.content.withdraw({ itemId: first.itemId }, WEBMASTER);
      await db.refused({ ...good, period: month() }, elsewhere);
      const marks = [...MARKS, { quote: KEPT, category: 'member_name' as const }];
      const replaces = { state: 'withdrawn', public: hex(good.publicPdf), members: hex(good.membersPdf) };
      const second = await db.apply({ ...good, marks, replaces });
      expect(second).toMatchObject({ status: 'replaced', replacedItemId: first.itemId });
      expect(await db.apply({ ...good, marks, reference: 'BACK', publicPdf: resaved(good.publicPdf), replaces: { ...replaces, state: 'live' } })).toMatchObject({ status: 'replaced' });
    });
    it('is refused saved again too, by its words: loaded, taken down, or loaded in an earlier format', async () => {
      const good = await issue();
      const again = { ...good, publicPdf: resaved(good.publicPdf), membersPdf: resaved(good.membersPdf) };
      const words = /^the (public|members) PDF has the same words as one already stored at another address: pensa-mensa-[0-9-]{7}$/;
      const first = await db.apply(good);
      await db.refused({ ...again, period: month() }, words);
      await db.content.withdraw({ itemId: first.itemId }, WEBMASTER);
      await db.refused({ ...again, period: month() }, words);
      await db.refused({ period: month(), audience: 'members', membersPdf: again.membersPdf }, words);
      // The same words set in another order on their page.
      const lines = [`Pensa Mensa ${good.period}`, ...SHARED];
      await db.refused({ period: month(), audience: 'members', membersPdf: await pages(lines.reverse(), ['Letters', ...SECTION], LAST) }, words);
      const old = { publicPdf: await publicPdf('old one'), membersPdf: await membersPdf('old one') };
      await db.loadOld(await bundleJson({ period: month(), ...old }));
      await db.refused({ period: month(), publicPdf: resaved(old.publicPdf), membersPdf: resaved(old.membersPdf) }, words);
      const runs = await issue();
      const both = await Promise.allSettled([db.apply(runs), db.apply({ ...runs, period: month(), publicPdf: resaved(runs.publicPdf), membersPdf: resaved(runs.membersPdf) })]);
      expect(both.map((run) => run.status).sort()).toEqual(['fulfilled', 'rejected']);
    }, 60_000);
    it('has nothing to do with two scans that have no word: only the same file is refused', async () => {
      const scan = async (seed: number): Promise<V3Options> => ({ period: month(), audience: 'members', marks: [], nothingToMark: NOTHING_TO_MARK, membersPdf: await pictured(await pages([]), 0, seed) });
      const first = await scan(41);
      expect((await db.apply(first)).status).toBe('loaded');
      expect((await db.apply(await scan(42))).status).toBe('loaded');
      await db.refused({ ...first, period: month() }, /^the members PDF is already stored at another address/);
    });
    it('is refused to the second of two runs at once', async () => {
      const good = await issue();
      const runs = await Promise.allSettled([db.apply(good), db.apply({ ...good, period: month() })]);
      expect(runs.map((run) => run.status).sort()).toEqual(['fulfilled', 'rejected']);
    });
  });

  describe('an earlier correction, run again after a later one went back to the first file', () => {
    const files = async (period: string) => {
      const lines = [`Pensa Mensa ${period}`, ...SHARED];
      const shown = 'A line that must not be public.';
      const members = await linesPdf([...lines, shown, MEMBERS_ONLY]);
      return { a: await linesPdf(lines), b: await linesPdf([...lines, shown]), members, both: [(await claimOf(members, `${shown} ${MEMBERS_ONLY}`))!] };
    };
    const notPublic = async (period: string): Promise<void> => {
      await db.work();
      const { item } = await db.content.getPublishedItem({ slug: `pensa-mensa-${period}` }, {});
      expect(await db.textOf(item!.live!.files[0]!.id)).not.toContain('must not be public');
    };
    it('is refused: all in nwfl-issue/3', async () => {
      const period = month();
      const { a, b, members, both } = await files(period);
      const second: V3Options = { period, publicPdf: b, membersPdf: members, replaces: { state: 'live', public: hex(a), members: hex(members) } };
      await db.apply({ period, publicPdf: a, membersPdf: members, cuts: both });
      await db.apply(second);
      await db.apply({ period, publicPdf: a, membersPdf: members, cuts: both, reference: 'BACK', replaces: { state: 'live', public: hex(b), members: hex(members) } });
      await db.refused(second, /this bundle was loaded before/);
      await notPublic(period);
    }, 60_000);
    it('is refused: the first two in nwfl-issue/1', async () => {
      const period = month();
      const { a, b, members, both } = await files(period);
      const first = await bundleJson({ period, publicPdf: a, membersPdf: members });
      const second = await bundleJson({ period, publicPdf: b, membersPdf: members, revises: hex(a), goneMarks: {} });
      // As the loader before this one left it: the correction live.
      const done = await db.loadOld(second);
      await db.apply({ period, months: 2, volume: 30, number: 5, publicPdf: a, membersPdf: members, cuts: both, reference: 'BACK', replaces: { state: 'live', public: hex(b), members: hex(members) } });
      for (const json of [first, second]) await db.refused({ json }, /this format is no longer loaded: make the bundle in nwfl-issue\/3$/);
      expect((await db.item(done.itemId)).state).toBe('withdrawn');
      await notPublic(period);
    }, 60_000);
  });

  describe('a bundle in an earlier format', () => {
    const OLD = /^this format is no longer loaded: make the bundle in nwfl-issue\/3$/;
    it.each(['nwfl-issue/1', 'nwfl-issue/2'] as const)('%s: unchanged when it is exactly what is live, else refused', async (format) => {
      const period = month();
      const files = { publicPdf: await publicPdf(period), membersPdf: await membersPdf(period) };
      const links = { public: [], members: [{ id: (format === 'nwfl-issue/1' ? 'b' : 'c').repeat(26), page: 1, rect: [72, 100, 300, 114] as const, url: 'https://example.org/games', kind: 'web' as const, confirm: false }] };
      const options = { format, period, links, ...files };
      await db.refused({ json: await bundleJson(options) }, OLD);
      const loaded = await db.loadOld(await bundleJson(options));
      const before = await db.snapshot();
      expect(await db.load(await bundleJson(options))).toMatchObject({ status: 'unchanged', itemId: loaded.itemId });
      expect(await db.snapshot()).toEqual(before);
      for (const other of [
        { publicPdf: resaved(files.publicPdf) },
        { membersPdf: resaved(files.membersPdf) },
        { publicPdf: files.membersPdf },
        { publicPdf: resaved(files.publicPdf), revises: hex(files.publicPdf), goneMarks: {} },
        { marks: MARKS.slice(1) },
        { reference: 'OTHER' },
        { number: 6 },
        { office: 'publications' },
        { period: month() },
      ]) {
        await db.refused({ json: await bundleJson({ ...options, ...other }) }, OLD);
      }
      await db.content.withdraw({ itemId: loaded.itemId }, WEBMASTER);
      await db.refused({ json: await bundleJson(options) }, OLD);
    }, 60_000);
  });
});
