import { describe, expect, it, vi } from 'vitest';
import { ApiNotFound, ApiUnavailable } from '../api/client';
import { type EditionSummary, type EditorApi, EditorRefused, NotAllowed, SignInAgain, type SignoffView, VersionChanged } from '../api/editor';
import { CHANGED_TEXT, NOTE_MAX, SIGN_LINKS, central, doneLine, parseSignStep, publishGate, runPublish, runSignStep, shortHash, signCopyLine, signGate, statusLine, turnLine, waitingLines } from './signoff';
import type { ProofView } from '../api/editor';

const ID = 'e0000000-0000-4000-8000-00000000000a';
const REQ = 'r0000000-0000-4000-8000-00000000000b'.replace('r', 'a');
const M = 'a1'.repeat(32);
const P = 'b2'.repeat(32);
const READER = { bearer: 'tok' };
const AT = new Date('2027-01-05T15:00:00Z');
const field = (values: Record<string, string>) => (name: string) => values[name];
const edition: EditionSummary = { id: ID, slug: '2027-02', title: 'February–March 2027', volume: 31, issueNumber: 1, status: 'drafting' };
const request = (extra: Partial<SignoffView> = {}): SignoffView => ({
  id: REQ,
  editionId: ID,
  hashes: { members: M, public: P },
  status: 'open',
  requestedAt: AT,
  toldAt: undefined,
  toldHow: '',
  turns: [],
  ...extra,
});

