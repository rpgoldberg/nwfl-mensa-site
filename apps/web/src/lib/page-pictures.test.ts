import { create } from '@bufbuild/protobuf';
import { describe, expect, it, vi } from 'vitest';
import { PictureCrop, PictureSize, type PlacedPicture, PlacedPictureSchema } from '../gen/nwfl/mensa/v1/pictures_pb.js';
import { ApiTokenRefused, ApiUnavailable, type Reader } from './api/client';
import { type PlaceName, earlierLine, pagePicture, pagePictures, webpSources } from './page-pictures';

const MEMBER: Reader = { bearer: 'member', enrolee: true };
const copy = (size: PictureSize, width: number, height: number) => ({ size, width, height });
const COPIES = [copy(PictureSize.WEBP_512, 512, 341), copy(PictureSize.WEBP_1024, 1024, 683), copy(PictureSize.WEBP_1600, 1600, 1067), copy(PictureSize.JPEG_1024, 1024, 683)];
const placed = (over: Record<string, unknown> = {}): PlacedPicture =>
  create(PlacedPictureSchema, { pictureId: 'an-id', caption: 'Lunch', altText: 'A table', takenMonth: { year: 2026, month: 10, day: 0 }, crop: PictureCrop.TOP_LEFT, membersOnly: false, copies: COPIES, ...over });
type Ask = (place: PlaceName, seriesId: string, as?: Reader) => Promise<PlacedPicture | undefined>;
const asking = (ask: Ask) => {
  const asked = vi.fn(ask);
  const lines: Record<string, unknown>[] = [];
  let now = 0;
  return { asked, lines, pictures: pagePictures(asked, { log: (line) => lines.push(JSON.parse(line) as Record<string, unknown>), now: () => now }), later: (ms: number) => (now += ms) };
};

describe('a picture, as a page shows it', () => {
  it('has its texts, month, crop and real sizes', () => {
    expect(pagePicture(placed())).toEqual({
      id: 'an-id', caption: 'Lunch', alt: 'A table', month: 'October 2026', crop: 'top-left', membersOnly: false,
      copies: [{ size: '512', width: 512, height: 341 }, { size: '1024', width: 1024, height: 683 }, { size: '1600', width: 1600, height: 1067 }, { size: '1024-jpeg', width: 1024, height: 683 }],
    });
  });

  it('is none without a WebP copy or an id, keeps to the sizes the site knows, and is centered when no point is given', () => {
    expect(pagePicture(undefined)).toBeUndefined();
    expect(pagePicture(placed({ copies: [COPIES[3]] }))).toBeUndefined();
    expect(pagePicture(placed({ pictureId: '' }))).toBeUndefined();
    expect(pagePicture(placed({ copies: [COPIES[0], copy(9 as PictureSize, 9, 9), copy(PictureSize.WEBP_1024, 0, 5)] }))!.copies).toHaveLength(1);
    expect(pagePicture(placed({ crop: PictureCrop.UNSPECIFIED }))!.crop).toBe('center');
    expect(pagePicture(placed({ takenMonth: undefined }))!.month).toBeUndefined();
  });

  it('offers each real width once, and only the smallest to a reader who saves data', () => {
    const picture = pagePicture(placed({ copies: [COPIES[0], copy(PictureSize.WEBP_1024, 800, 533), copy(PictureSize.WEBP_1600, 800, 533)] }))!;
    expect(webpSources(picture, false)).toEqual([{ size: '512', width: 512, height: 341 }, { size: '1024', width: 800, height: 533 }]);
    expect(webpSources(picture, true)).toEqual([{ size: '512', width: 512, height: 341 }]);
  });

  it('is introduced on an event page by the kind of event and the month', () => {
    expect(earlierLine('lunch', 'October 2026')).toBe('From an earlier lunch, October 2026');
    expect(earlierLine('happy_hour', 'May 2026')).toBe('From an earlier happy hour, May 2026');
    expect(earlierLine('regional', 'May 2026')).toBe('From an earlier gathering, May 2026');
    expect(earlierLine('other', undefined)).toBe('From an earlier meeting');
    expect(earlierLine(undefined, 'May 2026')).toBe('From an earlier meeting, May 2026');
  });
});

describe('the pictures of a page', () => {
  it('are asked for by place, as the reader; About us has two', async () => {
    const { asked, pictures } = asking(() => Promise.resolve(placed()));
    expect(await pictures('about', MEMBER)).toEqual([pagePicture(placed()), pagePicture(placed())]);
    await pictures('home');
    await pictures('join');
    await pictures('event', MEMBER, 'series');
    expect(asked.mock.calls).toEqual([['about-first', '', MEMBER], ['about-second', '', MEMBER], ['home', '', undefined], ['join', '', undefined], ['event', 'series', MEMBER]]);
  });

  it('are none for an event of no series, without asking', async () => {
    const { asked, pictures } = asking(() => Promise.resolve(placed()));
    expect(await pictures('event', MEMBER, '')).toEqual([undefined]);
    expect(asked).not.toHaveBeenCalled();
  });

  it("are the public's when the API refuses the reader's token", async () => {
    const { pictures, lines } = asking((_place, _series, as) => (as === undefined ? Promise.resolve(placed()) : Promise.reject(new ApiTokenRefused('GetPlacedPicture'))));
    expect(await pictures('home', MEMBER)).toEqual([pagePicture(placed())]);
    expect(lines).toEqual([]);
  });

  it('are left out when the API does not answer; that kind of page then asks nothing for ten seconds, and one line says so', async () => {
    let up = false;
    const { asked, lines, pictures, later } = asking(() => (up ? Promise.resolve(placed()) : Promise.reject(new ApiUnavailable('GetPlacedPicture'))));
    expect(await Promise.all([pictures('about'), pictures('about')])).toEqual([[undefined, undefined], [undefined, undefined]]);
    expect(lines).toEqual([{ level: 'warn', msg: 'pages are shown without pictures', page: 'about', seconds: 10 }]);
    asked.mockClear();
    up = true;
    later(9_999);
    expect(await pictures('about')).toEqual([undefined, undefined]);
    expect(asked).not.toHaveBeenCalled();
    // Another kind of page is not held up.
    expect((await pictures('home'))[0]).toBeDefined();
    later(1);
    expect((await pictures('about'))[0]).toBeDefined();
    expect(lines).toHaveLength(1);
  });

  it('keep the one that came when the other did not, and never hide a bug', async () => {
    const { pictures } = asking((place) => (place === 'about-first' ? Promise.resolve(placed()) : Promise.reject(new ApiUnavailable('GetPlacedPicture'))));
    const [first, second] = await pictures('about');
    expect([first?.id, second]).toEqual(['an-id', undefined]);
    await expect(asking(() => Promise.reject(new TypeError('a bug'))).pictures('home')).rejects.toThrow('a bug');
  });
});
