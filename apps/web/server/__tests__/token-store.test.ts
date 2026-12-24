import { describe, expect, it, vi } from 'vitest';
import { TokenStore, sharedTokenStore } from '../token-store.mjs';

const NOW = 1_800_000_000;

describe('TokenStore (server-side, bounded)', () => {
  it('forgets tokens when their session ends, and gives them up once', () => {
    const store = new TokenStore();
    store.put('a', { access_token: '1' }, NOW + 10);
    expect(store.get('a', NOW + 9)).toEqual({ access_token: '1' });
    expect(store.has('a', NOW + 9)).toBe(true);
    expect(store.get('a', NOW + 10)).toBeUndefined();
    expect(store.has('a', NOW + 10)).toBe(false);
    store.put('c', { access_token: '3' }, NOW + 10);
    expect(store.take('c', NOW)).toEqual({ access_token: '3' });
    expect(store.has('c', NOW)).toBe(false);
  });
  const live = (store: TokenStore<object>, sids: string[], at = NOW) => sids.filter((sid) => store.has(sid, at));
  const many = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

  it('keeps ten sign-ins for one person: an eleventh ends the oldest of their own, and no one else\'s', () => {
    const store = new TokenStore<object>();
    expect(store.put('other', {}, NOW + 10, { person: 'b', now: NOW })).toBe(true);
    const mine = many('a', 25);
    for (const sid of mine) expect(store.put(sid, {}, NOW + 10, { person: 'a', now: NOW })).toBe(true);
    expect(live(store, mine)).toEqual(mine.slice(-10));
    expect(live(store, ['other'])).toEqual(['other']);
  });

  it('counts only sign-ins that still run', () => {
    const store = new TokenStore<object>();
    const over = many('over', 10);
    for (const sid of over) store.put(sid, {}, NOW + 5, { person: 'a', now: NOW });
    store.put('first', {}, NOW + 100, { person: 'a', now: NOW + 6 });
    for (const sid of many('later', 9)) store.put(sid, {}, NOW + 100, { person: 'a', now: NOW + 7 });
    expect(live(store, ['first'], NOW + 8)).toEqual(['first']);
  });

  it('when full, refuses a new sign-in and ends no one\'s; one that has run out makes room', () => {
    const store = new TokenStore<object>(3);
    store.put('a', {}, NOW + 10, { person: 'a', now: NOW });
    store.put('b', {}, NOW + 50, { person: 'b', now: NOW });
    store.put('c', {}, NOW + 50, { person: 'c', now: NOW });
    expect(store.put('d', {}, NOW + 50, { person: 'd', now: NOW })).toBe(false);
    expect(live(store, ['a', 'b', 'c', 'd'])).toEqual(['a', 'b', 'c']);
    expect(store.put('d', {}, NOW + 50, { person: 'd', now: NOW + 11 })).toBe(true);
    expect(live(store, ['a', 'b', 'c', 'd'], NOW + 11)).toEqual(['b', 'c', 'd']);
  });

  it('keeps a record as long as its renewed session', () => {
    const store = new TokenStore();
    store.put('a', { access_token: '1' }, NOW + 10);
    store.extend('a', NOW + 100);
    expect(store.has('a', NOW + 50)).toBe(true);
    store.extend('gone', NOW + 100);
    expect(store.has('gone', NOW)).toBe(false);
  });

  it('is one store for the whole process: the site and the server wrapper see the same records', async () => {
    vi.resetModules();
    const again = await import('../token-store.mjs');
    expect(again.TokenStore).not.toBe(TokenStore); // a second copy of the file, as the bundle has
    expect(again.sharedTokenStore()).toBe(sharedTokenStore());
  });
});
