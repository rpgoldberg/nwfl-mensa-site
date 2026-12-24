// One source of truth for the API contract: the protos in apps/api/proto.
// The site's client code (src/gen) is generated from them by buf.gen.yaml and
// committed; this regenerates it and fails on any difference, so a changed
// proto cannot leave the site reading an old shape. web.yml runs on a proto
// change for the same reason.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const out = mkdtempSync(path.join(os.tmpdir(), 'nwfl-proto-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

const files = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.(js|d\.ts)$/.test(f)).sort();

describe('src/gen', () => {
  it('is exactly what buf generates from the API protos', () => {
    const bin = path.resolve('node_modules/.bin');
    execFileSync(path.join(bin, 'buf'), ['generate', '-o', out], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env['PATH']}` }, stdio: 'pipe' });
    const fresh = path.join(out, 'src/gen');
    expect(files('src/gen')).toEqual(files(fresh));
    for (const file of files(fresh)) expect(readFileSync(path.join('src/gen', file), 'utf8'), file).toBe(readFileSync(path.join(fresh, file), 'utf8'));
  }, 60_000);

  it('holds the read side the site uses, and nothing it should not call', () => {
    // approval_pb.js: the officer area's approval rule (SOLO-APPROVE), read by officers and set by the Admin.
    // membership_pb.js: W-SIGNUP's first-sign-in page and the approvers' queue (MembershipService).
    // link_check_pb.js and newsletter_pb.js: MACHINE-ROUTE, the two services the site forwards for the
    // machine clients (server/machine-route.mjs); the site itself calls neither.
    expect(files('src/gen').filter((f) => f.endsWith('.js'))).toEqual([
      'nwfl/mensa/v1/approval_pb.js',
      'nwfl/mensa/v1/common_pb.js',
      'nwfl/mensa/v1/content_pb.js',
      'nwfl/mensa/v1/edition_pb.js',
      'nwfl/mensa/v1/event_pb.js',
      'nwfl/mensa/v1/link_check_pb.js',
      'nwfl/mensa/v1/membership_pb.js',
      'nwfl/mensa/v1/newsletter_pb.js',
      // PictureService: the site reads the picture at a place, and its bytes.
      'nwfl/mensa/v1/pictures_pb.js',
      'nwfl/mensa/v1/roster_pb.js',
      // ARCHIVE-SEARCH S3: SearchService, for the search page (S4).
      'nwfl/mensa/v1/search_pb.js',
    ]);
  });
});