describe('the sign page (NEWS-RENDER R5b-2)', () => {
  it('says a sign-off copy that is not kept must be built again, never "only the newest three" (RS-1)', () => {
    const copy = (over: Partial<ProofView>): ProofView => ({
      id: 'j',
      audience: 'members',
      status: 'done',
      pages: 2,
      sizeBytes: 10,
      refusal: '',
      warnings: [],
      kept: true,
      outOfDate: false,
      final: false,
      replaced: false,
      createdAt: undefined,
      finishedAt: undefined,
      ...over,
    }) as ProofView;
    expect(signCopyLine(copy({ kept: false }))).toBe('This sign-off copy is no longer kept. Build the sign-off copies again: the Editor asks for the sign-off again.');
    expect(signCopyLine(copy({ kept: false }))).not.toMatch(/newest three/);
    // N-1 (recheck 2): a sign-off copy has its own words in every state; never "proof", never "try again" to the signer.
    expect(signCopyLine(copy({ status: 'queued' }))).toBe('The sign-off copy is being made.');
    expect(signCopyLine(copy({ status: 'refused', refusal: 'typst' }))).toBe('The sign-off copy could not be made. The Editor asks for the sign-off again to build it.');
    expect(signCopyLine(copy({ outOfDate: true }))).toBe('The sign-off copy is out of date: the issue changed since it was made.');
    expect(signCopyLine(copy({}))).toBe('The sign-off copy is ready: 2 pages.');
    expect(signCopyLine(copy({ pages: 1 }))).toBe('The sign-off copy is ready: 1 page.');
    for (const state of [{ status: 'queued' }, { status: 'refused', refusal: 'typst' }, { outOfDate: true }, {}, { kept: false }] as Partial<ProofView>[]) {
      expect(signCopyLine(copy(state))).not.toMatch(/proof|try again/i);
    }
  });

  it('admits the signers, the Editor and the Admin to the sign page, and the Webmaster and the Admin to the publish page', () => {
    for (const groups of [['nwfl-office-member-at-large'], ['nwfl-office-president'], ['nwfl-officers'], ['nwfl-office-editor'], ['nwfl-admin']]) expect(signGate({ groups })).toBe('ok');
    expect(signGate({ groups: ['nwfl-members', 'nwfl-webmaster'] })).toBe('forbidden');
    expect(signGate(undefined)).toBe('sign-in');
    expect(publishGate({ groups: ['nwfl-webmaster'] })).toBe('ok');
    expect(publishGate({ groups: ['nwfl-admin'] })).toBe('ok');
    expect(publishGate({ groups: ['nwfl-officers', 'nwfl-office-editor'] })).toBe('forbidden');
    expect(publishGate(undefined)).toBe('sign-in');
    expect(SIGN_LINKS.download(ID, REQ)).toBe(`/officer-area/issues/${ID}/sign/${REQ}.pdf?download=1`);
  });

  it('says each turn, the status and a decision in words, times in Central', () => {
    expect(central(AT)).toBe('Tue, Jan 5, 9:00 AM Central');
    expect(turnLine({ tier: 1, opensAt: AT, open: true, barred: false, reason: 'holder', hoursAfterTold: 0, waitHours: 72 })).toBe('The Member at Large: may sign now.');
    expect(turnLine({ tier: 2, opensAt: AT, open: true, barred: false, reason: 'stood_aside', hoursAfterTold: 72, waitHours: 72 })).toBe('The President: may sign now (the Member at Large stood aside).');
    expect(turnLine({ tier: 3, opensAt: AT, open: true, barred: false, reason: 'odd', hoursAfterTold: 144, waitHours: 72 })).toBe('Another officer: may sign now (odd).');
    expect(turnLine({ tier: 2, opensAt: undefined, open: false, barred: false, reason: '', hoursAfterTold: 72, waitHours: 72 })).toBe('The President: waits until 72 hours after the Member at Large is told.');
    // S-8: each turn's own hours and the wait come from the database, never a 72 written here.
    expect(turnLine({ tier: 3, opensAt: undefined, open: false, barred: false, reason: '', hoursAfterTold: 144, waitHours: 72 })).toBe('Another officer: waits until 144 hours after the Member at Large is told.');
    expect(turnLine({ tier: 3, opensAt: AT, open: true, barred: false, reason: 'no_answer', hoursAfterTold: 96, waitHours: 48 })).toBe('Another officer: may sign now (no answer in 48 hours).');
    expect(turnLine({ tier: 3, opensAt: AT, open: false, barred: false, reason: 'no_answer', hoursAfterTold: 144, waitHours: 72 })).toBe('Another officer: may sign from Tue, Jan 5, 9:00 AM Central.');
    expect(turnLine({ tier: 2, opensAt: AT, open: true, barred: true, reason: '', hoursAfterTold: 72, waitHours: 72 })).toMatch(/cannot sign this issue as it is/);
    expect(turnLine({ tier: 9, opensAt: undefined, open: false, barred: false, reason: '', hoursAfterTold: 0, waitHours: 72 })).toMatch(/^Turn 9/);
    expect(statusLine(request())).toMatch(/not been recorded as told/);
    expect(statusLine(request({ toldAt: AT }))).toBe('Waiting for the sign-off. The Member at Large was told Tue, Jan 5, 9:00 AM Central.');
    expect(statusLine(request({ status: 'superseded' }))).toBe('Replaced by a newer request.');
    expect(statusLine(request({ decision: { decision: 'signed', tier: 1, reason: 'holder', decidedAt: AT, note: '' } }))).toBe('Signed off by the Member at Large, Tue, Jan 5, 9:00 AM Central.');
    expect(statusLine(request({ decision: { decision: 'sent_back', tier: 3, reason: 'no_answer', decidedAt: undefined, note: 'x' } }))).toBe('Sent back by another officer.');
    expect(statusLine(request({ decision: { decision: 'signed', tier: 7, reason: '', decidedAt: undefined, note: '' } }))).toBe('Signed off by A signer.');
    expect(shortHash(M)).toBe('a1a1a1a1a1a1');
  });

  it('lists the waiting issues for the officer home, and the line after each step', () => {
    expect(waitingLines({ waiting: [{ edition, requestId: REQ, tier: 1 }], rosterNotes: [] })).toEqual([{ text: 'February–March 2027 (Volume 31, Issue 1) waits for your sign-off.', href: SIGN_LINKS.page(ID) }]);
    for (const flag of ['signed', 'sent', 'asked', 'told', 'away', 'published']) expect(doneLine(new URLSearchParams(`${flag}=1`))).toBeDefined();
    expect(doneLine(new URLSearchParams(''))).toBeUndefined();
  });

  it('reads each posted step, and refuses anything else in words', () => {
    const h = { members_hash: M, public_hash: P };
    expect(parseSignStep(field({ step: 'ask', ...h }))).toEqual({ ok: true, value: { step: 'ask', hashes: { members: M, public: P } } });
    expect(parseSignStep(field({ step: 'ask', members_hash: 'x', public_hash: P })).ok).toBe(false);
    expect(parseSignStep(field({ step: 'told', request: REQ, how: 'phone' }))).toEqual({ ok: true, value: { step: 'told', requestId: REQ, how: 'phone' } });
    expect(parseSignStep(field({ step: 'told', request: REQ, how: 'pigeon' }))).toEqual({ ok: false, error: 'Choose how the Member at Large was told.' });
    expect(parseSignStep(field({ step: 'told', request: 'x', how: 'phone' })).ok).toBe(false);
    expect(parseSignStep(field({ step: 'aside' }))).toEqual({ ok: true, value: { step: 'aside' } });
    expect(parseSignStep(field({ step: 'away', until: '2027-02-14' }))).toEqual({ ok: true, value: { step: 'away', until: '2027-02-14' } });
    expect(parseSignStep(field({ step: 'away', until: 'soon' })).ok).toBe(false);
    expect(parseSignStep(field({ step: 'confirm-sign', request: REQ, ...h }))).toEqual({ ok: true, value: { step: 'confirm-sign', requestId: REQ, hashes: { members: M, public: P } } });
    expect(parseSignStep(field({ step: 'sign', request: 'x', ...h })).ok).toBe(false);
    expect(parseSignStep(field({ step: 'back', request: REQ, ...h, note: '  p.2\r\nfix  ' }))).toEqual({ ok: true, value: { step: 'back', requestId: REQ, hashes: { members: M, public: P }, note: 'p.2\nfix' } });
    expect(parseSignStep(field({ step: 'back', request: REQ, ...h, note: ' ' }))).toMatchObject({ ok: false, error: expect.stringMatching(/note is required/) as unknown });
    expect(parseSignStep(field({ step: 'back', request: REQ, ...h, note: 'x'.repeat(NOTE_MAX + 1) }))).toMatchObject({ ok: false });
    expect(parseSignStep(field({ step: 'back', request: 'x', ...h, note: 'n' })).ok).toBe(false);
    expect(parseSignStep(field({ step: 'nope' })).ok).toBe(false);
    expect(parseSignStep(field({})).ok).toBe(false);
  });

  it('decides nothing at a confirm step; runs each other step and goes back to the page with what was done', async () => {
    const api = {
      openSignoff: vi.fn().mockResolvedValue(request()),
      recordSignoffTold: vi.fn().mockResolvedValue(request()),
      declareSignoffAway: vi.fn().mockResolvedValue(undefined),
      signOffEdition: vi.fn().mockResolvedValue(request()),
      sendBackEdition: vi.fn().mockResolvedValue(request()),
    } as unknown as EditorApi;
    const h = { members_hash: M, public_hash: P };
    expect(await runSignStep(api, READER, ID, field({ step: 'confirm-sign', request: REQ, ...h }))).toEqual({ status: 200, confirm: { step: 'confirm-sign', requestId: REQ, hashes: { members: M, public: P } } });
    expect(await runSignStep(api, READER, ID, field({ step: 'confirm-back', request: REQ, ...h, note: 'n' }))).toMatchObject({ status: 200, confirm: { note: 'n' } });
    expect(api.signOffEdition).not.toHaveBeenCalled();
    const page = SIGN_LINKS.page(ID);
    expect(await runSignStep(api, READER, ID, field({ step: 'ask', ...h }))).toEqual({ redirect: `${page}?asked=1` });
    expect(await runSignStep(api, READER, ID, field({ step: 'told', request: REQ, how: 'mail' }))).toEqual({ redirect: `${page}?told=1` });
    expect(await runSignStep(api, READER, ID, field({ step: 'aside' }))).toEqual({ redirect: `${page}?away=1` });
    expect(await runSignStep(api, READER, ID, field({ step: 'away', until: '2027-02-14' }))).toEqual({ redirect: `${page}?away=1` });
    expect(await runSignStep(api, READER, ID, field({ step: 'sign', request: REQ, ...h }))).toEqual({ redirect: `${page}?signed=1` });
    expect(await runSignStep(api, READER, ID, field({ step: 'back', request: REQ, ...h, note: 'Made-up note' }))).toEqual({ redirect: `${page}?sent=1` });
    expect(api.declareSignoffAway).toHaveBeenCalledWith(READER, ID, { until: '2027-02-14' });
    expect(api.sendBackEdition).toHaveBeenCalledWith(READER, REQ, { members: M, public: P }, 'Made-up note');
    expect(await runSignStep(api, undefined, ID, field({ step: 'sign', request: REQ, ...h }))).toEqual({ status: 401, signIn: true });
    expect(await runSignStep(api, READER, ID, field({ step: 'x' }))).toEqual({ status: 400, notice: 'Nothing was changed: Use the buttons on this page.' });
  });

  it('says each refusal in plain words: changed, not yours, refused, gone, signed out, unreachable', async () => {
    const failing = (error: Error) => ({ signOffEdition: vi.fn().mockRejectedValue(error), publishEdition: vi.fn().mockRejectedValue(error) }) as unknown as EditorApi;
    const sign = (error: Error) => runSignStep(failing(error), READER, ID, field({ step: 'sign', request: REQ, members_hash: M, public_hash: P }));
    expect(await sign(new VersionChanged('SignOffEdition'))).toEqual({ status: 409, notice: `Nothing was changed: ${CHANGED_TEXT}` });
    expect(await sign(new NotAllowed('SignOffEdition', 'You asked for this sign-off'))).toEqual({ status: 403, notice: 'Nothing was changed: You asked for this sign-off.' });
    expect(await sign(new NotAllowed('SignOffEdition'))).toEqual({ status: 403, notice: 'Nothing was changed: this step is not yours to take.' });
    expect(await sign(new EditorRefused('SignOffEdition', 'Your turn opens later.'))).toEqual({ status: 409, notice: 'Nothing was changed: Your turn opens later.' });
    expect(await sign(new ApiNotFound('SignOffEdition'))).toEqual({ status: 404, gone: true });
    expect(await sign(new SignInAgain('SignOffEdition'))).toEqual({ status: 401, signIn: true });
    expect(await sign(new ApiUnavailable('SignOffEdition'))).toMatchObject({ status: 503, unavailable: true });
    expect(await runPublish(failing(new EditorRefused('PublishEdition', 'The members final PDF is still being made')), READER, ID, field({ confirm: 'yes' }))).toEqual({
      status: 409,
      notice: 'Nothing was published: The members final PDF is still being made.',
    });
  });

  it('publishes only on its own confirm', async () => {
    const api = { publishEdition: vi.fn().mockResolvedValue(edition) } as unknown as EditorApi;
    expect(await runPublish(api, READER, ID, field({}))).toEqual({ status: 400, notice: 'Nothing was published: use the Publish button.' });
    expect(await runPublish(api, undefined, ID, field({ confirm: 'yes' }))).toEqual({ status: 401, signIn: true });
    expect(await runPublish(api, READER, ID, field({ confirm: 'yes' }))).toEqual({ redirect: `${SIGN_LINKS.publish(ID)}?published=1` });
    expect(api.publishEdition).toHaveBeenCalledTimes(1);
  });
});
