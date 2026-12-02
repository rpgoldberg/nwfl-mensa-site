// ============================================================================
// NEWS-RENDER R0: the worker's side of the render sidecar (service.ts), one
// connection per render. NEWS_RENDER_SOCKET names the socket, directly in
// /run/news-render. A sidecar that cannot be asked (its socket missing or not
// a socket, the sidecar dead, hanging up, answering garbage or late) fails
// the render retryably, as the PDF sidecars' transport does
// (pdf/socket-engine.ts askSidecar); a request over the frame caps is refused
// as input without asking. The worker job that calls this is R5's.
// ============================================================================
import { FrameError } from '../pdf/engine-protocol.js';
import { RetryableEngineError } from '../pdf/regenerate.js';
import { askSidecar, inSocketDir } from '../pdf/socket-engine.js';
import { MAX_RENDER_REPLY_BODY_BYTES, MAX_RENDER_REPLY_HEADER_BYTES, RENDER_REPLY_MAGIC, type RenderMessage, decodeRenderReply, encodeRenderRequest } from './protocol.js';
import type { RenderOutcome } from './render.js';

export const RENDER_SOCKET_DIRS: readonly string[] = ['/run/news-render'];
/** A render gets 20 s (typst.ts); the worker waits 10 s more for the reply. */
export const RENDER_SOCKET_TIMEOUT_MS = 30_000;

/** NEWS_RENDER_SOCKET, checked; undefined when unset. Throws for a path not directly in /run/news-render. */
export function renderSocketPath(env: Record<string, string | undefined>, dirs: readonly string[] = RENDER_SOCKET_DIRS): string | undefined {
  const value = env['NEWS_RENDER_SOCKET'];
  if (value === undefined) return undefined;
  if (!inSocketDir(value, dirs)) throw new Error(`NEWS_RENDER_SOCKET must be an absolute path directly in ${dirs.join(' or ')}, in letters, digits and . _ - only`);
  return value;
}

/** A renderer that asks the render sidecar listening on `path`. */
export function socketRender(options: { path: string; timeoutMs?: number }): (message: RenderMessage) => Promise<RenderOutcome> {
  const timeoutMs = options.timeoutMs ?? RENDER_SOCKET_TIMEOUT_MS;
  return async (message) => {
    let frame: Buffer;
    try {
      frame = encodeRenderRequest(message);
    } catch (error) {
      return { kind: 'refused', code: 'input', warnings: [], detail: (error as FrameError).message };
    }
    const reply = await askSidecar(options.path, frame, { what: 'render', magic: RENDER_REPLY_MAGIC, maxHeader: MAX_RENDER_REPLY_HEADER_BYTES, maxBody: MAX_RENDER_REPLY_BODY_BYTES, timeoutMs });
    let outcome: RenderOutcome;
    try {
      outcome = decodeRenderReply(reply);
    } catch (error) {
      throw new RetryableEngineError(`the render sidecar gave no usable reply: ${(error as Error).message}`);
    }
    if (outcome.kind === 'refused' && outcome.code === 'busy') throw new RetryableEngineError(`the render sidecar is busy: ${outcome.detail ?? 'try again'}`);
    return outcome;
  };
}
