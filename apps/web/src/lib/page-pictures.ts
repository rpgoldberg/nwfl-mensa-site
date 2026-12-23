// The pictures of Home, an event's page, About us and Join: which one is shown at a place is the API's answer for
// this reader, at each request. A page never waits long for them and never fails for them: with no answer it is
// the page without a picture, and that kind of page then does not ask for PAUSE_MS, so that an API that does not
// answer costs one reader a moment, not every reader. Whether a picture is missing for a reason is not said.
import { type Date as ProtoDate } from '../gen/nwfl/mensa/v1/common_pb.js';
import { PictureCrop, PictureSize, type PlacedPicture } from '../gen/nwfl/mensa/v1/pictures_pb.js';
import { ApiTokenRefused, ApiUnavailable, type PictureSizeName, type PlaceName, type Reader } from './api/client';
import type { EventCategoryName } from './calendar';

export type { PlaceName } from './api/client';

/** The kinds of page that show pictures, and the places on each, in order. */
const PLACES = { home: ['home'], event: ['event'], about: ['about-first', 'about-second'], join: ['join'] } as const satisfies Record<string, readonly PlaceName[]>;
export type PicturePage = keyof typeof PLACES;

/** How long a kind of page does not ask after an answer that did not come. */
export const PAUSE_MS = 10_000;

/** The point kept in view where a page crops: a class each (site.css), as the page may hold no style of its own. */
const CROPS: Partial<Record<PictureCrop, string>> = {
  [PictureCrop.TOP_LEFT]: 'top-left',
  [PictureCrop.TOP]: 'top',
  [PictureCrop.TOP_RIGHT]: 'top-right',
  [PictureCrop.LEFT]: 'left',
  [PictureCrop.RIGHT]: 'right',
  [PictureCrop.BOTTOM_LEFT]: 'bottom-left',
  [PictureCrop.BOTTOM]: 'bottom',
  [PictureCrop.BOTTOM_RIGHT]: 'bottom-right',
};
const SIZES: Partial<Record<PictureSize, PictureSizeName>> = { [PictureSize.WEBP_512]: '512', [PictureSize.WEBP_1024]: '1024', [PictureSize.WEBP_1600]: '1600', [PictureSize.JPEG_1024]: '1024-jpeg' };

export interface PictureCopy {
  size: PictureSizeName;
  width: number;
  height: number;
}

export interface PagePicture {
  id: string;
  caption: string;
  /** What it shows, in the officer's words. */
  alt: string;
  /** "October 2026". */
  month: string | undefined;
  crop: string;
  membersOnly: boolean;
  /** Smallest WebP first. */
  copies: PictureCopy[];
}

const MONTH = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
const monthOf = (date: ProtoDate | undefined): string | undefined => (date === undefined ? undefined : MONTH.format(Date.UTC(date.year, date.month - 1, 1)));

/** The picture as a page shows it; none if the API gave none, or none that can be shown. */
export function pagePicture(placed: PlacedPicture | undefined): PagePicture | undefined {
  if (placed === undefined || placed.pictureId === '') return undefined;
  const copies = placed.copies.flatMap(({ size, width, height }): PictureCopy[] => {
    const name = SIZES[size];
    return name === undefined || width < 1 || height < 1 ? [] : [{ size: name, width, height }];
  });
  if (!copies.some((copy) => copy.size !== '1024-jpeg')) return undefined;
  return { id: placed.pictureId, caption: placed.caption, alt: placed.altText, month: monthOf(placed.takenMonth), crop: CROPS[placed.crop] ?? 'center', membersOnly: placed.membersOnly, copies };
}

/** The WebP copies a page offers, each width once; the smallest alone to a reader whose device asks for less data. */
export function webpSources({ copies }: PagePicture, saveData: boolean): PictureCopy[] {
  const webp = copies.filter((copy) => copy.size !== '1024-jpeg').sort((a, b) => a.width - b.width);
  // A picture is never enlarged, so two sizes of a small one can be the same.
  return webp.filter((copy, at) => (saveData ? at === 0 : webp[at - 1]?.width !== copy.width));
}

const KINDS: Partial<Record<EventCategoryName, string>> = { lunch: 'lunch', dinner: 'dinner', happy_hour: 'happy hour', picnic: 'picnic', party: 'party', regional: 'gathering', national: 'gathering' };

/** What an event's page says before the caption, as the picture was taken on another day. */
export function earlierLine(category: EventCategoryName | undefined, month: string | undefined): string {
  return `From an earlier ${(category && KINDS[category]) ?? 'meeting'}${month === undefined ? '' : `, ${month}`}`;
}

type Ask = (place: PlaceName, seriesId: string, as?: Reader) => Promise<PlacedPicture | undefined>;

/** The pictures of a page, one entry for each of its places. `ask` is the API's GetPlacedPicture. */
export function pagePictures(ask: Ask, { log, now = () => performance.now() }: { log: (line: string) => void; now?: () => number }) {
  const until = new Map<PicturePage, number>();
  return async (page: PicturePage, as?: Reader, seriesId = ''): Promise<(PagePicture | undefined)[]> => {
    const places = PLACES[page];
    if ((page === 'event' && seriesId === '') || now() < (until.get(page) ?? 0)) return places.map(() => undefined);
    return Promise.all(
      places.map(async (place) => {
        try {
          try {
            return pagePicture(await ask(place, seriesId, as));
          } catch (error) {
            if (!(error instanceof ApiTokenRefused)) throw error;
            return pagePicture(await ask(place, seriesId));
          }
        } catch (error) {
          if (!(error instanceof ApiUnavailable)) throw error;
          if (now() >= (until.get(page) ?? 0)) {
            until.set(page, now() + PAUSE_MS);
            log(JSON.stringify({ level: 'warn', msg: 'pages are shown without pictures', page, seconds: PAUSE_MS / 1000 }));
          }
          return undefined;
        }
      }),
    );
  };
}
