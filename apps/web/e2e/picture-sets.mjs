// @ts-check
// The stand-in API's event picture sets, for the officers' pages (e2e/officer-pictures.spec.ts). The set itself is a piece
// of the publishing workflow (workflow.mjs), which sends, approves and publishes it; its pictures are here. A picture's file
// is not read: whatever arrives whole, and is what its head said, is one drawing in a colour of its own. Everything is made up.
import { Code, ConnectError } from '@connectrpc/connect';
import { createHash, randomUUID } from 'node:crypto';
import { PictureAnswer, PictureNamesRule, PicturePeople, PicturePeopleRule, PictureShownTo, PictureSize } from '../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { drawing } from './drawings.mjs';

/** @typedef {{ sub: string, groups: string[] }} Caller */
/** @typedef {{ id: string, sha: string, facts: any, places: any[], down?: { at: Date, office: string, reason: number } }} Entry */
/** @typedef {import('@connectrpc/connect').HandlerContext} Context */

const EDGES = { [PictureSize.WEBP_512]: 512, [PictureSize.WEBP_1024]: 1024, [PictureSize.WEBP_1600]: 1600, [PictureSize.JPEG_1024]: 1024 };
/** For whom the sets are open, by the people of e2e/idp.mjs: the tests share one stand-in, and the others see it closed. */
export const OPEN_FOR = ['201', '202', '203'].map((n) => `00000000-0000-4000-8000-000000000${n}`);
const PRESIDENT = '11111111-1111-4111-8111-111111111111';
const refuse = (/** @type {string} */ message, code = Code.FailedPrecondition) => new ConnectError(message, code);

/** What one lacks, in some of the API's sentences (apps/api/src/pictures/set.ts). @param {any} f */
function lacks(f) {
  return [
    [!f?.caption, 'Write a caption.'],
    [(f?.altText ?? '').length < 10, 'Describe what the picture shows, in 10 letters or more, for people who cannot see it.'],
    [!f?.people, 'Say whether anyone in it can be recognized.'],
    [f?.people === PicturePeople.NOT_ALL_AGREED, 'Someone in it can be recognized and has not said yes to this use.'],
    [f?.people === PicturePeople.ALL_AGREED && (!f.consentHow || !f.consentOn || !f.consentOfficeId), 'Say how, when and to which office the people in it said yes.'],
    [!f?.names, 'Say whether the caption or the description names anyone.'],
    [!f?.child, 'Say whether a child in it can be recognized.'],
    [f?.child === PictureAnswer.YES, 'A picture in which a child can be recognized is not used.'],
    [!f?.takenAtHome, "Say whether it was taken at someone's home."],
    [!f?.privateDetails, 'Say whether it shows a name badge, a screen, a paper, a house number, a street sign or a car plate.'],
    [!f?.rights, 'Say who took it and that they agree to its use.'],
    [!f?.takenMonth, 'Say in which month it was taken.'],
  ].flatMap(([missing, words]) => (missing ? [String(words)] : []));
}

/**
 * @param {Map<string, any>} items the workflow's pieces
 * @param {(ctx: Context) => Promise<Caller> | Caller} callerOf
 */
