// NEWS-RENDER R5a: a proof's PDF, as the reader on its page fetches it (or ?download=1, and only that, as an
// attachment): read with the person's own token (ContentService ReadProof; the API audits each read) and answered
// private, no-store, never kept by a cache (S5: a proof holds pieces still waiting for approval). Not signed in:
// 303 to sign in. Not the Editor or the Admin: 403. An id that is not one: 404.
import type { APIRoute } from 'astro';
import { editorApi, editorReader } from '../../../../../lib/api/editor';
import { signInFirst } from '../../../../../lib/api/page';
import { runtimeDeps } from '../../../../../lib/auth/flow';
import { ISSUE_LINKS, issueGate } from '../../../../../lib/editor/issue';
import { PROOF_LINKS, serveProof } from '../../../../../lib/editor/proof';

export const prerender = false;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const plain = (status: number, text: string) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' } });

export const GET: APIRoute = async ({ params, locals, url }) => {
  const id = params['id'] ?? '';
  const job = params['job'] ?? '';
  const valid = UUID.test(id) && UUID.test(job);
  const session = locals.session;
  if (!session) return signInFirst(`/sign-in?return=${encodeURIComponent(valid ? PROOF_LINKS.page(id, job) : ISSUE_LINKS.list)}`);
  if (issueGate(session) === 'forbidden') return plain(403, 'Only the Newsletter Editor or the Admin can read a proof.');
  if (!valid) return plain(404, 'There is no such proof.');
  const api = editorApi();
  if (api === undefined) return plain(503, 'The site could not reach its records just now. Try again in a few minutes.');
  const { reader } = editorReader(session, runtimeDeps());
  return serveProof(api, reader, id, job, url.searchParams.get('download') === '1', session.sub);
};
