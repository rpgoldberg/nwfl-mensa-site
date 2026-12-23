// One picture on its way in: read from Node's request, past the limit every other body has, with limits of its own.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { FORM_ROOM, MAX_PICTURE_BYTES, UploadPlace, discard, isHeic, pictureIn, receive, statedLength } from './picture-upload';

const B = '----made-up';
const TYPE = `multipart/form-data; boundary=${B}`;
const part = (head: string, data: Buffer | string) => Buffer.concat([Buffer.from(`--${B}\r\n${head}\r\n\r\n`), Buffer.from(data as string), Buffer.from('\r\n')]);
const filePart = (data: Buffer | string, name = 'picture', filename = 'IMG 1.jpg') => part(`Content-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: image/jpeg`, data);
const END = Buffer.from(`--${B}--\r\n`);
const form = (...parts: Buffer[]) => Buffer.concat([...parts, END]);
const PICTURE = Buffer.from(Uint8Array.from({ length: 5000 }, (_v, i) => (i * 7) % 256));

describe('the length a form states', () => {
  const asked = (length: string | undefined, type = TYPE) => statedLength({ 'content-type': type, ...(length === undefined ? {} : { 'content-length': length }) });
  it('is taken up to a picture of 20 MiB and the form around it', () => {
    expect(asked('1')).toBe(1);
    expect(asked(String(MAX_PICTURE_BYTES + FORM_ROOM))).toBe(MAX_PICTURE_BYTES + FORM_ROOM);
    expect(MAX_PICTURE_BYTES).toBe(20 * 1024 * 1024);
  });
  it.each([
    [undefined, TYPE, 'no_length'],
    ['0', TYPE, 'no_picture'],
    ['12x', TYPE, 'no_length'],
    [String(MAX_PICTURE_BYTES + FORM_ROOM + 1), TYPE, 'too_large'],
    ['99999999999999999999', TYPE, 'too_large'],
    ['100', 'application/x-www-form-urlencoded', 'not_the_form'],
    ['100', 'image/jpeg', 'not_the_form'],
    ['100', 'multipart/form-data', 'not_the_form'],
  ])('is refused: %s, %s', (length, type, why) => {
    expect(asked(length, type)).toBe(why);
  });
});

