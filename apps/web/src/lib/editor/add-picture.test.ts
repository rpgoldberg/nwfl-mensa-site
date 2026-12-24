// One upload from its head to its words, over a real connection that counts what was read of it. No picture is one.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSiteServer } from '../../../server/siteServer.mjs';
import { ApiNotFound, ApiUnavailable } from '../api/client';
import { EditorRefused, NotAllowed, SignInAgain } from '../api/editor';
import { AlreadyInSet, NOT_STORED, PicturesBusy } from '../api/officer-pictures';
import { NotConfirmed } from '../api/saving';
import { type AddOutcome, addPicture, addTo } from './add-picture';
import { MAX_PICTURE_BYTES, UploadPlace } from './picture-upload';

const SET = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const OFFICER = { bearer: 'officer.token' };
const FILE = Buffer.alloc(300_000, 9);
const B = 'made-up';
const formOf = (file: Buffer) => Buffer.concat([Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="picture"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), file, Buffer.from(`\r\n--${B}--\r\n`)]);
const holding = (...ids: string[]) => ({ working: { pictures: ids.map((pictureId) => ({ pictureId, removed: false })) } });

const set = vi.fn();
const add = vi.fn();
const api = { set, add } as never;
let place: UploadPlace;
let server: http.Server;
let outcome: AddOutcome;
let readAtSet = -1;
beforeEach(() => {
  place = new UploadPlace();
  set.mockReset().mockResolvedValue(holding('one'));
  add.mockReset().mockResolvedValue({ pictureId: 'two' });
});
afterEach(() => (server?.closeAllConnections(), server?.close()));

/** Sends `body` as a browser does and gives the page's outcome, and whether the browser could read the answer. */
async function send(body: Buffer, { headers = {} as Record<string, string | number>, signedOut = false, times = { idleMs: 500, wholeMs: 2000 } } = {}) {
  server = http.createServer((req, res) => {
    set.mockImplementation(((given) => (...args: unknown[]) => ((readAtSet = req.socket.bytesRead), given?.(...args)))(set.getMockImplementation()));
    void addPicture({ req, api, reader: signedOut ? undefined : OFFICER, setId: SET, place, times }).then((got) => ((outcome = got), res.end('words')));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const answered = await new Promise<string>((resolve) => {
    const req = http.request({ port: (server.address() as AddressInfo).port, method: 'POST', headers: { 'Content-Type': `multipart/form-data; boundary=${B}`, ...('Transfer-Encoding' in headers ? {} : { 'Content-Length': body.length }), ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d)).on('end', () => resolve(text));
    });
    req.on('error', () => resolve('broken'));
    req.end(body);
  });
  return { answered, outcome };
}

describe('a picture that is taken', () => {
  it('goes to the API as it came, and the place is free again', async () => {
    const { outcome } = await send(formOf(FILE));
    expect(outcome).toEqual({ kind: 'added' });
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.calls[0]!.slice(0, 2)).toEqual([OFFICER, SET]);
    expect((add.mock.calls[0]![2] as Buffer).equals(FILE)).toBe(true);
    expect(place.take()).toBeDefined();
  });
});

