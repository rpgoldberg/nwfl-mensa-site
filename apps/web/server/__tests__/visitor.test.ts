// Who a request is counted against (visitor.mjs), and each visitor's share. Documentation addresses only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LARGE_BUDGET } from '../connection-limit.mjs';
import { NAMED_SHARE, UNNAMED_SHARE, UNNAMED_VISITOR, addressKey, visitorOf, visitorShares } from '../visitor.mjs';

const TUNNEL = 'cloudflared.nwfl-edge.serviceaccount.identity.linkerd.mesh.example';
const from = (address: string | undefined, id: string | undefined = TUNNEL) => ({ ...(address === undefined ? {} : { 'cf-connecting-ip': address }), ...(id === undefined ? {} : { 'l5d-client-id': id }) });

describe('addressKey', () => {
  it('is an IPv4 address as it is, and an IPv6 address by its /64', () => {
    expect(addressKey('192.0.2.7')).toBe('192.0.2.7');
    expect(addressKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2');
    expect(addressKey('2001:DB8:1:2::9')).toBe('2001:db8:1:2');
    expect(addressKey('2001:db8:1:3::9')).not.toBe(addressKey('2001:db8:1:2::9'));
    expect(addressKey('::ffff:192.0.2.7')).toBe('192.0.2.7');
  });
  it.each([undefined, '', 'example', '192.0.2.7, 192.0.2.8', '192.0.2', '192.0.2.7:80', '[2001:db8::1]', 'fe80::1%eth0', '0x7f.1'])('is the unnamed visitor for %j', (v) => {
    expect(addressKey(v)).toBe(UNNAMED_VISITOR);
  });
});

describe('visitorOf: the address counts only when the mesh says the tunnel sent the request', () => {
  it('takes the address the tunnel passes on, whatever the mesh is called', () => {
    expect(visitorOf(from('192.0.2.7'))).toBe('192.0.2.7');
    expect(visitorOf(from('192.0.2.7', 'cloudflared.nwfl-edge.serviceaccount.identity.linkerd.cluster.local'))).toBe('192.0.2.7');
  });
  it.each([
    ['no identity', undefined],
    ['an empty one', ''],
    ['the web itself', 'nwfl-web.nwfl.serviceaccount.identity.linkerd.mesh.example'],
    ['a cloudflared of another namespace', 'cloudflared.edge.serviceaccount.identity.linkerd.mesh.example'],
    ['a name that only ends or begins like it', `x${TUNNEL}`],
    ['two identities', `${TUNNEL}, ${TUNNEL}`],
    ['the tunnel’s account with nothing after it', 'cloudflared.nwfl-edge.serviceaccount.identity.linkerd.'],
  ])('%s: unnamed, whatever address it gives', (_label, id) => {
    const headers = id === undefined ? { 'cf-connecting-ip': '192.0.2.7' } : from('192.0.2.7', id);
    expect(visitorOf(headers)).toBe(UNNAMED_VISITOR);
  });
  it('the tunnel with no address, or not exactly one: unnamed', () => {
    for (const a of [undefined, '192.0.2.7, 192.0.2.8', 'me']) expect(visitorOf(from(a))).toBe(UNNAMED_VISITOR);
  });
});

describe('visitorShares', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('gives a visitor room for several pages with all their files at once, and the unnamed a small share', () => {
    expect(NAMED_SHARE.active).toBeGreaterThanOrEqual(6 * 16);
    expect(NAMED_SHARE.requests).toBeGreaterThanOrEqual(NAMED_SHARE.active * 2);
    expect(UNNAMED_SHARE.active).toBeLessThan(NAMED_SHARE.active / 4);
    expect(UNNAMED_SHARE.bytes).toBeLessThan(NAMED_SHARE.bytes);
    expect(UNNAMED_SHARE.requests).toBeLessThan(NAMED_SHARE.requests);
  });

  it('counts requests in progress, each visitor alone, and gives a place back once', () => {
    const shares = visitorShares();
    const taken = Array.from({ length: NAMED_SHARE.active }, () => shares.take('192.0.2.1'));
    expect(taken.every((t) => t !== undefined)).toBe(true);
    expect(shares.take('192.0.2.1')).toBeUndefined();
    expect(shares.take('192.0.2.2')).toBeDefined();
    taken[0]!.done();
    taken[0]!.done();
    expect(shares.take('192.0.2.1')).toBeDefined();
    expect(shares.take('192.0.2.1')).toBeUndefined();
  });

  it('counts forms being sent apart, a few for each', () => {
    const shares = visitorShares();
    const forms = Array.from({ length: NAMED_SHARE.forms }, () => shares.take('192.0.2.1', true)!);
    expect(shares.take('192.0.2.1', true)).toBeUndefined();
    expect(shares.take('192.0.2.1')).toBeDefined();
    forms[0]!.done();
    expect(shares.take('192.0.2.1', true)).toBeDefined();
  });

  it('counts new requests for a while, then afresh', () => {
    const shares = visitorShares();
    for (let i = 0; i < NAMED_SHARE.requests; i++) shares.take('192.0.2.1')!.done();
    expect(shares.take('192.0.2.1')).toBeUndefined();
    vi.advanceTimersByTime(10_001);
    expect(shares.take('192.0.2.1')).toBeDefined();
  });

  it('counts new requests afresh for an address that always has one in progress, too', () => {
    const shares = visitorShares();
    expect(shares.take('192.0.2.1')).toBeDefined();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < NAMED_SHARE.requests; i++) shares.take('192.0.2.1')?.done();
      expect(shares.take('192.0.2.1')).toBeUndefined();
      vi.advanceTimersByTime(10_001);
      const next = shares.take('192.0.2.1');
      expect(next).toBeDefined();
      next!.done();
    }
  });

  it('counts the bytes of large answers until each is done', () => {
    const shares = visitorShares();
    const a = shares.take('192.0.2.1')!;
    const b = shares.take('192.0.2.1')!;
    expect(a.bytes(NAMED_SHARE.bytes - 5)).toBe(true);
    expect(b.bytes(6)).toBe(false);
    expect(b.bytes(5)).toBe(true);
    a.done();
    expect(shares.take('192.0.2.1')!.bytes(NAMED_SHARE.bytes - 5)).toBe(true);
  });

  it('holds files that are no PDF to a part of those bytes', () => {
    expect(NAMED_SHARE.files).toBe(LARGE_BUDGET / 2);
    // Six readers opening the viewer at once: its two files, 1.8 MB.
    expect(NAMED_SHARE.files).toBeGreaterThan(6 * 1.85 * 1e6);
    const shares = visitorShares();
    const place = shares.take('192.0.2.1')!;
    expect(place.bytes(NAMED_SHARE.files, 'files')).toBe(true);
    expect(place.bytes(1, 'files')).toBe(false);
    expect(place.bytes(NAMED_SHARE.bytes - NAMED_SHARE.files)).toBe(true);
    expect(place.bytes(1)).toBe(false);
    place.done();
    expect(shares.take('192.0.2.1')!.bytes(NAMED_SHARE.files, 'files')).toBe(true);
  });

  it('gives event pictures a part of their own, which other files leave alone, and it back', () => {
    const shares = visitorShares();
    const place = shares.take('192.0.2.1')!;
    expect(place.bytes(NAMED_SHARE.pictures, 'pictures')).toBe(true);
    expect(shares.take('192.0.2.1')!.bytes(1, 'pictures')).toBe(false);
    expect(place.bytes(NAMED_SHARE.files, 'files')).toBe(true);
    expect(shares.take('192.0.2.2')!.bytes(NAMED_SHARE.pictures, 'pictures')).toBe(true);
    place.done();
    expect(shares.take('192.0.2.1')!.bytes(NAMED_SHARE.pictures, 'pictures')).toBe(true);
    // The largest picture there is goes out to anybody.
    expect(Math.min(NAMED_SHARE.pictures, UNNAMED_SHARE.pictures)).toBe(4 * 1024 * 1024);
  });

  it('forgets an address soon after its last request ends, and holds few', () => {
    const shares = visitorShares({ most: 3 });
    const kept = shares.take('192.0.2.1')!;
    shares.take('192.0.2.2')!.done();
    vi.advanceTimersByTime(10_001);
    expect(shares.size()).toBe(1);
    kept.done();
    vi.advanceTimersByTime(10_001);
    expect(shares.size()).toBe(0);
    for (let i = 0; i < 50; i++) shares.take(`198.51.100.${i}`)!.done();
    expect(shares.size()).toBeLessThanOrEqual(3);
  });
});
