// NEWS-RENDER R5b-2 (A26 S6): a sign-off proof's PDF, as the reader on its page fetches it (or ?download=1, as an
// attachment): read with the person's own token (ContentService ReadProof: the API admits the Editor, the Admin and
// the signers who read the members copy, and audits each read), answered private, no-store. Not signed in: 303 to
// sign in. Nobody the sign page admits: 403. An id that is not one: 404.
import type { APIRoute } from 'astro';
import { editorApi } from '../../../../../lib/api/editor';
import { sessionReader } from '../../../../../lib/api/membership';
import { signInFirst } from '../../../../../lib/api/page';
import { runtimeDeps } from '../../../../../lib/auth/flow';
import { serveProof } from '../../../../../lib/editor/proof';
import { SIGN_LINKS, signGate } from '../../../../../lib/editor/signoff';

export const prerender = false;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const plain = (status: number, text: string) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' } });

export const GET: APIRoute = async ({ params, locals, url }) => {
  const id = params['id'] ?? '';
  const job = params['job'] ?? '';
  const valid = UUID.test(id) && UUID.test(job);
  const session = locals.session;
  if (!session) return signInFirst(`/sign-in?return=${encodeURIComponent(valid ? SIGN_LINKS.proof(id, job) : '/officer-area')}`);
  if (signGate(session) === 'forbidden') return plain(403, 'Only the officers who sign off an issue, the Newsletter Editor and the Admin can read it.');
  if (!valid) return plain(404, 'There is no such copy.');
  const api = editorApi();
  if (api === undefined) return plain(503, 'The site could not reach its records just now. Try again in a few minutes.');
  const { reader } = sessionReader(session, runtimeDeps());
  return serveProof(api, reader, id, job, url.searchParams.get('download') === '1', session.sub);
};
