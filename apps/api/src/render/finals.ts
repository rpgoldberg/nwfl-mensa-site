// ============================================================================
// NEWS-RENDER R5b-1: the stored final PDFs of a frozen edition, one per copy
// (members, public), as the API keeps them (0041: render_job kind 'final').
//
// At the freeze, and whenever the keeper (content/finals.ts) finds what a copy
// may print has changed since its final was made, keepFinals queues a final
// for the worker: its input is the frozen copy as proofOf builds it, the
// snapshot read through today's lens (A18, A21: never the snapshot raw), its
// creation time the edition's frozen_at (item 13), and its fingerprint the
// sha256 of what it renders (proof.ts). The worker renders it and passes it
// through the PDF gate with the quotes queued here before it is stored
// (render-job.ts, item 7).
//
// "Would change" (A21.5) is computed as: the fingerprint of the copy as
// proofOf builds it NOW is not the fingerprint the final was queued with. That
// input holds every box rebuilt from its pin through today's lens, every kept
// event (an event that lost only its phone prints without it: A21 rulings), the
// offices, fields and figures as frozen, and the picture policy where it draws
// a picture; so any tightening, loosening (a lifted mark: A25), policy change,
// takedown or erasure that reaches a copy changes it, and nothing else does. A
// final whose fingerprint is not today's is WITHHELD: no read gives it
// (proof-jobs.ts outOfDate), and a new one is queued (B2(2): queue, not
// inline). Its bytes stay until the worker's finish stores the newer one
// (0041; fix round 1, B-2): the API never lets a final go.
//
// The quotes (what a copy must not print; the gate's text check looks for each
// in the PDF):
//   - the passages of every active mark that withholds something from that
//     copy, on the items and events the frozen members copy holds;
//   - for the public copy, the members copy's text the public copy does not
//     hold (members-only pieces, members passages, members events), in runs of
//     at most QUOTE_RUN characters with at least MIN_LETTERS letters or digits;
// and none that the copy's own input holds, folded as the gate folds (a public
// title may also be in a members-only piece). They are computed from the copy
// as it should print, never from what is queued to be printed, so a payload
// built from the wrong copy is refused by the gate.
// ============================================================================
import { randomUUID } from 'node:crypto';
import type { EditionRow } from '../content/editions.js';
import type { ExportAudience } from '../newsletter/content-json.js';
import { FrameError } from '../pdf/engine-protocol.js';
import { loadLens } from '../redaction/lens.js';
import { probeFolded, subjectKey } from '../redaction/render.js';
import { TENANT } from '../redaction/policy.js';
import type { BuildDeps, IssueRenderInput, Pins } from './issue-input.js';
import { type Proof, isFrozen, proofOf } from './proof.js';
import { encodeRenderRequest } from './protocol.js';

type Queryable = BuildDeps['db'];
const COPIES = ['members', 'public'] as const;

/** A quote is a run of at most this many characters of the members copy's text. */
export const QUOTE_RUN = 200;
/** A run with fewer letters and digits than this is not a quote: a word that short is found by chance. */
export const MIN_LETTERS = 8;
/** The gate's own cap (pdf/engine-protocol.ts MAX_QUOTES, 0041's CHECK). */
export const MAX_FINAL_QUOTES = 4096;
/** A final refused for something that says nothing about its input is queued again this long after. */
export const RETRY_AFTER_MS = 15 * 60 * 1000;
/** Refusals that say nothing about the input: queued again (superseded at once, the rest after RETRY_AFTER_MS). */
const RETRIED = new Set(['unavailable', 'gave_up', 'aborted', 'superseded']);

const letters = (value: string): number => (probeFolded(value).match(/[\p{L}\p{N}]/gu) ?? []).length;

/** A text a copy prints: prose (quoted in runs, and only with enough letters to be its own) or an exact string (a URL, a time, a figure as printed, a table's title: quoted whole). */
export interface PrintedText {
  text: string;
  exact: boolean;
}

