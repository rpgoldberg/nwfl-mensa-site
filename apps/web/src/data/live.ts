// The live sections (R4, R22), read from nwfl-mensa-api and shaped for the
// pages: the calendar, the roster, the treasurer's summaries, the minutes, the
// President's report and the announcements. Everything here is what the API gives the
// public, and on top of that only public events and public items are kept: a
// members event or item never reaches a page or a feed, even if the API sent
// more than it should.
//
// /news alone (A14: news() and file()), the links in its PDFs (LINKS L4:
// link(), the leaving page), the archive search (ARCHIVE-SEARCH: search(),
// /search), /minutes and /finances (PUBLISH-TRUTH P3: minutes() and
// treasurerSummaries()), and Home's report and announcements (B1) may be read as a signed-in reader, with
// their token. The API decides what the token may see; the view here follows
// the API's answer, gated by the session's nwfl enrolee claim (D4): a members
// copy, a members item, a members passage or a members file only where the
// API sent it to that reader, and never an officers item or file, or a source
// file, even to an officer. D4 (11-03) with AC6 (b): the token goes only for
// a session whose groups claim holds an nwfl enrolee group (Reader.enrolee,
// src/lib/auth/bearer.ts: nwfl-users, or nwfl-members set by hand), and member
// standing is the API's word, from its records; so the members view needs
// both that claim and the API's answer as a member's. Any other session is
// the public's view, with the box that says the account has no member access
// (signing in again would not change it). An officers group alone is no
// enrolee group.
// Whether the API read the reader as a member is decided from its whole
// answer, never item by item. A refused token is asked again once as the
// public. Nothing is kept between calls: one reader's answer never reaches
// another's page.
import { type Timestamp, timestampDate } from '@bufbuild/protobuf/wkt';
import { type ContentItem, ContentKind, FileAudience, FileRole, ItemState, ItemVisibility, type StoredFile } from '../gen/nwfl/mensa/v1/content_pb.js';
import { Area, EventCategory, type EventOccurrence, EventVisibility, OccurrenceStatus, type Venue, VenueKind } from '../gen/nwfl/mensa/v1/event_pb.js';
import { TermStatus } from '../gen/nwfl/mensa/v1/roster_pb.js';
import { ApiNotFound, type ApiReads, ApiTokenRefused, ApiUnavailable, type FileRead, type HeadRead, type LinkRead, type PictureOptions, type PictureRead, type PictureSizeName, type Reader, type SearchRead, type Years, sendable } from '../lib/api/client';
import { type PagePicture, type PicturePage, pagePictures } from '../lib/page-pictures';
import { type CalendarEvent, type CalendarVenue, type EventCategoryName, type EventStatus, centralParts, eventPath, todayCentral } from '../lib/calendar';
import { type View, documentHtml, hasMembers, hasRedacted, withheldHtml } from '../lib/document';
import { LINK_ID } from '../lib/out';
import { currentIssue, monthName, readTitle, stillAdding } from './issues';
import { type Issue, type Office, newestFirst } from './site-data';

/** A published item as a page shows it. */
export interface ItemView {
  slug: string;
  title: string;
  summary: string;
  /** Rendered and escaped by documentHtml, for set:html. */
  bodyHtml: string;
  /** The Central date it was published. */
  publishedOn: string | undefined;
  source: 'submitted';
  /** The item's public PDFs, each served at /documents/<id>.pdf (REDACT R3c). */
  files: FileLink[];
}

export interface FileLink {
  href: string;
  label: string;
  /** A members file, in a member's view only (A14). */
  members?: true;
}

/** A newsletter article on /news (A14). */
export interface NewsItemView extends ItemView {
  /** A members item: the page marks it so ("Members only, please don't forward"), unless it is a teaser. */
  membersOnly: boolean;
  /** A members item the reader may not read, by title and summary with the box alone (D1): nothing to forward. */
  teaser?: true;
}

/** A list a page reads as the signed-in reader (PUBLISH-TRUTH P3): /minutes and /finances. */
export interface ReaderList {
  /** The pieces, each marked when it is members-only; never a members piece the reader may not read, nor its title. */
  items: NewsItemView[];
  /** The API refused the reader's token: this is the public's view, and the page says to sign in again. */
  tokenRefused: boolean;
}

