// Every picture stored in a bundle's two PDFs, wherever it hides (src/load/pictures.ts): the public PDF stores
// none that the members PDF has not, and none that was taken out or painted, nor its masks. No database; all made up.
import { PDFDocument, PDFName, type PDFPage, type PDFRef, StandardFonts } from '@cantoo/pdf-lib';
import { describe, expect, it } from 'vitest';
import { type Cut, checkFiles, readPages } from '../../src/load/files.js';
import { StoredPictures } from '../../src/load/pictures.js';
import { drawingSteps } from '../../src/pdf/content.js';

type Doc = PDFDocument;
const SIDE = 32;
/** A picture's gray pixels: another for each seed. */
const pixels = (seed: number, painted = false): Uint8Array => Uint8Array.from({ length: SIDE * SIDE }, (_v, i) => (painted && i >= 8 * SIDE && i < 24 * SIDE ? 255 : (i * seed) % 251));
const IMAGE = { Type: 'XObject', Subtype: 'Image', Width: SIDE, Height: SIDE, ColorSpace: 'DeviceGray', BitsPerComponent: 8 };
const FORM = { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 600, 700] };
const image = (doc: Doc, data: Uint8Array, more: object = {}): PDFRef => doc.context.register(doc.context.flateStream(data, { ...IMAGE, ...more }));
const at = (x: number, key: string): string => `q 100 0 0 100 ${x} 300 cm /${key} Do Q `;
const draw = (doc: Doc, page: PDFPage, content: string): void => page.node.addContentStream(doc.context.register(doc.context.stream(content)));
/** Two pages of words, and what `add` puts on them. */
const pdf = async (add: (doc: Doc, one: PDFPage, two: PDFPage) => void = () => undefined): Promise<Uint8Array> => {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const [one, two] = ['Page one', 'Page two'].map((text) => {
    const page = doc.addPage([612, 792]);
    page.drawText(text, { x: 60, y: 700, size: 12, font });
    return page;
  }) as [PDFPage, PDFPage];
  add(doc, one, two);
  return doc.save({ useObjectStreams: false });
};
const TAKEN: Cut = { page: 1, picture: 0 };
const check = async (members: Uint8Array, shown: Uint8Array, cuts: Cut[] = [TAKEN]): Promise<string> =>
  checkFiles({ pdfs: { public: shown, members }, cuts, marks: [], approval: {} }).then(
    () => 'loaded',
    (error: Error) => `${error.name}: ${error.message}`,
  );
const STILL = 'LoadError: the public PDF still stores a picture that was taken out of page 1 or painted there, or its mask';
const NEW = 'LoadError: the public PDF stores a picture that the members PDF does not have';
/** The picture on page 1 of the members PDF, with these fields more. */
const withPicture = (more: (doc: Doc) => object = () => ({}), seed = 37) =>
  pdf((doc, one) => {
    one.node.setXObject(PDFName.of('P'), image(doc, pixels(seed), more(doc)));
    draw(doc, one, at(60, 'P'));
  });

