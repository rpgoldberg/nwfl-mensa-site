// The officers' picture calls, over the gRPC wire against an API on loopback: as the officer, in the API's words, and a
// lost answer to a saving call is "may have been made". Every id and word is made up.
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { createHash } from 'node:crypto';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AddPictureRequest, PictureNamesRule, PicturePeopleRule, PictureRemovalReason, PictureService } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import { ApiNotFound, ApiUnavailable } from './client';
import { DraftChanged, EditorRefused, NotAllowed, STALE_BASE, SignInAgain } from './editor';
import { AlreadyInSet, PicturesBusy, grpcOfficerPictures, officerPicturesApi, officerPicturesFromEnv } from './officer-pictures';
import { REASONS, REMOVAL } from '../editor/picture-removal';
import { NotConfirmed } from './saving';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
async function pictures(service: Partial<ServiceImpl<typeof PictureService>>, timeoutMs = 2000, addMs = 2000) {
  const headers: http2.IncomingHttpHeaders[] = [];
  const log: string[] = [];
  const adapter = connectNodeAdapter({ routes: (router) => void router.service(PictureService, service), grpc: true, grpcWeb: false, connect: false });
  const sessions = new Set<http2.ServerHttp2Session>();
  const over: Record<string, http2.Http2Session | undefined> = {};
  const server = http2.createServer((req, res) => {
    headers.push({ ...req.headers });
    over[req.url.split('/').at(-1)!] = req.stream.session;
    void adapter(req, res);
  });
  server.on('session', (s) => sessions.add(s));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => (server.close(() => resolve()), sessions.forEach((s) => s.destroy()))));
  return { api: grpcOfficerPictures({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs }, (line) => log.push(line), addMs), headers, log, over };
}

const OFFICER = { bearer: 'officer.tok-en' };
const SET = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const PICTURE = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const FILE = Buffer.from(Uint8Array.from({ length: 200_000 }, (_v, i) => (i * 13) % 256));

