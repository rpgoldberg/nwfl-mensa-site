// ============================================================================
// NEWS-RENDER R5a: what the Editor's proof renders, and the freeze's snapshot.
//
// An OPEN edition's proof is built through the audience's lens from its proof
// view (newsletter/export.ts proofItems): its published pieces, the pieces
// picked for it that still wait for approval (S5: in the proof only, never a
// members or public read), and the pages printed in every issue at their live
// version (A15). With no volume or issue number yet, it is built without them
// (A12; the freeze still refuses that).
//
// The freeze builds each copy's issue-render/1 input once, from its pins, and
// that one text is hashed (S11), compared with what the Editor checked, and
// stored (edition_snapshot, B2(1)),
// whoever freezes: the members copy is kept too, in an officers-only table. A
// FROZEN edition's proof renders that snapshot, so it does not follow what
// changed since (an office's title, an event, a republished piece), with one
// exception that always wins: today's redaction (A18, A21). The snapshot keeps
// each box's pin (its item and version, in order), and every read of it:
//   - drops the pieces and standing pages the frozen edition no longer prints
//     for that copy (taken down, or tightened past it), with a note;
//   - rebuilds each one it keeps from its pinned version through the lens as it
//     is now, by the freeze's own build: the snapshot gives a box its place and
//     never its words, so no mark is ever matched against words already
//     withheld, and a lifted mark shows its passage again;
//   - keeps the snapshot's events, less those this copy may no longer have
//     (frozen-events.ts).
// Its pictures are the ones the pieces it keeps own, read and printed under the
// image policy now. Offices, the edition's fields and the figures stay as
// frozen. A frozen edition with no snapshot (frozen before 0040), or one whose
// pins do not match its boxes and events, is built from its pins, with a note.
//
// Each proof has a fingerprint (the sha256 of what it renders), kept on its job:
// a finished proof of a frozen edition is given only while the same build still
// gives it (A21.5, proof-jobs.ts).
//
// The notes (item 23) are a code, a count and, at most, fixed words: never the
// issue's text. They join the render's own warnings (prepare.ts) on the job.
// ============================================================================
import { createHash } from 'node:crypto';
import type { EditionRow } from '../content/editions.js';
import type { ExportAudience } from '../newsletter/content-json.js';
import type { ImageAction } from '../pdf/images.js';
import { keptEvents } from './frozen-events.js';
import { type BuildDeps, type IssueRenderInput, type Pin, type Pins, type Section, type Turn, inputSha256, issueInputFor, placeFor, printPictures, printTurns } from './issue-input.js';
import type { RenderImage } from './prepare.js';

export type ProofNoteCode = 'pending' | 'standing-live' | 'no-volume' | 'empty-section' | 'no-snapshot' | 'dropped' | 'redacted-since' | 'minutes-to-come';

/** COMPOSE C1-5: what an open issue's proof prints where its minutes would go while it has none. Never in a final. */
export const MINUTES_TO_COME = 'Minutes to come.';

const pinKey = (pin: Pin): string => `${pin.item}/${pin.version}`;
/** A snapshot has its own events: the boxes built again from their pins need no calendar. */
const NO_CALENDAR = { calendar: () => Promise.resolve([]) };
export interface ProofNote {
  code: ProofNoteCode;
  count: number;
  detail?: string;
}

export interface Proof {
  input: IssueRenderInput;
  images: RenderImage[];
  creationSeconds: number;
  notes: ProofNote[];
  /** Its fingerprint, kept on its job (A21.5). */
  sha256: Buffer;
  /** Each printed piece's office title, in input.pieces' order ('' when none): for the sign page's list (R5b-2 N-6). */
  pieceOffices: string[];
}

/** The sections every issue has (issue-input.ts SECTION_OF_KIND), each named when the proof has nothing in it. */
const NAMED_SECTIONS = ['front', 'article', 'end'] as const;
const FROZEN = new Set(['proof', 'published']);
export const isFrozen = (edition: Pick<EditionRow, 'status'>): boolean => FROZEN.has(edition.status);