/** Cents as the template prints them (issue.typ money): dollars grouped, two decimals, below zero in parentheses. */
export function money(cents: number): string {
  const a = Math.abs(cents);
  const s = `${Math.trunc(a / 100).toLocaleString('en-US')}.${String(a % 100).padStart(2, '0')}`;
  return cents < 0 ? `(${s})` : s;
}

type Node = { type?: string; text?: string; href?: string; alt?: string; children?: unknown[]; items?: unknown[][] };

/**
 * Fix round 2 (RB-1, A31): the strings the template (render/issue.typ) prints of itself, classed: `any` copy may carry
 * them (so a members-only text equal to one is no leak), only the `members` copy carries the figure tables', and
 * `notPrinted` are names, paths and keys. The template's own test fails on a string it adds that is not classed here.
 * The PDF's metadata the renderer writes (its title, the author, the producer) is in `any` or built from the input.
 */
export const TEMPLATE_TEXT = {
  any: [
    'Northwest Florida Mensa', 'Executive Committee', 'Vacant', 'and', 'Event Summary List', 'Event Schedule for', ', continued',
    'Volume', ', Issue', 'Volume and issue not set yet', 'This issue holds the election ballot.', 'Mensa Moments', 'Position', 'Name', 'X to select',
    "Members-only passage, in the members' copy.", '(not shown)', 'Part of this text is not shown.',
    'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
    'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Typst',
  ],
  members: [
    "Treasurer's Report", 'Item', 'Amount', 'Beginning balance', 'Deposits', 'Checks and deductions', 'Ending balance',
    'Membership Report', 'Count', 'New members', 'Members who left', 'Total members',
  ],
  notPrinted: [
    'article', 'back', 'bold', 'box', 'column', 'cover', 'en', 'end', 'filler', 'flyer', 'front', 'heading', 'https://', 'image', 'italic', 'large',
    'link', 'list', 'mailto:', 'members', 'membership', 'normal', 'notes', 'outline', 'paragraph', 'piece', 'quote', 'regular', 'semibold', 'small',
    'standing', 'text', 'treasurer', 'us', 'us-letter', '/issue.json', '/img/', '.png', '<title>, continued',
  ],
} as const;

const PLACEHOLDER = "Members-only passage, in the members' copy.";

/** An inline run as the template prints it for the copy (issue.typ inl): a members span is the placeholder in the public copy. */
function inlineText(nodes: readonly unknown[], audience: ExportAudience, exact: PrintedText[]): string {
  return nodes
    .map((raw) => {
      const node = raw as Node;
      if (node.type === 'text') return node.text ?? '';
      if (node.type === 'link') {
        if (typeof node.href === 'string') exact.push({ text: node.href, exact: true });
        return inlineText(node.children ?? [], audience, exact);
      }
      if (node.type === 'members') return audience === 'members' ? inlineText(node.children ?? [], audience, exact) : PLACEHOLDER;
      return '(not shown)';
    })
    .join('');
}

/** Each block as the template prints it for the copy (issue.typ blk), one text per paragraph or heading; link targets and alt texts apart. */
function blockTexts(blocks: readonly unknown[], audience: ExportAudience, out: PrintedText[]): void {
  for (const raw of blocks) {
    const block = raw as Node;
    if (block.type === 'paragraph' || block.type === 'heading') {
      const exact: PrintedText[] = [];
      out.push({ text: inlineText(block.children ?? [], audience, exact), exact: false }, ...exact);
    } else if (block.type === 'list') for (const item of block.items ?? []) blockTexts(item, audience, out);
    else if (block.type === 'quote') blockTexts(block.children ?? [], audience, out);
    else if (block.type === 'image') out.push({ text: block.alt ?? '', exact: true });
    else if (block.type === 'members') {
      if (audience === 'members') blockTexts(block.children ?? [], audience, out);
      else out.push({ text: PLACEHOLDER, exact: false });
    } else out.push({ text: 'Part of this text is not shown.', exact: false });
  }
}