describe('a picture sent to the API', () => {
  it('goes as the officer, its size and hash first, then whole in pieces of at most 64 KiB', async () => {
    const got: AddPictureRequest['part'][] = [];
    const { api, headers } = await pictures({
      addPicture: async (requests: AsyncIterable<AddPictureRequest>) => {
        for await (const { part } of requests) got.push(part);
        return { pictureId: PICTURE, working: { versionId: 'v', pictures: [{ pictureId: PICTURE }] } };
      },
    });
    expect((await api.add(OFFICER, SET, FILE)).pictureId).toBe(PICTURE);
    expect(headers[0]!['authorization']).toBe('Bearer officer.tok-en');
    expect(got[0]).toMatchObject({ case: 'head', value: { itemId: SET, sizeBytes: 200_000n } });
    expect(Buffer.from((got[0] as { value: { sha256: Uint8Array } }).value.sha256).equals(createHash('sha256').update(FILE).digest())).toBe(true);
    const chunks = got.slice(1).map((part) => part.value as Uint8Array);
    expect(chunks.map((c) => c.length)).toEqual([65_536, 65_536, 65_536, 3_392]);
    expect(Buffer.concat(chunks).equals(FILE)).toBe(true);
  });

  const failing = (error: ConnectError) => pictures({ addPicture: () => Promise.reject(error) });
  it.each([
    ['its words, one plain line', new ConnectError('This picture is too large.\nSend a copy.', Code.InvalidArgument), EditorRefused],
    ['a set that is full', new ConnectError('A set holds at most 20 pictures.', Code.FailedPrecondition), EditorRefused],
    ['the same picture again', new ConnectError('This picture is already in the set.', Code.AlreadyExists), AlreadyInSet],
    ['others sending', new ConnectError('Others are sending pictures just now.', Code.ResourceExhausted), PicturesBusy],
    ['no longer signed in', new ConnectError('x', Code.Unauthenticated), SignInAgain],
    ['not theirs', new ConnectError('not permitted', Code.PermissionDenied), NotAllowed],
    ['no such set', new ConnectError('x', Code.NotFound), ApiNotFound],
    ['the picture service away, said by the API: nothing was kept', new ConnectError('The picture could not be stored just now. Try again in a minute.', Code.Unavailable), EditorRefused],
    ['a commit without an answer', new ConnectError('the database did not say whether the change was saved: check before you try again', Code.Unknown), NotConfirmed],
  ])('tells %s', async (_label, error, kind) => {
    const { api, log } = await failing(error);
    const failure = await api.add(OFFICER, SET, FILE).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(kind);
    if (failure instanceof EditorRefused) expect(failure.reason).toBe(error.rawMessage.replaceAll('\n', ' '));
    expect(log).toHaveLength(1);
    expect(log[0]).not.toContain('officer.tok-en');
    expect(log[0]).not.toContain(error.rawMessage);
  });

  it('may have been added when the answer takes too long, and has a longer time than other calls', async () => {
    const slow = (ms: number) => ({ addPicture: () => new Promise<{ pictureId: string }>((resolve) => setTimeout(() => resolve({ pictureId: PICTURE }), ms)) });
    expect((await (await pictures(slow(300), 100, 2000)).api.add(OFFICER, SET, FILE)).pictureId).toBe(PICTURE);
    await expect((await pictures(slow(1000), 2000, 100)).api.add(OFFICER, SET, FILE)).rejects.toBeInstanceOf(NotConfirmed);
  });

  it('is not sent for a set that is none, or without a sendable token', async () => {
    const { api, headers } = await pictures({});
    await expect(api.add(OFFICER, 'nonsense', FILE)).rejects.toBeInstanceOf(ApiNotFound);
    await expect(api.add({ bearer: 'two words' }, SET, FILE)).rejects.toBeInstanceOf(SignInAgain);
    expect(headers).toEqual([]);
  });
});