/** The notes any proof's input gives: no volume or issue (A12), and the sections with nothing in them. */
export function inputNotes(input: IssueRenderInput): ProofNote[] {
  const notes: ProofNote[] = [];
  if (input.edition.volume === null || input.edition.issueNumber === null) notes.push({ code: 'no-volume', count: 1 });
  const used = new Set([...input.pieces, ...[input.treasurer, input.membership].filter((table) => table !== null)].map((box) => box.section));
  const empty: string[] = NAMED_SECTIONS.filter((section) => !used.has(section));
  if (input.events.length === 0) empty.push('calendar');
  if (empty.length > 0) notes.push({ code: 'empty-section', count: empty.length, detail: empty.join(', ') });
  return notes;
}

/** One copy of an edition just frozen: its input as the JSON text hashed and kept, that text's sha256, and its pins. */
export interface FrozenCopy {
  text: string;
  sha256: Buffer;
  pins: Pins;
}

/**
 * Each copy of an edition just frozen, built ONCE from its pins (S11, A17, B2(1)), in the freeze's own transaction: what
 * is hashed, compared with the hash the Editor checked and stored on the edition is the very text keepSnapshot keeps.
 * Not a caller's read: the members copy is kept too, and only ever read back into an officers-only proof.
 */
export async function frozenCopies(db: BuildDeps['db'], calendar: BuildDeps['calendar'], edition: EditionRow): Promise<Record<ExportAudience, FrozenCopy>> {
  const copy = async (audience: ExportAudience): Promise<FrozenCopy> => {
    const { input, pins } = await issueInputFor(db, calendar, edition, audience);
    return { text: JSON.stringify(input), sha256: inputSha256(input), pins };
  };
  return { members: await copy('members'), public: await copy('public') };
}

/** The freeze's snapshot (B2(1)): each copy's text, hash and pins, as frozenCopies built them. */
export async function keepSnapshot(db: BuildDeps['db'], editionId: string, copies: Record<ExportAudience, FrozenCopy>): Promise<void> {
  for (const audience of ['members', 'public'] as const) {
    const { text, sha256, pins } = copies[audience];
    await db.query(`INSERT INTO edition_snapshot (edition_id, audience, input, input_sha256, pins) VALUES ($1, $2, $3, $4, $5)`, [editionId, audience, text, sha256, JSON.stringify(pins)]);
  }
}

/** What a proof renders, before its pictures are read. */
interface ProofInput {
  input: IssueRenderInput;
  files: ReadonlyMap<string, PictureFile>;
  imageAction: ImageAction;
  notes: ProofNote[];
  pieceOffices: string[];
  /** COMPOSE C1-7: each standing box's and piece's pin, in the input's order. */
  pins: { standing: Pin[]; pieces: Pin[] };
}

/** Each piece's office title by its pin (the view's roster), '' when it has none. */
const officesOf = (view: { rows: readonly { item_id: string; office_id: string | null }[]; offices: readonly { id: string; title: string }[] }, pins: readonly Pin[]): string[] => {
  const title = new Map(view.rows.map((row) => [row.item_id, view.offices.find((office) => office.id === row.office_id)?.title ?? '']));
  return pins.map((pin) => title.get(pin.item) ?? '');
};

type PictureFile = { object_key: string; mime_type: string };
type Box = IssueRenderInput['pieces'][number] | IssueRenderInput['standing'][number];

/** The snapshot's boxes of one kind as they print now: each from its pin (`now`, built through today's lens) in the place the freeze gave it, or left out. */
function boxesNow<T extends Box>(
  frozen: { boxes: readonly T[]; pins: readonly Pin[] },
  now: { boxes: readonly T[]; pins: readonly Pin[] },
): { boxes: T[]; pins: Pin[]; changed: number } {
  const printed = new Map(now.pins.map((pin, i) => [pinKey(pin), now.boxes[i] as T]));
  const said = (box: T): string => JSON.stringify(['title' in box ? box.title : '', box.tree]);
  let changed = 0;
  const pins: Pin[] = [];
  const boxes = frozen.boxes.flatMap((box, i) => {
    const pin = frozen.pins[i] as Pin;
    const again = printed.get(pinKey(pin));
    if (again === undefined) return [];
    if (said(again) !== said(box)) changed += 1;
    pins.push(pin);
    return [{ ...again, section: box.section, position: box.position, size: box.size }];
  });
  return { boxes, pins, changed };
}