/**
 * Every text a copy's input prints, as the template prints it (fix round 2, RB-1): the masthead, the edition's title
 * and volume line (also the PDF's title); each box's title and each of its blocks (with each link's target and each
 * picture's alt text apart); each event's title, time, venue, place, phone and URL; each office and holder; the
 * Treasurer's and the membership tables (their titles, periods and figures as printed) in the members copy.
 */
export function printedTexts(input: IssueRenderInput): PrintedText[] {
  const prose = (text: string): PrintedText => ({ text, exact: false });
  const exact = (text: string): PrintedText => ({ text, exact: true });
  const ed = input.edition;
  const volno = ed.volume === null || ed.issueNumber === null ? 'Volume and issue not set yet' : `Volume ${ed.volume}, Issue ${ed.issueNumber}`;
  const out: PrintedText[] = [prose(ed.title), prose(ed.masthead), exact(volno), prose(`${ed.masthead}, ${ed.title}, ${volno}`)];
  for (const box of [...input.standing, ...input.pieces]) {
    if ('title' in box) out.push(prose(box.title));
    blockTexts(box.tree.blocks, input.audience, out);
  }
  for (const event of input.events) out.push(prose(event.title), exact(event.time), prose(event.venue), prose(event.location), exact(event.phone), exact(event.url));
  for (const office of input.offices) out.push(prose(office.title), ...office.holders.map(prose));
  if (input.audience === 'members' && input.treasurer !== null) {
    const t = input.treasurer;
    out.push(exact("Treasurer's Report"), prose(t.period), ...[t.beginningCents, t.depositsCents, t.checksCents, t.endingCents].map((cents) => exact(money(cents))));
  }
  if (input.audience === 'members' && input.membership !== null) out.push(exact('Membership Report'), prose(input.membership.period), exact('Total members'));
  return out.map((t) => ({ ...t, text: t.text.trim() })).filter((t) => t.text !== '');
}

/** What a copy legitimately carries, folded: its printed text, the template's strings any copy prints, its metadata. */
function ownText(input: IssueRenderInput): string {
  const own = [...printedTexts(input).map((t) => t.text), ...TEMPLATE_TEXT.any, ...(input.audience === 'members' ? TEMPLATE_TEXT.members : [])];
  return own.map(probeFolded).join('\u0001');
}