describe('a picture that was taken out', () => {
  /** Each place the public PDF can keep it in, without the page showing it as a picture of its own. */
  const PLACES: Array<[string, (doc: Doc, one: PDFPage, picture: PDFRef) => void]> = [
    ['as an object nothing refers to', () => undefined],
    ['named by the page and never drawn', (_doc, one, picture) => one.node.setXObject(PDFName.of('P'), picture)],
    ['in a form nobody draws', (doc, one, picture) => one.node.setXObject(PDFName.of('F'), doc.context.register(doc.context.stream('/In Do', { ...FORM, Resources: { XObject: { In: picture } } })))],
    [
      'as a pattern the page fills with',
      (doc, one, picture) => {
        const tile = doc.context.register(doc.context.stream('q 100 0 0 100 0 0 cm /In Do Q', { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 100, 100], XStep: 100, YStep: 100, Resources: { XObject: { In: picture } } }));
        one.node.Resources()?.set(PDFName.of('Pattern'), doc.context.obj({ T: tile }));
        draw(doc, one, 'q /Pattern cs /T scn 60 300 100 100 re f Q');
      },
    ],
    ['in the soft-mask group of a graphics state', (doc, one, picture) => one.node.setExtGState(PDFName.of('G'), doc.context.obj({ SMask: { S: 'Luminosity', G: doc.context.register(doc.context.stream('/In Do', { ...FORM, Resources: { XObject: { In: picture } } })) } }))],
    ['as the mask of another picture that stays', (doc, one, picture) => one.node.setXObject(PDFName.of('M'), image(doc, pixels(5), { SMask: picture }))],
  ];
  it.each(PLACES)('is refused while the public PDF keeps it %s', async (_label, keep) => {
    const shown = await pdf((doc, one) => keep(doc, one, image(doc, pixels(37))));
    expect(await check(await withPicture(), shown)).toBe(STILL);
  });

  it('is refused when it is kept in other packing: none, or rows predicted', async () => {
    const plain = await pdf((doc) => void doc.context.register(doc.context.stream(pixels(37), IMAGE)));
    expect(await check(await withPicture(), plain)).toBe(STILL);
    const predicted = await pdf((doc) => {
      const rows = new Uint8Array(SIDE * (SIDE + 1));
      for (let y = 0; y < SIDE; y++) rows.set([2, ...pixels(37).subarray(y * SIDE, (y + 1) * SIDE).map((value, x) => value - (y > 0 ? pixels(37)[(y - 1) * SIDE + x]! : 0))], y * (SIDE + 1));
      image(doc, rows, { DecodeParms: { Predictor: 15, Columns: SIDE } });
    });
    expect(await check(await withPicture(), predicted)).toBe(STILL);
  });

  it('is refused as an inline picture: in a form nobody draws, or taken out of the page and kept in a pattern', async () => {
    const small = Buffer.from(Uint8Array.from({ length: 64 }, (_v, i) => 65 + (i % 26))).toString('latin1');
    const inline = `q 100 0 0 100 60 300 cm BI /W 8 /H 8 /CS /G /BPC 8 ID ${small} EI Q`;
    const members = await pdf((doc, one) => draw(doc, one, inline));
    expect(await check(members, await pdf())).toBe('loaded');
    expect(await check(members, await pdf((doc) => void doc.context.register(doc.context.flateStream(inline, FORM))))).toBe(STILL);
    expect(await check(members, await pdf((doc) => void doc.context.register(doc.context.flateStream(inline, { Type: 'Pattern', PatternType: 1 }))))).toBe(STILL);
    // The same pixels as an object of their own are the same picture.
    expect(await check(members, await pdf((doc) => void doc.context.register(doc.context.stream(small, { ...IMAGE, Width: 8, Height: 8 }))))).toBe(STILL);
  });

  it('may stay where the members PDF draws it and nobody claims it: a logo on another page', async () => {
    const twice = (first: boolean) => pdf((doc, one, two) => {
      const logo = image(doc, pixels(37), { SMask: image(doc, pixels(41)) });
      if (first) one.node.setXObject(PDFName.of('P'), logo);
      if (first) draw(doc, one, at(60, 'P'));
      two.node.setXObject(PDFName.of('P'), logo);
      draw(doc, two, at(60, 'P'));
    });
    expect(await check(await twice(true), await twice(false))).toBe('loaded');
    // Claimed on both pages, it may be nowhere.
    const both: Cut[] = [TAKEN, { page: 2, picture: 0 }];
    expect(await check(await twice(true), await pdf(), both)).toBe('loaded');
    expect(await check(await twice(true), await pdf((doc) => void image(doc, pixels(37))), both)).toBe(STILL);
  });

  it('may not stay because the members PDF only stores it elsewhere, and draws it nowhere', async () => {
    const members = await pdf((doc, one, two) => {
      const picture = image(doc, pixels(37));
      one.node.setXObject(PDFName.of('P'), picture);
      two.node.setXObject(PDFName.of('P'), picture);
      draw(doc, one, at(60, 'P'));
    });
    expect(await check(members, await pdf((doc, _one, two) => two.node.setXObject(PDFName.of('P'), image(doc, pixels(37)))))).toBe(STILL);
  });
});

