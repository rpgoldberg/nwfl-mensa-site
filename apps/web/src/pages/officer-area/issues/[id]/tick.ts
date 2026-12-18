// COMPOSE C1-2: the Editor's tick that the Treasurer's report agrees with the minutes, by a post only (the issue
// page's own form: confirm=yes and the two hashes of what the page compared). The API ticks exactly that, or refuses
// it when the minutes or the report changed since; either way back to the issue page (303), which says what happened.
// A GET answers 405. Not signed in: 303 to sign in. Not the Editor or the Admin: 403. An id that is not one: 404.
// Astro's origin check refuses a cross-site post first.
import type { APIRoute } from 'astro';
import { editorApi, editorReader } from '../../../../lib/api/editor';
import { signInFirst } from '../../../../lib/api/page';
import { runtimeDeps } from '../../../../lib/auth/flow';
import { runTick } from '../../../../lib/editor/checks';
import { ISSUE_LINKS, issueGate } from '../../../../lib/editor/issue';
import { readForm } from '../../../../lib/form';

export const prerender = false;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Three short fields. */
const FORM_LIMIT = 1024;

const plain = (status: number, text: string, extra: Record<string, string> = {}) =>
  new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store', ...extra } });

/** Only a post ticks. */
export const GET: APIRoute = () => plain(405, 'Use the tick on the issue page.', { Allow: 'POST' });

export const POST: APIRoute = async ({ params, request, locals }) => {
  const id = params['id'] ?? '';
  const back = `/sign-in?return=${encodeURIComponent(UUID.test(id) ? ISSUE_LINKS.issue(id) : ISSUE_LINKS.list)}`;
  const session = locals.session;
  if (!session) return signInFirst(back);
  if (issueGate(session) === 'forbidden') return plain(403, 'Only the Newsletter Editor or the Admin can tick this.');
  if (!UUID.test(id)) return plain(404, 'There is no such issue.');
  const read = await readForm(request, FORM_LIMIT);
  if (!read.ok) return plain(read.status, read.status === 413 ? 'Too large.' : 'Send the form.', read.status === 413 ? { Connection: 'close' } : {});
  const api = editorApi();
  if (api === undefined) return plain(503, 'The site could not reach its records just now. Nothing was ticked. Try again in a few minutes.');
  const { reader } = editorReader(session, runtimeDeps());
  const done = await runTick(api, reader, id, read.field);
  if ('redirect' in done) return new Response(null, { status: 303, headers: { Location: done.redirect, 'Cache-Control': 'private, no-store' } });
  if ('signIn' in done) return signInFirst(`${back}&again=1`);
  return plain(done.status, done.text);
};
