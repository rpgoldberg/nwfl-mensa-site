// A picture of a set for the officers' pages, published or not: read with the officer's own token (PreviewPicture), through
// the same line and memory as the site's pictures (src/lib/pictures.ts), and kept nowhere. Not signed in: sign in first, as on every officers' address;
// to anybody else there is none.
import type { APIRoute } from 'astro';
import { currentAnswer } from '../../../../../../server/answer.mjs';
import { editorAdmits, editorReader } from '../../../../../lib/api/editor';
import { officerPicturesApi } from '../../../../../lib/api/officer-pictures';
import { signInFirst } from '../../../../../lib/api/page';
import { runtimeDeps } from '../../../../../lib/auth/flow';
import { PICTURE_LINKS } from '../../../../../lib/editor/picture-links';
import { pictureRoom } from '../../../../../lib/picture-room';
import { servePicture } from '../../../../../lib/pictures';

export const prerender = false;

export const GET: APIRoute = ({ params, locals, request }) => {
  const session = locals.session;
  if (!session) return signInFirst(`/sign-in?return=${encodeURIComponent(PICTURE_LINKS.list)}`);
  const api = editorAdmits(session) ? officerPicturesApi() : undefined;
  const { reader } = editorReader(session, runtimeDeps());
  const live = api && reader ? { picture: (id: string, size: Parameters<typeof api.copy>[2], _as: unknown, options: Parameters<typeof api.copy>[3]) => api.copy(reader, id, size, options) } : undefined;
  return servePicture({ live, room: pictureRoom, answer: currentAnswer() }, { id: params['picture'], size: params['size'], reader: reader && { ...reader, enrolee: true }, person: session.sub }, request);
};
export const HEAD = GET;