describe('the picture in the form', () => {
  it('is found byte for byte, without a copy, whatever else the form has', () => {
    const body = form(part('Content-Disposition: form-data; name="other"', 'words'), filePart(PICTURE));
    const found = pictureIn(body, TYPE) as Buffer;
    expect(found.equals(PICTURE)).toBe(true);
    expect(found.buffer).toBe(body.buffer);
    expect((pictureIn(form(filePart(PICTURE)), `multipart/form-data; boundary="${B}"`) as Buffer).equals(PICTURE)).toBe(true);
  });
  it('may hold line breaks, dashes and nearly the boundary', () => {
    for (const inside of [`\r\n--${B.slice(0, -1)}x\r\n`, `--${B}`, '\r\n\r\n', `\r\n--${B.slice(0, 5)}`]) {
      const data = Buffer.concat([PICTURE, Buffer.from(inside), PICTURE]);
      expect((pictureIn(form(filePart(data)), TYPE) as Buffer).equals(data), JSON.stringify(inside)).toBe(true);
    }
  });
  it.each([
    ['no file at all', form(part('Content-Disposition: form-data; name="other"', 'words')), 'no_picture'],
    ['a form with nothing chosen', form(filePart('', 'picture', '')), 'no_picture'],
    ['an empty file', form(filePart('')), 'no_picture'],
    ['two pictures', form(filePart(PICTURE), filePart(PICTURE)), 'not_the_form'],
    ['a field by the name that is no file', form(part('Content-Disposition: form-data; name="picture"', 'words')), 'no_picture'],
    ['a file by another name', form(filePart(PICTURE, 'other')), 'no_picture'],
    ['no end', filePart(PICTURE), 'not_the_form'],
    ['cut off in the picture', form(filePart(PICTURE)).subarray(0, 3000), 'not_the_form'],
    ['nothing', Buffer.alloc(0), 'not_the_form'],
    ['words before the first part', Buffer.concat([Buffer.from('hello\r\n'), form(filePart(PICTURE))]), 'not_the_form'],
    ['a head without an end', Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="picture"; filename="${'x'.repeat(9000)}`), 'not_the_form'],
    ['many parts', form(...Array.from({ length: 30 }, () => part('Content-Disposition: form-data; name="other"', 'words')), filePart(PICTURE)), 'not_the_form'],
  ])('is refused with %s', (_label, body, why) => {
    expect(pictureIn(body, TYPE)).toBe(why);
  });
  it('is refused over 20 MiB, though the form around it would fit', () => {
    expect(pictureIn(form(filePart(Buffer.alloc(MAX_PICTURE_BYTES + 1))), TYPE)).toBe('too_large');
    expect(pictureIn(form(filePart(Buffer.alloc(MAX_PICTURE_BYTES))), TYPE)).toBeInstanceOf(Buffer);
  });
});

describe('an iPhone picture in its own format', () => {
  it('is known by its first bytes, whatever its name', () => {
    const brand = (word: string) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${word}`), PICTURE]);
    for (const word of ['heic', 'heix', 'hevc', 'mif1', 'msf1']) expect(isHeic(brand(word)), word).toBe(true);
    for (const other of [brand('avif'), brand('isom'), PICTURE, Buffer.from('ftyp'), Buffer.alloc(0)]) expect(isHeic(other)).toBe(false);
  });
});

describe('the one place of the server', () => {
  it('is given to one at a time, and given back once', () => {
    const place = new UploadPlace();
    const back = place.take()!;
    expect(back).toBeTypeOf('function');
    expect(place.take()).toBeUndefined();
    back();
    const second = place.take();
    expect(second).toBeTypeOf('function');
    back();
    expect(place.take(), 'the first gives back only its own').toBeUndefined();
  });
});

describe('the bytes as they come', () => {
  const servers: http.Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => (s.closeAllConnections(), s.close())));
  it('are given on only when they are as many as stated: the memory held for the rest was never written', async () => {
    const come = (...pieces: number[]) => receive(Readable.from(pieces.map((size) => Buffer.alloc(size, 7))) as unknown as http.IncomingMessage, 100, { idleMs: 1000, wholeMs: 1000 });
    expect(await come(60, 40)).toEqual(Buffer.alloc(100, 7));
    expect(await come(60, 39), 'one too few').toBe('left');
    expect(await come(60, 41), 'one too many').toBe('left');
  });
  /** A server that receives as the page does; the client writes raw. */
  const listen = async (limits: { idleMs: number; wholeMs: number }, length: number) => {
    let done: (value: unknown) => void;
    const result = new Promise((resolve) => (done = resolve));
    const server = http.createServer((req, res) => void receive(req, length, limits).then((got) => (done(got), res.end())));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const socket = net.connect((server.address() as AddressInfo).port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.write(`POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: ${length}\r\n\r\n`);
    return { socket, result };
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('are gathered into one buffer of the stated length, in whatever pieces', async () => {
    const { socket, result } = await listen({ idleMs: 1000, wholeMs: 5000 }, PICTURE.length);
    for (let at = 0; at < PICTURE.length; at += 1300) {
      socket.write(PICTURE.subarray(at, at + 1300));
      await wait(5);
    }
    expect(PICTURE.equals((await result) as Buffer)).toBe(true);
  });
  it('are given up when the sender leaves', async () => {
    const { socket, result } = await listen({ idleMs: 1000, wholeMs: 5000 }, 5000);
    socket.write(PICTURE.subarray(0, 100));
    await wait(30);
    socket.destroy();
    expect(await result).toBe('left');
  });
  it('are given up when nothing more comes, and when it takes too long in all', async () => {
    const silent = await listen({ idleMs: 60, wholeMs: 5000 }, 5000);
    silent.socket.write(PICTURE.subarray(0, 100));
    expect(await silent.result).toBe('slow');
    const slow = await listen({ idleMs: 200, wholeMs: 150 }, 5000);
    const drip = setInterval(() => slow.socket.write('x'), 20);
    expect(await slow.result).toBe('slow');
    clearInterval(drip);
  });
});

describe('a refused upload of an officer', () => {
  it('is read away and kept nowhere, so the answer can be read; one that never ends is not waited for', async () => {
    const read: unknown[] = [];
    const server = http.createServer((req, res) => void discard(req, { most: 3_000_000, wholeMs: 200 }).then((whole) => (read.push(whole), res.end('words'))));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const send = (stated: number, body: Buffer) =>
      new Promise<string>((resolve) => {
        const req = http.request({ port, method: 'POST', headers: { 'Content-Length': stated } }, (res) => {
          let text = '';
          res.on('data', (d) => (text += d)).on('end', () => resolve(text));
        });
        req.on('error', () => resolve('broken'));
        req.write(body);
        if (body.length === stated) req.end();
      });
    expect(await send(2_000_000, Buffer.alloc(2_000_000))).toBe('words');
    expect(await send(2_000_000, Buffer.alloc(10))).toBe('words');
    expect(await send(4_000_000, Buffer.alloc(10))).toBe('words');
    expect(read).toEqual([true, false, false]);
    server.closeAllConnections();
    server.close();
  });
});
