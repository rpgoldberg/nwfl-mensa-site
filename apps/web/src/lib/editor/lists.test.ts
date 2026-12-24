import { describe, expect, it } from 'vitest';
import type { EditorItem } from '../api/editor';
import { LIST_PAGE, askedList, bothInOne, isLoadedIssue, leftOutText, listHref, pagesOf } from './lists';

const item = (id: string, more: Partial<EditorItem> = {}): EditorItem => ({ id, slug: id, kind: 'announcement', officeId: 'o1', state: 'published', ...more });
const issue = (period: string, more: Partial<EditorItem> = {}) => item(`i-${period}`, { slug: `pensa-mensa-${period}`, kind: 'document', ...more });
const asked = (query: string) => askedList(new URLSearchParams(query));

describe('the list and page an address asks for', () => {
  it('is the news and its first page when nothing, or nothing readable, is asked', () => {
    for (const query of ['', 'page=0', 'page=-1', 'page=1.5', 'page=x', 'page=99999999', 'list=other', 'list=']) expect(asked(query), query).toEqual({ list: 'news', page: 1 });
  });
  it('is the issues, and any page, when asked', () => {
    expect(asked('list=issues')).toEqual({ list: 'issues', page: 1 });
    expect(asked('list=issues&page=4')).toEqual({ list: 'issues', page: 4 });
    expect(asked('page=2&sent=1')).toEqual({ list: 'news', page: 2 });
  });
  it('has one address for each page, the plain one for the first page of the news', () => {
    expect(listHref('news', 1)).toBe('/officer-area/news');
    expect(listHref('news', 3)).toBe('/officer-area/news?page=3');
    expect(listHref('issues', 1)).toBe('/officer-area/news?list=issues');
    expect(listHref('issues', 2)).toBe('/officer-area/news?list=issues&page=2');
  });
});

describe('how many pages a list has', () => {
  it('is at least one', () => {
    expect([0, 1, LIST_PAGE, LIST_PAGE + 1, 201].map(pagesOf)).toEqual([1, 1, 1, 2, Math.ceil(201 / LIST_PAGE)]);
  });
});

describe('a loaded newsletter issue', () => {
  it('is a document with the loader\'s slug, and nothing else is', () => {
    expect(isLoadedIssue(issue('2019-04'))).toBe(true);
    expect(isLoadedIssue(issue('2019-04-special'))).toBe(true);
    for (const other of [item('a'), issue('2019-04', { kind: 'article' }), issue('2019-13'), issue('2019-041'), item('b', { kind: 'document', slug: 'my-pensa-mensa-2019-04' })]) expect(isLoadedIssue(other), other.slug).toBe(false);
  });
});

describe('the lists from an API that has none (its two older reads)', () => {
  const at = (day: number) => new Date(Date.UTC(2026, 10, day));
  const writing = [item('draft', { state: 'draft', lastChangedAt: at(3) }), issue('2020-05', { working: {} as never, lastChangedAt: at(2) })];
  const published = [issue('2020-05', { working: {} as never, lastChangedAt: at(2) }), issue('2018-01', { lastChangedAt: at(9) }), issue('2021-01', { lastChangedAt: at(1) }), item('news', { lastChangedAt: at(4) })];

  it('keeps the issues out of the news, but for one being changed; newest change first', () => {
    expect(bothInOne('news', writing, published)).toEqual({ items: [published[3], writing[0], writing[1]], total: 3, pages: 1 });
  });
  it('gives every issue once, newest issue first', () => {
    const { items, total, pages } = bothInOne('issues', writing, published);
    expect(items.map((i) => i.slug)).toEqual(['pensa-mensa-2021-01', 'pensa-mensa-2020-05', 'pensa-mensa-2018-01']);
    expect([total, pages]).toEqual([3, 1]);
  });
});

describe('the pieces of a kind the page cannot show', () => {
  it('are said in one line, by their number', () => {
    expect([0, 1, 2].map(leftOutText)).toEqual([undefined, '1 piece of a kind this page cannot show yet.', '2 pieces of a kind this page cannot show yet.']);
  });
});
