// NEWS-RENDER R5a: the Editor's proof on the site: its addresses, its warnings and refusals in plain words, the
// Build proof post, and the PDF answered never stored.
import { describe, expect, it } from 'vitest';
import { ApiBusy, ApiNotFound, ApiUnavailable } from '../api/client';
import { type EditorApi, EditorRefused, NotAllowed, type ProofView, SignInAgain } from '../api/editor';
import { sharedFiles } from '../shared-files';
import { FINALS_LINKS, PROOF_LINKS, proofStatusLine, refusalWords, runBuildProof, runRemakeFinals, serveProof, warningWords } from './proof';

const EDITION = 'e0000000-0000-4000-8000-000000000001';
const JOB = 'f0000000-0000-4000-8000-0000000000aa';
const READER = { bearer: 'tok' };

const job = (patch: Partial<ProofView> = {}): ProofView => ({
  id: JOB,
  audience: 'members',
  status: 'done',
  pages: 12,
  sizeBytes: 4321,
  refusal: '',
  warnings: [],
  kept: true,
  outOfDate: false,
  final: false,
  again: false,
  createdAt: undefined,
  finishedAt: undefined,
  ...patch,
});

/** An editor API whose proof calls answer as given; every other call is never made. */
function api(calls: Partial<Pick<EditorApi, 'buildProof' | 'readProof'>>): EditorApi {
  return calls as unknown as EditorApi;
}

describe('PROOF_LINKS', () => {
  it('builds every address from the ids alone', () => {
    expect(PROOF_LINKS.build(EDITION)).toBe(`/officer-area/issues/${EDITION}/proof`);
    expect(PROOF_LINKS.page(EDITION, JOB)).toBe(`/officer-area/issues/${EDITION}/proof/${JOB}`);
    expect(PROOF_LINKS.pdf(EDITION, JOB)).toBe(`/officer-area/issues/${EDITION}/proof/${JOB}.pdf`);
    expect(PROOF_LINKS.download(EDITION, JOB)).toBe(`/officer-area/issues/${EDITION}/proof/${JOB}.pdf?download=1`);
  });
});

describe('warningWords (item 23)', () => {
  it.each([
    [{ code: 'pending', count: 1, detail: '' }, '1 piece in this proof still waits for approval. It is shown here only, and is in no members or public copy until it is approved.'],
    [{ code: 'pending', count: 3, detail: '' }, '3 pieces in this proof still wait for approval. They are shown here only, and are in no members or public copy until they are approved.'],
    [{ code: 'standing-live', count: 2, detail: '' }, 'The 2 pages printed in every issue are shown as they read now. Freezing the issue keeps them as they read then.'],
    [{ code: 'no-volume', count: 1, detail: '' }, 'The volume and issue number are not set yet. Set them on the issue before it is frozen.'],
    [{ code: 'empty-section', count: 3, detail: 'front, article, calendar' }, 'Nothing is in these parts yet: the front pages, the articles, the calendar.'],
    [{ code: 'glyph-missing', count: 2, detail: 'U+1F989 U+6F22' }, '2 characters have no font to print them. Each shows as its code, such as [U+1F989], and the issue cannot be frozen until they are changed: U+1F989 U+6F22.'],
    [{ code: 'image-refused', count: 1, detail: '' }, '1 picture was not drawn. A picture is drawn only from a file of the piece that shows it.'],
    [{ code: 'long-word', count: 4, detail: '' }, '4 very long words were split across lines.'],
    [{ code: 'quote-depth', count: 1, detail: '' }, '1 quote was nested too deeply and is set as plain text.'],
    [{ code: 'no-snapshot', count: 1, detail: '' }, 'This issue was frozen before its contents were kept at the freeze, so this proof shows its pinned pieces as they read now.'],
    // COMPOSE C1-5.
    [{ code: 'minutes-to-come', count: 1, detail: '' }, 'This issue has no minutes yet. This proof prints "Minutes to come" where they go; a frozen issue never does. Freezing it without them needs the box "Print without minutes".'],
    [{ code: 'dropped', count: 1, detail: '' }, '1 piece or event frozen in this issue is left out: it was taken down, is now for fewer readers than this copy, or holds something now withheld.'],
    [{ code: 'dropped', count: 3, detail: '' }, '3 pieces or events frozen in this issue are left out: each was taken down, is now for fewer readers than this copy, or holds something now withheld.'],
    [{ code: 'redacted-since', count: 1, detail: '' }, '1 piece reads differently from when the issue was frozen, because what is withheld from this copy has changed since.'],
    [{ code: 'redacted-since', count: 2, detail: '' }, '2 pieces read differently from when the issue was frozen, because what is withheld from this copy has changed since.'],
    [{ code: 'gate-refused', count: 1, detail: 'withheld' }, 'The site’s check found something in this copy that it must not print, so it was not kept. Tell the Webmaster.'],
    [{ code: 'gate-refused', count: 1, detail: 'unfinished' }, 'The site’s check could not read the printed file, so it was not kept. Tell the Webmaster.'],
    [{ code: 'gate-refused', count: 1, detail: 'active' }, 'The site’s check found something in the printed file that may not be in it (an attachment, a script or an action), so it was not kept. Tell the Webmaster.'],
    [{ code: 'final-tries-spent', count: 3, detail: '' }, 'The site tried 3 times to make this final PDF and could not. It tries again by itself when what this copy prints changes, or now if you ask below.'],
    [{ code: 'something-new', count: 2, detail: 'x' }, 'Something to check in this proof (something-new, 2).'],
  ])('says %o as %j', (warning, words) => {
    expect(warningWords(warning)).toBe(words);
  });

  it('names an empty part it does not know by its code', () => {
    expect(warningWords({ code: 'empty-section', count: 1, detail: 'end, filler' })).toBe('Nothing is in these parts yet: the end pages, filler.');
  });
});