/** The issues of some years, as one reader may have them. */
export interface IssueList {
  issues: Issue[];
  /** The API answered as for a member: the list holds the issues for members only too. */
  member: boolean;
  /** The API refused the reader's token: this is the public's view. */
  tokenRefused: boolean;
}

/** /news as one reader may have it (A14). */
export interface News {
  /** The newest issues and extras, newest first; each with its members copy, and one for members only, only in a member's view. */
  issues: Issue[];
  /** The newsletter's published articles, at most ARTICLES_PAGE. */
  items: NewsItemView[];
  /** A reader's token went, and the API answered with it. */
  signedIn: boolean;
  /** And it answered as for a member. */
  member: boolean;
  /** The API refused the reader's token: this is the public's view, and the page says to sign in again. */
  tokenRefused: boolean;
  /**
   * The API could not give a reader the articles (items is empty): the page says so, and still lists the issues.
   * Never for the public, whose /news is then what it was before it showed any article.
   */
  itemsUnavailable: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface EventDetails {
  event: CalendarEvent;
  /** The series' "Every Wednesday", if it is one. */
  cadence: string;
  /** The series' description. */
  about: string;
  /** The role address to ask, once it is known to deliver (R2). */
  contact: string | undefined;
}

/** For an answer with no place to say it: called when the API refused the reader's token and the public's answer is given instead. */
export interface Refusable {
  onTokenRefused?: (() => void) | undefined;
}

/** How file() and fileHead() read: for someone signed in or not, and what to call when their token was refused. */
export interface FileOptions extends Refusable {
  signedIn?: boolean | undefined;
}

export interface LiveData {
  /** `categories` (EVENTS2): give each event its series' category too, for /events' type icons. */
  events(from: string, to: string, options?: { categories?: boolean }): Promise<CalendarEvent[]>;
  /** undefined: no such public event. */
  event(id: string): Promise<EventDetails | undefined>;
  offices(): Promise<Office[]>;
  /**
   * The treasurer's published summaries, the newest TREASURER_SHOWN, as the reader may have them (PUBLISH-TRUTH P3),
   * or as the public with no reader. `signIn`: where Sign in is, for the public's box.
   */
  treasurerSummaries(as?: Reader, options?: { signIn?: string | undefined }): Promise<ReaderList>;
  /** The published minutes, as the API orders them (the latest published first), as for treasurerSummaries. */
  minutes(as?: Reader, options?: { signIn?: string | undefined }): Promise<ReaderList>;
  /** Home's (PUBLISH-TRUTH B1): the President's latest report the reader may read, as for minutes(); none if there is none. */
  presidentReport(as?: Reader, options?: { signIn?: string | undefined } & Refusable): Promise<NewsItemView | undefined>;
  /** Home's: the latest ANNOUNCEMENTS_SHOWN announcements the reader may read, as for minutes(). */
  announcements(as?: Reader, options?: { signIn?: string | undefined } & Refusable): Promise<NewsItemView[]>;
  /** The newsletter's newest issues and extras, newest first, the current one among them, as the reader may have them. */
  issues(as?: Reader, options?: Refusable): Promise<Issue[]>;
  /** Every issue and extra of these years, newest first, as the reader may have them. */
  issuesOf(years: Years, as?: Reader): Promise<IssueList>;
  /** Whether an older issue the public will be shown is not there yet (EXPECTED): one answer for everybody, looked up again now and then, false where it cannot be known. */
  stillAdding(): Promise<boolean>;
  /** /news: the issues and the articles, as the reader may have them, or as the public with no reader. `signIn`: where Sign in is, for the public box. */
  news(as?: Reader, options?: { signIn?: string | undefined }): Promise<News>;
  /**
   * A PDF as the public, or the reader, may have it; not found for anything that is not a file id. `signedIn`: for
   * someone signed in, whether or not their token goes, so that they never wait behind signed-out readers.
   */
  file(id: string, as?: Reader, options?: FileOptions): Promise<FileRead>;
  /** Which copy file() would give now, none of it read. 'unnamed': an older API, which cannot say. */
  fileHead(id: string, as?: Reader, options?: FileOptions): Promise<HeadRead | { kind: 'unnamed' }>;
  /** LINKS L4: where a link in a PDF leads, as for file(); not found for anything that is not a link id. */
  link(id: string, as?: Reader, options?: Refusable): Promise<LinkRead>;
  /**
   * ARCHIVE-SEARCH: one page of the API's hits for the public, or the reader (as for file()). The API alone
   * decides which index answers; nothing here reads, keeps or filters the text. `page` is 1-based.
   */
  search(query: string, page: number, as?: Reader): Promise<SearchAnswer>;
  /** An event picture's copy, as the API answers for this reader (src/lib/pictures.ts asks again as a visitor when their token is refused). */
  picture(id: string, size: PictureSizeName, as: Reader | undefined, options: PictureOptions): Promise<PictureRead>;
  /** The pictures a page shows this reader, one entry for each of its places; never rejects for an API that does not answer. */
  pagePictures(page: PicturePage, as?: Reader, seriesId?: string): Promise<(PagePicture | undefined)[]>;
}

/** search()'s answer: the API's, marked tokenRefused when the API refused the reader's token and the public's answer is given instead (as news()). */
export type SearchAnswer = SearchRead & { tokenRefused?: true };

export interface LiveOptions {
  /** D1: list members items to the public by title and summary, with the box. Off: they are not listed at all. On in production (index.ts). */
  membersTeasers?: boolean;
  /** Takes one JSON line. */
  log?: (line: string) => void;
  now?: () => number;
}

export const AREAS: Record<Area, string> = {
  [Area.UNSPECIFIED]: 'Northwest Florida',
  [Area.OKALOOSA]: 'Okaloosa County',
  [Area.WALTON]: 'Walton County',
  [Area.BAY]: 'Bay County',
  [Area.ESCAMBIA_SANTA_ROSA]: 'Escambia and Santa Rosa Counties',
  [Area.VIRTUAL]: 'Online',
  [Area.ELSEWHERE]: 'Outside our area',
};

const STATUSES: Partial<Record<OccurrenceStatus, EventStatus>> = {
  [OccurrenceStatus.SCHEDULED]: 'scheduled',
  [OccurrenceStatus.TENTATIVE]: 'tentative',
  [OccurrenceStatus.CANCELLED]: 'cancelled',
  [OccurrenceStatus.MOVED]: 'moved',
};

/** The series categories (event.proto); UNSPECIFIED, or anything new, is no category: never guessed. */
const CATEGORIES: Partial<Record<EventCategory, EventCategoryName>> = {
  [EventCategory.LUNCH]: 'lunch',
  [EventCategory.DINNER]: 'dinner',
  [EventCategory.HAPPY_HOUR]: 'happy_hour',
  [EventCategory.EXCOMM]: 'excomm',
  [EventCategory.PICNIC]: 'picnic',
  [EventCategory.PARTY]: 'party',
  [EventCategory.REGIONAL]: 'regional',
  [EventCategory.NATIONAL]: 'national',
  [EventCategory.VIRTUAL]: 'virtual',
  [EventCategory.OTHER]: 'other',
};

/** A public event the API sent in full, with a status and a date: the only kind any page or feed shows. */
export function isPublicEvent(o: EventOccurrence): boolean {
  return o.visibility === EventVisibility.PUBLIC && !o.detailsWithheld && STATUSES[o.status] !== undefined && o.localDate !== undefined;
}

function https(url: string): string | undefined {
  try {
    return new URL(url).protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

/** An address as a link, or as text alone where the API says so (url_as_text). */
const address = ({ url, urlAsText }: { url: string; urlAsText: boolean }): { url: string | undefined; urlText?: string } => (urlAsText && url !== '' ? { url: undefined, urlText: url } : { url: https(url) });

function venueOf(venue: Venue | undefined): CalendarVenue | undefined {
  if (venue === undefined) return undefined;
  const common = { name: venue.name, ...address(venue), accessibilityNote: venue.accessibilityNote, hostOfficeId: venue.hostOfficeId };
  switch (venue.kind) {
    case VenueKind.BUSINESS:
      return { kind: 'business', ...common, address: venue.businessAddress, city: venue.city };
    case VenueKind.VIRTUAL:
      return { kind: 'virtual', ...common, address: '', city: '' };
    case VenueKind.MEMBER_HOME:
      // R3: the area and the host's role address, never a street, city or link.
      return { kind: 'home', name: venue.name, address: '', city: '', url: undefined, accessibilityNote: venue.accessibilityNote, hostOfficeId: venue.hostOfficeId };
    default:
      return undefined;
  }
}

const pad = (n: number) => String(n).padStart(2, '0');

function toEvent(o: EventOccurrence): CalendarEvent {
  const d = o.localDate!;
  const end = o.endsAt === undefined ? undefined : centralParts(timestampDate(o.endsAt));
  return {
    id: o.id,
    path: eventPath(o.id),
    title: o.title,
    date: `${d.year}-${pad(d.month)}-${pad(d.day)}`,
    start: o.startsAt === undefined ? undefined : centralParts(timestampDate(o.startsAt)).time,
    end,
    status: STATUSES[o.status]!,
    statusNote: o.statusNote,
    detail: o.detail,
    ...address(o),
    venue: venueOf(o.venue),
    area: AREAS[o.area] ?? AREAS[Area.UNSPECIFIED],
    seriesId: o.seriesId,
    ownerOfficeId: o.ownerOfficeId,
    source: 'submitted',
  };
}

const publishedOn = (at: Timestamp | undefined): string | undefined => (at === undefined ? undefined : centralParts(timestampDate(at)).date);

/** `withheld`: a members item the reader may not read, shown by title and summary only (a teaser, D1): the box, never its body or files. */
function itemView(item: ContentItem, render: { view?: View; signIn?: string | undefined; withheld?: boolean } = {}): ItemView {
  const live = item.live!;
  return {
    // Whatever the API put in the slug field: the item's id when anything in it is
    // withheld from the public (REDACT R2a), so a page never shows the original.
    slug: item.slug || item.id,
    title: live.title,
    summary: live.summary,
    bodyHtml: render.withheld ? withheldHtml(render) : documentHtml(live.body, render),
    // EDITOR A1: the publication time; the API leaves it out where the approval time is also the publication time.
    publishedOn: publishedOn(live.publishedAt ?? live.approvedAt),
    source: 'submitted',
    files: render.withheld ? [] : render.view === 'members' ? [...publicPdfs(live.files), ...membersPdfs(live.files)] : publicPdfs(live.files),
  };
}

/** An item's public PDFs, never a members or officers file, a source file, or a file whose id is not one. */
function publicPdfs(files: readonly StoredFile[]): FileLink[] {
  return files
    .filter((f) => f.mimeType === 'application/pdf' && f.audience === FileAudience.PUBLIC && f.role !== FileRole.SOURCE && UUID.test(f.id))
    .map((f) => ({ href: `/documents/${f.id}.pdf`, label: f.filename }));
}

/** An item's members PDFs, for a member's view only: members and primary, a PDF, with an id; never an officers or source file. */
function membersPdfs(files: readonly StoredFile[]): FileLink[] {
  return files
    .filter((f) => f.mimeType === 'application/pdf' && f.audience === FileAudience.MEMBERS && f.role === FileRole.PRIMARY && UUID.test(f.id))
    .map((f) => ({ href: `/documents/${f.id}.pdf`, label: f.filename, members: true as const }));
}

/** The documents come by issue date (lib/api/client.ts), so these are the newest issues and extras, however many older ones are loaded. */
const NEWEST_ISSUES = 24;
/** A year's issues and extras, a page at a time: a year holds some twelve of each. The API takes over a second for 50. */
const YEAR_PAGE = 49;
/** Minutes are read a page of 50 at a time (the API's largest page), at most MAX_PAGES pages: every piece for years to come. */
const MINUTES_PAGE = 50;
/** Home's announcements: the newest three. */
const ANNOUNCEMENTS_SHOWN = 3;
/** The treasurer's summaries shown: the newest twelve. */
const TREASURER_SHOWN = 12;
/**
 * PUBLISH-TRUTH P5: the most pages one list follows. An API from before P3 lists the public members pieces it then
 * leaves out here; the page token is followed so they never push a readable piece off the list, up to this bound.
 */
const MAX_PAGES = 4;
/** Published minutes and nothing else, whatever the API sent under that name. */
const isMinutes = (item: ContentItem) => item.kind === ContentKind.MINUTES && item.state === ItemState.PUBLISHED;
/** One page of articles on /news; the page token is never used, so it never reaches a URL. */
export const ARTICLES_PAGE = 10;

/**
 * An issue of Pensa Mensa, or an extra of one, as the issue loader publishes it: a DOCUMENT the API gives a
 * month (or whose title names one), public with its public PDF, or for members only with the members PDF alone, which only
 * a member's view lists (`members`). The title and summary are shown as the API gave them; the slug is never
 * read, since the API may put the item's id there. Anything else is not an issue.
 */
function issueView(item: ContentItem, members = false): Issue | undefined {
  const live = item.live;
  if (item.kind !== ContentKind.DOCUMENT || live === undefined) return undefined;
  // The API says the month and whether it is an extra, whatever an officer made of the title. One that does not yet: the loader's title says it.
  const title = readTitle(live.title);
  const period = item.issueMonth || title?.period;
  if (period === undefined) return undefined;
  const extra = item.issueMonth === '' ? title?.extra : item.issueExtra ? (title?.extra ?? 'Extra') : undefined;
  // Never a link without words.
  const words = { period, label: live.title.trim() === '' ? `Pensa Mensa, ${monthName(period)}` : live.title, summary: live.summary };
  const rest = { source: 'pipeline' as const, ...(extra === undefined ? {} : { extra }) };
  // The issue loader's members copy: audience members, role primary (apps/api/src/load/load.ts).
  const copy = members ? membersPdfs(live.files)[0] : undefined;
  const membersPdf = copy === undefined ? {} : { membersPdf: copy.href };
  if (live.visibility === ItemVisibility.MEMBERS) return copy === undefined ? undefined : { ...words, ...rest, ...membersPdf, membersOnly: true };
  const pdf = live.visibility === ItemVisibility.PUBLIC ? publicPdfs(live.files)[0] : undefined;
  return pdf === undefined ? undefined : { ...words, pdf: pdf.href, ...rest, ...membersPdf };
}

const issueList = (items: readonly ContentItem[], members: boolean) =>
  items
    .map((item) => issueView(item, members))
    .filter((issue) => issue !== undefined)
    .sort(newestFirst);

/**
 * Whether the answer as a whole shows that the API read the reader as a member (or an officer): a members
 * node in any body, or a members file on any item, in either list. The API never sends the public either:
 * its tree is filtered before it leaves, and it is listed public files only (apps/api content/service.ts).
 * Then a redacted node anywhere in the answer is something withheld from members too, not a sign of the
 * public's view.
 */
function answeredAsMember(lists: readonly (readonly ContentItem[])[]): boolean {
  return lists.some((items) => items.some(({ live }) => live !== undefined && (hasMembers(live.body) || live.files.some((f) => f.audience === FileAudience.MEMBERS))));
}

/** How the API answered /news: `reader` a signed-in reader whose token was not refused; `signedIn` the API answered it; `member` and read it as a member's. */
interface Answer {
  reader: boolean;
  signedIn: boolean;
  member: boolean;
}

/**
 * The articles as one reader may have them. A public item always; a members item when the API answered as
 * for a member, or, when nothing in the answer shows that, when it sent that reader the item's tree (no
 * redacted node in it); as a teaser when D1's switch is on; an officers item never, whoever reads. Each body
 * is rendered for what the API answered: the members view for a member's answer or tree, the signed-in box
 * for a reader the API answered as the public's, and the public box with no reader, or one whose token was
 * refused (the page tells them to sign in again). A teaser is its title and summary with the box alone: whatever
 * body or files the API sent are not read.
 */
function newsItemViews(items: readonly ContentItem[], answer: Answer, signIn: string | undefined, teasers: boolean): NewsItemView[] {
  return items.flatMap((item) => {
    const live = item.live;
    if (live === undefined) return [];
    const answeredAsPublic = !answer.member && (!answer.signedIn || hasRedacted(live.body));
    const membersOnly = live.visibility === ItemVisibility.MEMBERS;
    const shown = live.visibility === ItemVisibility.PUBLIC || (membersOnly && (!answeredAsPublic || teasers));
    if (!shown) return [];
    const view: View = !answeredAsPublic ? 'members' : answer.reader ? 'signed-in-public' : 'public';
    const withheld = membersOnly && answeredAsPublic;
    const shape = { ...itemView(item, { view, signIn: view === 'public' ? signIn : undefined, withheld }), membersOnly };
    return [withheld ? { ...shape, teaser: true as const } : shape];
  });
}

/** D4: the reader whose token may go, only with the nwfl enrolee claim; anything but true is no. */
const withEnroleeClaim = (reader: Reader | undefined): Reader | undefined => (reader?.enrolee === true ? reader : undefined);

/** The years are asked for in two parts, up to this one and after it: each has room for every issue and extra in MAX_PAGES. */
const PARTED_AT = 2015;
const ADDING_AGAIN_MS = 10 * 60_000;

/**
 * Whether issues are still being added, for every page that says so: read at most every ten minutes, and never again once
 * all are there. Only the first who ask wait for it; later the answer before stands until the next has come, or when the
 * API fails. With none yet, it is false: a page never says it without knowing.
 */
function addingAnswer(read: () => Promise<boolean>, now: () => number): () => Promise<boolean> {
  let known: Promise<boolean> | undefined;
  let over = false;
  let at = 0;
  return () => {
    if (known !== undefined && (over || now() - at < ADDING_AGAIN_MS)) return known;
    at = now();
    const before = known;
    const next = read().then(
      (answer) => {
        over = !answer;
        known = Promise.resolve(answer);
        return answer;
      },
      () => false,
    );
    return (known = before ?? next);
  };
}

export function liveData(reads: ApiReads, { membersTeasers = false, log = () => {}, now = () => Date.now() }: LiveOptions = {}): LiveData {
  const placed = pagePictures((...args) => reads.getPlacedPicture(...args), { log });
  /** The articles, or undefined when the API could not give them: the issues, there before A14, never wait on them. */
  const articles = (as: Reader | undefined) =>
    reads.listPublishedItems(ContentKind.ARTICLE, ARTICLES_PAGE, as).catch((error: unknown) => {
      if (error instanceof ApiUnavailable) return undefined;
      throw error;
    });
  /** The newest documents. A whole page with no issue out yet on it (extras, or issues dated later): then the ones behind it too. */
  const newest = async (as: Reader | undefined): Promise<ContentItem[]> => {
    const items = await reads.listPublishedItems(ContentKind.DOCUMENT, NEWEST_ISSUES, as);
    const found = items.length < NEWEST_ISSUES || currentIssue(issueList(items, as !== undefined), todayCentral(new Date())) !== undefined;
    return found ? items : reads.listPublishedItems(ContentKind.DOCUMENT, YEAR_PAGE, as, MAX_PAGES);
  };
  /** Read as the reader, with the token only where it may go; a refused one is asked again, once, as the public. */
  const asReader = async <T>(given: Reader | undefined, read: (as: Reader | undefined) => Promise<T>): Promise<{ value: T; signedIn: boolean; tokenRefused: boolean }> => {
    const as = withEnroleeClaim(sendable(given));
    try {
      return { value: await read(as), signedIn: as !== undefined, tokenRefused: false };
    } catch (error) {
      if (as === undefined || !(error instanceof ApiTokenRefused)) throw error;
      return { value: await read(undefined), signedIn: false, tokenRefused: true };
    }
  };
  const adding = addingAnswer(async () => {
    const parts = await Promise.all([{ to: PARTED_AT }, { from: PARTED_AT + 1 }].map((years) => reads.listPublishedItems(ContentKind.DOCUMENT, YEAR_PAGE, undefined, MAX_PAGES, years)));
    return stillAdding(issueList(parts.flat(), false));
  }, now);
  /** Both news lists, as the reader, or as the public. */
  const newsLists = (as: Reader | undefined) => Promise.all([newest(as), articles(as)]);

  /**
   * One kind's pieces as the reader may have them (PUBLISH-TRUTH P3), read as /news reads: the token only with the nwfl
   * enrolee claim, a refused one asked again as the public; members pieces and passages only where the API answered as
   * for a member, judged on its whole answer; a members piece is never named to anyone else (no teaser: D1 is /news's).
   */
  const readerList = async (kind: ContentKind, pageSize: number, given: Reader | undefined, signIn: string | undefined, keep: (item: ContentItem) => boolean): Promise<ReaderList> => {
    const reader = sendable(given);
    const as = withEnroleeClaim(reader);
    let items: ContentItem[];
    let tokenRefused = false;
    try {
      items = await reads.listPublishedItems(kind, pageSize, as, MAX_PAGES);
    } catch (error) {
      if (as === undefined || !(error instanceof ApiTokenRefused)) throw error;
      tokenRefused = true;
      items = await reads.listPublishedItems(kind, pageSize, undefined, MAX_PAGES);
    }
    const kept = items.filter(keep);
    const signedIn = as !== undefined && !tokenRefused;
    const answer = { reader: reader !== undefined && !tokenRefused, signedIn, member: signedIn && answeredAsMember([kept]) };
    return { items: newsItemViews(kept, answer, signIn, false), tokenRefused };
  };

  return {
    events: async (from, to, { categories = false } = {}) => {
      // The series only for their categories, read alongside: unreadable, the events still list, with no icons
      // (a slow read still waits, up to the API timeout).
      const [occurrences, series] = await Promise.all([
        reads.listOccurrences(from, to),
        categories
          ? reads.listSeries().catch((error: unknown) => {
              if (error instanceof ApiUnavailable) return [];
              throw error;
            })
          : [],
      ]);
      const category = new Map(series.map((s) => [s.id, CATEGORIES[s.category]]));
      return occurrences.filter(isPublicEvent).map((o) => {
        const event = toEvent(o);
        const named = o.seriesId ? category.get(o.seriesId) : undefined;
        return named === undefined ? event : { ...event, category: named };
      });
    },

    event: async (id) => {
      let found: EventOccurrence | undefined;
      try {
        found = await reads.getOccurrence(id);
      } catch (error) {
        if (error instanceof ApiNotFound) return undefined;
        throw error;
      }
      if (found === undefined || !isPublicEvent(found)) return undefined;
      const base = toEvent(found);
      const [series, roster] = await Promise.all([base.seriesId ? reads.listSeries() : Promise.resolve([]), reads.getRoster()]);
      const own = series.find((s) => s.id === base.seriesId);
      const category = own && CATEGORIES[own.category];
      const event = category === undefined ? base : { ...base, category };
      const office = event.venue?.kind === 'home' ? event.venue.hostOfficeId : event.ownerOfficeId || own?.hostOfficeId;
      return { event, cadence: own?.cadenceLabel ?? '', about: own?.description ?? '', contact: roster.find((o) => o.id === office)?.roleAlias || undefined };
    },

    offices: async () =>
      (await reads.getRoster()).map((office) => ({
        slug: office.slug,
        title: office.title,
        holders: office.terms
          .filter((t) => (t.status === TermStatus.ACTIVE || t.status === TermStatus.ACTING) && t.holderDisplayName !== '')
          .map((t) => (t.status === TermStatus.ACTING ? `${t.holderDisplayName} (acting)` : t.holderDisplayName)),
        alias: office.roleAlias,
        // The API sends role_alias only once role_alias_verified_on is set (rosterAsOf
        // in the API, R2): a non-empty alias on the wire is the API's word that it is verified.
        aliasVerified: office.roleAlias !== '',
        source: 'submitted' as const,
      })),

    treasurerSummaries: async (given, { signIn } = {}) => {
      const list = await readerList(ContentKind.TREASURER_SUMMARY, TREASURER_SHOWN, given, signIn, () => true);
      return { ...list, items: list.items.slice(0, TREASURER_SHOWN) };
    },
    minutes: async (given, { signIn } = {}) => readerList(ContentKind.MINUTES, MINUTES_PAGE, given, signIn, isMinutes),
    presidentReport: async (given, { signIn, onTokenRefused } = {}) => {
      const list = await readerList(ContentKind.PRESIDENT_REPORT, 5, given, signIn, () => true);
      if (list.tokenRefused) onTokenRefused?.();
      return list.items[0];
    },
    announcements: async (given, { signIn, onTokenRefused } = {}) => {
      const list = await readerList(ContentKind.ANNOUNCEMENT, ANNOUNCEMENTS_SHOWN, given, signIn, () => true);
      if (list.tokenRefused) onTokenRefused?.();
      return list.items.slice(0, ANNOUNCEMENTS_SHOWN);
    },
    issues: async (given, { onTokenRefused } = {}) => {
      const { value, signedIn, tokenRefused } = await asReader(given, newest);
      if (tokenRefused) onTokenRefused?.();
      return issueList(value, signedIn);
    },
    issuesOf: async (years, given) => {
      const { value, signedIn, tokenRefused } = await asReader(given, (as) => reads.listPublishedItems(ContentKind.DOCUMENT, YEAR_PAGE, as, MAX_PAGES, years));
      const inYears = (issue: Issue) => Number(issue.period.slice(0, 4)) >= (years.from ?? 0) && Number(issue.period.slice(0, 4)) <= (years.to ?? Infinity);
      return { issues: issueList(value, signedIn).filter(inYears), member: signedIn && answeredAsMember([value]), tokenRefused };
    },

    stillAdding: adding,

    news: async (given, { signIn } = {}) => {
      // A bearer the client would not send is no reader: the call goes as the public's, and is shaped so (S5a-1).
      const reader = sendable(given);
      // D4: and the token goes only with the nwfl enrolee claim; without it the reader is shown the public's view.
      const as = withEnroleeClaim(reader);
      let lists: [ContentItem[], ContentItem[] | undefined];
      let tokenRefused = false;
      try {
        lists = await newsLists(as);
      } catch (error) {
        if (as === undefined || !(error instanceof ApiTokenRefused)) throw error;
        tokenRefused = true;
        lists = await newsLists(undefined);
      }
      const signedIn = as !== undefined && !tokenRefused;
      const [documents, listed] = lists;
      const answer = { reader: reader !== undefined && !tokenRefused, signedIn, member: signedIn && answeredAsMember([documents, listed ?? []]) };
      return {
        issues: issueList(documents, signedIn),
        items: newsItemViews(listed ?? [], answer, signIn, membersTeasers),
        signedIn,
        member: answer.member,
        tokenRefused,
        // With no reader, articles that cannot be read are left out, as before /news showed any (NOTE-1).
        itemsUnavailable: listed === undefined && as !== undefined,
      };
    },

    file: async (id, given, { signedIn = false, onTokenRefused } = {}) => {
      if (!UUID.test(id)) return { kind: 'not_found' };
      const as = withEnroleeClaim(sendable(given));
      if (as === undefined) return signedIn ? reads.readFile(id, undefined, 'signed-in-public') : reads.readFile(id);
      try {
        return await reads.readFile(id, as);
      } catch (error) {
        if (!(error instanceof ApiTokenRefused)) throw error;
        onTokenRefused?.();
        return reads.readFile(id, undefined, 'signed-in-public');
      }
    },

    fileHead: async (id, given, { signedIn = false, onTokenRefused } = {}) => {
      if (!UUID.test(id)) return { kind: 'not_found' };
      const as = withEnroleeClaim(sendable(given));
      if (as === undefined) return signedIn ? reads.fileHead(id, undefined, 'signed-in-public') : reads.fileHead(id);
      try {
        return await reads.fileHead(id, as);
      } catch (error) {
        if (!(error instanceof ApiTokenRefused)) throw error;
        onTokenRefused?.();
        return reads.fileHead(id, undefined, 'signed-in-public');
      }
    },

    // The links in the PDFs file() serves: read the same way, so a member's members copy's links resolve for them.
    // Not found as the reader is asked again as the public, as a refused token is: an officer is served the
    // original (the API's Q8), and a member may hold a public copy (by email, say). The public's answer leaks nothing.
    link: async (id, given, { onTokenRefused } = {}) => {
      if (!LINK_ID.test(id)) return { kind: 'not_found' };
      const as = withEnroleeClaim(sendable(given));
      if (as === undefined) return reads.getLinkTarget(id);
      try {
        const own = await reads.getLinkTarget(id, as);
        return own.kind === 'not_found' ? await reads.getLinkTarget(id) : own;
      } catch (error) {
        if (!(error instanceof ApiTokenRefused)) throw error;
        onTokenRefused?.();
        return reads.getLinkTarget(id);
      }
    },

    // The token goes as it does for file(): only with the nwfl enrolee claim, and a refused one is asked again as the
    // public, and the answer says so, so the page can tell the reader as /news does.
    search: async (query, page, given) => {
      const as = withEnroleeClaim(sendable(given));
      if (as === undefined) return reads.search(query, page);
      try {
        return await reads.search(query, page, as);
      } catch (error) {
        if (!(error instanceof ApiTokenRefused)) throw error;
        return { ...(await reads.search(query, page)), tokenRefused: true };
      }
    },

    picture: (id, size, given, options) => reads.readPicture(id, size, withEnroleeClaim(sendable(given)), options),
    pagePictures: (page, given, seriesId) => placed(page, withEnroleeClaim(sendable(given)), seriesId),
  };
}