/** A text in runs of at most QUOTE_RUN characters, broken at spaces where it can be. */
function runs(value: string): string[] {
  const out: string[] = [];
  let rest = value;
  while (rest.length > QUOTE_RUN) {
    const cut = rest.lastIndexOf(' ', QUOTE_RUN);
    const at = cut > QUOTE_RUN / 2 ? cut : QUOTE_RUN;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  out.push(rest);
  return out;
}

/**
 * What each copy's final must not print (the gate's quotes): each copy's mark passages and, for the public copy, every
 * text the members copy prints that the public copy does not legitimately carry (A31): a text that occurs anywhere in
 * the public copy's own text (its printed text, the template's strings, its metadata) is never a quote.
 */
export function finalQuotes(inputs: Record<ExportAudience, IssueRenderInput>, marks: Record<ExportAudience, readonly string[]>): Record<ExportAudience, string[]> {
  const quotes = (audience: ExportAudience): string[] => {
    const own = ownText(inputs[audience]);
    const candidates = [...marks[audience]];
    if (audience === 'public') {
      for (const t of printedTexts(inputs.members)) {
        if (t.exact) candidates.push(t.text.slice(0, QUOTE_RUN * 10));
        else candidates.push(...runs(t.text).filter((run) => letters(run) >= MIN_LETTERS));
      }
    }
    const kept = [...new Set(candidates.filter((quote) => quote.trim() !== '' && !own.includes(probeFolded(quote))))];
    return kept.slice(0, MAX_FINAL_QUOTES);
  };
  return { members: quotes('members'), public: quotes('public') };
}

/** The passages of the active marks that withhold something from each copy, on the items and events the frozen members copy holds. */
async function markPassages(db: Queryable, editionId: string): Promise<Record<ExportAudience, string[]>> {
  // The freeze writes both copies' snapshots, each with every kind of pin (proof.ts keepSnapshot); keepFinals checked one is there.
  const { pins } = (await db.query<{ pins: Pins }>(`SELECT pins FROM edition_snapshot WHERE edition_id = $1 AND audience = 'members'`, [editionId])).rows[0] as { pins: Pins };
  const boxes = [...pins.standing, ...pins.pieces];
  const events = pins.events;
  const subjects = {
    items: [...new Set(boxes.map((pin) => pin.item))],
    versions: boxes.map((pin) => pin.version),
    series: [...new Set(events.flatMap((pin) => (pin.series === null ? [] : [pin.series])))],
    occurrences: [...new Set(events.flatMap((pin) => (pin.occurrence === null ? [] : [pin.occurrence])))],
  };
  const keys = [
    ...subjects.items.map((id) => subjectKey('content_item', id)),
    ...subjects.series.map((id) => subjectKey('event_series', id)),
    ...subjects.occurrences.map((id) => subjectKey('event_occurrence', id)),
  ];
  const passages = async (audience: ExportAudience): Promise<string[]> => {
    const ids = (await loadLens(db, audience, subjects)).withholding(keys).map((mark) => mark.id);
    if (ids.length === 0) return [];
    const { rows } = await db.query<{ quote: string }>(`SELECT quote FROM redaction_mark WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND quote IS NOT NULL ORDER BY id`, [TENANT, ids]);
    return rows.map((row) => row.quote);
  };
  return { members: await passages('members'), public: await passages('public') };
}

/** Whether a proof can be sent to the renderer: false when its request would be over the protocol's caps (protocol.ts). */
export function fitsRenderer(proof: Pick<Proof, 'input' | 'creationSeconds' | 'images'>): boolean {
  try {
    encodeRenderRequest({ issue: proof.input, creationSeconds: proof.creationSeconds, images: proof.images });
    return true;
  } catch (error) {
    if (error instanceof FrameError) return false;
    throw error;
  }
}

interface FinalRow {
  id: string;
  status: 'queued' | 'done' | 'refused';
  refusal: string | null;
  input_sha256: Buffer;
  finished_at: Date | null;
  kept: boolean;
  asked: boolean;
}

/** At most this many finals are made of a copy for one input, from the newest one the Editor asked for (fix round 1, B-3). */
export const MAX_FINAL_TRIES = 3;

/** Whether a final made from today's input stands for the copy: queued, stored, or refused for its input (or too lately to try again). */
function stands(row: FinalRow, now: Date): boolean {
  if (row.status === 'queued') return true;
  if (row.status === 'done') return row.kept;
  if (!RETRIED.has(row.refusal as string)) return true;
  return row.refusal !== 'superseded' && now.getTime() - (row.finished_at as Date).getTime() < RETRY_AFTER_MS;
}

/** How many finals of one input were tried since the newest asked for (rows newest first, all of one copy). */
export function triesOf(rows: ReadonlyArray<Pick<FinalRow, 'input_sha256' | 'asked'>>, sha256: Buffer): number {
  const since = rows.findIndex((row) => row.asked);
  return (since === -1 ? rows : rows.slice(0, since + 1)).filter((row) => row.input_sha256.equals(sha256)).length;
}

const FINAL_ROWS = `SELECT j.id, j.status, j.refusal, j.input_sha256, j.finished_at, j.asked, p.pdf IS NOT NULL AS kept FROM render_job j JOIN render_payload p ON p.job_id = j.id
  WHERE j.edition_id = $1 AND j.audience = $2 AND j.kind = 'final' ORDER BY j.created_at DESC, j.id DESC`;

export interface KeptFinals {
  /** The copies whose final was queued. */
  queued: ExportAudience[];
  /** The copies whose input was too large to send to the renderer (nothing queued). */
  tooLarge: ExportAudience[];
  /** The copies whose final the site gave up making (MAX_FINAL_TRIES for one input): nothing queued until it changes or is asked for. */
  spent: ExportAudience[];
}

/** What a frozen edition's finals would be made from now: each copy as proofOf builds it, and the gate's quotes. */
export interface FinalsPlan {
  editionId: string;
  made: Record<ExportAudience, Proof>;
  quotes: Record<ExportAudience, string[]>;
}

/**
 * Builds what a frozen edition's finals would be made from now (fix round 1, N-7: no row lock is needed, nor taken).
 * Undefined for an open edition or one with no snapshot.
 */
export async function planFinals(deps: BuildDeps, edition: EditionRow): Promise<FinalsPlan | undefined> {
  if (!isFrozen(edition)) return undefined;
  const { db } = deps;
  if ((await db.query(`SELECT 1 FROM edition_snapshot WHERE edition_id = $1`, [edition.id])).rows.length === 0) return undefined;
  const made: Record<ExportAudience, Proof> = { members: await proofOf(deps, edition, 'members'), public: await proofOf(deps, edition, 'public') };
  const quotes = finalQuotes({ members: made.members.input, public: made.public.input }, await markPassages(db, edition.id));
  return { editionId: edition.id, made, quotes };
}

/**
 * Queues a final of each copy that has none standing for its planned input. The caller holds the edition's row lock
 * (the freeze's, the keeper's or RemakeFinals'), so two runs never queue twice. A copy tried MAX_FINAL_TRIES times for
 * one input is spent; `asked` (the Editor or the Admin asked again) queues it all the same and starts the count again.
 */
export async function queueFinals(db: Queryable, plan: FinalsPlan, options: { now: Date; asked?: readonly ExportAudience[]; copies?: readonly ExportAudience[] }): Promise<KeptFinals> {
  const kept: KeptFinals = { queued: [], tooLarge: [], spent: [] };
  for (const audience of options.copies ?? COPIES) {
    const proof = plan.made[audience];
    const asked = options.asked?.includes(audience) === true;
    const { rows } = await db.query<FinalRow>(FINAL_ROWS, [plan.editionId, audience]);
    const newest = rows.find((row) => row.input_sha256.equals(proof.sha256));
    if (newest !== undefined && stands(newest, options.now)) continue;
    if (!asked && triesOf(rows, proof.sha256) >= MAX_FINAL_TRIES) {
      kept.spent.push(audience);
      continue;
    }
    if (!fitsRenderer(proof)) {
      kept.tooLarge.push(audience);
      continue;
    }
    const id = randomUUID();
    await db.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256, asked) VALUES ($1, $2, 'final', $3, $4, $5)`, [id, plan.editionId, audience, proof.sha256, asked]);
    await db.query(`INSERT INTO render_payload (job_id, input, creation_seconds, image_ids, images, warnings, quotes) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
      id,
      JSON.stringify(proof.input),
      proof.creationSeconds,
      proof.images.map((image) => image.id),
      proof.images.map((image) => Buffer.from(image.bytes)),
      JSON.stringify(proof.notes),
      plan.quotes[audience],
    ]);
    kept.queued.push(audience);
  }
  return kept;
}

/** The freeze's step (its transaction holds the edition's row): plan and queue both finals. */
export async function keepFinals(deps: BuildDeps, edition: EditionRow): Promise<KeptFinals> {
  const plan = await planFinals(deps, edition);
  if (plan === undefined) return { queued: [], tooLarge: [], spent: [] };
  return queueFinals(deps.db, plan, { now: (deps.now ?? (() => new Date()))() });
}
