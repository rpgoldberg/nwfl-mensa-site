// One picture from an officer's form into a set's draft (src/pages/officer-area/pictures/[id]/add.astro), and what the page
// says of it. The page has checked the session, the group and the office before this is called; the origin was checked
// before the page. Then, in this order, and until the last not a byte of the picture is taken:
//
//   1. the head: this one form, its length stated and not over the limit;   2. the officer's token;
//   3. the set, asked of the API as the officer, and its room for one more;   4. the one place of this server;
//   5. the body, into one buffer (picture-upload.ts), and from there to the API.
//
// A refused upload is read away and kept nowhere, so that the browser gets to the words. An answer that is lost is looked
// for here: a picture that was not in the set before is the one.
import type { ServerResponse } from 'node:http';
import { bodyMayTake } from '../../../server/answer.mjs';
import { ApiNotFound, type Reader } from '../api/client';
import { EditorRefused, NotAllowed, SignInAgain } from '../api/editor';
import { AlreadyInSet, NOT_STORED, type OfficerPicturesApi, type PictureSet, PicturesBusy } from '../api/officer-pictures';
import { NotConfirmed } from '../api/saving';
import { FULL, SET_MAX } from './add-picture-limits';
import { type Incoming, UPLOAD_TIMES, type UploadPlace, type UploadRefusal, discard, isHeic, pictureIn, receive, requestOf, statedLength, uploadPlace } from './picture-upload';

const BUSY = 'Another picture is being sent just now. Try again in a minute.';

/** `close`: the rest of the body did not come, so the connection ends with the answer. */
export type AddOutcome =
  | { kind: 'added' | 'already' | 'sign_in' | 'unknown'; close?: true }
  | { kind: 'busy'; text: string; close?: true }
  /** `problem`: refused for what it is. `again`: only the moment refused it, and the same picture may be sent again. */
  | { kind: 'problem' | 'again'; status: number; text: string; close?: true };

const problem = (status: number, text: string): AddOutcome => ({ kind: 'problem', status, text });
const again = (status: number, text: string): AddOutcome => ({ kind: 'again', status, text });
/** The API could not be asked, so the picture was not sent on. */
export const NOT_REACHED = { kind: 'again', status: 503, text: 'It was not added: the site could not reach its records just now. Try again in a few minutes.' } as const;
const REFUSED: Record<UploadRefusal, AddOutcome> = {
  no_length: problem(411, 'The site could not tell how large the picture is, so it was not added. Try another browser.'),
  no_picture: problem(400, 'Choose a picture first, then press Send.'),
  not_the_form: problem(415, 'That was not the form on this page. Choose a picture and press Send.'),
  too_large: problem(413, 'This file is larger than 20 MB, so it was not added. Send a smaller copy of the picture.'),
};
const HEIC = problem(415, 'This is an iPhone picture in a format the site cannot use, so it was not added. Send it to yourself by email in the size "Large", save it from there, and choose that copy.');

/** What a refusal of the API means here; undefined when nobody knows whether the picture was added. */
function refusalOf(error: unknown): AddOutcome | undefined {
  if (error instanceof SignInAgain) return { kind: 'sign_in' };
  if (error instanceof AlreadyInSet) return { kind: 'already' };
  if (error instanceof PicturesBusy) return { kind: 'busy', text: BUSY };
  if (error instanceof EditorRefused) return (error.reason === NOT_STORED ? again : problem)(error.reason === NOT_STORED ? 503 : 400, `It was not added: ${error.reason}`);
  if (error instanceof NotAllowed) return problem(403, 'It was not added: only the office of this set, or the Admin, can add pictures to it.');
  if (error instanceof ApiNotFound) return problem(404, 'It was not added: this set is no longer there.');
  if (error instanceof NotConfirmed) return undefined;
  return NOT_REACHED;
}

const idsOf = (set: PictureSet): Set<string> => new Set((set.working ?? set.live)?.pictures.map((p) => p.pictureId));

export interface AddDeps {
  req: Incoming;
  api: Pick<OfficerPicturesApi, 'set' | 'add'>;
  reader: Reader | undefined;
  setId: string;
  place: UploadPlace;
  times?: typeof UPLOAD_TIMES;
}

export async function addPicture({ req, api, reader, setId, place, times = UPLOAD_TIMES }: AddDeps): Promise<AddOutcome> {
  const refuse = async (outcome: AddOutcome): Promise<AddOutcome> => ((await discard(req)) ? outcome : { ...outcome, close: true });
  const length = statedLength(req.headers);
  if (typeof length !== 'number') return refuse(REFUSED[length]);
  if (reader === undefined) return refuse({ kind: 'sign_in' });
  let before: Set<string>;
  try {
    before = idsOf(await api.set(reader, setId));
  } catch (error) {
    return refuse(refusalOf(error) as AddOutcome);
  }
  if (before.size >= SET_MAX) return refuse(problem(409, FULL));
  const giveBack = place.take();
  if (giveBack === undefined) return refuse({ kind: 'busy', text: BUSY });
  try {
    const body = await receive(req, length, times);
    if (typeof body === 'string') return { ...again(408, 'The picture did not arrive whole, so it was not added. Try again, nearer to your Wi-Fi if you can.'), close: true };
    const file = pictureIn(body, req.headers['content-type']);
    if (typeof file === 'string') return REFUSED[file];
    if (isHeic(file)) return HEIC;
    try {
      await api.add(reader, setId, file);
      return { kind: 'added' };
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal !== undefined) return refusal;
    }
    const now = await api.set(reader, setId).then(idsOf, () => before);
    return { kind: [...now].some((id) => !before.has(id)) ? 'added' : 'unknown' };
  } finally {
    giveBack();
  }
}

/** Whether a picture is on its way just now, for a page that waits for its turn without sending. */
export const placeTaken = (): boolean => uploadPlace.taken;

/** The upload of the request being served (server/answer.mjs has Node's own answer to it, and that its request). */
export function addTo(answer: ServerResponse | undefined, given: Pick<AddDeps, 'api' | 'reader' | 'setId'>): Promise<AddOutcome> {
  if (answer === undefined) return Promise.resolve(again(503, 'It was not added: the site could not read the picture just now. Try again in a few minutes.'));
  // A little more than the page's own time, so that a late picture gets the page's words.
  bodyMayTake(answer, UPLOAD_TIMES.wholeMs + 30_000);
  return addPicture({ ...given, req: requestOf(answer), place: uploadPlace });
}