export function pictureSets(items, callerOf) {
  /** Each picture's colour, by its id. @type {Map<string, readonly [number, number, number]>} */
  const colours = new Map();
  /** @type {Map<string, Buffer>} */
  const made = new Map();
  let rule = { people: PicturePeopleRule.AGREED_ONLY, names: PictureNamesRule.NONE };
  const ruleFor = (/** @type {Caller} */ caller) => ({ ...rule, setsOpen: OPEN_FOR.includes(caller.sub) });

  const officer = async (/** @type {Context} */ ctx) => {
    const caller = await callerOf(ctx);
    if (!caller.groups.some((g) => g === 'nwfl-officers' || g === 'nwfl-admin' || g === 'nwfl-webmaster')) throw new ConnectError('not permitted', Code.PermissionDenied);
    return caller;
  };
  const load = (/** @type {string} */ id) => {
    const item = items.get(id);
    if (item?.kind !== 'picture_set') throw new ConnectError('item not found', Code.NotFound);
    return item;
  };
  const stamp = (/** @type {Date} */ at) => ({ updatedAt: { seconds: BigInt(Math.floor(at.getTime() / 1000)), nanos: (at.getTime() % 1000) * 1_000_000 } });
  const message = (/** @type {any} */ version) => {
    /** @type {Entry[]} */
    const pictures = version.pictures ?? [];
    return {
      versionId: version.id,
      stamp: stamp(version.updatedAt),
      pictures: pictures.map((p) => ({ pictureId: p.id, facts: p.facts, places: p.places, width: 1600, height: 1067, removed: p.down !== undefined, problems: p.down ? [] : lacks(p.facts), ...(p.down ? { takenDownAt: stamp(p.down.at).updatedAt, takenDownByOfficeId: p.down.office, takenDownReason: p.down.reason } : {}) })),
      problems: pictures.length === 0 ? ['Add at least one picture.'] : [],
    };
  };
  /** The draft, given a time of its own by each change; one that waited is a draft again. @param {any} item @param {Entry[]} pictures */
  const change = (item, pictures) => {
    const version = item.working;
    if (version === undefined) throw refuse('this stand-in changes only a draft');
    version.pictures = pictures;
    version.status = 'draft';
    version.updatedAt = new Date(Math.max(Date.now(), version.updatedAt.getTime() + 1));
    item.updatedAt = version.updatedAt;
    if (item.state === 'ready') item.state = 'draft';
    return version;
  };

  return {
    getPictureRule: async (/** @type {any} */ _req, /** @type {Context} */ ctx) => ({ rule: ruleFor(await officer(ctx)) }),
    setPictureRule: async (/** @type {any} */ req, /** @type {Context} */ ctx) => {
      const caller = await officer(ctx);
      if (!caller.groups.includes('nwfl-admin')) throw new ConnectError('not permitted', Code.PermissionDenied);
      rule = { people: req.people, names: req.names };
      return { rule: ruleFor(caller) };
    },
    getPictureSet: async (/** @type {any} */ req, /** @type {Context} */ ctx) => {
      await officer(ctx);
      const item = load(req.itemId);
      return { ...(item.live ? { live: message(item.live) } : {}), ...(item.working ? { working: message(item.working) } : {}) };
    },
    savePictureSet: async (/** @type {any} */ req, /** @type {Context} */ ctx) => {
      await officer(ctx);
      const item = load(req.itemId);
      const { updatedAt } = stamp(item.working.updatedAt);
      if (req.base?.updatedAt?.seconds !== updatedAt.seconds || req.base.updatedAt.nanos !== updatedAt.nanos) throw refuse('This draft was changed by someone else since you opened it');
      /** @type {Entry[]} */
      const now = item.working.pictures ?? [];
      const next = req.pictures.map((/** @type {any} */ p) => {
        const was = now.find((one) => one.id === p.pictureId);
        if (was === undefined) throw refuse('A picture is not in this set.', Code.InvalidArgument);
        return { ...was, facts: p.facts, places: p.places };
      });
      return { working: message(change(item, next)) };
    },
    addPicture: async (/** @type {AsyncIterable<any>} */ requests, /** @type {Context} */ ctx) => {
      await officer(ctx);
      /** @type {any} */
      let head;
      let size = 0;
      const hash = createHash('sha256');
      for await (const { part } of requests) {
        if (part.case === 'head') head = part.value;
        else if (part.case === 'chunk') {
          size += part.value.length;
          hash.update(part.value);
        }
      }
      const sha = hash.digest('hex');
      if (head === undefined || BigInt(size) !== head.sizeBytes || sha !== Buffer.from(head.sha256).toString('hex')) throw refuse('The picture did not arrive whole.', Code.InvalidArgument);
      const item = load(head.itemId);
      /** @type {Entry[]} */
      const now = item.working?.pictures ?? [];
      if (now.some((p) => p.sha === sha)) throw new ConnectError('already in the set', Code.AlreadyExists);
      const id = randomUUID();
      const byte = (/** @type {number} */ at) => 40 + (Number.parseInt(sha.slice(at, at + 2), 16) % 130);
      colours.set(id, [byte(0), byte(2), byte(4)]);
      change(item, [...now, { id, sha, facts: { shownTo: PictureShownTo.MEMBERS }, places: [] }]);
      return { pictureId: id };
    },
    // Any officer; the office is the President's or none, as only the picture tests come here.
    takeDownPicture: async (/** @type {any} */ req, /** @type {Context} */ ctx) => {
      const caller = await officer(ctx);
      const held = [...items.values()].flatMap((item) => [item.live, item.working]).flatMap((version) => version?.pictures ?? []).filter((p) => p.id === req.pictureId);
      if (held.length === 0) throw new ConnectError('picture not found', Code.NotFound);
      for (const p of held) p.down ??= { at: new Date(), office: caller.groups.includes('nwfl-office-president') ? PRESIDENT : '', reason: req.reason };
      return {};
    },
    previewPicture: async function* (/** @type {any} */ req, /** @type {Context} */ ctx) {
      await officer(ctx);
      const colour = colours.get(req.pictureId);
      const edge = EDGES[/** @type {keyof typeof EDGES} */ (req.size)];
      const down = [...items.values()].some((item) => [item.live, item.working].some((version) => version?.pictures?.some((/** @type {Entry} */ p) => p.id === req.pictureId && p.down)));
      if (colour === undefined || edge === undefined || down) throw new ConnectError('picture not found', Code.NotFound);
      const key = `${colour.join()} ${edge}`;
      const bytes = made.get(key) ?? drawing(edge, Math.round(edge / 1.5), colour);
      made.set(key, bytes);
      yield { part: { case: /** @type {const} */ ('info'), value: { mimeType: 'image/webp', width: edge, height: Math.round(edge / 1.5), sizeBytes: BigInt(bytes.length), sha256: createHash('sha256').update(bytes).digest(), membersOnly: true } } };
      for (let at = 0; at < bytes.length; at += 65_536) yield { part: { case: /** @type {const} */ ('chunk'), value: bytes.subarray(at, at + 65_536) } };
    },
  };
}