describe('the other calls', () => {
  it('read a set, save it with the base the form opened, and read and set the rule', async () => {
    const seen: Record<string, unknown> = {};
    const { api } = await pictures({
      getPictureSet: (req: { itemId: string }) => ((seen['get'] = req.itemId), { working: { versionId: 'v1', pictures: [] } }),
      savePictureSet: (req: unknown) => ((seen['save'] = req), { working: { versionId: 'v2' } }),
      getPictureRule: () => ({ rule: { people: PicturePeopleRule.AGREED_ONLY, names: PictureNamesRule.NONE, setsOpen: false } }),
      setPictureRule: (req: unknown) => ((seen['rule'] = req), { rule: { people: PicturePeopleRule.NOT_NEEDED, names: PictureNamesRule.NONE } }),
    });
    expect((await api.set(OFFICER, SET)).working?.versionId).toBe('v1');
    expect(seen['get']).toBe(SET);
    expect((await api.save(OFFICER, SET, '1798000000.000000007', [{ pictureId: PICTURE, places: [] }])).versionId).toBe('v2');
    expect(seen['save']).toMatchObject({ itemId: SET, base: { updatedAt: { seconds: 1798000000n, nanos: 7 } }, pictures: [{ pictureId: PICTURE }] });
    expect((await api.rule(OFFICER)).setsOpen).toBe(false);
    expect((await api.setRule(OFFICER, { people: PicturePeopleRule.NOT_NEEDED, names: PictureNamesRule.NONE })).people).toBe(PicturePeopleRule.NOT_NEEDED);
    expect(seen['rule']).toMatchObject({ people: PicturePeopleRule.NOT_NEEDED, names: PictureNamesRule.NONE });
  });

  it('tell a set changed meanwhile, a lost save, and a read that failed apart', async () => {
    const at = async (service: Partial<ServiceImpl<typeof PictureService>>) => (await pictures(service)).api;
    const stale = await at({ savePictureSet: () => Promise.reject(new ConnectError(STALE_BASE, Code.FailedPrecondition)) });
    await expect(stale.save(OFFICER, SET, '1.000000000', [])).rejects.toBeInstanceOf(DraftChanged);
    const lost = await at({ savePictureSet: () => Promise.reject(new ConnectError('x', Code.Unknown)), setPictureRule: () => Promise.reject(new ConnectError('x', Code.Unknown)), getPictureSet: () => Promise.reject(new ConnectError('x', Code.Unknown)) });
    await expect(lost.save(OFFICER, SET, '1.000000000', [])).rejects.toBeInstanceOf(NotConfirmed);
    await expect(lost.setRule(OFFICER, { people: 1, names: 1 })).rejects.toBeInstanceOf(NotConfirmed);
    const read = await lost.set(OFFICER, SET).catch((e: unknown) => e);
    expect(read).toBeInstanceOf(ApiUnavailable);
    expect(read).not.toBeInstanceOf(NotConfirmed);
    // An answer without what it is about is no answer.
    await expect((await at({ getPictureSet: () => ({}) })).set(OFFICER, SET)).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('a picture for an officer\'s page', () => {
  const COPY = Buffer.from('a made-up picture');
  const sha256 = createHash('sha256').update(COPY).digest();
  const options = { known: undefined, signal: undefined, room: () => true };
  const giving = (service: Partial<ServiceImpl<typeof PictureService>>) => pictures(service).then(({ api }) => api.copy(OFFICER, PICTURE, '512', options));

  it('comes whole, as the officer, and is for no cache, whatever the API says of it', async () => {
    const seen: unknown[] = [];
    const got = await giving({
      previewPicture: async function* (req) {
        seen.push([req.pictureId, req.size]);
        yield { part: { case: 'info', value: { mimeType: 'image/webp', sizeBytes: BigInt(COPY.length), sha256, membersOnly: false } } };
        yield { part: { case: 'chunk', value: COPY } };
      },
    });
    expect(seen).toEqual([[PICTURE, 1]]);
    expect(got).toMatchObject({ kind: 'picture', info: { type: 'image/webp', membersOnly: true } });
    expect(COPY.equals((got as { bytes: Buffer }).bytes)).toBe(true);
  });
  it.each([
    [Code.NotFound, { kind: 'not_found' }],
    [Code.PermissionDenied, { kind: 'not_found' }],
    [Code.Unauthenticated, { kind: 'not_found' }],
    [Code.ResourceExhausted, { kind: 'busy' }],
  ])('answers code %s with %j', async (code, expected) => {
    // eslint-disable-next-line require-yield
    expect(await giving({ previewPicture: async function* () { throw new ConnectError('x', code); } })).toEqual(expected);
  });
  it('is unavailable when the API is, and is not asked for by an id that is none', async () => {
    // eslint-disable-next-line require-yield
    await expect(giving({ previewPicture: async function* () { throw new ConnectError('x', Code.Internal); } })).rejects.toBeInstanceOf(ApiUnavailable);
    expect(await (await pictures({})).api.copy(OFFICER, 'nonsense', '512', options)).toEqual({ kind: 'not_found' });
  });
});

describe('the connection of the pictures themselves', () => {
  it('is another than the pages\' calls have: a set is read on whatever becomes of an upload', async () => {
    let answer: (() => void) | undefined;
    const { api, over } = await pictures({
      getPictureSet: async () => (await new Promise<void>((resolve) => (answer = resolve)), { working: { versionId: 'v' } }),
      addPicture: () => new Promise(() => {}),
      // eslint-disable-next-line require-yield
      previewPicture: async function* () { throw new ConnectError('x', Code.NotFound); },
    });
    const set = api.set(OFFICER, SET);
    await vi.waitFor(() => expect(answer).toBeDefined());
    const upload = api.add(OFFICER, SET, FILE).catch((e: unknown) => e);
    await vi.waitFor(() => expect(over['AddPicture']).toBeDefined());
    await api.copy(OFFICER, PICTURE, '512', { known: undefined, signal: undefined, room: () => true });
    expect(over['PreviewPicture']).toBe(over['AddPicture']);
    over['AddPicture']!.destroy();
    expect(await upload).toBeInstanceOf(NotConfirmed);
    answer!();
    expect((await set).working?.versionId).toBe('v');
  });
});

describe('taking a picture down', () => {
  it.each([
    ['asked', PictureRemovalReason.ASKED],
    ['no_yes', PictureRemovalReason.NO_YES],
    ['private_detail', PictureRemovalReason.PRIVATE_DETAIL],
    ['rights', PictureRemovalReason.RIGHTS],
    ['wrong_picture', PictureRemovalReason.WRONG_PICTURE],
    ['other', PictureRemovalReason.OTHER],
  ] as const)('goes over the wire as the officer, for this picture, with the reason: %s', async (reason, expected) => {
    const got: unknown[] = [];
    const { api, headers } = await pictures({ takeDownPicture: (req) => (got.push([req.pictureId, req.reason]), {}) });
    expect(await api.takeDown(OFFICER, PICTURE, reason)).toBeUndefined();
    expect(got).toEqual([[PICTURE, expected]]);
    expect(headers[0]!['authorization']).toBe('Bearer officer.tok-en');
  });
  it('knows every reason the API has', () => {
    const all = Object.values(PictureRemovalReason).filter((value) => typeof value === 'number' && value !== PictureRemovalReason.UNSPECIFIED);
    expect(REASONS.map(({ value }) => REMOVAL[value]).sort()).toEqual(all.sort());
  });
  it.each([
    ['no such picture for this officer', new ConnectError('x', Code.NotFound), ApiNotFound],
    ['no reason', new ConnectError('Say why the picture is taken down.', Code.InvalidArgument), EditorRefused],
    ['signed out', new ConnectError('x', Code.Unauthenticated), SignInAgain],
    ['a commit without an answer', new ConnectError('the database did not say whether the change was saved', Code.Unknown), NotConfirmed],
  ])('tells %s', async (_label, error, kind) => {
    const { api } = await pictures({ takeDownPicture: () => Promise.reject(error) });
    await expect(api.takeDown(OFFICER, PICTURE, 'asked')).rejects.toBeInstanceOf(kind);
  });
  it('is not confirmed when the answer never comes, and is not asked for by an id that is none', async () => {
    const { api, over } = await pictures({ takeDownPicture: () => new Promise(() => {}) }, 100);
    await expect(api.takeDown(OFFICER, PICTURE, 'asked')).rejects.toBeInstanceOf(NotConfirmed);
    delete over['TakeDownPicture'];
    await expect(api.takeDown(OFFICER, 'nonsense', 'asked')).rejects.toBeInstanceOf(ApiNotFound);
    expect(over['TakeDownPicture']).toBeUndefined();
  });
});

describe('the client of this environment', () => {
  it('is none without an API or in a public-only build, and fails every call when set up wrongly', async () => {
    const log: string[] = [];
    const from = (env: Record<string, string>, publicOnly = false) => officerPicturesFromEnv(env, { publicOnly, log: (line) => log.push(line) });
    expect(from({})).toBeUndefined();
    expect(from({ API_URL: 'http://api' }, true)).toBeUndefined();
    expect(from({ API_URL: 'http://api' })).toBeDefined();
    const broken = from({ API_URL: 'nonsense' })!;
    for (const call of Object.values(broken) as ((...args: never[]) => Promise<unknown>)[]) await expect(call()).rejects.toBeInstanceOf(ApiUnavailable);
    expect(log).toHaveLength(1);
    expect(officerPicturesApi()).toBe(officerPicturesApi());
  });
});
