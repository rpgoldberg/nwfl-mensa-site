// PR2a (NEWS-SITE-ISSUE): "Download the issue file", by a post only (copy=members or copy=public): the
// issue JSON from GetEditionIssue, read once with the person's own token (one export_read row in the API's
// audit), answered as an attachment and never stored (runDownload). A GET answers 405. Not signed in: 303 to
// sign in. Not the Editor or the Admin: 403. An id that is not one: 404. Astro's origin check refuses a
// cross-site post first.
import type { APIRoute } from 'astro';
import { editorApi, editorReader } from '../../../../lib/api/editor';
import { signInFirst } from '../../../../lib/api/page';
import { runtimeDeps } from '../../../../lib/auth/flow';
import { ISSUE_LINKS, issueGate, parseDownload, runDownload } from '../../../../lib/editor/issue';
import { readForm } from '../../../../lib/form';

export const prerender = false;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** One field. */
const FORM_LIMIT = 1024;

const plain = (status: number, text: string, extra: Record<string, string> = {}) =>
  new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store', ...extra } });

/** Only a post downloads. */
export const GET: APIRoute = () => plain(405, 'Use the Download button on the issue page.', { Allow: 'POST' });

export const POST: APIRoute = async ({ params, request, locals }) => {
  const id = params['id'] ?? '';
  const session = locals.session;
  if (!session) return signInFirst(`/sign-in?return=${encodeURIComponent(UUID.test(id) ? ISSUE_LINKS.issue(id) : ISSUE_LINKS.list)}`);
  const gate = issueGate(session);
  if (gate === 'forbidden') return plain(403, 'Only the Newsletter Editor or the Admin can download an issue.');
  if (!UUID.test(id)) return plain(404, 'There is no such issue.');
  const read = await readForm(request, FORM_LIMIT);
  if (!read.ok) return plain(read.status, read.status === 413 ? 'Too large.' : 'Send the form.', read.status === 413 ? { Connection: 'close' } : {});
  const api = editorApi();
  if (api === undefined) return plain(503, 'The site could not reach its records just now. Try again in a few minutes.');
  const { reader } = editorReader(session, runtimeDeps());
  return runDownload(api, reader, id, parseDownload(read.field));
};