describe('what a taken-out picture brings along', () => {
  const mask = (doc: Doc) => image(doc, pixels(41));
  it.each([
    ['its soft mask', (doc: Doc) => ({ SMask: mask(doc) })],
    ['its mask, when that is a picture', (doc: Doc) => ({ Mask: mask(doc) })],
    ['its alternates', (doc: Doc) => ({ Alternates: [{ Image: mask(doc) }] })],
    ["its mask's own", (doc: Doc) => ({ SMask: image(doc, pixels(43), { Alternates: [{ Image: mask(doc) }] }) })],
  ])('goes with it: %s, though the members PDF has the same', async (_label, more) => {
    expect(await check(await withPicture(more), await pdf())).toBe('loaded');
    expect(await check(await withPicture(more), await pdf((doc) => void mask(doc)))).toBe(STILL);
  });

  /** Two pictures, each drawn by its own mask or under its own soft-mask group: alike and on two pages, or unlike and on one. */
  const twoMasked = (kind: 'own' | 'group', where: 'two pages' | 'one page', only?: 0 | 1, masks: number[] = [41, 43]) =>
    pdf((doc, one, two) => {
      for (const n of [0, 1] as const) {
        if (only !== undefined && n !== only) continue;
        const page = where === 'two pages' && n === 1 ? two : one;
        const own = image(doc, pixels(masks[n]!));
        const data = where === 'two pages' ? new Uint8Array(SIDE * SIDE) : pixels(11 + n);
        page.node.setXObject(PDFName.of(`P${n}`), image(doc, data, kind === 'own' ? { SMask: own } : {}));
        if (kind === 'group') page.node.setExtGState(PDFName.of(`G${n}`), doc.context.obj({ SMask: { S: 'Luminosity', G: doc.context.register(doc.context.stream('/In Do', { ...FORM, Resources: { XObject: { In: own } } })) } }));
        draw(doc, page, `q ${kind === 'group' ? `/G${n} gs ` : ''}100 0 0 100 ${60 + 200 * n} 300 cm /P${n} Do Q`);
      }
    });
  it.each([
    ['own', 'two pages'],
    ['own', 'one page'],
    ['group', 'two pages'],
    ['group', 'one page'],
  ] as const)('is known one by one, for two pictures of a size (%s, %s): the mask of the one goes, that of the other stays', async (kind, where) => {
    const members = await twoMasked(kind, where);
    expect(await check(members, await twoMasked(kind, where, 1))).toBe('loaded');
    // The other one, drawn by the mask of the one that was taken out.
    expect(await check(members, await twoMasked(kind, where, 1, [0, 41]))).toBe(STILL);
  });

  it.each([
    ['put back', 'q /G gs Q'],
    ['set to none', '/G gs /N gs'],
  ])('ends with the state it is drawn in: a soft mask %s is no part of what comes after', async (_label, before) => {
    const page = (first: boolean, state = before) => pdf((doc, one) => {
      // The picture of the group lies in a form of its own there.
      const inner = doc.context.register(doc.context.stream('/In Do', { ...FORM, Resources: { XObject: { In: image(doc, pixels(41)) } } }));
      const group = doc.context.register(doc.context.stream('/F Do', { ...FORM, Resources: { XObject: { F: inner } } }));
      one.node.setExtGState(PDFName.of('G'), doc.context.obj({ SMask: { S: 'Luminosity', G: group } }));
      one.node.setExtGState(PDFName.of('N'), doc.context.obj({ SMask: 'None' }));
      if (first) one.node.setXObject(PDFName.of('P'), image(doc, pixels(37)));
      if (first) draw(doc, one, `${state} ${at(60, 'P')}`);
    });
    expect(await check(await page(true), await page(false))).toBe('loaded');
    // In force, it is a part.
    expect(await check(await page(true, '/G gs'), await page(false))).toBe(STILL);
  });
});