describe('refusalWords and proofStatusLine', () => {
  it.each([
    ['input', 'The issue could not be read for printing.'],
    ['timeout', 'Printing took longer than it may.'],
    ['limit', 'Printing ran past its memory or time limit.'],
    ['output', 'The printed file came out larger than it may be.'],
    ['typst', 'The printer could not make the file.'],
    ['unreadable', 'The printer could not make the file.'],
    ['root', 'The printer could not make the file.'],
    ['unavailable', 'The printer could not be reached.'],
    ['gave_up', 'The printer could not be reached.'],
    ['aborted', 'Printing was stopped.'],
    ['gate', 'The site’s check of the printed file did not pass it.'],
    ['superseded', 'A newer one was asked for before it was printed.'],
    ['other', 'The proof could not be made.'],
  ])('says %s as %j', (code, words) => {
    expect(refusalWords(code)).toBe(words);
  });

  it('says where a proof stands', () => {
    expect(proofStatusLine(job({ status: 'queued' }))).toBe('This proof of the members copy is being built. It takes up to a minute.');
    expect(proofStatusLine(job({ audience: 'public' }))).toBe('This proof of the public copy is ready: 12 pages.');
    expect(proofStatusLine(job({ pages: 1 }))).toBe('This proof of the members copy is ready: 1 page.');
    expect(proofStatusLine(job({ kept: false, outOfDate: true }))).toBe(
      'This proof of the members copy is out of date: the frozen issue no longer prints all that it shows. Build it again.',
    );
    expect(proofStatusLine(job({ kept: false }))).toBe('This proof of the members copy is no longer kept: only the newest three of each copy are. Build a new one.');
    // FIX-R5a-1 N-8: a proof waiting longer than any render takes says the render service may not be running.
    const at = new Date('2035-02-01T12:00:00Z');
    expect(proofStatusLine(job({ status: 'queued', createdAt: new Date('2035-02-01T11:55:01Z') }), at)).toBe('This proof of the members copy is being built. It takes up to a minute.');
    expect(proofStatusLine(job({ status: 'queued', createdAt: new Date('2035-02-01T11:55:00Z') }), at)).toBe(
      'This proof of the members copy has waited 5 minutes or more. The service that prints proofs may not be running yet: tell the Webmaster. It is built once it runs.',
    );
    expect(proofStatusLine(job({ status: 'refused', refusal: 'timeout' }))).toBe('This proof of the members copy could not be made. Printing took longer than it may. Try again; if it happens again, tell the Webmaster.');
  });

  // NEWS-RENDER R5b-1: the stored final PDFs, made by the site at the freeze and again whenever what a copy may print
  // changes; the Editor never builds one.
  it('says where a final PDF stands', () => {
    const final = (patch: Partial<ProofView> = {}) => job({ final: true, ...patch });
    expect(proofStatusLine(final({ status: 'queued' }))).toBe('The final PDF of the members copy is being made. It takes a few minutes.');
    expect(proofStatusLine(final({ status: 'queued', again: true }))).toBe(
      'The final PDF of the members copy is being made again, because what this copy may print has changed since it was made. It takes a few minutes.',
    );
    expect(proofStatusLine(final({ audience: 'public' }))).toBe('The final PDF of the public copy is ready: 12 pages.');
    expect(proofStatusLine(final({ pages: 1, again: true }))).toBe('The final PDF of the members copy is ready: 1 page.');
    expect(proofStatusLine(final({ kept: false, outOfDate: true, again: true }))).toBe(
      'The final PDF of the members copy is out of date and is not given: it is being made again, because what this copy may print has changed.',
    );
    expect(proofStatusLine(final({ kept: false }))).toBe('This final PDF of the members copy was replaced by a newer one.');
    expect(proofStatusLine(final({ status: 'refused', refusal: 'gate' }))).toBe(
      'The final PDF of the members copy could not be kept. The site’s check of the printed file did not pass it. Tell the Webmaster.',
    );
    const at = new Date('2035-02-01T12:00:00Z');
    expect(proofStatusLine(final({ status: 'queued', createdAt: new Date('2035-02-01T11:50:00Z') }), at)).toBe(
      'The final PDF of the members copy has waited 5 minutes or more. The service that prints may not be running yet: tell the Webmaster. It is made once it runs.',
    );
  });
});

