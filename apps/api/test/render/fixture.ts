// NEWS-RENDER R0: the synthetic fixture edition (issue-render/1, R0's skeleton fields) and a made-up PNG.
// Every name, place and number here is made up; phone numbers are in the fictional 555-01xx range.
import { deflateSync } from 'node:zlib';

export const MASTHEAD_ID = '0b9c6f1e-2a44-4c1d-9e0f-5a1b2c3d4e5f';
export const PHOTO_ID = '7d3e2f10-8b6a-4f5c-a1e2-0c9d8b7a6f54';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes: Buffer): number => {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

/** A solid-colour RGB PNG, `width` x `height`. */
export function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export const images = (): Array<{ id: string; bytes: Buffer }> => [
  { id: MASTHEAD_ID, bytes: solidPng(40, 8, [176, 0, 0]) },
  { id: PHOTO_ID, bytes: solidPng(16, 12, [20, 60, 120]) },
];

type Json = Record<string, unknown>;
export const text = (s: string, extra: Json = {}): Json => ({ type: 'text', text: s, bold: false, italic: false, ...extra });
export const para = (...children: Json[]): Json => ({ type: 'paragraph', children });
export const tree = (...blocks: Json[]): Json => ({ blocks });

/** The synthetic edition: one of every R0 field, members passages inline and in a block, a photo with alt text. */
export function syntheticEdition(): Json {
  return {
    schema: 'issue-render/1',
    audience: 'members',
    edition: {
      masthead: 'Pensa Mensa',
      title: 'February-March 2099',
      volume: 99,
      issueNumber: 1,
      calendarMonths: [{ year: 2099, month: 2 }, { year: 2099, month: 3 }],
      mastheadImage: MASTHEAD_ID,
    },
    standing: [{ tree: tree(para(text('Mensa is a made-up round-table society for this fixture.'))) }],
    offices: [
      { title: 'President', holders: ['Quill Ambersmith'] },
      { title: 'Treasurer', holders: [] },
      { title: 'Editor', holders: ['Rook Tamberline', 'Vesper Okonkwo-Hale'] },
    ],
    pieces: [
      {
        slot: 'front',
        title: 'President’s Report',
        // R5a (PIC-PER-PIECE): the pictures this piece owns; a picture is drawn only where its owner names it.
        pictures: [PHOTO_ID],
        tree: tree(
          { type: 'heading', level: 2, children: [text('A centred first line')] },
          para(text('We met at '), text('the lighthouse', { bold: true }), text(' and '), { type: 'link', href: 'https://example.org/minutes', children: [text('read the minutes')] }, text('.')),
          para(text('Members hear first: '), { type: 'members', children: [text('the members-only aside')] }, text(' and then everyone.')),
          { type: 'list', ordered: true, items: [[para(text('Call to order'))], [para(text('Old business')), { type: 'list', ordered: true, items: [[para(text('Bylaws review'))]] }]] },
          { type: 'image', fileId: PHOTO_ID, alt: 'A blue square standing in for a photograph' },
          { type: 'members', children: [para(text('A members-only block paragraph.'))] },
        ),
      },
      { slot: 'column', title: 'Regional Column', tree: tree(para(text('Greetings from the made-up region.', { italic: true }))) },
      { slot: 'general', title: 'An Article', tree: tree({ type: 'quote', children: [para(text('A quoted line.'))] }) },
      { slot: 'end', title: 'Bylaws Excerpt', tree: tree(para(text('Article I. The name is made up.'))) },
    ],
    treasurer: { period: 'January 2099', beginningCents: 123456, depositsCents: 5000, checksCents: 7550, endingCents: 120906 },
    events: [
      { date: '2099-02-03', time: '6:00 PM', title: 'Games Night', venue: 'The Copper Kettle', location: '100 Example Street, Fort Walton Beach', phone: '850-555-0142', url: 'https://example.com/games' },
      { date: '2099-02-03', time: '7:30 PM', title: 'Book Talk', venue: 'Library Room', location: 'Niceville', phone: '', url: '' },
      { date: '2099-03-15', time: '11:30 AM', title: 'Lunchers', venue: 'Harbor Diner', location: 'Destin', phone: '850-555-0187', url: '' },
    ],
    puzzle: { tree: tree(para(text('What has keys but opens no locks?'))) },
    ballot: { title: 'Official Ballot', rows: [{ position: 'President', name: 'Quill Ambersmith' }, { position: 'Secretary', name: '' }] },
  };
}