describe('a picture on a slow line', () => {
  it('has more time than any other form: the site waits for the rest of it', async () => {
    server = createSiteServer(
      async (_req, res) => {
        outcome = await addTo(res, { api, reader: OFFICER, setId: SET });
        res.end('words');
      },
      { connections: { log: () => undefined, headersMs: 200, requestMs: 200, checkMs: 50 } },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const body = formOf(FILE);
    const status = await new Promise<number | string>((resolve) => {
      const req = http.request({ port, method: 'POST', path: '/officer-area/pictures/x/add', headers: { Origin: `http://localhost:${port}`, Host: `localhost:${port}`, 'Content-Type': `multipart/form-data; boundary=${B}`, 'Content-Length': body.length } }, (res) => resolve(res.resume().statusCode!));
      req.on('error', (e: NodeJS.ErrnoException) => resolve(String(e.code)));
      req.write(body.subarray(0, 1000));
      setTimeout(() => req.end(body.subarray(1000)), 700);
    });
    expect([status, outcome]).toEqual([200, { kind: 'added' }]);
  });
});

describe('what is refused before its body is taken', () => {
  it.each([
    ['a file that is too large', { 'Content-Length': MAX_PICTURE_BYTES + 100_000 }, 413, /larger than 20 MB/],
    ['no length', { 'Transfer-Encoding': 'chunked' }, 411, /could not tell how large/],
    ['another kind of form', { 'Content-Type': 'text/plain' }, 415, /Choose a picture/],
  ])('%s: the API is not even asked', async (_label, headers, status, text) => {
    server?.close();
    const { outcome } = await send(Buffer.from('x'), { headers: headers as Record<string, string | number> });
    expect(outcome).toMatchObject({ kind: 'problem', status, text: expect.stringMatching(text) as string });
    expect(set).not.toHaveBeenCalled();
    expect(place.take()).toBeDefined();
  });

  it('a sign-in that has run out, a set that is full, not theirs, gone, or cannot be read: nothing is sent on, and the officer reads why', async () => {
    const full = holding(...Array.from({ length: 20 }, (_v, i) => `p${i}`));
    const cases: [() => void, { signedOut?: boolean }, object][] = [
      [() => undefined, { signedOut: true }, { kind: 'sign_in' }],
      [() => set.mockRejectedValue(new SignInAgain('x')), {}, { kind: 'sign_in' }],
      [() => set.mockResolvedValue(full), {}, { kind: 'problem', status: 409, text: 'A set holds at most 20 pictures. Start another set for more.' }],
      [() => set.mockRejectedValue(new ApiNotFound('x')), {}, { kind: 'problem', status: 404 }],
      [() => set.mockRejectedValue(new NotAllowed('x')), {}, { kind: 'problem', status: 403 }],
      [() => set.mockRejectedValue(new ApiUnavailable('x')), {}, { kind: 'again', status: 503, text: expect.stringContaining('was not added') as string }],
    ];
    for (const [given, options, expected] of cases) {
      set.mockReset().mockResolvedValue(holding('one'));
      given();
      const { outcome, answered } = await send(formOf(FILE), options);
      server.closeAllConnections();
      server.close();
      expect(outcome).toMatchObject(expected);
      expect(answered).toBe('words');
    }
    expect(add).not.toHaveBeenCalled();
  });

  it('asks about the set before it takes the body', async () => {
    await send(formOf(Buffer.alloc(8 * 1024 * 1024)));
    expect(readAtSet).toBeLessThan(1024 * 1024);
  });

  it('a second picture while one is on its way: "try again", and its body is kept nowhere', async () => {
    const back = place.take()!;
    const { outcome, answered } = await send(formOf(FILE));
    expect(outcome).toEqual({ kind: 'busy', text: 'Another picture is being sent just now. Try again in a minute.' });
    expect(answered).toBe('words');
    expect(add).not.toHaveBeenCalled();
    back();
  });
});

describe('what is refused once it is there', () => {
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), FILE]);
  it.each([
    ['no picture chosen', Buffer.alloc(0), 400, /Choose a picture first/],
    ['an iPhone picture in its own format', heic, 415, /iPhone/],
  ])('%s: the API never sees it', async (_label, file, status, text) => {
    expect((await send(formOf(file))).outcome).toMatchObject({ kind: 'problem', status, text: expect.stringMatching(text) as string });
    expect(add).not.toHaveBeenCalled();
    expect(place.take()).toBeDefined();
  });

  it.each([
    [new EditorRefused('x', 'Moving pictures cannot be used.'), { kind: 'problem', status: 400, text: 'It was not added: Moving pictures cannot be used.' }],
    [new AlreadyInSet('x'), { kind: 'already' }],
    [new PicturesBusy('x'), { kind: 'busy' }],
    [new SignInAgain('x'), { kind: 'sign_in' }],
    [new NotAllowed('x'), { kind: 'problem', status: 403 }],
    [new ApiNotFound('x'), { kind: 'problem', status: 404 }],
    [new ApiUnavailable('x'), { kind: 'again', status: 503 }],
    [new EditorRefused('x', NOT_STORED), { kind: 'again', status: 503, text: 'It was not added: The picture could not be stored just now. Try again in a minute.' }],
  ])('the API says %s', async (error, expected) => {
    add.mockRejectedValue(error);
    expect((await send(formOf(FILE))).outcome).toMatchObject(expected);
    expect(place.take(), 'the place is given back').toBeDefined();
  });

  it('a sender who stops or is too slow: the place is given back, and nothing is sent on', async () => {
    const { outcome } = await send(Buffer.from('--made'), { headers: { 'Content-Length': 5000 }, times: { idleMs: 60, wholeMs: 2000 } });
    expect(outcome).toMatchObject({ kind: 'again', status: 408 });
    expect(add).not.toHaveBeenCalled();
    expect(place.take()).toBeDefined();
  });
});

describe('an answer that is lost', () => {
  it('is looked for: a picture more in the set is the one', async () => {
    add.mockRejectedValue(new NotConfirmed('AddPicture'));
    set.mockResolvedValueOnce(holding('one')).mockResolvedValueOnce(holding('one', 'two'));
    expect((await send(formOf(FILE))).outcome).toEqual({ kind: 'added' });
  });
  it('is not known when nothing is there, or the look fails: look first, and never "it was not added"', async () => {
    add.mockRejectedValue(new NotConfirmed('AddPicture'));
    for (const second of [() => Promise.resolve(holding('one')), () => Promise.reject(new ApiUnavailable('x'))]) {
      set.mockReset().mockResolvedValueOnce(holding('one')).mockImplementationOnce(second);
      expect((await send(formOf(FILE))).outcome).toEqual({ kind: 'unknown' });
      server.closeAllConnections();
      server.close();
    }
  });
});