/**
 * NEWS-RENDER R5b-2 (A26 S8): when a frozen edition's sign-off was decided, so its copies never show more than then: the
 * decided_at of the request the freeze PINNED (edition.signoff_request_id, fix round 1 S-1), signed for exactly the pair
 * it was frozen with. Never "the newest request": no later row can move it. Undefined for an open edition or one frozen
 * without a pin (before 0042: A21 as before, today's lens).
 */
export async function signedFloor(db: BuildDeps['db'], edition: Pick<EditionRow, 'id' | 'status'>): Promise<Date | undefined> {
  if (!isFrozen(edition)) return undefined;
  const { rows } = await db.query<{ decided_at: Date }>(
    `SELECT d.decided_at FROM edition e
       JOIN signoff_request r ON r.id = e.signoff_request_id AND r.edition_id = e.id
       JOIN signoff_decision d ON d.request_id = r.id AND d.decision = 'signed'
      WHERE e.id = $1 AND r.members_input_sha256 = e.frozen_members_input_sha256 AND r.public_input_sha256 = e.frozen_public_input_sha256`,
    [edition.id],
  );
  return rows[0]?.decided_at;
}

/**
 * A frozen edition's copy as today's redaction allows it (A18, A21): from its snapshot, else from its pins. Under a
 * sign-off (A26 S8), through the lens that never shows more than at its decided_at.
 */
async function frozenProof(db: BuildDeps['db'], calendar: BuildDeps['calendar'], edition: EditionRow, audience: ExportAudience): Promise<ProofInput> {
  const floor = await signedFloor(db, edition);
  const { rows } = await db.query<{ input: IssueRenderInput; pins: Partial<Pins> }>(`SELECT input, pins FROM edition_snapshot WHERE edition_id = $1 AND audience = $2`, [edition.id, audience]);
  const kept = rows[0]?.input;
  const { standing, pieces, events } = rows[0]?.pins ?? {};
  if (kept === undefined || standing?.length !== kept.standing.length || pieces?.length !== kept.pieces.length || events?.length !== kept.events.length) {
    const { view, input, pins: made, files, imageAction } = await issueInputFor(db, calendar, edition, audience, 'now', floor);
    return { input, files, imageAction, notes: [{ code: 'no-snapshot', count: 1 }, ...inputNotes(input)], pieceOffices: officesOf(view, made.pieces), pins: made };
  }
  // Never the snapshot raw: its boxes are built again from their pins, as the copy reads them now.
  const now = await issueInputFor(db, NO_CALENDAR, edition, audience, 'now', floor);
  const pages = boxesNow({ boxes: kept.standing, pins: standing }, { boxes: now.input.standing, pins: now.pins.standing });
  const printed = boxesNow({ boxes: kept.pieces, pins: pieces }, { boxes: now.input.pieces, pins: now.pins.pieces });
  const input = { ...kept, standing: pages.boxes, pieces: printed.boxes, events: await keptEvents(db, audience, kept.events, events) };
  const size = (issue: IssueRenderInput): number => issue.standing.length + issue.pieces.length + issue.events.length;
  const dropped = size(kept) - size(input);
  const changed = pages.changed + printed.changed;
  const owned = new Set([...input.standing, ...input.pieces].flatMap((box) => box.pictures));
  return {
    input,
    files: new Map([...now.files].filter(([id]) => owned.has(id))),
    imageAction: now.imageAction,
    notes: [...(dropped > 0 ? [{ code: 'dropped' as const, count: dropped }] : []), ...(changed > 0 ? [{ code: 'redacted-since' as const, count: changed }] : []), ...inputNotes(input)],
    pieceOffices: officesOf(now.view, printed.pins),
    pins: { standing: pages.pins, pieces: printed.pins },
  };
}

