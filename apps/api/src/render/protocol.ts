// ============================================================================
// NEWS-RENDER R0: the wire between the worker and the render sidecar
// (service.ts), one unix-socket connection per render, framed as the PDF
// sidecars' frames are (pdf/engine-protocol.ts encodeFrame, readFrame):
//
//   request = "NRQ1", header {v: 1, issue, creationSeconds, images: [{id, bytes}]},
//             body the images' bytes, one after another, in that order
//   reply   = "NRA1", header {v: 1, kind: "pdf", warnings}, body the PDF; or
//             header {v: 1, kind: "refused", code, warnings, detail?}, no body
//
// A header must be exactly that shape, so nothing else (an environment, a
// path, a credential) can ride along; anything else is a malformed frame,
// and a malformed frame gets no answer. `issue` itself is validated to the
// field by the renderer (prepare.ts) inside the sidecar, which refuses it
// with code "input". The caps bound what either side reads.
// ============================================================================
import { FrameError, type Frame, encodeFrame } from '../pdf/engine-protocol.js';
import { MAX_IMAGES, type RenderImage, type RenderWarning, type WarningCode } from './prepare.js';
import type { RefusalCode, RenderOutcome } from './render.js';

export const RENDER_REQUEST_MAGIC = Buffer.from('NRQ1', 'latin1');
export const RENDER_REPLY_MAGIC = Buffer.from('NRA1', 'latin1');
/**
 * The input: a 10,000-event edition is about 2 MB of JSON and is refused as `limit` by Typst, so 4 MiB is
 * room enough. 16 MiB let one in-cap request exhaust the sidecar's own heap before Typst started (S1).
 */
export const MAX_RENDER_HEADER_BYTES = 4 * 1024 * 1024;
/** All of one render's images together. */
export const MAX_RENDER_BODY_BYTES = 32 * 1024 * 1024;
export const MAX_RENDER_REPLY_HEADER_BYTES = 16 * 1024;
/** The PDF: the output cap (typst.ts DEFAULT_LIMITS). */
export const MAX_RENDER_REPLY_BODY_BYTES = 20 * 1024 * 1024;
const VERSION = 1;
const MAX_DETAIL = 2000;
const WARNING_CODES: readonly WarningCode[] = ['glyph-missing', 'image-refused', 'long-word', 'quote-depth'];
export const REFUSAL_CODES: readonly RefusalCode[] = ['input', 'timeout', 'output', 'limit', 'typst', 'aborted', 'unavailable', 'root', 'busy'];

export interface RenderMessage {
  issue: unknown;
  creationSeconds: number;
  images: RenderImage[];
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const exactly = (value: Json, required: readonly string[], optional: readonly string[] = []): boolean =>
  required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function encodeRenderRequest(message: RenderMessage): Buffer {
  const total = message.images.reduce((sum, image) => sum + image.bytes.byteLength, 0);
  if (total > MAX_RENDER_BODY_BYTES) throw new FrameError('the images are over the body cap');
  const frame = encodeFrame(
    RENDER_REQUEST_MAGIC,
    { v: VERSION, issue: message.issue, creationSeconds: message.creationSeconds, images: message.images.map((image) => ({ id: image.id, bytes: image.bytes.byteLength })) },
    Buffer.concat(message.images.map((image) => image.bytes)),
  );
  // The sidecar would drop it unread and the worker would retry for ever: refused here, as input.
  if (frame.readUInt32BE(4) > MAX_RENDER_HEADER_BYTES) throw new FrameError('the input is over the header cap');
  return frame;
}

export function decodeRenderRequest(frame: Frame): RenderMessage {
  const h = frame.header;
  if (!isRecord(h) || !exactly(h, ['v', 'issue', 'creationSeconds', 'images']) || h['v'] !== VERSION) throw new FrameError('not a render request');
  if (!whole(h['creationSeconds'])) throw new FrameError('the creation time is not a whole number of seconds');
  const listed = h['images'];
  if (!Array.isArray(listed) || listed.length > MAX_IMAGES) throw new FrameError('the images are not a list within the cap');
  let at = 0;
  const images = listed.map((entry: unknown) => {
    if (!isRecord(entry) || !exactly(entry, ['id', 'bytes']) || typeof entry['id'] !== 'string' || entry['id'].length > 64 || !whole(entry['bytes'])) throw new FrameError('an image entry is malformed');
    const bytes = frame.body.subarray(at, at + entry['bytes']);
    at += entry['bytes'];
    return { id: entry['id'], bytes };
  });
  if (at !== frame.body.length) throw new FrameError('the image sizes do not add up to the body');
  return { issue: h['issue'], creationSeconds: h['creationSeconds'], images };
}

export function encodeRenderReply(outcome: RenderOutcome): Buffer {
  if (outcome.kind === 'pdf') return encodeFrame(RENDER_REPLY_MAGIC, { v: VERSION, kind: 'pdf', warnings: outcome.warnings }, outcome.pdf);
  return encodeFrame(RENDER_REPLY_MAGIC, { v: VERSION, kind: 'refused', code: outcome.code, warnings: outcome.warnings, ...(outcome.detail === undefined ? {} : { detail: outcome.detail }) });
}

function warningsOf(value: unknown): RenderWarning[] {
  if (!Array.isArray(value) || value.length > WARNING_CODES.length) throw new FrameError('the warnings are not a list within the cap');
  return value.map((w: unknown) => {
    if (!isRecord(w) || !exactly(w, ['code', 'count'], ['detail']) || !WARNING_CODES.includes(w['code'] as WarningCode) || !whole(w['count'])) throw new FrameError('a warning is malformed');
    if (w['detail'] !== undefined && (typeof w['detail'] !== 'string' || w['detail'].length > MAX_DETAIL)) throw new FrameError('a warning is malformed');
    return { code: w['code'] as WarningCode, count: w['count'], ...(w['detail'] === undefined ? {} : { detail: w['detail'] }) };
  });
}

export function decodeRenderReply(frame: Frame): RenderOutcome {
  const h = frame.header;
  if (!isRecord(h) || h['v'] !== VERSION) throw new FrameError('not a render reply');
  if (h['kind'] === 'pdf' && exactly(h, ['v', 'kind', 'warnings']) && frame.body.length > 0) return { kind: 'pdf', pdf: frame.body, warnings: warningsOf(h['warnings']) };
  if (h['kind'] === 'refused' && exactly(h, ['v', 'kind', 'code', 'warnings'], ['detail']) && frame.body.length === 0 && REFUSAL_CODES.includes(h['code'] as RefusalCode)) {
    const detail = h['detail'];
    if (detail !== undefined && (typeof detail !== 'string' || detail.length > MAX_DETAIL)) throw new FrameError('the detail is over its cap');
    return { kind: 'refused', code: h['code'] as RefusalCode, warnings: warningsOf(h['warnings']), ...(detail === undefined ? {} : { detail }) };
  }
  throw new FrameError('not a render reply');
}
