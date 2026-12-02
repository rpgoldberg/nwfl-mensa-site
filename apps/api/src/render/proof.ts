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
// exception that always wins (FIX-R5a-1 B-1, A18): the snapshot keeps each
// piece's pin (item and version ids, in order), and every read of it drops the
// pieces and standing pages it no longer prints for that copy, as GetEditionIssue
// reads it now (taken down, or tightened past the copy), with a note. Its
// pictures are the ones the pieces it keeps own, read and printed under the
// image policy now. A frozen edition with no snapshot (frozen before 0040), or
// one whose pins do not match its pieces, is built from its pins, with a note.
//
// The notes (item 23) are a code, a count and, at most, fixed words: never the
// issue's text. They join the render's own warnings (prepare.ts) on the job.
// ============================================================================
import type { EditionRow } from '../content/editions.js';
import type { ExportAudience } from '../newsletter/content-json.js';
import { issueView } from '../newsletter/export.js';
import type { ImageAction } from '../pdf/images.js';
import { loadLens } from '../redaction/lens.js';
import { type BuildDeps, type IssueRenderInput, type Pin, type Pins, inputSha256, issueBuild, issueInputFor, pinOf, printPictures } from './issue-input.js';
import type { RenderImage } from './prepare.js';

export type ProofNoteCode = 'pending' | 'standing-live' | 'no-volume' | 'empty-section' | 'no-snapshot' | 'dropped';

const pinKey = (pin: Pin): string => `${pin.item}/${pin.version}`;
/** The frozen view's pieces need no calendar: a reader of none. */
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
}

/** The sections every issue has (issue-input.ts SECTION_OF_KIND), each named when the proof has nothing in it. */
const NAMED_SECTIONS = ['front', 'article', 'end'] as const;
const FROZEN = new Set(['proof', 'published']);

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

/** A snapshot's pictures: those its pieces own, each its own version's file, read and printed under the policy now. */
async function snapshotPictures(deps: BuildDeps, input: IssueRenderInput, audience: ExportAudience): Promise<RenderImage[]> {
  const owned = [...new Set([...input.standing, ...input.pieces].flatMap((box) => box.pictures))];
  if (owned.length === 0) return [];
  const lens = await loadLens(deps.db, audience, { items: [], versions: [] });
  const action = lens.action('image') as ImageAction;
  if (action === 'hide') return [];
  const { rows } = await deps.db.query<{ id: string; object_key: string; mime_type: string }>(
    `SELECT id, object_key, mime_type FROM stored_file WHERE id = ANY($1::uuid[]) AND version_id IS NOT NULL AND audience = ANY($2::text[]) AND mime_type IN ('image/png', 'image/jpeg')`,
    [owned, audience === 'public' ? ['public'] : ['public', 'members']],
  );
  return printPictures(new Map(rows.map((row) => [row.id, row])), action, deps.readImage);
}

/**
 * What a proof of `edition` renders for `audience`, with its notes. The caller is checked by the RPC (the Editor or the
 * Admin, never a copy wider than their own).
 */
export async function proofOf(deps: BuildDeps, edition: EditionRow, audience: ExportAudience): Promise<Proof> {
  if (FROZEN.has(edition.status)) {
    const { rows } = await deps.db.query<{ input: IssueRenderInput; pins: Pins }>(`SELECT input, pins FROM edition_snapshot WHERE edition_id = $1 AND audience = $2`, [
      edition.id,
      audience,
    ]);
    const snapshot = rows[0];
    const at = Math.floor((edition.frozen_at as Date).getTime() / 1000);
    if (snapshot !== undefined && snapshot.pins.pieces.length === snapshot.input.pieces.length && snapshot.pins.standing.length === snapshot.input.standing.length) {
      // Never the snapshot raw (A18): only the pieces and standing pages the frozen edition prints for this copy now.
      const printable = new Set((await issueView(deps.db, NO_CALENDAR, edition, audience)).rows.map((row) => pinKey(pinOf(row))));
      const printed = <T>(boxes: readonly T[], pins: readonly Pin[]): T[] => boxes.filter((_, i) => printable.has(pinKey(pins[i] as Pin)));
      const input = { ...snapshot.input, standing: printed(snapshot.input.standing, snapshot.pins.standing), pieces: printed(snapshot.input.pieces, snapshot.pins.pieces) };
      const dropped = snapshot.input.standing.length + snapshot.input.pieces.length - input.standing.length - input.pieces.length;
      const notes: ProofNote[] = dropped > 0 ? [{ code: 'dropped', count: dropped }] : [];
      return { input, images: await snapshotPictures(deps, input, audience), creationSeconds: at, notes: [...notes, ...inputNotes(input)] };
    }
    const { built } = await issueBuild(deps, edition, audience);
    return { input: built.input, images: built.images, creationSeconds: built.creationSeconds, notes: [{ code: 'no-snapshot', count: 1 }, ...inputNotes(built.input)] };
  }
  const { built, view } = await issueBuild(deps, edition, audience, 'proof');
  const notes: ProofNote[] = [];
  const pending = view.rows.filter((row) => row.source === 'pending').length;
  const standing = view.rows.filter((row) => row.source === 'standing').length;
  if (pending > 0) notes.push({ code: 'pending', count: pending });
  if (standing > 0) notes.push({ code: 'standing-live', count: standing });
  return { input: built.input, images: built.images, creationSeconds: built.creationSeconds, notes: [...notes, ...inputNotes(built.input)] };
}