/** The sha256 of what a proof renders: its input, and the policy its pictures are printed under where it has any. */
const fingerprint = ({ input, files, imageAction }: ProofInput): Buffer => createHash('sha256').update(JSON.stringify([files.size === 0 ? null : imageAction, input])).digest();

/** The fingerprint a proof of this frozen edition's copy would have now (A21.5). */
export const frozenFingerprint = async (db: BuildDeps['db'], calendar: BuildDeps['calendar'], edition: EditionRow, audience: ExportAudience): Promise<Buffer> =>
  fingerprint(await frozenProof(db, calendar, edition, audience));

/** An open edition's proof view: what is published, what waits for approval and the pages printed in every issue. */
async function openProof(db: BuildDeps['db'], calendar: BuildDeps['calendar'], edition: EditionRow, audience: ExportAudience): Promise<ProofInput> {
  const { view, input, pins, files, imageAction } = await issueInputFor(db, calendar, edition, audience, 'proof');
  const notes: ProofNote[] = [];
  const pending = view.rows.filter((row) => row.source === 'pending').length;
  const standing = view.rows.filter((row) => row.source === 'standing').length;
  if (pending > 0) notes.push({ code: 'pending', count: pending });
  if (standing > 0) notes.push({ code: 'standing-live', count: standing });
  const pieceOffices = officesOf(view, pins.pieces);
  // A section that holds only the words below is still named as empty.
  const sections = inputNotes(input);
  // C1-5: no minutes in the proof (none picked, or none this copy may read): the words where they would go, by the rule
  // that places a piece with no place (after every piece of the view: minutes print last). Only here, in an OPEN
  // issue's proof: the freeze's input, the sign-off copies and the finals are built without it.
  if (!view.rows.some((row) => row.kind === 'minutes')) {
    const at = placeFor('minutes', view.items.length, undefined);
    input.pieces.push({
      section: at.section as Section,
      position: at.position,
      size: at.size,
      title: 'Minutes',
      outline: false,
      tree: { blocks: [{ type: 'paragraph', children: [{ type: 'text', text: MINUTES_TO_COME, bold: false, italic: false }] }] },
      pictures: [],
    });
    pieceOffices.push('');
    notes.push({ code: 'minutes-to-come', count: 1 });
  }
  return { input, files, imageAction, notes: [...notes, ...sections], pieceOffices, pins };
}

/**
 * COMPOSE C1-7: where each item prints in the proof of `edition` for `audience`, as proofOf builds it (no pictures read):
 * by item id, its section and its turn there (printTurns). An item the proof does not print is not in it.
 */
export async function proofTurns(db: BuildDeps['db'], calendar: BuildDeps['calendar'], edition: EditionRow, audience: ExportAudience): Promise<Map<string, Turn>> {
  const { input, pins } = await (isFrozen(edition) ? frozenProof : openProof)(db, calendar, edition, audience);
  const turns = printTurns(input);
  const byItem = new Map<string, Turn>();
  pins.standing.forEach((pin, i) => byItem.set(pin.item, turns.standing[i] as Turn));
  pins.pieces.forEach((pin, i) => byItem.set(pin.item, turns.pieces[i] as Turn));
  return byItem;
}

/**
 * What a proof of `edition` renders for `audience`, with its notes. The caller is checked by the RPC (the Editor or the
 * Admin, never a copy wider than their own).
 */
export async function proofOf(deps: BuildDeps, edition: EditionRow, audience: ExportAudience): Promise<Proof> {
  const made = await (isFrozen(edition) ? frozenProof : openProof)(deps.db, deps.calendar, edition, audience);
  const at = edition.frozen_at ?? (deps.now ?? (() => new Date()))();
  return {
    input: made.input,
    images: await printPictures(made.files, made.imageAction, deps.readImage),
    creationSeconds: Math.floor(at.getTime() / 1000),
    notes: made.notes,
    sha256: fingerprint(made),
    pieceOffices: made.pieceOffices,
  };
}
