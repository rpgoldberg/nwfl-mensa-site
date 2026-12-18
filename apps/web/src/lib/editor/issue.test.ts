import { describe, expect, it, vi } from 'vitest';
import { ApiNotFound, ApiUnavailable } from '../api/client';
import { type EditionIssue, type EditionSummary, type EditorApi, type EditorItem, EditorRefused, NotAllowed, SignInAgain, VersionChanged } from '../api/editor';
import { ISSUE_LINKS, NO_EDITION, editionChoice, editionLabel, mayPutIssue, parseDownload, parseEdition, parseFreeze, downloadName, EDITION_STATUS_WORDS, frozenLine, issueGate, leftOut, parseSend, pickerOptions, readerAudience, runDownload, runFreeze } from './issue';

const edition = (id: string, extra: Partial<EditionSummary> = {}): EditionSummary => ({
  id,
  slug: '2027-02',
  title: 'February–March 2027',
  volume: 31,
  issueNumber: 1,
  status: 'collecting',
  ...extra,
});
const A = 'e0000000-0000-4000-8000-00000000000a';
const B = 'e0000000-0000-4000-8000-00000000000b';

describe('mayPutIssue (who puts an issue together)', () => {
  it('admits the Editor and the Admin only', () => {
    expect(mayPutIssue(['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'])).toBe(true);
    expect(mayPutIssue(['nwfl-admin'])).toBe(true);
    expect(mayPutIssue(['nwfl-members', 'nwfl-officers', 'nwfl-office-publications'])).toBe(false);
    expect(mayPutIssue(['nwfl-members', 'nwfl-officers', 'nwfl-webmaster'])).toBe(false);
    expect(mayPutIssue(['nwfl-members'])).toBe(false);
    // Another chapter's editor group is not this one.
    expect(mayPutIssue(['mensa-nwfl-office-editor'])).toBe(false);
  });
});

describe('readerAudience', () => {
  it('reads the members issue for a member or an officer, and the public one otherwise', () => {
    expect(readerAudience(['nwfl-members', 'nwfl-office-editor'])).toBe('members');
    expect(readerAudience(['nwfl-officers', 'nwfl-admin'])).toBe('members');
    expect(readerAudience(['nwfl-admin'])).toBe('public');
  });
});

describe('editionChoice (what the picker preselects)', () => {
  it('keeps the edition already chosen while it is open', () => {
    expect(editionChoice([edition(A), edition(B)], B)).toBe(B);
  });

  it('preselects the one open edition when there is exactly one', () => {
    expect(editionChoice([edition(A)], '')).toBe(A);
    expect(editionChoice([edition(A)], 'e0000000-0000-4000-8000-0000000000ff')).toBe(A);
  });

  it('preselects none when there are several or none', () => {
    expect(editionChoice([edition(A), edition(B)], '')).toBe(NO_EDITION);
    expect(editionChoice([], '')).toBe(NO_EDITION);
  });
});

describe('pickerOptions (the edition picker\'s choices)', () => {
  it('offers "Not in an issue yet" and each open edition, the one open edition preselected', () => {
    expect(pickerOptions([edition(A)], '', true)).toEqual([
      { value: NO_EDITION, label: 'Not in an issue yet', checked: false },
      { value: A, label: 'February–March 2027 (Volume 31, Issue 1)', checked: true },
    ]);
    expect(pickerOptions([edition(A), edition(B, { title: 'April–May 2027', volume: 0, issueNumber: 0 })], B, true).map((o) => [o.label, o.checked])).toEqual([
      ['Not in an issue yet', false],
      ['February–March 2027 (Volume 31, Issue 1)', false],
      ['April–May 2027', true],
    ]);
    expect(pickerOptions([edition(A), edition(B)], '', true).map((o) => o.checked)).toEqual([true, false, false]);
  });

  it('leaves out "Not in an issue yet" where it cannot clear the edition (the Approve page, with one chosen)', () => {
    expect(pickerOptions([edition(A), edition(B)], A, false)).toEqual([
      { value: A, label: 'February–March 2027 (Volume 31, Issue 1)', checked: true },
      { value: B, label: 'February–March 2027 (Volume 31, Issue 1)', checked: false },
    ]);
    // An edition chosen that is no longer open: nothing is preselected, so the approver picks one.
    expect(pickerOptions([edition(A), edition(B)], 'e0000000-0000-4000-8000-0000000000ff', false).map((o) => o.checked)).toEqual([false, false]);
  });
});