describe('runBuildProof', () => {
  it('queues the copy asked and goes to its page', async () => {
    const seen: unknown[] = [];
    const outcome = await runBuildProof(api({ buildProof: async (_as, editionId, audience) => (seen.push([editionId, audience]), job({ status: 'queued' })) }), READER, EDITION, 'public');
    expect(outcome).toEqual({ redirect: PROOF_LINKS.page(EDITION, JOB) });
    expect(seen).toEqual([[EDITION, 'public']]);
  });

  it.each([
    [undefined, READER, undefined, { status: 400, notice: 'No proof was built: choose the members copy or the public copy.' }],
    ['members', undefined, undefined, { status: 401, signIn: true }],
    ['members', READER, new SignInAgain('BuildProof'), { status: 401, signIn: true }],
    ['members', READER, new NotAllowed('BuildProof', 'not permitted'), { status: 403, notice: 'No proof was built: only the Newsletter Editor or the Admin can build one, of a copy they may read.' }],
    ['members', READER, new ApiNotFound('BuildProof'), { status: 404, gone: true }],
    ['members', READER, new EditorRefused('BuildProof', 'the issue is too large to build a proof of'), { status: 409, notice: 'No proof was built: the issue is too large to build a proof of.' }],
    ['members', READER, new ApiUnavailable('BuildProof'), { status: 503, unavailable: true, notice: 'No proof was built: the site could not reach its records just now. Try again in a few minutes.' }],
  ] as const)('answers copy %s, reader %o, refusal %o as %o', async (copy, reader, refusal, outcome) => {
    const build = async (): Promise<ProofView> => {
      if (refusal !== undefined) throw refusal;
      return job();
    };
    expect(await runBuildProof(api({ buildProof: build }), reader, EDITION, copy)).toEqual(outcome);
  });
});

// NEWS-RENDER R5b-1 fix round 1 (B-3): "Make the final PDFs again" on the issue page.
describe('runRemakeFinals', () => {
  it('asks for the finals again and goes back to the issue page', async () => {
    const seen: unknown[] = [];
    const outcome = await runRemakeFinals(api({ remakeFinals: async (_as: unknown, editionId: string) => (seen.push(editionId), [job({ final: true, status: 'queued' })]) } as never), READER, EDITION);
    expect(outcome).toEqual({ redirect: `/officer-area/issues/${EDITION}?finals=asked` });
    expect(seen).toEqual([EDITION]);
    expect(FINALS_LINKS.remake(EDITION)).toBe(`/officer-area/issues/${EDITION}/finals`);
  });

  it.each([
    [undefined, undefined, { status: 401, signIn: true }],
    [READER, new SignInAgain('RemakeFinals'), { status: 401, signIn: true }],
    [READER, new NotAllowed('RemakeFinals', 'not permitted'), { status: 403, notice: 'Nothing was asked: only the Newsletter Editor or the Admin can ask for the final PDFs again.' }],
    [READER, new ApiNotFound('RemakeFinals'), { status: 404, gone: true }],
    [READER, new EditorRefused('RemakeFinals', 'the edition is not frozen: it has no final PDFs yet'), { status: 409, notice: 'Nothing was asked: the edition is not frozen: it has no final PDFs yet.' }],
    [READER, new ApiUnavailable('RemakeFinals'), { status: 503, unavailable: true, notice: 'Nothing was asked: the site could not reach its records just now. Try again in a few minutes.' }],
  ] as const)('answers reader %o, refusal %o as %o', async (reader, refusal, outcome) => {
    const remake = async (): Promise<ProofView[]> => {
      if (refusal !== undefined) throw refusal;
      return [];
    };
    expect(await runRemakeFinals(api({ remakeFinals: remake } as never), reader, EDITION)).toEqual(outcome);
  });
});