describe('a picture the members PDF does not have', () => {
  it('is refused wherever it is stored', async () => {
    const members = await pdf();
    const said: Cut[] = [];
    expect(await check(members, await pdf((doc) => void image(doc, pixels(3))), said)).toBe(NEW);
    const members2 = await withPicture();
    expect(await check(members2, await withPicture((doc) => ({ SMask: image(doc, pixels(3)) })), said)).toBe(NEW);
  });

  it('may be the new one of a picture painted over, whose old one and its alternates are gone', async () => {
    const page = (painted: boolean, more: (doc: Doc) => object = () => ({}), left: (doc: Doc) => void = () => undefined) => pdf((doc, one) => {
      one.node.setXObject(PDFName.of('P'), image(doc, pixels(37, painted), more(doc)));
      draw(doc, one, at(60, 'P'));
      left(doc);
    });
    const cuts: Cut[] = [{ page: 1, picture: 0, painted: [[0, 8, SIDE, 24]] }];
    expect(await check(await page(false), await page(true), cuts)).toBe('loaded');
    expect(await check(await page(false), await page(true, undefined, (doc) => void image(doc, pixels(37))), cuts)).toBe(STILL);
    expect(await check(await page(false), await page(true, undefined, (doc) => void image(doc, pixels(38))), cuts)).toBe(NEW);
    const other = (doc: Doc) => ({ Alternates: [{ Image: image(doc, pixels(47)) }] });
    expect(await check(await page(false, other), await page(true, other), cuts)).toBe(STILL);
  });

  it('may be another scan on a page with no word, and the first scan is gone', async () => {
    const scan = async (seed: number, left?: number) => {
      const doc = await PDFDocument.create({ updateMetadata: false });
      const page = doc.addPage([612, 792]);
      page.node.setXObject(PDFName.of('P'), image(doc, pixels(seed)));
      draw(doc, page, at(60, 'P'));
      if (left !== undefined) image(doc, pixels(left));
      return doc.save({ useObjectStreams: false });
    };
    const cuts: Cut[] = [{ page: 1, noWords: true }];
    expect(await check(await scan(37), await scan(38), cuts)).toBe('loaded');
    expect(await check(await scan(37), await scan(37, 37), cuts)).toBe('loaded');
    expect(await check(await scan(37), await scan(38, 37), cuts)).toBe(STILL);
    expect(await check(await scan(37), await scan(38, 39), cuts)).toBe(NEW);
  });
});