describe('editionLabel', () => {
  it('names the edition with its volume and issue when set', () => {
    expect(editionLabel(edition(A))).toBe('February–March 2027 (Volume 31, Issue 1)');
    expect(editionLabel(edition(A, { volume: 0, issueNumber: 0 }))).toBe('February–March 2027');
    expect(editionLabel(edition(A, { volume: 31, issueNumber: 0 }))).toBe('February–March 2027 (Volume 31)');
  });
});

const fields = (values: Record<string, string>) => (name: string) => values[name];

describe('parseEdition (the picked edition)', () => {
  it('reads an edition from the list, or none', () => {
    expect(parseEdition(fields({ edition: A }), [edition(A)])).toEqual({ ok: true, editionId: A });
    expect(parseEdition(fields({ edition: NO_EDITION }), [edition(A)])).toEqual({ ok: true, editionId: '' });
    expect(parseEdition(fields({}), [edition(A)])).toEqual({ ok: true, editionId: '' });
  });

  it('refuses an edition not in the list', () => {
    expect(parseEdition(fields({ edition: B }), [edition(A)])).toEqual({ ok: false, error: 'Choose an issue from the list.' });
    expect(parseEdition(fields({ edition: 'next' }), [edition(A)])).toEqual({ ok: false, error: 'Choose an issue from the list.' });
  });

  it('passes an id through when the list could not be read (the API checks it)', () => {
    expect(parseEdition(fields({ edition: B }), undefined)).toEqual({ ok: true, editionId: B });
    expect(parseEdition(fields({ edition: 'next' }), undefined)).toEqual({ ok: false, error: 'Choose an issue from the list.' });
  });
});

describe('parseSend (the Send page\'s post: where it shows, and the issue)', () => {
  it('sends the issue picked with the newsletter ticked', () => {
    expect(parseSend(fields({ website: 'yes', newsletter: 'yes', edition: A }), [edition(A)], true)).toEqual({
      ok: true,
      value: { targets: { website: true, newsletter: true, email: false }, editionId: A },
    });
    expect(parseSend(fields({ website: 'yes', newsletter: 'yes', edition: NO_EDITION }), [edition(A)], true)).toEqual({
      ok: true,
      value: { targets: { website: true, newsletter: true, email: false }, editionId: '' },
    });
  });

  it('sends no issue without the newsletter: unticked, or not allowed for the piece', () => {
    expect(parseSend(fields({ website: 'yes', edition: A }), [edition(A)], true)).toMatchObject({ ok: true, value: { targets: { newsletter: false }, editionId: '' } });
    expect(parseSend(fields({ website: 'yes', newsletter: 'yes', edition: A }), [edition(A)], false)).toMatchObject({ ok: true, value: { targets: { newsletter: false }, editionId: '' } });
  });

  it('refuses no place ticked, and an issue not in the list, each by its field', () => {
    expect(parseSend(fields({ newsletter: 'yes', edition: B }), [edition(A)], true)).toEqual({ ok: false, errors: { edition: 'Choose an issue from the list.' } });
    expect(parseSend(fields({ edition: A }), [edition(A)], true)).toEqual({ ok: false, errors: { targets: 'Tick at least one place to show it.' } });
  });
});

describe('parseFreeze and parseDownload', () => {
  it('freezes only on the confirm field', () => {
    expect(parseFreeze(fields({ confirm: 'yes' }))).toBe(true);
    expect(parseFreeze(fields({ confirm: 'no' }))).toBe(false);
    expect(parseFreeze(fields({}))).toBe(false);
  });

  it('reads the copy to download: members or public', () => {
    expect(parseDownload(fields({ copy: 'members' }))).toBe('members');
    expect(parseDownload(fields({ copy: 'public' }))).toBe('public');
    expect(parseDownload(fields({ copy: 'officers' }))).toBeUndefined();
    expect(parseDownload(fields({}))).toBeUndefined();
  });

  it('names the download by the edition and the copy', () => {
    expect(downloadName(edition(A), 'public')).toBe('issue-2027-02-public.json');
    expect(downloadName(edition(A, { slug: '../x"y' }), 'members')).toBe('issue-x-y-members.json');
  });
});

describe('ISSUE_LINKS', () => {
  it('are under the officer area', () => {
    expect(ISSUE_LINKS.list).toBe('/officer-area/issues');
    expect(ISSUE_LINKS.issue(A)).toBe(`/officer-area/issues/${A}`);
    expect(ISSUE_LINKS.freeze(A)).toBe(`/officer-area/issues/${A}/freeze`);
    expect(ISSUE_LINKS.download(A)).toBe(`/officer-area/issues/${A}/download`);
    expect(ISSUE_LINKS.tick(A)).toBe(`/officer-area/issues/${A}/tick`);
  });
});

