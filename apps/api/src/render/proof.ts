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
// The freeze stores each copy's issue-render/1 input (edition_snapshot, B2(1)),
// whoever freezes: the members copy is kept too, in an officers-only table. A
// FROZEN edition's proof renders that snapshot, so it does not follow what
// changed since (an office's title, an event, a republished piece); its
// pictures are the ones its pieces own in the snapshot, read and printed under
// the image policy now. A frozen edition with no snapshot (frozen before 0040)
// is built from its pins, with a note.
//
// The notes (item 23) are a code, a count and, at most, fixed words: never the
// issue's text. They join the render's own warnings (prepare.ts) on the job.
// ============================================================================
import { createHash } from 'node:crypto';
import type { EditionRow } from '../content/editions.js';
import type { Db } from '../db/pool.js';
import type { ExportAudience } from '../newsletter/content-json.js';
import type { ImageAction } from '../pdf/images.js';
import { loadLens } from '../redaction/lens.js';
import { type BuildDeps, type IssueRenderInput, type RenderPiece, issueBuild, printPictures } from './issue-input.js';
import type { RenderImage } from './prepare.js';

type Queryable = Pick<Db, 'query'>;

export type ProofNoteCode = 'pending' | 'standing-live' | 'no-volume' | 'empty-section' | 'no-snapshot';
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

/** The sections a piece is printed in (issue-input.ts SLOT_OF), each named when the proof has none. */
const NAMED_SLOTS = ['front', 'general', 'end'] as const;
const FROZEN = new Set(['proof', 'published']);

/** The notes any proof's input gives: no volume or issue (A12), and the sections with nothing in them. */
export function inputNotes(input: IssueRenderInput): ProofNote[] {
  const notes: ProofNote[] = [];
  if (input.edition.volume === null || input.edition.issueNumber === null) notes.push({ code: 'no-volume', count: 1 });
  const empty: string[] = NAMED_SLOTS.filter((slot) => !input.pieces.some((piece) => piece.slot === slot));
  if (input.events.length === 0) empty.push('calendar');
  if (empty.length > 0) notes.push({ code: 'empty-section', count: empty.length, detail: empty.join(', ') });
  return notes;
}

/** The input's sha256, as the snapshot keeps it. */
export const inputSha256 = (input: unknown): Buffer => createHash('sha256').update(JSON.stringify(input)).digest();

/**
 * The freeze's snapshot (B2(1)): each copy's issue-render/1 input, built from the edition just frozen (its pins)
 * through that copy's lens, written in the freeze's own transaction. Not a caller's read: the members copy is kept
 * whoever freezes, and only ever read back into an officers-only proof.
 */
export async function snapshotEdition(deps: BuildDeps, edition: EditionRow): Promise<void> {
  for (const audience of ['members', 'public'] as const) {
    const { built } = await issueBuild(deps, edition, audience);
    await deps.db.query(`INSERT INTO edition_snapshot (edition_id, audience, input, input_sha256) VALUES ($1, $2, $3, $4)`, [
      edition.id,
      audience,
      JSON.stringify(built.input),
      inputSha256(built.input),
    ]);
  }
}

/** A snapshot's pictures: those its pieces own, each its own version's file, read and printed under the policy now. */
async function snapshotPictures(deps: BuildDeps, input: IssueRenderInput, audience: ExportAudience): Promise<RenderImage[]> {
  const owned = [...new Set(input.pieces.flatMap((piece: RenderPiece) => piece.pictures ?? []))];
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
    const { rows } = await deps.db.query<{ input: IssueRenderInput }>(`SELECT input FROM edition_snapshot WHERE edition_id = $1 AND audience = $2`, [edition.id, audience]);
    const snapshot = rows[0];
    const at = Math.floor((edition.frozen_at as Date).getTime() / 1000);
    if (snapshot !== undefined) {
      return { input: snapshot.input, images: await snapshotPictures(deps, snapshot.input, audience), creationSeconds: at, notes: inputNotes(snapshot.input) };
    }
    const { built } = await issueBuild(deps, edition, audience);
    return { input: built.input, images: built.images, creationSeconds: built.creationSeconds, notes: [{ code: 'no-snapshot', count: 1 }, ...inputNotes(built.input)] };
  }
  const { built, view } = await issueBuild(deps, edition, audience, { proof: true });
  const notes: ProofNote[] = [];
  const pending = view.rows.filter((row) => row.source === 'pending').length;
  const standing = view.rows.filter((row) => row.source === 'standing').length;
  if (pending > 0) notes.push({ code: 'pending', count: pending });
  if (standing > 0) notes.push({ code: 'standing-live', count: standing });
  return { input: built.input, images: built.images, creationSeconds: built.creationSeconds, notes: [...notes, ...inputNotes(built.input)] };
}
