// ARCH-SCALE: the officers' two lists on /officer-area/news: the news, and the newsletter's loaded issues on their own
// (some two hundred older ones, which would bury everything else), each a page at a time. Which list and page an address
// asks for, the address of each, and the lists made here from an API that does not have them yet.
import type { EditorItem } from '../api/editor';
import { EDIT_LINKS, ourNews } from './writer';

/** `news`: everything but the loaded issues, and an issue only while a change to it is being written. `issues`: every loaded issue. */
export type ListName = 'news' | 'issues';

export interface OfficerList {
  items: EditorItem[];
  /** On every page together. */
  total: number;
  pages: number;
  /** Pieces on this page of a kind the site does not know, left out of `items`. */
  leftOut: number;
}

/** What a list says of the pieces it leaves out. */
export const leftOutText = (count: number): string | undefined =>
  count === 0 ? undefined : count === 1 ? '1 piece of a kind this page cannot show yet.' : `${count} pieces of a kind this page cannot show yet.`;

/** Items on one page of either list. */
export const LIST_PAGE = 50;

export const pagesOf = (total: number): number => Math.max(1, Math.ceil(total / LIST_PAGE));

/** The list and page an address asks for; anything it cannot read is the news, or the first page. */
export function askedList(query: URLSearchParams): { list: ListName; page: number } {
  const page = query.get('page') ?? '';
  return { list: query.get('list') === 'issues' ? 'issues' : 'news', page: /^[1-9]\d{0,3}$/.test(page) ? Number(page) : 1 };
}

/** The address of one page of a list. */
export function listHref(list: ListName, page: number): string {
  const query = new URLSearchParams({ ...(list === 'issues' ? { list } : {}), ...(page > 1 ? { page: String(page) } : {}) }).toString();
  return query === '' ? EDIT_LINKS.list : `${EDIT_LINKS.list}?${query}`;
}

/** The issue loader's slug (the API's content/issue-order.ts): pensa-mensa-YYYY-MM, and anything after a further hyphen. */
const ISSUE_SLUG = /^pensa-mensa-[0-9]{4}-(?:0[1-9]|1[0-2])(?:-|$)/;

export const isLoadedIssue = (item: Pick<EditorItem, 'kind' | 'slug'>): boolean => item.kind === 'document' && ISSUE_SLUG.test(item.slug);

/** A list, whole and on one page, from the two reads the page made before the API had lists: the items being written, and the published and taken-down ones. */
export function bothInOne(list: ListName, writing: readonly EditorItem[], published: readonly EditorItem[]): Omit<OfficerList, 'leftOut'> {
  const all = ourNews(writing, published);
  const items =
    list === 'news'
      ? all.filter((item) => !isLoadedIssue(item) || item.working !== undefined)
      : all.filter(isLoadedIssue).sort((a, b) => b.slug.localeCompare(a.slug));
  return { items, total: items.length, pages: 1 };
}