describe('issueGate (who the issue pages admit)', () => {
  it('sends the signed-out to sign in, turns away anyone not the Editor or the Admin, admits those two', () => {
    expect(issueGate(undefined)).toBe('sign-in');
    expect(issueGate({ groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-publications'] })).toBe('forbidden');
    expect(issueGate({ groups: ['nwfl-members', 'nwfl-officers', 'nwfl-webmaster'] })).toBe('forbidden');
    expect(issueGate({ groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'] })).toBe('ok');
    expect(issueGate({ groups: ['nwfl-admin'] })).toBe('ok');
  });
});

describe('runDownload (the JSON download, by post)', () => {
  const READER = { bearer: 'editor.tok-en' };
  const ISSUE: EditionIssue = { edition: edition(A), items: [], pending: [], unplaced: [], pinCount: 0, contentJson: '{\n  "audience": "members"\n}', contractVersion: '1', proofs: [], finals: [] };
  const api = (getEditionIssue: EditorApi['getEditionIssue']) => ({ getEditionIssue }) as unknown as EditorApi;

  it('answers the issue JSON as an attachment, never stored, read once for the copy asked', async () => {
    const read = vi.fn().mockResolvedValue(ISSUE);
    const res = await runDownload(api(read), READER, A, 'members');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="issue-2027-02-members.json"');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.text()).toBe(ISSUE.contentJson);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(READER, A, 'members');
  });

  it('asks nothing without a copy or a sign-in, and answers each refusal by its status', async () => {
    const read = vi.fn();
    expect((await runDownload(api(read), READER, A, undefined)).status).toBe(400);
    expect((await runDownload(api(read), undefined, A, 'public')).status).toBe(401);
    expect(read).not.toHaveBeenCalled();
    for (const [error, status] of [
      [new NotAllowed('GetEditionIssue', 'not permitted'), 403],
      [new ApiNotFound('GetEditionIssue'), 404],
      [new SignInAgain('GetEditionIssue'), 401],
      [new ApiUnavailable('GetEditionIssue'), 503],
    ] as const) {
      const res = await runDownload(api(vi.fn().mockRejectedValue(error)), READER, A, 'public');
      expect(res.status).toBe(status);
      expect(res.headers.get('Content-Disposition')).toBeNull();
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    }
  });
});

describe('runFreeze (the confirm page\'s post)', () => {
  const READER = { bearer: 'editor.tok-en' };
  const api = (freezeEdition: EditorApi['freezeEdition']) => ({ freezeEdition }) as unknown as EditorApi;

  const M = 'a1'.repeat(32);
  const P = 'b2'.repeat(32);

  it('freezes only with the confirm field, carrying the hashes the page was given (S11), then goes to the issue saying how many were pinned', async () => {
    const freeze = vi.fn().mockResolvedValue({ pinnedItems: 3 });
    expect(await runFreeze(api(freeze), READER, A, fields({}))).toEqual({ status: 400, notice: 'Nothing was frozen: use the Freeze for print button.' });
    expect(freeze).not.toHaveBeenCalled();
    expect(await runFreeze(api(freeze), READER, A, fields({ confirm: 'yes', members_hash: M, public_hash: P }))).toEqual({ redirect: `${ISSUE_LINKS.issue(A)}?frozen=3` });
    expect(freeze).toHaveBeenCalledWith(READER, A, { members: M, public: P }, false);
  });

  it('COMPOSE C1-6: sends "Print without minutes" only when its box is ticked, and says the refusal of an issue without minutes', async () => {
    const freeze = vi.fn().mockResolvedValue({ pinnedItems: 1 });
    await runFreeze(api(freeze), READER, A, fields({ confirm: 'yes', members_hash: M, public_hash: P, without_minutes: 'yes' }));
    await runFreeze(api(freeze), READER, A, fields({ confirm: 'yes', members_hash: M, public_hash: P, without_minutes: 'on' }));
    expect(freeze.mock.calls.map((call) => call[3])).toEqual([true, false]);
    const refused = 'the issue has no minutes in it, and an issue without minutes is frozen only when "Print without minutes" is ticked on the freeze page';
    expect(await runFreeze(api(vi.fn().mockRejectedValue(new EditorRefused('FreezeEdition', refused))), READER, A, fields({ confirm: 'yes' }))).toEqual({ status: 409, notice: `Nothing was frozen: ${refused}.` });
  });

  it('says plainly that nothing was frozen when the issue changed since the page was opened (S11)', async () => {
    expect(await runFreeze(api(vi.fn().mockRejectedValue(new VersionChanged('FreezeEdition'))), READER, A, fields({ confirm: 'yes', members_hash: M, public_hash: P }))).toEqual({
      status: 409,
      notice: 'Nothing was frozen: the issue changed since this page was opened (a figure or a piece). Look at it again below, then freeze it.',
    });
  });

  it('says each refusal in words, freezing nothing', async () => {
    const yes = fields({ confirm: 'yes' });
    expect(await runFreeze(api(vi.fn()), undefined, A, yes)).toEqual({ status: 401, signIn: true });
    expect(await runFreeze(api(vi.fn().mockRejectedValue(new EditorRefused('FreezeEdition', 'set the volume and issue number before the edition is frozen'))), READER, A, yes)).toEqual({
      status: 409,
      notice: 'Nothing was frozen: set the volume and issue number before the edition is frozen.',
    });
    expect(await runFreeze(api(vi.fn().mockRejectedValue(new NotAllowed('FreezeEdition', 'not permitted'))), READER, A, yes)).toEqual({ status: 403, notice: 'Nothing was frozen: only the Newsletter Editor or the Admin can freeze an issue.' });
    expect(await runFreeze(api(vi.fn().mockRejectedValue(new ApiNotFound('FreezeEdition'))), READER, A, yes)).toEqual({ status: 404, gone: true });
    expect(await runFreeze(api(vi.fn().mockRejectedValue(new SignInAgain('FreezeEdition'))), READER, A, yes)).toEqual({ status: 401, signIn: true });
    expect(await runFreeze(api(vi.fn().mockRejectedValue(new ApiUnavailable('FreezeEdition'))), READER, A, yes)).toEqual({
      status: 503,
      unavailable: true,
      notice: 'Nothing was frozen: the site could not reach its records just now. Try again in a few minutes.',
    });
  });
});

describe('EDITION_STATUS_WORDS and frozenLine', () => {
  it('names each status in words', () => {
    expect(EDITION_STATUS_WORDS).toEqual({
      planning: 'being planned',
      collecting: 'collecting pieces',
      drafting: 'being put together',
      proof: 'frozen for print',
      published: 'published',
    });
  });

  it('says the freeze happened only when the issue read from the API is frozen, with its own count', () => {
    const frozen = new URLSearchParams('frozen=99');
    expect(frozenLine(frozen, { edition: edition(A, { status: 'proof' }), pinCount: 1 })).toBe('Frozen for print: 1 piece is pinned in it. It cannot be changed now.');
    expect(frozenLine(frozen, { edition: edition(A, { status: 'proof' }), pinCount: 3 })).toBe('Frozen for print: 3 pieces are pinned in it. It cannot be changed now.');
    expect(frozenLine(frozen, { edition: edition(A, { status: 'drafting' }), pinCount: 3 })).toBeUndefined();
    expect(frozenLine(new URLSearchParams(''), { edition: edition(A, { status: 'proof' }), pinCount: 3 })).toBeUndefined();
    expect(frozenLine(frozen, undefined)).toBeUndefined();
  });
});

describe('leftOut (FIX-PR2A-1 N2: what the freeze leaves out, said before it)', () => {
  const piece = (id: string, title: string, status: 'ready' | 'cleared') =>
    ({ id, slug: id, kind: 'article', officeId: A, state: 'ready', working: { title, status } }) as unknown as EditorItem;

  it('names each piece picked for the issue that is not published, approved ones first, with its status in words', () => {
    expect(leftOut([piece('p1', 'Waiting piece', 'ready'), piece('p2', 'Approved piece', 'cleared')])).toEqual({
      lead: '2 pieces picked for this issue are not published yet. The freeze leaves them out, and they cannot be published in this issue afterwards:',
      pieces: [
        { id: 'p2', text: 'Approved piece (approved, not published yet)' },
        { id: 'p1', text: 'Waiting piece (waiting for approval)' },
      ],
    });
    expect(leftOut([piece('p2', 'Approved piece', 'cleared')])?.lead).toBe(
      '1 piece picked for this issue is not published yet. The freeze leaves it out, and it cannot be published in this issue afterwards:',
    );
  });

  it('says nothing when every piece picked is published', () => {
    expect(leftOut([])).toBeUndefined();
  });
});
