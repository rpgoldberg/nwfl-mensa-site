// A picture's way over PictureService, with the fake store behind it (helpers/picture-store.ts):
//   ADD      who may; the head refused before a chunk is asked for; the store's refusals in words; nothing twice.
//   SET      read and saved by officers: order, answers, places, a stale form, a picture taken down.
//   READ     for each reader, at every read; not theirs is not told apart from not there.
//   PLACE    the picture a page shows, newest set first.
//   PREVIEW  officers only, before anything is published.
// Every person and text is made up.
import { type Client, Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import { createHash, randomUUID } from 'node:crypto';
import http2 from 'node:http2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContentKind, ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import {
  PictureAnswer,
  PictureConsentHow,
  PictureCrop,
  PictureNames,
  PictureNamesRule,
  PicturePeople,
  PicturePeopleRule,
  PicturePlace,
  PictureRemovalReason,
  PictureRights,
  PictureService,
  type PictureSetVersion,
  PictureShownTo,
  PictureSize,
} from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { HEAD_MS, MAX_UPLOAD_BYTES, incoming } from '../../src/pictures/upload.js';
import { NO_STORE, type PictureStore, StoreError, pictureStore } from '../../src/pictures/store.js';
import { type Api, MEMBER, OFFICER, as, dump, insertId, startApi } from '../helpers/api.js';
import { animatedPng, heic, jpeg, png } from '../helpers/made-up-pictures.js';
import { openSets } from '../helpers/picture-sets.js';
import { FakePictureStore } from '../helpers/picture-store.js';
import { type Forwarder, COMMIT, forwarder } from '../helpers/forwarder.js';
import { live, url, withClient } from '../helpers/pg.js';

const PUB = as('pub-token');
const TREASURER = as('treasurer-token');
const WEBMASTER = as('webmaster-token');
const ADMIN = as('admin-token');
const WEBSITE = { website: true, newsletter: false, email: false };
const NOBODY: { headers?: Record<string, string> } = {};

const FACTS = {
  caption: 'Lunch in Pensacola',
  altText: 'Six people around a long table',
  takenMonth: { year: 2026, month: 10, day: 0 },
  people: PicturePeople.NOBODY,
  names: PictureNames.NONE,
  child: PictureAnswer.NO,
  takenAtHome: PictureAnswer.NO,
  privateDetails: PictureAnswer.NO,
  rights: PictureRights.OWN,
  shownTo: PictureShownTo.EVERYONE,
};
type Facts = Partial<typeof FACTS> & Record<string, unknown>;

let shade = 0;
/** A picture no other test has. */
const fresh = (): Buffer => jpeg(1600, 1200, `made up ${(shade += 1)}`);

async function* parts(itemId: string, bytes: Uint8Array, head: Record<string, unknown> = {}, sent: { chunks: number } = { chunks: 0 }) {
  yield { part: { case: 'head' as const, value: { itemId, sizeBytes: BigInt(bytes.length), sha256: createHash('sha256').update(bytes).digest(), ...head } } };
  for (let at = 0; at < bytes.length; at += 64 * 1024) {
    await Promise.resolve();
    sent.chunks += 1;
    yield { part: { case: 'chunk' as const, value: bytes.subarray(at, at + 64 * 1024) } };
  }
}

describe('a picture on its way in (upload.ts)', () => {
  const head = (over: Record<string, unknown> = {}) => ({ part: { case: 'head' as const, value: { itemId: 'x', sizeBytes: 4n, sha256: new Uint8Array(32), ...over } } });
  const chunk = (length: number) => ({ part: { case: 'chunk' as const, value: new Uint8Array(length) } });
  const from = (...messages: unknown[]) => {
    const state = { asked: 0 };
    async function* source() {
      for (const message of messages) {
        state.asked += 1;
        await Promise.resolve();
        yield message;
      }
    }
    return { state, requests: source() as unknown as Parameters<typeof incoming>[0] };
  };
  it('waits a short time for the head, and says so', async () => {
    const never = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) } as unknown as Parameters<typeof incoming>[0];
    const at = performance.now();
    await expect(incoming(never, 50)).rejects.toMatchObject({ code: Code.DeadlineExceeded, rawMessage: 'Nothing arrived. Send the picture again.' });
    expect(performance.now() - at).toBeLessThan(2_000);
  });

  const drain = async (chunks: AsyncIterable<Uint8Array>): Promise<number> => {
    let n = 0;
    for await (const one of chunks) n += one.length;
    return n;
  };

  it('refuses on the head alone, without asking for a byte', async () => {
    for (const over of [{ sizeBytes: BigInt(MAX_UPLOAD_BYTES) + 1n }, { sizeBytes: 0n }, { sizeBytes: -1n }, { sha256: new Uint8Array(31) }]) {
      const { state, requests } = from(head(over), chunk(4));
      await expect(incoming(requests)).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect(state.asked).toBe(1);
    }
    await expect(incoming(from(chunk(4)).requests)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(incoming(from().requests)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(incoming(from(head({ sizeBytes: BigInt(MAX_UPLOAD_BYTES) })).requests)).resolves.toBeDefined();
  });

  it('gathers nothing: a chunk is asked for only when the one before was taken', async () => {
    const { state, requests } = from(head(), chunk(1), chunk(1), chunk(2));
    const { chunks } = await incoming(requests);
    expect(state.asked).toBe(1);
    const taking = chunks[Symbol.asyncIterator]();
    await taking.next();
    expect(state.asked).toBe(2);
    await taking.next();
    expect(state.asked).toBe(3);
  });

  it('takes exactly what the head states', async () => {
    expect(await drain((await incoming(from(head(), chunk(2), chunk(2)).requests)).chunks)).toBe(4);
    for (const messages of [[chunk(3)], [chunk(4), chunk(1)], [head()], [chunk(64 * 1024 + 1)]]) {
      const taken = await incoming(from(head({ sizeBytes: messages[0] !== undefined && (messages[0] as ReturnType<typeof chunk>).part.value.length > 60_000 ? 100_000n : 4n }), ...messages).requests);
      expect(taken.problem()).toBeUndefined();
      await expect(drain(taken.chunks)).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect(taken.problem()).toMatchObject({ code: Code.InvalidArgument });
    }
  });
});

