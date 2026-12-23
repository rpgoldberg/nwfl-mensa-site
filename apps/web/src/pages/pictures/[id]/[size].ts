// A published event picture, in one of its sizes, as this reader may have it now (src/lib/pictures.ts). On request.
import type { APIRoute } from 'astro';
import { currentAnswer } from '../../../../server/answer.mjs';
import { liveData } from '../../../data';
import { readerFor } from '../../../lib/auth/bearer';
import { runtimeDeps } from '../../../lib/auth/flow';
import { pictureRoom } from '../../../lib/picture-room';
import { servePicture } from '../../../lib/pictures';

export const prerender = false;

export const GET: APIRoute = ({ params, locals, request }) =>
  servePicture({ live: liveData(), room: pictureRoom, answer: currentAnswer() }, { id: params['id'], size: params['size'], reader: readerFor(locals.session, runtimeDeps()).reader, person: locals.session?.sub }, request);
export const HEAD = GET;