describe('serveProof', () => {
  const pdf = new Uint8Array([37, 80, 68, 70]);
  const body = () => new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(pdf), c.close()) });

  it('answers the PDF inline, or as an attachment, never stored', async () => {
    const read = api({ readProof: async () => ({ kind: 'pdf', filename: 'proof-2027-02-members.pdf', size: 4, body: body() }) });
    const inline = await serveProof(read, READER, EDITION, JOB, false);
    expect(inline.status).toBe(200);
    expect(Object.fromEntries(inline.headers)).toMatchObject({
      'content-type': 'application/pdf',
      'content-disposition': 'inline; filename="proof-2027-02-members.pdf"',
      'content-length': '4',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    expect(new Uint8Array(await inline.arrayBuffer())).toEqual(pdf);
    expect((await serveProof(read, READER, EDITION, JOB, true)).headers.get('content-disposition')).toBe('attachment; filename="proof-2027-02-members.pdf"');
  });

  it('says to try again in a minute when there is no room for another file, at the API or here', async () => {
    const big = () => new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new Uint8Array(20_000_000)), c.close()) });
    const held: Response[] = [];
    let full: Response | undefined;
    for (let n = 0; n < 10 && !full; n++) {
      const got = await serveProof(api({ readProof: async () => ({ kind: 'pdf', filename: 'x.pdf', size: 20_000_000, body: big() }) }), READER, EDITION, JOB, false);
      if (got.status === 200) held.push(got);
      else full = got;
    }
    for (const res of [full, await serveProof(api({ readProof: () => Promise.reject(new ApiBusy('ReadProof')) }), READER, EDITION, JOB, false)]) {
      expect(res?.status).toBe(503);
      expect(Object.fromEntries(res!.headers)).toMatchObject({ 'retry-after': '30', 'cache-control': 'private, no-store', 'content-type': 'text/plain; charset=utf-8' });
      expect(await res!.text()).toBe('Many people are reading right now. Please try again in a minute.');
    }
    for (const res of held) await res.body!.cancel();
  });

  it('takes its memory while it is read, a copy of its own that does not rest', async () => {
    const before = sharedFiles.held();
    const res = await serveProof(api({ readProof: async () => ({ kind: 'pdf', filename: 'x.pdf', size: 4, body: body() }) }), READER, EDITION, JOB, false);
    expect(sharedFiles.held()).toMatchObject({ copies: before.copies + 1, readers: before.readers + 1 });
    await res.body!.cancel();
    expect(sharedFiles.held()).toEqual(before);
  });

  it('names an odd file by its job', async () => {
    const odd = await serveProof(api({ readProof: async () => ({ kind: 'pdf', filename: '../x"y.pdf', size: 4, body: body() }) }), READER, EDITION, JOB, false);
    expect(odd.headers.get('content-disposition')).toBe(`inline; filename="proof-${JOB}.pdf"`);
  });

  it.each([
    [undefined, { kind: 'not_found' } as const, 401],
    [READER, { kind: 'not_found' } as const, 404],
    [READER, new NotAllowed('ReadProof', 'no'), 403],
    [READER, new EditorRefused('ReadProof', 'this proof is out of date: build it again'), 409],
    [READER, new SignInAgain('ReadProof'), 401],
    [READER, new ApiUnavailable('ReadProof'), 503],
  ])('answers reader %o and %o as %i, never stored', async (reader, answer, status) => {
    const read = api({
      readProof: async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    const response = await serveProof(read, reader, EDITION, JOB, false);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });
});