describe.skipIf(!live)('PictureService: pictures', () => {
  const fake = new FakePictureStore();
  const real = pictureStore(createRouterTransport(fake.routes('nwfl')), { pauseMs: 1 });
  /** What the store is asked, and a stand-in for it. */
  const asked = { reads: 0, puts: 0, deletes: 0 };
  let instead: Partial<PictureStore> = {};
  const store: PictureStore = {
    put: (...args) => ((asked.puts += 1), (instead.put ?? real.put)(...args)),
    read: (...args) => ((asked.reads += 1), (instead.read ?? real.read)(...args)),
    delete: (...args) => ((asked.deletes += 1), (instead.delete ?? real.delete)(...args)),
    list: (...args) => real.list(...args),
  };
  let api: Api;
  let through: Forwarder;
  let content: Client<typeof ContentService>;
  let pictures: Client<typeof PictureService>;
  let office: string;
  let series: string;
  let n = 0;

  const newSet = async (): Promise<string> => {
    n += 1;
    return (await content.createItem({ kind: ContentKind.PICTURE_SET, officeId: office, slug: `pictures-${n}`, title: `Made-up set ${n}` }, PUB)).item!.id;
  };
  const add = (item: string, bytes: Buffer = fresh(), who: { headers?: Record<string, string> } = PUB, head: Record<string, unknown> = {}) => pictures.addPicture(parts(item, bytes, head), who);
  const entry = (pictureId: string, facts: Facts = {}, places: { place: PicturePlace; seriesId?: string }[] = []) => ({ pictureId, facts: { ...FACTS, ...facts }, places });
  const working = async (item: string, who: { headers?: Record<string, string> } = OFFICER): Promise<PictureSetVersion> => (await pictures.getPictureSet({ itemId: item }, who)).working!;
  const save = async (item: string, entries: ReturnType<typeof entry>[], who: { headers?: Record<string, string> } = PUB) => {
    const now = await pictures.getPictureSet({ itemId: item }, who);
    return pictures.savePictureSet({ itemId: item, base: (now.working ?? now.live)!.stamp, pictures: entries }, who);
  };
  const publish = async (item: string): Promise<void> => {
    const { contentHash } = (await content.markReady({ itemId: item, targets: WEBSITE }, PUB)).item!.working!;
    await content.approve({ itemId: item, contentHash }, TREASURER);
    await content.publish({ itemId: item, contentHash, republishWithdrawn: true }, WEBMASTER);
  };
  /** A published set of one picture. */
  const shown = async (facts: Facts = {}, places: { place: PicturePlace; seriesId?: string }[] = []): Promise<{ item: string; id: string }> => {
    const item = await newSet();
    const { pictureId: id } = await add(item);
    await save(item, [entry(id, facts, places)]);
    await publish(item);
    return { item, id };
  };
  const collect = async (messages: AsyncIterable<{ part: { case?: string | undefined; value?: unknown } }>) => {
    let info: { sha256: Uint8Array; membersOnly: boolean; unchanged: boolean; sizeBytes: bigint; mimeType: string } | undefined;
    const chunks: Uint8Array[] = [];
    for await (const { part } of messages) {
      if (part.case === 'info') info = part.value as typeof info;
      else chunks.push(part.value as Uint8Array);
    }
    return { info: info!, chunks, bytes: Buffer.concat(chunks) };
  };
  const read = (pictureId: string, who = NOBODY, more: { size?: PictureSize; knownSha256?: Uint8Array } = {}) => collect(pictures.readPicture({ pictureId, size: PictureSize.WEBP_1024, ...more }, who));
  const preview = (pictureId: string, who: { headers?: Record<string, string> } = OFFICER) => collect(pictures.previewPicture({ pictureId, size: PictureSize.WEBP_512 }, who));
  const refusal = async (call: Promise<unknown>): Promise<ConnectError> => {
    try {
      await call;
    } catch (error) {
      return ConnectError.from(error);
    }
    throw new Error('the call was answered');
  };
  const count = async (sql: string, ...values: unknown[]): Promise<number> => (await api.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, values)).rows[0]!.n;
  const placed = async (place: PicturePlace, who = NOBODY, seriesId = '') => (await pictures.getPlacedPicture({ place, seriesId }, who)).picture;
  const takeDown = (id: string) => api.pool.query(`SELECT picture_take_down($1, 'other', 'sub-pub', $2, NULL)`, [id, ['nwfl-officers', 'nwfl-office-publications']]);
  const asRoot = async (sql: string, values: unknown[] = []): Promise<void> => {
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    await withClient(target.toString(), async (root) => {
      await root.query(sql, values);
    });
  };

  beforeAll(async () => {
    api = await startApi('nwfl_pictures', { pictures: store, through: (through = await forwarder()) });
    content = api.client(ContentService);
    pictures = api.client(PictureService);
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('treasurer', 'Treasurer', 'elected') RETURNING id`);
    series = await insertId(
      api.pool,
      `INSERT INTO event_series (slug, title, category, recurrence, starts_on, default_start, area, visibility) VALUES ('made-up-lunch', 'Lunch', 'lunch', 'FREQ=MONTHLY;BYDAY=3SA', '2026-01-01', '12:00', 'bay', 'public') RETURNING id`,
    );
  });
  beforeEach(async () => {
    Object.assign(fake, { unavailable: false, wrongSizes: false, timesOut: false, heic: true, slowMs: 0, loseNextAnswer: undefined });
    instead = {};
    through.loseAnswerTo = undefined;
    Object.assign(asked, { reads: 0, puts: 0, deletes: 0 });
    await openSets(api.db);
  });
  afterAll(async () => {
    await api?.close();
    await through?.close();
  });

  describe('ADD', () => {
    it("puts the picture at the end of the draft, for members, with every question open, and records who sent it", async () => {
      const item = await newSet();
      const first = await add(item);
      const second = await add(item, png(3000, 2000));
      expect(second.working!.pictures.map((one) => one.pictureId)).toEqual([first.pictureId, second.pictureId]);
      const [, last] = second.working!.pictures;
      expect(last).toMatchObject({ width: 2048, height: 1365, removed: false, places: [] });
      expect(last!.facts).toMatchObject({ caption: '', altText: '', people: PicturePeople.UNSPECIFIED, child: PictureAnswer.UNSPECIFIED, crop: PictureCrop.CENTER, shownTo: PictureShownTo.MEMBERS });
      expect(last!.problems.length).toBeGreaterThan(3);
      expect(await count(`picture_rendition WHERE picture_id = $1`, second.pictureId)).toBe(5);
      expect((await api.pool.query(`SELECT created_by_sub, stored_at IS NOT NULL AS stored, pipeline_version FROM picture WHERE id = $1`, [second.pictureId])).rows).toEqual([{ created_by_sub: 'sub-pub', stored: true, pipeline_version: 'fake-1' }]);
      expect((await api.pool.query(`SELECT actor_sub, item_id FROM audit_event WHERE action = 'picture_added' AND subject_id = $1`, [second.pictureId])).rows).toEqual([{ actor_sub: 'sub-pub', item_id: item }]);
    });

    it('is for the set\'s office and the Admin; for others nothing is recorded and the store is not asked', async () => {
      const item = await newSet();
      const before = await count('picture');
      for (const [who, code] of [[TREASURER, Code.PermissionDenied], [OFFICER, Code.PermissionDenied], [MEMBER, Code.NotFound], [as('agent-token'), Code.PermissionDenied], [NOBODY, Code.Unauthenticated]] as const) {
        expect((await refusal(add(item, fresh(), who))).code, JSON.stringify(who)).toBe(code);
      }
      expect(await count('picture')).toBe(before);
      expect(asked.puts).toBe(0);
      await expect(add(item, fresh(), ADMIN)).resolves.toBeDefined();
    });

    it('takes nothing into a piece that is no picture set, or that does not exist', async () => {
      const article = (await content.createItem({ kind: ContentKind.ARTICLE, officeId: office, slug: 'not-a-set', title: 'Article' }, PUB)).item!.id;
      for (const id of [article, randomUUID()]) expect((await refusal(add(id))).code).toBe(Code.NotFound);
      expect((await refusal(add('no id'))).code).toBe(Code.InvalidArgument);
      expect(asked.puts).toBe(0);
    });

    it("says the store's refusals in words, and leaves the draft as it was", async () => {
      const item = await newSet();
      const says = async (bytes: Buffer, head = {}): Promise<string> => (await refusal(add(item, bytes, PUB, head))).rawMessage;
      expect(await says(Buffer.from('no picture at all'))).toMatch(/^This kind of file cannot be used/);
      expect(await says(png(10_000, 6_000))).toMatch(/^This picture is too large/);
      expect(await says(animatedPng(10, 10))).toMatch(/^Moving pictures/);
      expect(await says(png(10, 10).subarray(0, 12))).toMatch(/^This file could not be read/);
      expect(await says(fresh(), { sha256: new Uint8Array(32) })).toMatch(/^The file did not arrive whole/);
      expect(await says(fresh(), { sizeBytes: 1_000_000n })).toMatch(/^The file did not arrive whole/);
      expect(await says(fresh(), { sizeBytes: 10n })).toMatch(/more than the head states/);
      expect(await says(fresh(), { sizeBytes: BigInt(MAX_UPLOAD_BYTES) + 1n })).toMatch(/larger than 20 MB/);
      fake.heic = false;
      expect(await says(heic(10, 10))).toMatch(/^This kind of file/);
      fake.unavailable = true;
      const down = await refusal(add(item));
      expect([down.code, down.rawMessage]).toEqual([Code.Unavailable, 'The picture could not be stored just now. Try again in a minute.']);
      expect((await working(item)).pictures).toEqual([]);
    });

    it('looks at the caller before it waits for a byte, so nobody without the right keeps an officer out', async () => {
      const item = await newSet();
      const held = [];
      for (const [token, status] of [['member-token', '5'], ['member-token', '5'], ['lone-webmaster-token', '7'], ['officer-token', '7'], ['agent-token', '7']] as const) {
        const session = http2.connect(api.baseUrl);
        session.on('error', () => {});
        const stream = session.request({ ':method': 'POST', ':path': '/nwfl.mensa.v1.PictureService/AddPicture', 'content-type': 'application/grpc', te: 'trailers', authorization: `Bearer ${token}` });
        stream.on('error', () => {});
        const from = performance.now();
        const said = await new Promise<string | undefined>((resolve) => {
          let code: string | undefined;
          for (const event of ['response', 'trailers'] as const) stream.on(event, (headers: http2.IncomingHttpHeaders) => (code ??= headers['grpc-status'] as string | undefined));
          stream.on('close', () => resolve(code));
          stream.resume();
        });
        expect([token, said]).toEqual([token, status]);
        expect(performance.now() - from).toBeLessThan(3_000);
        held.push(session);
      }
      await expect(add(item)).resolves.toBeDefined();
      for (const session of held) session.destroy();
    });

    it('holds one place for an officer who sends nothing yet, not two, and not for long', async () => {
      const item = await newSet();
      const session = http2.connect(api.baseUrl);
      session.on('error', () => {});
      const stream = session.request({ ':method': 'POST', ':path': '/nwfl.mensa.v1.PictureService/AddPicture', 'content-type': 'application/grpc', te: 'trailers', ...PUB.headers });
      stream.on('error', () => {});
      stream.resume();
      const over = new Promise<number>((resolve) => stream.once('close', () => resolve(performance.now())));
      const from = performance.now();
      // First in: a second call of theirs would otherwise be the one that has the place.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect((await refusal(add(item))).rawMessage).toBe('You are sending a picture already. Wait until it is done.');
      await expect(add(item, fresh(), ADMIN)).resolves.toBeDefined();
      expect((await over) - from).toBeLessThan(HEAD_MS + 5_000);
      await expect(add(item)).resolves.toBeDefined();
      session.destroy();
    }, 30_000);

    it('says in the log that the sender broke off, and does not blame the store', async () => {
      const item = await newSet();
      const bytes = Buffer.concat([fresh(), Buffer.alloc(200_000)]);
      const from = api.logs.length;
      const away = new AbortController();
      async function* breaks() {
        for await (const part of parts(item, bytes)) {
          yield part;
          if (part.part.case === 'chunk') break;
        }
        setTimeout(() => away.abort(), 50);
        await new Promise(() => {});
      }
      expect((await refusal(pictures.addPicture(breaks(), { ...PUB, signal: away.signal }))).code).toBe(Code.Canceled);
      await vi.waitFor(() => expect(api.logs.slice(from).find((line) => line['msg'] === 'a picture was not stored')?.['reason']).toBe('SENDER_LEFT'));
      expect(api.logs.slice(from).filter((line) => line['code'] === 'internal')).toEqual([]);
    });

    it('is refused when the store made a copy too large to be read, says what to do, and leaves nothing of it in the store', async () => {
      const item = await newSet();
      const before = fake.objects.size;
      instead = { put: async (...args) => real.put(...args).then(() => Promise.reject(new StoreError('COPY_TOO_LARGE', true))) };
      const error = await refusal(add(item));
      expect([error.code, error.rawMessage]).toEqual([Code.InvalidArgument, 'This picture is too large after preparing. Please send a smaller one.']);
      expect((await working(item)).pictures).toEqual([]);
      expect(fake.objects.size).toBe(before);
      // The answer is the same when the store cannot take it away just now; the log says that it is still there.
      const from = api.logs.length;
      instead = { ...instead, delete: () => Promise.reject(new StoreError('UNAVAILABLE', false)) };
      expect((await refusal(add(item))).rawMessage).toBe('This picture is too large after preparing. Please send a smaller one.');
      expect(api.logs.slice(from).some((line) => line['msg'] === 'a refused picture may still be in the store' && line['reason'] === 'UNAVAILABLE')).toBe(true);
    });

    it.each(['WRONG_ANSWER', 'TIMED_OUT', 'LEFT', 'UNAVAILABLE'] as const)('leaves nothing in the store when the put ends as %s though the store took it', async (reason) => {
      const item = await newSet();
      const before = fake.objects.size;
      instead = { put: async (...args) => real.put(...args).then(() => Promise.reject(new StoreError(reason, false))) };
      await refusal(add(item));
      expect([asked.deletes, fake.objects.size]).toEqual([1, before]);
    });

    it('leaves nothing in the store when the sender leaves just after the store took the picture', async () => {
      const item = await newSet();
      const before = fake.objects.size;
      const away = new AbortController();
      let took = 0;
      instead = {
        put: async (upload, pieces, signal) => {
          await real.put(upload, pieces);
          took = fake.objects.size;
          away.abort();
          await vi.waitFor(() => expect(signal!.aborted).toBe(true));
          throw new ConnectError('the call was canceled', Code.Canceled);
        },
      };
      expect((await refusal(pictures.addPicture(parts(item, fresh()), { ...PUB, signal: away.signal }))).code).toBe(Code.Canceled);
      await vi.waitFor(() => expect(fake.objects.size).toBe(before));
      expect(took).toBe(before + 6);
      expect((await working(item)).pictures).toEqual([]);
    });

    it("tells the officer of the database's own refusal in the site's words, and leaves nothing in the store", async () => {
      const item = await newSet();
      const before = fake.objects.size;
      // Removed while the store works: the database then takes no copies of it.
      instead = { put: async (...args) => { const stored = await real.put(...args); await takeDown(args[0].id); return stored; } };
      const error = await refusal(add(item));
      expect([error.code, error.rawMessage]).toEqual([Code.FailedPrecondition, 'not allowed in this state']);
      expect(fake.objects.size).toBe(before);
      expect((await working(item)).pictures).toEqual([]);
    });

    it.each(['UNDECODABLE', 'STOPPED_BY_DELETE', 'ALREADY_EXISTS'] as const)('asks for nothing to be deleted when the store itself refused it: %s', async (reason) => {
      instead = { put: () => Promise.reject(new StoreError(reason, true)) };
      await refusal(add(await newSet()));
      expect(asked.deletes).toBe(0);
    });

    it('leaves nothing in the store when the picture could not be put into the draft', async () => {
      const item = await newSet();
      const before = fake.objects.size;
      instead = { put: async (...args) => { const stored = await real.put(...args); through.loseAnswerTo = 'INSERT INTO picture_rendition'; return stored; } };
      expect((await refusal(add(item))).code).toBe(Code.Unavailable);
      through.loseAnswerTo = undefined;
      expect([asked.deletes, fake.objects.size]).toEqual([1, before]);
      expect((await working(item)).pictures).toEqual([]);
    });

    it('deletes nothing when the database did not say whether the picture was saved, and logs its id', async () => {
      const item = await newSet();
      const from = api.logs.length;
      instead = { put: async (...args) => { const stored = await real.put(...args); through.loseAnswerTo = COMMIT; return stored; } };
      expect((await refusal(add(item))).code).toBe(Code.Unknown);
      through.loseAnswerTo = undefined;
      expect(asked.deletes).toBe(0);
      const { pictures: [kept] } = await working(item);
      expect(api.logs.slice(from).filter((line) => line['msg'] === 'a picture may be in the store without being in its set').map((line) => line['picture_id'])).toEqual([kept!.pictureId]);
      expect((await preview(kept!.pictureId)).bytes.length).toBeGreaterThan(0);
    });

    it('is not asked of the store twice when it fails', async () => {
      const item = await newSet();
      fake.timesOut = true;
      await refusal(add(item));
      expect(asked.puts).toBe(1);
    });

    it('keeps a picture whose answer from the store was lost', async () => {
      const item = await newSet();
      fake.loseNextAnswer = 'put';
      expect((await add(item)).working!.pictures).toHaveLength(1);
    });

    it('refuses the same file twice in a draft before the store is asked, and lets it back once it is out', async () => {
      const item = await newSet();
      const bytes = fresh();
      const { pictureId } = await add(item, bytes);
      asked.puts = 0;
      expect((await refusal(add(item, bytes))).code).toBe(Code.AlreadyExists);
      expect(asked.puts).toBe(0);
      await save(item, []);
      expect((await add(item, bytes)).pictureId).not.toBe(pictureId);
    });

    it('takes one of two equal files sent at once', async () => {
      const item = await newSet();
      const bytes = fresh();
      const before = fake.objects.size;
      // Neither reaches the store before both have been let through.
      let through = 0;
      instead = { put: async (...args) => ((through += 1), await vi.waitFor(() => expect(through).toBe(2)), real.put(...args)) };
      const both = await Promise.allSettled([add(item, bytes), add(item, bytes, ADMIN)]);
      expect(both.map((one) => one.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect((await working(item)).pictures).toHaveLength(1);
      // The other's copies are gone from the store: five and a manifest are left.
      expect([asked.deletes, fake.objects.size]).toEqual([1, before + 6]);
    });

    it("records whoever sends a picture or saves the set as an editor of the version", async () => {
      const item = await newSet();
      const { working: added } = await add(item, fresh(), ADMIN);
      const editors = async (versionId: string) => (await api.pool.query<{ subject: string }>(`SELECT subject FROM content_version_editor WHERE version_id = $1 ORDER BY subject`, [versionId])).rows.map((row) => row.subject);
      expect(await editors(added!.versionId)).toContain('sub-admin');
      const other = await newSet();
      await save(other, [], ADMIN);
      expect(await editors((await working(other)).versionId)).toContain('sub-admin');
    });

    it('holds 20 and no more, and closes the gaps of pictures taken out', async () => {
      const item = await newSet();
      const ids: string[] = [];
      for (let at = 0; at < 20; at += 1) ids.push((await add(item)).pictureId);
      const full = await refusal(add(item));
      expect([full.code, full.rawMessage]).toEqual([Code.FailedPrecondition, 'A set holds at most 20 pictures. Start another set for more.']);
      await asRoot(`DELETE FROM picture_entry WHERE picture_id = $1`, [ids[4]]);
      const again = await add(item);
      expect(again.working!.pictures.map((one) => one.pictureId)).toEqual([...ids.filter((id) => id !== ids[4]), again.pictureId]);
    }, 30_000);

    it('goes on past a picture that was taken down in the same draft', async () => {
      const item = await newSet();
      const gone = (await add(item)).pictureId;
      const kept = (await add(item)).pictureId;
      await takeDown(gone);
      await asRoot(`UPDATE picture_entry SET position = 7 WHERE picture_id = $1`, [kept]);
      const { pictureId, working: now } = await add(item);
      expect(now!.pictures.map((one) => [one.pictureId, one.removed])).toEqual([[gone, true], [kept, false], [pictureId, false]]);
    });

    it('sends a set that waits for approval back to draft, and a published one into a new version', async () => {
      const item = await newSet();
      const { pictureId } = await add(item);
      await save(item, [entry(pictureId)]);
      await content.markReady({ itemId: item, targets: WEBSITE }, PUB);
      await add(item);
      expect((await api.pool.query(`SELECT v.status FROM content_item i JOIN content_version v ON v.id = i.working_version_id WHERE i.id = $1`, [item])).rows).toEqual([{ status: 'draft' }]);

      const live = await shown();
      const added = await add(live.item);
      expect(added.working!.pictures.map((one) => one.pictureId)).toEqual([live.id, added.pictureId]);
      expect((await pictures.getPictureSet({ itemId: live.item }, OFFICER)).live!.pictures.map((one) => one.pictureId)).toEqual([live.id]);
      expect((await read(added.pictureId).catch((error: unknown) => ConnectError.from(error).code)) as unknown).toBe(Code.NotFound);
    });
  });

  describe('SET', () => {
    it('gives back every answer as it was saved, trimmed to one line, in the saved order', async () => {
      const item = await newSet();
      const [a, b, c] = [(await add(item)).pictureId, (await add(item)).pictureId, (await add(item)).pictureId];
      const facts = {
        ...FACTS,
        caption: '  Two\r\nlines ',
        seriesId: series,
        people: PicturePeople.ALL_AGREED,
        consentHow: PictureConsentHow.BY_EMAIL,
        consentOn: { year: 2026, month: 10, day: 7 },
        consentOfficeId: office,
        rights: PictureRights.AGREED,
        credit: 'Robin Example',
        crop: PictureCrop.TOP_LEFT,
        shownTo: PictureShownTo.MEMBERS,
      };
      const saved = (await save(item, [entry(c), entry(a, facts, [{ place: PicturePlace.EVENT, seriesId: series }, { place: PicturePlace.HOME }])])).working!;
      expect(saved.pictures.map((one) => one.pictureId)).toEqual([c, a]);
      expect(saved.pictures[1]!.facts).toMatchObject({ ...facts, caption: 'Two lines', takenMonth: { year: 2026, month: 10, day: 1 } });
      expect(saved.pictures[1]!.places.map(({ place, seriesId }) => [place, seriesId])).toEqual([[PicturePlace.EVENT, series], [PicturePlace.HOME, '']]);
      expect(saved.pictures.flatMap((one) => one.problems)).toEqual([]);
      expect(await working(item)).toEqual(saved);
      expect(saved.pictures.map((one) => one.pictureId)).not.toContain(b);
      // Turned round, places and all.
      expect((await save(item, [entry(a), entry(c, {}, [{ place: PicturePlace.HOME }])])).working!.pictures.map((one) => one.pictureId)).toEqual([a, c]);
      expect((await api.pool.query(`SELECT DISTINCT actor_sub FROM audit_event WHERE action = 'save' AND item_id = $1`, [item])).rows).toEqual([{ actor_sub: 'sub-pub' }]);
    });

    it('is read by officers, the Admin and the Webmaster, and by nobody else', async () => {
      const item = await newSet();
      for (const who of [OFFICER, as('lone-admin-token'), as('lone-webmaster-token')]) await expect(pictures.getPictureSet({ itemId: item }, who)).resolves.toBeDefined();
      for (const who of [MEMBER, as('agent-token')]) expect((await refusal(pictures.getPictureSet({ itemId: item }, who))).code).toBe(Code.PermissionDenied);
      expect((await refusal(pictures.getPictureSet({ itemId: item }))).code).toBe(Code.Unauthenticated);
      expect((await refusal(pictures.getPictureSet({ itemId: randomUUID() }, OFFICER))).code).toBe(Code.NotFound);
    });

    it('is saved by its office and the Admin alone', async () => {
      const item = await newSet();
      const { stamp } = await working(item);
      for (const who of [TREASURER, OFFICER, WEBMASTER]) expect((await refusal(pictures.savePictureSet({ itemId: item, base: stamp, pictures: [] }, who))).code).toBe(Code.PermissionDenied);
      expect((await refusal(pictures.savePictureSet({ itemId: item, base: stamp, pictures: [] }, MEMBER))).code).toBe(Code.NotFound);
      await expect(pictures.savePictureSet({ itemId: item, base: stamp, pictures: [] }, ADMIN)).resolves.toBeDefined();
    });

    it('refuses a form someone else has overtaken, and one with no base', async () => {
      const item = await newSet();
      const { pictureId, working: opened } = await add(item);
      await save(item, [entry(pictureId, { caption: 'Newer' })]);
      const stale = await refusal(pictures.savePictureSet({ itemId: item, base: opened!.stamp, pictures: [entry(pictureId, { caption: 'Older' })] }, PUB));
      expect([stale.code, stale.rawMessage]).toEqual([Code.FailedPrecondition, 'This draft was changed by someone else since you opened it']);
      expect((await refusal(pictures.savePictureSet({ itemId: item, pictures: [entry(pictureId)] }, PUB))).code).toBe(Code.InvalidArgument);
      expect((await working(item)).pictures[0]!.facts!.caption).toBe('Newer');
    });

    it.each<[string, Facts, string | RegExp]>([
      ['who it is for left out', { shownTo: PictureShownTo.UNSPECIFIED }, 'Picture 1: say whether it is for everyone or for members'],
      ['a long caption', { caption: 'x'.repeat(201) }, 'Picture 1: the caption is longer than 200 characters'],
      ['a long description', { altText: 'x'.repeat(201) }, 'Picture 1: the description is longer than 200 characters'],
      ['a long credit', { credit: 'x'.repeat(121) }, 'Picture 1: the name of who took it is longer than 120 characters'],
      ['a hidden character', { caption: 'a\u202eb' }, /^The caption has a hidden character/],
      ['a month that is none', { takenMonth: { year: 2026, month: 13, day: 1 } }, 'Picture 1: the month it was taken is no date'],
      ['a day that is none', { consentOn: { year: 2026, month: 2, day: 30 } }, 'Picture 1: the day they said yes is no date'],
      ['an unknown answer', { people: 9 as PicturePeople }, 'people: no such answer'],
      ['a series that is no id', { seriesId: 'lunch' }, 'series_id is not an id'],
    ])('refuses %s', async (_what, facts, message) => {
      const item = await newSet();
      const { pictureId } = await add(item);
      const error = await refusal(save(item, [entry(pictureId, facts)]));
      expect(error.code).toBe(Code.InvalidArgument);
      expect(error.rawMessage).toMatch(message);
      await expect(save(item, [entry(pictureId, { caption: '\u{1F600}'.repeat(200) })])).resolves.toBeDefined();
    });

    it('refuses a list that cannot be: twice the same, not in the set, two at one place, more than 20', async () => {
      const item = await newSet();
      const other = (await add(await newSet())).pictureId;
      const [a, b] = [(await add(item)).pictureId, (await add(item)).pictureId];
      const HOME = [{ place: PicturePlace.HOME }];
      for (const entries of [
        [entry(a), entry(a)],
        [entry(other)],
        [entry('no id')],
        [entry(a, {}, HOME), entry(b, {}, HOME)],
        [entry(a, {}, [{ place: PicturePlace.EVENT }])],
        [entry(a, {}, [{ place: PicturePlace.HOME, seriesId: series }])],
        [entry(a, {}, [{ place: PicturePlace.UNSPECIFIED }])],
        Array.from({ length: 21 }, () => entry(randomUUID())),
      ]) {
        expect((await refusal(save(item, entries))).code).toBe(Code.InvalidArgument);
      }
      expect((await working(item)).pictures.map((one) => one.pictureId)).toEqual([a, b]);
    });

    it('shows a picture that was taken down as such, and wants it out before it saves', async () => {
      const item = await newSet();
      const [a, b] = [(await add(item)).pictureId, (await add(item)).pictureId];
      await takeDown(a);
      expect((await working(item)).pictures.map((one) => one.removed)).toEqual([true, false]);
      const error = await refusal(save(item, [entry(a), entry(b)]));
      expect([error.code, error.rawMessage]).toEqual([Code.FailedPrecondition, 'Picture 1 was taken down. Take it out of the set.']);
      expect((await save(item, [entry(b)])).working!.pictures.map((one) => one.pictureId)).toEqual([b]);
    });

    it('says what the set lacks as a whole, and makes the live version no reproach', async () => {
      expect((await working(await newSet())).problems.length).toBeGreaterThan(0);
      const { item } = await shown();
      const set = await pictures.getPictureSet({ itemId: item }, OFFICER);
      expect(set.working).toBeUndefined();
      expect(set.live!.problems).toEqual([]);
    });

    it('is hidden from an officer the lens hides it from, who may not change it either', async () => {
      const item = await newSet();
      const { pictureId } = await add(item);
      await expect(preview(pictureId)).resolves.toBeDefined();
      const base = (await working(item)).stamp;
      await asRoot(`INSERT INTO redaction_policy (tenant_id, audience, category, action) VALUES ('nwflorida', 'officers', 'member_name', 'hide') ON CONFLICT (tenant_id, audience, category) DO UPDATE SET action = 'hide'`);
      await asRoot(`INSERT INTO redaction_mark (tenant_id, content_item_id, category, created_by_sub) VALUES ('nwflorida', $1, 'member_name', 'sub-made-up')`, [item]);
      try {
        expect((await refusal(pictures.getPictureSet({ itemId: item }, OFFICER))).code).toBe(Code.NotFound);
        expect((await refusal(preview(pictureId))).code).toBe(Code.NotFound);
        expect((await refusal(pictures.savePictureSet({ itemId: item, base, pictures: [] }, PUB))).code).not.toBe(Code.Internal);
        expect(await count(`picture_entry e JOIN content_item i ON i.working_version_id = e.version_id WHERE i.id = $1`, item)).toBe(1);
      } finally {
        await asRoot(`UPDATE redaction_policy SET action = 'show' WHERE audience = 'officers' AND category = 'member_name'`);
      }
    });
  });

  describe('READ', () => {
    it('gives the bytes in small pieces, with what a page needs to say of them', async () => {
      const { id } = await shown();
      const { info, chunks, bytes } = await read(id);
      expect(info).toMatchObject({ mimeType: 'image/webp', sizeBytes: BigInt(bytes.length), membersOnly: false, unchanged: false });
      expect(createHash('sha256').update(bytes).digest().equals(Buffer.from(info.sha256))).toBe(true);
      expect(Math.max(...(await read(id, NOBODY, { size: PictureSize.WEBP_1600 })).chunks.map((one) => one.length))).toBe(64 * 1024);
      expect(chunks.length).toBeGreaterThan(0);
      for (const size of [PictureSize.WEBP_512, PictureSize.JPEG_1024]) expect((await read(id, NOBODY, { size })).bytes.length).toBeGreaterThan(0);
    });

    it('sends nothing the reader has already, and still asks whether they may have it', async () => {
      const { id } = await shown();
      const { info } = await read(id);
      asked.reads = 0;
      const again = await read(id, NOBODY, { knownSha256: info.sha256 });
      expect([again.info.unchanged, again.chunks.length, asked.reads]).toEqual([true, 0, 0]);
      expect((await read(id, NOBODY, { knownSha256: new Uint8Array(32) })).info.unchanged).toBe(false);
      await takeDown(id);
      expect((await refusal(read(id, NOBODY, { knownSha256: info.sha256 }))).code).toBe(Code.NotFound);
    });

    it('asks at every read: taken down or closed between two reads, the second gets nothing', async () => {
      const { id } = await shown();
      await expect(read(id)).resolves.toBeDefined();
      await openSets(api.db, false);
      expect((await refusal(read(id))).code).toBe(Code.NotFound);
      await openSets(api.db);
      await expect(read(id)).resolves.toBeDefined();
      await takeDown(id);
      for (const who of [NOBODY, MEMBER, OFFICER]) expect((await refusal(read(id, who))).code).toBe(Code.NotFound);
    });

    it("answers a picture that is not this reader's exactly as one that does not exist, and asks the store for neither", async () => {
      const members = (await shown({ shownTo: PictureShownTo.MEMBERS })).id;
      const draft = (await add(await newSet())).pictureId;
      asked.reads = 0;
      const answers = await Promise.all([members, draft, randomUUID(), 'no id', ''].map(async (id) => {
        const error = await refusal(read(id));
        return JSON.stringify([error.code, error.rawMessage, error.details, [...error.metadata.keys()].filter((key) => key !== 'date').sort()]);
      }));
      expect(new Set(answers).size).toBe(1);
      expect(answers[0]).toContain('picture not found');
      expect(asked.reads).toBe(0);
      for (const who of [MEMBER, OFFICER]) expect((await read(members, who)).info.membersOnly).toBe(true);
      // A draft is for no reader, an officer included.
      for (const who of [MEMBER, OFFICER]) expect((await refusal(read(draft, who))).code).toBe(Code.NotFound);
    });

    it('takes the reader from the token alone', async () => {
      const members = (await shown({ shownTo: PictureShownTo.MEMBERS })).id;
      expect((await refusal(read(members, { headers: { 'x-audience': 'members', audience: 'members' } }))).code).toBe(Code.NotFound);
      expect((await refusal(read(members, { headers: { authorization: 'Bearer nobody-knows-it' } }))).code).toBe(Code.Unauthenticated);
    });

    it('has no size but the four, for anyone, whether or not the picture is there', async () => {
      const { id } = await shown();
      for (const one of [id, randomUUID()]) for (const size of [PictureSize.UNSPECIFIED, 5 as PictureSize]) expect((await refusal(read(one, NOBODY, { size }))).code).toBe(Code.InvalidArgument);
    });

    it('says the store is down apart from a missing picture, and never sends bytes that are not the recorded ones', async () => {
      const { id } = await shown();
      fake.unavailable = true;
      expect((await refusal(read(id))).code).toBe(Code.Unavailable);
      fake.unavailable = false;
      fake.wrongSizes = true;
      expect((await refusal(read(id))).code).toBe(Code.Unavailable);
      fake.wrongSizes = false;
      await real.delete(id);
      expect((await refusal(read(id))).code).toBe(Code.NotFound);
      expect(api.logs.filter((line) => line['msg'] === 'a picture could not be read from the store' && line['picture_id'] === id).map((line) => line['reason'])).toEqual(['UNAVAILABLE', 'WRONG_ANSWER', 'NOT_FOUND']);
    });

    it('holds no copy larger than its limit, and asks the store for none', async () => {
      const { id } = await shown();
      await asRoot(`SET session_replication_role = replica; UPDATE picture_rendition SET size_bytes = 5000000 WHERE rendition = 'webp_1024' AND picture_id = '${id}'`);
      asked.reads = 0;
      expect((await refusal(read(id))).code).toBe(Code.Unavailable);
      expect(asked.reads).toBe(0);
    });

    it('asks again once the store has answered: what was taken down, closed or withheld meanwhile does not go out', async () => {
      const meanwhile = async (id: string, change: () => Promise<unknown>, who = NOBODY) => {
        instead = { read: async (...args) => { const bytes = await real.read(...args); await change(); return bytes; } };
        const error = await refusal(read(id, who));
        expect([error.code, error.rawMessage]).toEqual([Code.NotFound, 'picture not found']);
        instead = {};
      };
      const { id } = await shown();
      await meanwhile(id, () => openSets(api.db, false));
      await openSets(api.db);
      await meanwhile(id, () => takeDown(id));
      const draft = (await add(await newSet())).pictureId;
      instead = { read: async (...args) => { const bytes = await real.read(...args); await takeDown(draft); return bytes; } };
      expect((await refusal(preview(draft))).code).toBe(Code.NotFound);
    });

    it('says members only if it became that while the copy was fetched', async () => {
      const { id } = await shown({ people: PicturePeople.NOT_ALL_AGREED }).catch(() => ({ id: '' }));
      expect(id).toBe('');
      await pictures.setPictureRule({ people: PicturePeopleRule.NOT_NEEDED, names: PictureNamesRule.NONE }, ADMIN);
      try {
        const now = await shown({ people: PicturePeople.NOT_ALL_AGREED });
        expect((await read(now.id, MEMBER)).info.membersOnly).toBe(false);
        instead = { read: async (...args) => { const bytes = await real.read(...args); await pictures.setPictureRule({ people: PicturePeopleRule.MEMBERS_UNTIL_AGREED, names: PictureNamesRule.NONE }, ADMIN); return bytes; } };
        expect((await read(now.id, MEMBER)).info.membersOnly).toBe(true);
      } finally {
        await pictures.setPictureRule({ people: PicturePeopleRule.AGREED_ONLY, names: PictureNamesRule.NONE }, ADMIN);
      }
    });

    it('lets one signed-in person hold four places, and leaves the others to everyone else', async () => {
      const { id } = await shown();
      let open = (): void => {};
      const gate = new Promise<void>((resolve) => (open = resolve));
      instead = { read: async (...args) => { await gate; return real.read(...args); } };
      const four = [1, 2, 3, 4].map(() => read(id, MEMBER));
      await vi.waitFor(() => expect(asked.reads).toBe(4), 10_000);
      const fifth = await refusal(read(id, MEMBER));
      expect([fifth.code, fifth.rawMessage]).toEqual([Code.ResourceExhausted, 'You are loading several pictures already. Try again in a moment.']);
      expect((await refusal(preview(id, MEMBER))).code).toBe(Code.ResourceExhausted);
      const others = [read(id, OFFICER), read(id, NOBODY), read(id, NOBODY), read(id, NOBODY), read(id, NOBODY), read(id, NOBODY)];
      await vi.waitFor(() => expect(asked.reads).toBe(10), 10_000);
      open();
      for (const one of await Promise.all([...four, ...others])) expect(one.bytes.length).toBeGreaterThan(0);
      expect((await read(id, MEMBER)).bytes.length).toBeGreaterThan(0);
    });

    it('stops asking the store when the reader has gone', async () => {
      const { id } = await shown();
      const seen: AbortSignal[] = [];
      instead = { read: (_id, _copy, signal) => new Promise((_resolve, reject) => { seen.push(signal!); signal!.addEventListener('abort', () => reject(new StoreError('LEFT', true))); }) };
      const away = new AbortController();
      const call = refusal(collect(pictures.readPicture({ pictureId: id, size: PictureSize.WEBP_512 }, { signal: away.signal })));
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      away.abort();
      expect((await call).code).toBe(Code.Canceled);
      await vi.waitFor(() => expect(seen[0]!.aborted).toBe(true));
      expect(api.logs.some((line) => line['picture_id'] === id && line['reason'] === 'LEFT')).toBe(false);
    });

    it('works with no store at all: every picture is unavailable, and none can be added', async () => {
      const { id } = await shown();
      instead = NO_STORE;
      expect((await refusal(read(id))).code).toBe(Code.Unavailable);
      expect((await refusal(add(await newSet()))).code).toBe(Code.Unavailable);
    });
  });

  describe('PLACE', () => {
    it('has none for a place nobody filled', async () => {
      expect(await placed(PicturePlace.ABOUT_SECOND)).toBeUndefined();
    });

    it('gives what a page shows, and nothing officers said among themselves', async () => {
      const { id } = await shown({ credit: 'Robin Madeup', rights: PictureRights.AGREED, crop: PictureCrop.TOP }, [{ place: PicturePlace.JOIN }]);
      const picture = (await placed(PicturePlace.JOIN))!;
      expect(picture).toMatchObject({ pictureId: id, caption: FACTS.caption, altText: FACTS.altText, takenMonth: { year: 2026, month: 10, day: 1 }, crop: PictureCrop.TOP, membersOnly: false });
      expect(picture.copies.map(({ size, width, height }) => [size, width, height])).toEqual([
        [PictureSize.WEBP_512, 512, 384],
        [PictureSize.WEBP_1024, 1024, 768],
        [PictureSize.WEBP_1600, 1600, 1200],
        [PictureSize.JPEG_1024, 1024, 768],
      ]);
      expect(dump(picture)).not.toContain('Robin');
    });

    it('is the newest published one this reader may have', async () => {
      const older = await shown({}, [{ place: PicturePlace.HOME }]);
      const newer = await shown({ shownTo: PictureShownTo.MEMBERS }, [{ place: PicturePlace.HOME }]);
      expect((await placed(PicturePlace.HOME))!.pictureId).toBe(older.id);
      expect(await placed(PicturePlace.HOME, MEMBER)).toMatchObject({ pictureId: newer.id, membersOnly: true });
      await takeDown(newer.id);
      expect((await placed(PicturePlace.HOME, MEMBER))!.pictureId).toBe(older.id);
      await openSets(api.db, false);
      expect(await placed(PicturePlace.HOME, MEMBER)).toBeUndefined();
    });

    it('goes by the first time a set was published: a correction of an older one moves nothing', async () => {
      const PLACE = [{ place: PicturePlace.ABOUT_FIRST }];
      const older = await shown({}, PLACE);
      const newer = await shown({}, PLACE);
      expect((await placed(PicturePlace.ABOUT_FIRST))!.pictureId).toBe(newer.id);
      await save(older.item, [entry(older.id, { caption: 'One word put right' }, PLACE)]);
      await publish(older.item);
      expect((await placed(PicturePlace.ABOUT_FIRST))!.pictureId).toBe(newer.id);
      // Corrected itself, it stays in front, with its new words.
      await save(newer.item, [entry(newer.id, { caption: 'The newer one, put right' }, PLACE)]);
      await publish(newer.item);
      expect((await placed(PicturePlace.ABOUT_FIRST))!.caption).toBe('The newer one, put right');
      // On purpose: the place is taken from the newer one.
      await save(newer.item, [entry(newer.id)]);
      await publish(newer.item);
      expect(await placed(PicturePlace.ABOUT_FIRST)).toMatchObject({ pictureId: older.id, caption: 'One word put right' });
    });

    it("keeps an event's own picture apart from another's", async () => {
      const { id } = await shown({}, [{ place: PicturePlace.EVENT, seriesId: series }]);
      expect((await placed(PicturePlace.EVENT, NOBODY, series))!.pictureId).toBe(id);
      expect(await placed(PicturePlace.EVENT, NOBODY, randomUUID())).toBeUndefined();
      for (const [place, seriesId] of [[PicturePlace.EVENT, ''], [PicturePlace.HOME, series], [PicturePlace.UNSPECIFIED, '']] as const) {
        expect((await refusal(pictures.getPlacedPicture({ place, seriesId }))).code).toBe(Code.InvalidArgument);
      }
    });

    it('passes over a set the lens hides from this reader', async () => {
      const older = await shown({}, [{ place: PicturePlace.ABOUT_FIRST }]);
      const newer = await shown({}, [{ place: PicturePlace.ABOUT_FIRST }]);
      expect((await placed(PicturePlace.ABOUT_FIRST))!.pictureId).toBe(newer.id);
      await asRoot(`UPDATE redaction_policy SET action = 'hide' WHERE audience = 'public' AND category = 'member_phone'`);
      await asRoot(`INSERT INTO redaction_mark (tenant_id, content_item_id, category, created_by_sub) VALUES ('nwflorida', $1, 'member_phone', 'sub-made-up')`, [newer.item]);
      expect((await placed(PicturePlace.ABOUT_FIRST))!.pictureId).toBe(older.id);
      expect((await refusal(read(newer.id))).code).toBe(Code.NotFound);
    });

    it('leaves marked words out of its texts for this reader', async () => {
      const { item, id } = await shown({ caption: 'Zebrafish at lunch' }, [{ place: PicturePlace.ABOUT_SECOND }]);
      await asRoot(`UPDATE redaction_policy SET action = 'redact' WHERE audience = 'public' AND category = 'member_address'`);
      await asRoot(`INSERT INTO redaction_mark (tenant_id, content_item_id, field, quote, category, created_by_sub) VALUES ('nwflorida', $1, 'body', 'Zebrafish', 'member_address', 'sub-made-up')`, [item]);
      const picture = (await placed(PicturePlace.ABOUT_SECOND))!;
      expect(picture.pictureId).toBe(id);
      expect(picture.caption).toContain('at lunch');
      expect(picture.caption).not.toContain('Zebrafish');
      expect((await placed(PicturePlace.ABOUT_SECOND, OFFICER))!.caption).toBe('Zebrafish at lunch');
    });

    it('follows the rule on people at once', async () => {
      const { id } = await shown({ people: PicturePeople.ALL_AGREED, consentHow: PictureConsentHow.IN_PERSON, consentOn: { year: 2026, month: 10, day: 7 }, consentOfficeId: office });
      await expect(read(id)).resolves.toBeDefined();
      await pictures.setPictureRule({ people: PicturePeopleRule.MEMBERS_UNTIL_AGREED, names: PictureNamesRule.NONE }, ADMIN);
      await expect(read(id)).resolves.toBeDefined();
      await pictures.setPictureRule({ people: PicturePeopleRule.AGREED_ONLY, names: PictureNamesRule.NONE }, ADMIN);
    });
  });

  describe('DOWN', () => {
    const REASON = PictureRemovalReason;
    const down = (pictureId: string, who: { headers?: Record<string, string> } = PUB, reason = REASON.ASKED) => pictures.takeDownPicture({ pictureId, reason }, who);

    it('is out of every read at once, for every reader, and its file goes', async () => {
      const PLACE = [{ place: PicturePlace.JOIN }];
      const { item, id } = await shown({}, PLACE);
      const { sha256 } = (await read(id)).info;
      const readers = [NOBODY, MEMBER, OFFICER, PUB, TREASURER, ADMIN];
      for (const who of readers) expect((await read(id, who)).bytes.length).toBeGreaterThan(0);
      expect((await placed(PicturePlace.JOIN))!.pictureId).toBe(id);
      expect(await down(id)).toMatchObject({});
      for (const who of readers) {
        expect((await refusal(read(id, who))).code).toBe(Code.NotFound);
        expect((await refusal(read(id, who, { knownSha256: sha256 }))).code).toBe(Code.NotFound);
        expect((await placed(PicturePlace.JOIN, who))?.pictureId).not.toBe(id);
      }
      for (const who of [OFFICER, PUB, ADMIN]) expect((await refusal(preview(id, who))).code).toBe(Code.NotFound);
      await vi.waitFor(async () => expect(await count(`picture WHERE id = $1 AND store_erased_at IS NOT NULL`, id)).toBe(1));
      expect([...fake.objects.keys()].filter((name) => name.includes(id))).toEqual([]);
      const { live } = await pictures.getPictureSet({ itemId: item }, PUB);
      expect(live!.pictures[0]).toMatchObject({ removed: true, takenDownByOfficeId: office, takenDownReason: REASON.ASKED, facts: { caption: '', altText: '', credit: '' } });
      expect(Number(live!.pictures[0]!.takenDownAt!.seconds)).toBeGreaterThan(Date.now() / 1000 - 60);
      expect(dump(live)).not.toContain('sub-pub');
    });

    it("gives the reason to the set's office, the Admin and the Webmaster only; every officer reads when, and by which office", async () => {
      const { item, id } = await shown();
      const { pictureId: other } = await add(item);
      await down(id, TREASURER, REASON.PRIVATE_DETAIL);
      const treasury = (await api.pool.query<{ id: string }>(`SELECT id FROM office WHERE slug = 'treasurer'`)).rows[0]!.id;
      for (const [who, reason] of [
        [PUB, REASON.PRIVATE_DETAIL],
        [ADMIN, REASON.PRIVATE_DETAIL],
        [as('lone-admin-token'), REASON.PRIVATE_DETAIL],
        [as('lone-webmaster-token'), REASON.PRIVATE_DETAIL],
        // Not of the set's office: the one who took it down, an approver, and an officer with no office.
        [TREASURER, REASON.UNSPECIFIED],
        [as('approver-token'), REASON.UNSPECIFIED],
        [as('mal-editor-token'), REASON.UNSPECIFIED],
        [OFFICER, REASON.UNSPECIFIED],
      ] as const) {
        const { live, working } = await pictures.getPictureSet({ itemId: item }, who);
        for (const version of [live, working]) {
          const one = version!.pictures.find((picture) => picture.pictureId === id)!;
          expect(one).toMatchObject({ removed: true, takenDownByOfficeId: treasury, takenDownReason: reason });
          expect(one.takenDownAt).toBeDefined();
          // One that was not taken down has nothing to say.
          expect(version!.pictures.find((picture) => picture.pictureId === other)?.takenDownReason ?? REASON.UNSPECIFIED).toBe(REASON.UNSPECIFIED);
        }
        expect(dump((await content.listItemHistory({ itemId: item }, who)).entries)).not.toContain('private_detail');
      }
      // Whoever may add a picture may read the reason too: the office, and the Admin for it.
      for (const who of [PUB, ADMIN]) {
        const { working } = await add(item, fresh(), who);
        expect(working!.pictures.find((picture) => picture.pictureId === id)!.takenDownReason).toBe(REASON.PRIVATE_DETAIL);
      }
    });

    it("does not come back with the set's next version, nor when the set is taken down and restored", async () => {
      const { item, id } = await shown();
      const { pictureId: other } = await add(item);
      await save(item, [entry(id), entry(other)]);
      await publish(item);
      await down(id);
      await content.withdraw({ itemId: item }, PUB);
      await content.restore({ itemId: item }, PUB);
      await publish(item);
      expect((await read(other)).bytes.length).toBeGreaterThan(0);
      expect((await refusal(read(id))).code).toBe(Code.NotFound);
    });

    it('is any officer\'s who holds an office, for what is published and about a person; everything of the set is its office\'s, the Admin\'s and the Webmaster\'s', async () => {
      for (const [who, reason, code] of [
        [NOBODY, REASON.ASKED, Code.Unauthenticated],
        [MEMBER, REASON.ASKED, Code.NotFound],
        [OFFICER, REASON.ASKED, Code.PermissionDenied],
        [TREASURER, REASON.OTHER, Code.PermissionDenied],
        [TREASURER, REASON.PRIVATE_DETAIL, undefined],
        [WEBMASTER, REASON.RIGHTS, undefined],
        [as('lone-webmaster-token'), REASON.RIGHTS, undefined],
        [as('lone-admin-token'), REASON.WRONG_PICTURE, undefined],
      ] as const) {
        const { id } = await shown();
        if (code === undefined) await down(id, who, reason);
        else expect((await refusal(down(id, who, reason))).code).toBe(code);
        if (code === undefined) await expect(read(id)).rejects.toMatchObject({ code: Code.NotFound });
        else expect((await read(id)).bytes.length).toBeGreaterThan(0);
      }
      const { pictureId: draft } = await add(await newSet());
      expect((await refusal(down(draft, TREASURER))).code).toBe(Code.PermissionDenied);
      await down(draft, ADMIN);
      expect((await refusal(down(draft, MEMBER))).rawMessage).toBe((await refusal(down(randomUUID(), MEMBER))).rawMessage);
    });

    it('is not for an officer whose tools are held back, until they are given back', async () => {
      const { id } = await shown();
      await asRoot(`INSERT INTO officer_tools_hold (sub) VALUES ('sub-treasurer')`);
      try {
        expect((await refusal(down(id, TREASURER))).code).toBe(Code.NotFound);
        expect((await read(id)).bytes.length).toBeGreaterThan(0);
      } finally {
        await asRoot(`SET session_replication_role = replica; DELETE FROM officer_tools_hold WHERE sub = 'sub-treasurer'`);
      }
      await down(id, TREASURER);
      expect((await refusal(read(id))).code).toBe(Code.NotFound);
    });

    it('needs a reason from the list and a picture; again it answers the same and changes nothing', async () => {
      const { id } = await shown();
      for (const reason of [REASON.UNSPECIFIED, 9 as PictureRemovalReason]) expect((await refusal(down(id, PUB, reason))).code).toBe(Code.InvalidArgument);
      for (const none of ['', 'x', randomUUID()]) expect((await refusal(down(none, ADMIN))).code).toBe(Code.NotFound);
      expect(await down(id)).toEqual(await down(id, ADMIN, REASON.OTHER));
      expect(await count(`audit_event WHERE subject_id = $1 AND action = 'picture_taken_down'`, id)).toBe(1);
    });

    it('stands though the store cannot be reached: the file waits for the clearing, and one line says so', async () => {
      const { id } = await shown();
      const from = api.logs.length;
      instead = { delete: () => Promise.reject(new StoreError('UNAVAILABLE', false)) };
      await down(id);
      expect((await refusal(read(id))).code).toBe(Code.NotFound);
      await vi.waitFor(() => expect(api.logs.slice(from).filter((line) => line['msg'] === 'a removed picture is still in the store')).toEqual([expect.objectContaining({ picture_id: id, reason: 'UNAVAILABLE' })]));
      expect(await count(`picture WHERE id = $1 AND store_erased_at IS NULL`, id)).toBe(1);
    });

    it('says no word of the picture, nor who took it down, in its answers, its refusals or the log', async () => {
      const words = { caption: 'Zebrafish at the bay', altText: 'Quokkas around a long table', credit: 'Robin Madeup' };
      const { id } = await shown({ ...words, rights: PictureRights.AGREED });
      expect((await api.pool.query(`SELECT caption, alt_text AS "altText", credit FROM picture_entry WHERE picture_id = $1`, [id])).rows).toEqual([words]);
      const from = api.logs.length;
      instead = { delete: () => Promise.reject(new StoreError('UNAVAILABLE', false)) };
      const said: string[] = [];
      for (const [who, reason] of [[NOBODY, REASON.ASKED], [MEMBER, REASON.ASKED], [OFFICER, REASON.ASKED], [TREASURER, REASON.OTHER], [PUB, REASON.UNSPECIFIED]] as const) {
        const { rawMessage, details } = await refusal(down(id, who, reason));
        said.push(rawMessage, dump(details));
      }
      said.push(dump(await down(id)), dump(await down(id, ADMIN)));
      const logged = () => api.logs.slice(from);
      await vi.waitFor(() => expect(logged().some((line) => line['msg'] === 'a removed picture is still in the store')).toBe(true));
      expect(logged().filter((line) => String(line['rpc']).endsWith('/TakeDownPicture'))).toHaveLength(7);
      for (const word of [...Object.values(words), 'sub-pub', 'sub-treasurer', 'sub-admin']) expect(said.join('\n') + dump(logged())).not.toContain(word);
    });

    it('does not keep the officer waiting for the store', async () => {
      const { id } = await shown();
      let open = (): void => {};
      instead = { delete: () => new Promise((resolve) => (open = () => resolve(6))) };
      await down(id);
      open();
      await vi.waitFor(async () => expect(await count(`picture WHERE id = $1 AND store_erased_at IS NOT NULL`, id)).toBe(1));
    });

    it('stops a picture that is still being sent: nothing of it is left', async () => {
      const item = await newSet();
      const before = fake.objects.size;
      instead = { put: async (...args) => { const stored = await real.put(...args); await down(args[0].id, ADMIN); return stored; } };
      expect((await refusal(add(item))).code).toBe(Code.FailedPrecondition);
      await vi.waitFor(() => expect(fake.objects.size).toBe(before));
      expect((await working(item)).pictures).toEqual([]);
    });
  });

  describe('REPLACE', () => {
    const HOME = [{ place: PicturePlace.HOME }];
    const order = async (item: string) => (await working(item)).pictures.map((one) => [one.pictureId, one.places.map((p) => p.place)]);

    it('puts the new picture where the old one was, with every question open, and the old one shows until it is published', async () => {
      const item = await newSet();
      const [a, b, c] = [(await add(item)).pictureId, (await add(item)).pictureId, (await add(item)).pictureId];
      await save(item, [entry(a), entry(b, {}, HOME), entry(c)]);
      await publish(item);
      const { pictureId: next } = await add(item, fresh(), PUB, { replaces: b });
      expect(await order(item)).toEqual([[a, []], [next, [PicturePlace.HOME]], [c, []]]);
      expect((await working(item)).pictures[1]!.problems).toContain('Write a caption.');
      expect((await placed(PicturePlace.HOME))!.pictureId).toBe(b);
      await save(item, [entry(a), entry(next, {}, HOME), entry(c)]);
      await publish(item);
      expect((await placed(PicturePlace.HOME))!.pictureId).toBe(next);
      expect((await refusal(read(b))).code).toBe(Code.NotFound);
    });

    it('works after the old one was taken down, whether or not the draft still has it', async () => {
      for (const opened of [false, true]) {
        const item = await newSet();
        const [a, b, c] = [(await add(item)).pictureId, (await add(item)).pictureId, (await add(item)).pictureId];
        await save(item, [entry(a), entry(b, {}, HOME), entry(c)]);
        await publish(item);
        if (opened) await save(item, [entry(a), entry(b, {}, HOME), entry(c)]);
        await pictures.takeDownPicture({ pictureId: b, reason: PictureRemovalReason.ASKED }, PUB);
        const { pictureId: next } = await add(item, fresh(), PUB, { replaces: b });
        expect(await order(item), String(opened)).toEqual([[a, []], [next, [PicturePlace.HOME]], [c, []]]);
      }
    });

    it('leaves a place to the picture that has it by now, and fits in a full set', async () => {
      const item = await newSet();
      const ids: string[] = [];
      for (let at = 0; at < 20; at += 1) ids.push((await add(item)).pictureId);
      await save(item, ids.map((id, at) => entry(id, {}, at === 3 ? HOME : [])));
      await publish(item);
      await save(item, ids.map((id, at) => entry(id, {}, at === 7 ? HOME : [])));
      const { pictureId: next } = await add(item, fresh(), PUB, { replaces: ids[3] });
      expect(await order(item)).toEqual(ids.map((id, at) => (at === 3 ? [next, []] : [id, at === 7 ? [PicturePlace.HOME] : []])));
    }, 60_000);

    it('leaves a place to the picture that was given it after the old one was taken down', async () => {
      const item = await newSet();
      const [a, b] = [(await add(item)).pictureId, (await add(item)).pictureId];
      await save(item, [entry(a, {}, HOME), entry(b)]);
      await publish(item);
      await pictures.takeDownPicture({ pictureId: a, reason: PictureRemovalReason.ASKED }, PUB);
      const { live } = await pictures.getPictureSet({ itemId: item }, PUB);
      const { working: draft } = await add(item);
      expect(draft!.pictures.map((one) => one.pictureId)).not.toContain(a);
      const [, c] = draft!.pictures.map((one) => one.pictureId) as [string, string];
      expect(live!.pictures[0]!.places.map((p) => p.place)).toEqual([PicturePlace.HOME]);
      await save(item, [entry(b, {}, HOME), entry(c)]);
      const { pictureId: next } = await add(item, fresh(), PUB, { replaces: a });
      expect(await order(item)).toEqual([[next, []], [b, [PicturePlace.HOME]], [c, []]]);
    });

    it('refuses a picture of another set, one the set no longer has, and none', async () => {
      const item = await newSet();
      const { pictureId: gone } = await add(item);
      await save(item, []);
      const other = (await add(await newSet())).pictureId;
      asked.puts = 0;
      for (const replaces of [gone, other, randomUUID(), 'x']) {
        const error = await refusal(add(item, fresh(), PUB, { replaces }));
        expect([error.code, error.rawMessage], replaces).toEqual([Code.InvalidArgument, 'The picture to replace is not in this set.']);
      }
      expect(asked.puts).toBe(0);
    });
  });

  describe('PREVIEW', () => {
    it('shows officers, the Admin and the Webmaster a draft\'s picture, marked as not for the public', async () => {
      const { pictureId } = await add(await newSet());
      await openSets(api.db, false);
      for (const who of [OFFICER, PUB, as('lone-admin-token'), as('lone-webmaster-token')]) {
        const { info, bytes } = await preview(pictureId, who);
        expect(info.membersOnly).toBe(true);
        expect(createHash('sha256').update(bytes).digest().equals(Buffer.from(info.sha256))).toBe(true);
      }
    });

    it('goes on for a draft that is there while sets are closed: it is still edited, and a picture in it taken down', async () => {
      const item = await newSet();
      const [first, second] = [(await add(item)).pictureId, (await add(item)).pictureId];
      await openSets(api.db, false);
      await save(item, [entry(second, { caption: 'Put right while closed' }), entry(first)]);
      expect((await working(item)).pictures.map((p) => p.pictureId)).toEqual([second, first]);
      await takeDown(first);
      expect((await refusal(preview(first, OFFICER))).code).toBe(Code.NotFound);
      await expect(preview(second, OFFICER)).resolves.toBeDefined();
    });

    it('is refused to everyone else before the picture is looked for', async () => {
      const { pictureId } = await add(await newSet());
      for (const id of [pictureId, randomUUID()]) {
        expect((await refusal(preview(id, MEMBER))).code).toBe(Code.PermissionDenied);
        expect((await refusal(preview(id, NOBODY))).code).toBe(Code.Unauthenticated);
      }
    });

    it('finds no picture that was taken down, taken out of its set, or never stored', async () => {
      const item = await newSet();
      const [a, b] = [(await add(item)).pictureId, (await add(item)).pictureId];
      await takeDown(a);
      expect((await refusal(preview(a))).code).toBe(Code.NotFound);
      await save(item, []);
      expect((await refusal(preview(b))).code).toBe(Code.NotFound);
      for (const id of [randomUUID(), 'no id']) expect((await refusal(preview(id))).code).toBe(Code.NotFound);
    });
  });
});