describe('the order a page draws its pictures in', () => {
  it('goes through forms, and takes an annotation as it is shown', async () => {
    const bytes = await pdf((doc, one) => {
      const inner = doc.context.register(doc.context.stream('/In Do', { ...FORM, Resources: { XObject: { In: image(doc, pixels(3)) } } }));
      const outer = doc.context.register(doc.context.stream(`/F2 Do ${at(0, 'In2')}`, { ...FORM, Resources: { XObject: { F2: inner, In2: image(doc, pixels(5)) } } }));
      one.node.setXObject(PDFName.of('F'), outer);
      one.node.setXObject(PDFName.of('P'), image(doc, pixels(7)));
      // A form with no resources of its own takes the page's.
      one.node.setXObject(PDFName.of('Bare'), doc.context.register(doc.context.stream('/P Do', FORM)));
      draw(doc, one, `${at(60, 'P')} /F Do /Bare Do`);
      const look = (seed: number) => doc.context.register(doc.context.stream('/In Do', { ...FORM, Resources: { XObject: { In: image(doc, pixels(seed)) } } }));
      const note = (more: object) => one.node.addAnnot(doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [0, 0, 9, 9], ...more })));
      note({ AP: { N: { On: look(11), Off: look(13) } }, AS: 'On' });
      note({ AP: { N: look(17) }, F: 2 });
      note({ AP: { N: look(17) }, F: 1 });
      note({ AP: { N: { On: look(11), Off: look(13) } } });
      note({ AP: { N: look(19) }, Subtype: 'Popup' });
      note({ AP: { N: { On: look(23) } } });
    });
    const stored = await StoredPictures.read(bytes, 'members');
    const made = await StoredPictures.read(await pdf((doc, one) => {
      for (const seed of [7, 3, 5, 11, 13]) one.node.setXObject(PDFName.of(`S${seed}`), image(doc, pixels(seed)));
      draw(doc, one, [7, 3, 5, 7, 11, 13].map((seed) => `/S${seed} Do`).join(' '));
    }), 'members');
    const digests = (of: StoredPictures) => of.drawn(0)?.map(({ picture }) => of.digest(picture));
    expect(digests(stored)).toEqual(digests(made));
    expect(stored.all().size).toBe(8);
    // The same data in another shape is another picture.
    const shapes = await StoredPictures.read(await pdf((doc) => [SIDE, SIDE / 2].forEach((width) => image(doc, pixels(3), { Width: width, Height: (SIDE * SIDE) / width }))), 'members');
    expect(shapes.all().size).toBe(2);
  });

  it('that is not the order of the engine makes every picture of the claimed size the one meant', async () => {
    // An annotation whose look has no extent, before the picture's own: the engine draws nothing for it, so its count is one behind.
    const page = (first: boolean) => pdf((doc, one) => {
      const own = image(doc, pixels(41));
      const note = (picture: PDFRef, box: number[]) => {
        const look = doc.context.register(doc.context.stream('/In Do', { ...FORM, BBox: box, Resources: { XObject: { In: picture } } }));
        one.node.addAnnot(doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [0, 0, 9, 9], AP: { N: look } })));
      };
      if (!first) return;
      note(image(doc, pixels(3), { Width: SIDE * 2, Height: SIDE / 2 }), [0, 0, 0, 0]);
      note(image(doc, pixels(37), { SMask: own }), [0, 0, 1, 1]);
    });
    const members = await page(true);
    expect((await StoredPictures.read(members, 'members')).drawn(0)).toHaveLength(2);
    expect((await readPages(members))[0]?.pictures).toHaveLength(1);
    expect(await check(members, await page(false))).toBe(STILL);
  });

  it('that cannot be read refuses a claim on that page, and nothing else', async () => {
    const page = (first: boolean) => pdf((doc, one) => {
      // A form that draws itself: no reader ends there, and PDFium draws what it can.
      const ref = doc.context.nextRef();
      doc.context.assign(ref, doc.context.stream('/Me Do', { ...FORM, Resources: { XObject: { Me: ref } } }));
      one.node.setXObject(PDFName.of('Me'), ref);
      one.node.setXObject(PDFName.of('P'), image(doc, pixels(37)));
      draw(doc, one, `${first ? at(60, 'P') : ''} /Me Do`);
    });
    expect(await check(await page(true), await page(true), [])).toBe('loaded');
    expect(await check(await page(true), await page(false))).toMatch(/^LoadError: page 1 of the members PDF: the order it draws its pictures in cannot be read, and one is claimed there$/);
  });
});

describe('drawingSteps', () => {
  const steps = (content: string) => drawingSteps(Buffer.from(content, 'latin1'))?.map((step) => ('name' in step ? `${step.op} ${step.name}` : step.op === 'BI' ? `BI${step.dict}|${Buffer.from(step.data).toString('latin1')}` : step.op));
  it('reads names, states and inline pictures, and passes over strings, comments, dictionaries and other names', () => {
    expect(steps('q /A gs (Do /X Do \\) Q) Tj % /C Do\n/B Do <2F44> Tj /Span <</M /N>> BDC [/D 1] /E Do Q')).toEqual(['q', 'gs A', 'Do B', 'Do E', 'Q']);
    expect(steps('BI /W 1 ID x EI /P Do')).toEqual(['BI /W 1|x', 'Do P']);
    expect(steps('/A 1 Tf Do')).toEqual([]);
  });
  it('gives nothing for content that does not end', () => {
    for (const content of ['(open', 'BI /W 1 ID x', '<41', 'BI /W 1']) expect(steps(content)).toBeUndefined();
  });
});
