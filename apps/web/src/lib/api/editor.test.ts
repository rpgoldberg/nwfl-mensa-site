// EDITOR E2: the officer editor's client for the ContentService workflow and the EventService writes,
// over the gRPC wire against an API on loopback. Every call carries the signed-in officer's token as a
// bearer and nothing else; each answer is read into the editor's own shape; and each refusal becomes
// the one thing a page can act on: sign in again, the version changed, not allowed, the slug is taken,
// the API's words for a step the item is not ready for, not found, or unavailable.
import { clone, create } from '@bufbuild/protobuf';
import { TimestampSchema, timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newSession } from '../../../server/session.mjs';
import { TokenStore } from '../../../server/token-store.mjs';
import {
  ChoiceWhere,
  ContentItemSchema,
  ContentKind,
  ContentService,
  HistoryEntrySchema,
  ItemState,
  ItemVisibility,
  LayoutSection,
  MachineVerdict,
  PieceSize,
  ProofStatus,
  ReviewerAnswer,
  SignoffHow,
  SignoffStatus,
  VersionStatus,
  FiguresState,
  MinutesState,
  ReportState,
  WorkingItemList,
} from '../../gen/nwfl/mensa/v1/content_pb.js';
import { EventOccurrenceSchema, EventSeriesSchema, EventService, OccurrenceStatus, VenueKind, VenueSchema } from '../../gen/nwfl/mensa/v1/event_pb.js';
import { Audience } from '../../gen/nwfl/mensa/v1/common_pb.js';
import { EditionKind, EditionSchema, EditionStatus } from '../../gen/nwfl/mensa/v1/edition_pb.js';
import type { Tokens } from '../auth/oidc';
import { ApiBusy, ApiNotFound, ApiUnavailable } from './client';
import { FILE_PLACES, filePlaces } from './file-places';
import {
  DraftChanged,
  Duplicate,
  EditorRefused,
  type NewIssue,
  NotAllowed,
  REASON_MAX,
  SignInAgain,
  SlugTaken,
  LINKS_CHANGED,
  LinksChanged,
  VersionChanged,
  editorAdmits,
  editorApi,
  editorFromEnv,
  editorReader,
  baseTimestamp,
  baseToken,
  grpcEditor,
  unavailableEditor,
  type EditorApi,
} from './editor';
import { OfficerSignInAgain } from './officer';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function grpcServer(routes: (router: ConnectRouter) => void): Promise<{ url: string; headers: http2.IncomingHttpHeaders[] }> {
  const headers: http2.IncomingHttpHeaders[] = [];
  const adapter = connectNodeAdapter({ routes, grpc: true, grpcWeb: false, connect: false });
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer((req, res) => {
    headers.push({ ...req.headers });
    void adapter(req, res);
  });
  server.on('session', (s) => sessions.add(s));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const s of sessions) s.destroy();
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, headers };
}

const OFFICER = { bearer: 'officer.tok-en' };
const ITEM_ID = 'c0000000-0000-4000-8000-000000000001';
const OFFICE_ID = '11111111-1111-4111-8111-111111111111';
const HASH = new Uint8Array(32).fill(7);
const EDITION_ID = 'e0000000-0000-4000-8000-000000000001';
const JOB_ID = 'f0000000-0000-4000-8000-0000000000aa';
/** R3a (S11): two made-up input hashes, as hex. */
const HASH_M = 'a1'.repeat(32);
const HASH_P = 'b2'.repeat(32);
const READY_AT = new Date('2026-11-10T16:00:00Z');
const WITHDRAWN_AT = new Date('2026-11-11T17:30:00Z');
const para = (text: string) => ({ kind: { case: 'paragraph' as const, value: { inlines: [{ kind: { case: 'text' as const, value: { text } } }] } } });

/** A published item with a ready change waiting, as an officer reads it. */
const ITEM = create(ContentItemSchema, {
  id: ITEM_ID,
  slug: 'lunch-moves',
  kind: ContentKind.ANNOUNCEMENT,
  officeId: OFFICE_ID,
  state: ItemState.PUBLISHED,
  live: { id: 'v1', itemId: ITEM_ID, number: 1, status: VersionStatus.APPROVED, title: 'Lunch moves', summary: '', visibility: ItemVisibility.PUBLIC, body: { blocks: [para('Old.')] as never }, bodyMarkup: 'Old.' },
  working: {
    id: 'v2',
    itemId: ITEM_ID,
    number: 2,
    status: VersionStatus.READY,
    title: 'Lunch moves again',
    summary: 'To Thursdays',
    visibility: ItemVisibility.MEMBERS,
    body: { blocks: [para('New.')] as never },
    bodyMarkup: 'New.',
    contentHash: HASH,
    targets: { website: true, newsletter: true },
    editionId: 'e0000000-0000-4000-8000-000000000001',
    readyAt: timestampFromDate(READY_AT),
    callerEdited: true,
  },
});

const LIVE_VERSION = {
  id: 'v1',
  number: 1,
  status: 'approved',
  title: 'Lunch moves',
  summary: '',
  visibility: 'public',
  body: ITEM.live!.body,
  markup: 'Old.',
  markupWithheld: false,
  contentHash: new Uint8Array(0),
  targets: { website: false, newsletter: false, email: false },
  editionId: '',
  printAsIs: false,
  onBehalfOf: '',
  sendBackNote: '',
  callerEdited: false,
  callerMayApprove: false,
  callerMayPublish: false,
  approvedAsLabel: '',
  approvalKindSelf: false,
};
const WORKING_VERSION = {
  id: 'v2',
  number: 2,
  status: 'ready',
  title: 'Lunch moves again',
  summary: 'To Thursdays',
  visibility: 'members',
  body: ITEM.working!.body,
  markup: 'New.',
  markupWithheld: false,
  contentHash: HASH,
  targets: { website: true, newsletter: true, email: false },
  editionId: 'e0000000-0000-4000-8000-000000000001',
  printAsIs: false,
  onBehalfOf: '',
  readyAt: READY_AT,
  sendBackNote: '',
  callerEdited: true,
  callerMayApprove: false,
  callerMayPublish: false,
  approvedAsLabel: '',
  approvalKindSelf: false,
};
const EDITOR_ITEM = { id: ITEM_ID, slug: 'lunch-moves', kind: 'announcement', officeId: OFFICE_ID, state: 'published', live: LIVE_VERSION, working: WORKING_VERSION };

describe('grpcEditor: each call, with the officer\'s bearer, read into the editor\'s shape', () => {
  it('creates an item posting as an office, with the slug and title given', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        createItem: (req) => {
          seen.push({ kind: req.kind, officeId: req.officeId, slug: req.slug, title: req.title, onBehalfOf: req.onBehalfOf });
          return { item: ITEM };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.createItem(OFFICER, { kind: 'president_report', officeId: OFFICE_ID, slug: 'a-note', title: 'A note' })).toEqual(EDITOR_ITEM);
    expect(seen).toEqual([{ kind: ContentKind.PRESIDENT_REPORT, officeId: OFFICE_ID, slug: 'a-note', title: 'A note', onBehalfOf: '' }]);
    expect(server.headers[0]?.['authorization']).toBe('Bearer officer.tok-en');
    expect(server.headers[0]?.['content-type']).toBe('application/grpc+proto');
    expect(server.headers[0]?.['cookie']).toBeUndefined();
  });

  it('saves a draft and gives the markup problems back', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        saveDraft: (req) => {
          seen.push({ itemId: req.itemId, title: req.title, summary: req.summary, visibility: req.visibility, bodyMarkup: req.bodyMarkup });
          return { item: ITEM, problems: [{ line: 4, message: 'the link must start with https://' }] };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.saveDraft(OFFICER, { itemId: ITEM_ID, title: 'T', summary: 'S', visibility: 'officers', markup: '# Hi' })).toEqual({
      item: EDITOR_ITEM,
      problems: [{ line: 4, message: 'the link must start with https://' }],
    });
    expect(seen).toEqual([{ itemId: ITEM_ID, title: 'T', summary: 'S', visibility: ItemVisibility.OFFICERS, bodyMarkup: '# Hi' }]);
    expect(server.headers[0]?.['authorization']).toBe('Bearer officer.tok-en');
  });

  it('marks a draft ready with its targets, edition and print-as-is', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        markReady: (req) => {
          seen.push({ itemId: req.itemId, targets: { website: req.targets?.website, newsletter: req.targets?.newsletter, email: req.targets?.email }, editionId: req.editionId, printAsIs: req.printAsIs });
          return { item: ITEM };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.markReady(OFFICER, { itemId: ITEM_ID, targets: { website: true, newsletter: false, email: false } })).toEqual(EDITOR_ITEM);
    await api.markReady(OFFICER, { itemId: ITEM_ID, targets: { website: true, newsletter: true, email: false }, editionId: 'e1', printAsIs: true });
    expect(seen).toEqual([
      { itemId: ITEM_ID, targets: { website: true, newsletter: false, email: false }, editionId: '', printAsIs: false },
      { itemId: ITEM_ID, targets: { website: true, newsletter: true, email: false }, editionId: 'e1', printAsIs: true },
    ]);
  });

  it('sends a version back with its note', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        sendBack: (req) => {
          seen.push({ itemId: req.itemId, note: req.note });
          return { item: ITEM };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.sendBack(OFFICER, { itemId: ITEM_ID, note: 'Please add the time.' })).toEqual(EDITOR_ITEM);
    expect(seen).toEqual([{ itemId: ITEM_ID, note: 'Please add the time.' }]);
  });

  it('approves by the hash seen, keeping the targets and edition unless changed, break-glass only when asked', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        approve: (req) => {
          seen.push({ itemId: req.itemId, hash: [...req.contentHash], targets: req.targets ? { ...req.targets, $typeName: undefined } : undefined, editionId: req.editionId, breakGlass: req.breakGlass, reason: req.breakGlassReason });
          return { item: ITEM };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.approve(OFFICER, { itemId: ITEM_ID, contentHash: HASH })).toEqual(EDITOR_ITEM);
    await api.approve(OFFICER, { itemId: ITEM_ID, contentHash: HASH, targets: { website: true, newsletter: false, email: false }, editionId: 'e2', breakGlass: { reason: 'The Webmaster is away' } });
    expect(seen).toEqual([
      { itemId: ITEM_ID, hash: [...HASH], targets: undefined, editionId: '', breakGlass: false, reason: '' },
      { itemId: ITEM_ID, hash: [...HASH], targets: { website: true, newsletter: false, email: false, $typeName: undefined }, editionId: 'e2', breakGlass: true, reason: 'The Webmaster is away' },
    ]);
  });

  it('takes an item down', async () => {
    const seen: string[] = [];
    const down = create(ContentItemSchema, { ...ITEM, state: ItemState.WITHDRAWN, withdrawnAt: timestampFromDate(WITHDRAWN_AT), working: undefined });
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        withdraw: (req) => {
          seen.push(req.itemId);
          return { item: down };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.withdraw(OFFICER, ITEM_ID)).toEqual({ id: ITEM_ID, slug: 'lunch-moves', kind: 'announcement', officeId: OFFICE_ID, state: 'withdrawn', withdrawnAt: WITHDRAWN_AT, live: LIVE_VERSION });
    expect(seen).toEqual([ITEM_ID]);
  });

  it('lists the working items by state, office and edition, and reads one', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        listWorkingItems: (req) => {
          seen.push({ states: [...req.states], officeId: req.officeId, editionId: req.editionId });
          return { items: [ITEM] };
        },
        getWorkingItem: (req) => {
          seen.push(req.itemId);
          return { item: ITEM };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.listWorkingItems(OFFICER)).toEqual({ items: [EDITOR_ITEM], leftOut: 0 });
    expect(await api.listWorkingItems(OFFICER, { states: ['ready'], officeId: OFFICE_ID, editionId: 'e1' })).toEqual({ items: [EDITOR_ITEM], leftOut: 0 });
    expect(await api.getWorkingItem(OFFICER, ITEM_ID)).toEqual(EDITOR_ITEM);
    expect(seen).toEqual([{ states: [], officeId: '', editionId: '' }, { states: [ItemState.READY], officeId: OFFICE_ID, editionId: 'e1' }, ITEM_ID]);
    expect(server.headers.map((h) => h['authorization'])).toEqual(['Bearer officer.tok-en', 'Bearer officer.tok-en', 'Bearer officer.tok-en']);
  });

  // ARCH-SCALE: the officers' two lists, a page at a time.
  it('reads a page of one of the officers\' lists: only what the person may write for, with how many there are', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        listWorkingItems: (req) => {
          seen.push({ list: req.list, mine: req.mine, pageSize: req.pageSize, page: req.page, states: [...req.states], versionStatuses: [...req.versionStatuses] });
          return { items: [ITEM], total: 201, list: req.list };
        },
      }),
    );
    const lines: string[] = [];
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, (line) => lines.push(line));
    expect(await api.officerList(OFFICER, 'issues', 2)).toEqual({ items: [EDITOR_ITEM], total: 201, pages: 5, leftOut: 0 });
    expect(await api.officerList(OFFICER, 'news', 1)).toEqual({ items: [EDITOR_ITEM], total: 201, pages: 5, leftOut: 0 });
    expect(lines).toEqual([]);
    const asked = { mine: true, pageSize: 50, states: [], versionStatuses: [] };
    expect(seen).toEqual([{ list: WorkingItemList.ISSUES, page: 2, ...asked }, { list: WorkingItemList.NEWS, page: 1, ...asked }]);
  });

  it('makes the lists itself from an API that does not know them: everything on one page, from the two reads made before', async () => {
    const seen: number[][] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        // As an API from before the lists answers: the new fields are not read, and nothing says which list it is.
        listWorkingItems: (req) => {
          seen.push([...req.states]);
          return { items: req.states.length === 0 ? [ITEM] : [{ id: 'i1', slug: 'pensa-mensa-2019-04', kind: ContentKind.DOCUMENT, officeId: OFFICE_ID, state: ItemState.PUBLISHED }] };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.officerList(OFFICER, 'news', 1)).toEqual({ items: [EDITOR_ITEM], total: 1, pages: 1, leftOut: 0 });
    expect((await api.officerList(OFFICER, 'issues', 3)).items.map((i) => i.slug)).toEqual(['pensa-mensa-2019-04']);
    const both = [[], [ItemState.PUBLISHED, ItemState.WITHDRAWN]];
    expect(seen).toEqual([...both, ...both]);
  });

  // EDITOR E4: A1's acting office, Publish and the version's new fields; A3b's link gate.
  it('sends back and approves for the office named, and none when none is', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        sendBack: (req) => {
          seen.push(['SendBack', req.actingAsOfficeId]);
          return { item: ITEM };
        },
        approve: (req) => {
          seen.push(['Approve', req.actingAsOfficeId]);
          return { item: ITEM };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    await api.sendBack(OFFICER, { itemId: ITEM_ID, note: 'n', actingAsOfficeId: OFFICE_ID });
    await api.approve(OFFICER, { itemId: ITEM_ID, contentHash: HASH, actingAsOfficeId: OFFICE_ID });
    await api.approve(OFFICER, { itemId: ITEM_ID, contentHash: HASH });
    expect(seen).toEqual([
      ['SendBack', OFFICE_ID],
      ['Approve', OFFICE_ID],
      ['Approve', ''],
    ]);
  });

  it('publishes by the hash seen, putting a taken-down item back only when told, and reads who may do what', async () => {
    const seen: unknown[] = [];
    const PUBLISHED_AT = new Date('2026-11-12T18:00:00Z');
    const live = create(ContentItemSchema, {
      ...ITEM,
      working: undefined,
      live: { ...ITEM.live!, publishedAt: timestampFromDate(PUBLISHED_AT), approvedAsLabel: 'Treasurer', approvalKindSelf: true, callerMayApprove: true, callerMayPublish: true },
    });
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        publish: (req) => {
          seen.push({ itemId: req.itemId, hash: [...req.contentHash], republish: req.republishWithdrawn });
          return { item: live };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const item = await api.publish(OFFICER, { itemId: ITEM_ID, contentHash: HASH });
    expect(item.live).toMatchObject({ publishedAt: PUBLISHED_AT, approvedAsLabel: 'Treasurer', approvalKindSelf: true, callerMayApprove: true, callerMayPublish: true });
    await api.publish(OFFICER, { itemId: ITEM_ID, contentHash: HASH, republishWithdrawn: true });
    expect(seen).toEqual([
      { itemId: ITEM_ID, hash: [...HASH], republish: false },
      { itemId: ITEM_ID, hash: [...HASH], republish: true },
    ]);
  });

  it("reads a piece's links with their hash and ready time, and sends a reviewer's answers for an office", async () => {
    const seen: unknown[] = [];
    const LINK = { url: 'https://www.facebook.com/x', label: 'our group', where: 'in the text', loginWalled: true, neverFetched: false, answeredByLabel: 'Treasurer', reviewerAnswer: 'yes' as const, accepted: true };
    const WIRE = { ...LINK, reviewerAnswer: ReviewerAnswer.YES };
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getItemLinks: (req) =>
          req.itemId === ITEM_ID ? { linksSha256: HASH, links: [{ ...WIRE, reasons: ['r'], fix: 'f' }], readyAt: timestampFromDate(READY_AT) } : { linksSha256: HASH, links: [] },
        confirmLinks: (req) => {
          seen.push({ itemId: req.itemId, hash: [...req.linksSha256], answers: req.answers.map((a) => [a.url, a.yes, a.note]), acting: req.actingAsOfficeId });
          return { links: [WIRE], notInPiece: ['https://elsewhere.example/'] };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.getItemLinks(OFFICER, ITEM_ID)).toEqual({ linksSha256: HASH, links: [LINK], readyAt: READY_AT });
    expect(await api.getItemLinks(OFFICER, 'c0000000-0000-4000-8000-000000000002')).toEqual({ linksSha256: HASH, links: [] });
    const answer = { url: LINK.url, yes: true, note: 'Opened it.' };
    expect(await api.confirmLinks(OFFICER, { itemId: ITEM_ID, linksSha256: HASH, answers: [answer], actingAsOfficeId: OFFICE_ID })).toEqual({ links: [LINK], notInPiece: ['https://elsewhere.example/'] });
    await api.confirmLinks(OFFICER, { itemId: ITEM_ID, linksSha256: HASH, answers: [answer] });
    expect(seen).toEqual([
      { itemId: ITEM_ID, hash: [...HASH], answers: [[LINK.url, true, 'Opened it.']], acting: OFFICE_ID },
      { itemId: ITEM_ID, hash: [...HASH], answers: [[LINK.url, true, 'Opened it.']], acting: '' },
    ]);
  });

  it("reads each link's reviewer answer and the link checker's latest verdict, its reasons and when it was given (L-ITEM)", async () => {
    const CHECKED = new Date('2026-11-14T15:30:00Z');
    const base = { label: '', where: 'in the text', loginWalled: false, neverFetched: false };
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getItemLinks: () => ({
          linksSha256: HASH,
          links: [
            { ...base, url: 'https://a.example/', machineVerdict: MachineVerdict.OK, machineCheckedAt: timestampFromDate(CHECKED), accepted: true },
            { ...base, url: 'https://b.example/', machineVerdict: MachineVerdict.DROP, reasons: ['dead'], machineCheckedAt: timestampFromDate(CHECKED), reviewerAnswer: ReviewerAnswer.NO, answeredByLabel: 'Treasurer' },
            // A site the checker never fetches (fix round 2, R1-N1): the gate says so, and the panel words it.
            { ...base, url: 'https://c.example/', neverFetched: true, machineVerdict: MachineVerdict.CONFIRM, machineCheckedAt: timestampFromDate(CHECKED) },
            // A verdict with no time is read as none: the API always sends both.
            { ...base, url: 'https://d.example/', machineVerdict: MachineVerdict.OK },
          ],
        }),
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect((await api.getItemLinks(OFFICER, ITEM_ID)).links).toEqual([
      { ...base, url: 'https://a.example/', answeredByLabel: '', reviewerAnswer: 'none', accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: CHECKED } },
      { ...base, url: 'https://b.example/', answeredByLabel: 'Treasurer', reviewerAnswer: 'no', accepted: false, machine: { verdict: 'drop', reasons: ['dead'], checkedAt: CHECKED } },
      { ...base, url: 'https://c.example/', neverFetched: true, answeredByLabel: '', reviewerAnswer: 'none', accepted: false, machine: { verdict: 'confirm', reasons: [], checkedAt: CHECKED } },
      { ...base, url: 'https://d.example/', answeredByLabel: '', reviewerAnswer: 'none', accepted: false },
    ]);
  });

  it('lists by the working version\'s status when asked', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        listWorkingItems: (req) => {
          seen.push([...req.versionStatuses]);
          return { items: [] };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    await api.listWorkingItems(OFFICER, { versionStatuses: ['draft', 'ready', 'cleared'] });
    expect(seen).toEqual([[VersionStatus.DRAFT, VersionStatus.READY, VersionStatus.CLEARED]]);
  });

  it("keeps the API's words on a refusal of who may (PERMISSION_DENIED), and tells a changed list of links apart", async () => {
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        publish: () => {
          throw new ConnectError('you approved your own change; someone else must publish it', Code.PermissionDenied);
        },
        confirmLinks: () => {
          throw new ConnectError(LINKS_CHANGED, Code.FailedPrecondition);
        },
        getItemLinks: () => {
          throw new ConnectError('only a version waiting for approval has its links checked', Code.FailedPrecondition);
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const refused = (await api.publish(OFFICER, { itemId: ITEM_ID, contentHash: HASH }).catch((e: unknown) => e)) as NotAllowed;
    expect(refused).toBeInstanceOf(NotAllowed);
    expect(refused.reason).toBe('you approved your own change; someone else must publish it');
    expect(new NotAllowed('Approve').reason).toBe('');
    const changed = await api.confirmLinks(OFFICER, { itemId: ITEM_ID, linksSha256: HASH, answers: [] }).catch((e: unknown) => e);
    expect(changed).toBeInstanceOf(LinksChanged);
    expect((changed as LinksChanged).rpc).toBe('ConfirmLinks');
    expect(await api.getItemLinks(OFFICER, ITEM_ID).catch((e: unknown) => e)).toBeInstanceOf(EditorRefused);
  });

  it("reads an item's history, oldest first as the API gives it, with each actor's label", async () => {
    const at = new Date('2026-11-17T16:42:00Z');
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        listItemHistory: () => ({
          entries: [
            create(HistoryEntrySchema, { at: timestampFromDate(at), action: 'ready', actorSubject: 's1', actingOfficeId: OFFICE_ID, versionNumber: 2, fromState: 'draft', toState: 'ready', actorLabel: 'Publications Officer' }),
            create(HistoryEntrySchema, { action: 'send_back', actorSubject: 's2', note: 'Add the time.', actorLabel: 'Webmaster' }),
          ],
        }),
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.listItemHistory(OFFICER, ITEM_ID)).toEqual([
      { at, action: 'ready', actorSubject: 's1', actorLabel: 'Publications Officer', actingOfficeId: OFFICE_ID, versionNumber: 2, fromState: 'draft', toState: 'ready', note: '' },
      { action: 'send_back', actorSubject: 's2', actorLabel: 'Webmaster', actingOfficeId: '', versionNumber: 0, fromState: '', toState: '', note: 'Add the time.' },
    ]);
  });

  it('previews what the public and members will see; an unset body stays unset', async () => {
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        previewWorkingItem: (req) =>
          req.itemId === ITEM_ID
            ? { title: 'T', summary: 'S', publicBody: { blocks: [para('p')] as never }, membersBody: { blocks: [para('m')] as never }, problems: [{ line: 2, message: 'bad' }], hints: [{ line: 3, message: 'not linked' }] }
            : { title: 'Officers only', summary: '' },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const both = await api.previewWorkingItem(OFFICER, ITEM_ID);
    expect(both).toMatchObject({ title: 'T', summary: 'S', problems: [{ line: 2, message: 'bad' }], hints: [{ line: 3, message: 'not linked' }] });
    expect(both.publicBody?.blocks).toHaveLength(1);
    expect(both.membersBody?.blocks).toHaveLength(1);
    const neither = await api.previewWorkingItem(OFFICER, 'c0000000-0000-4000-8000-000000000002');
    expect(neither).toEqual({ title: 'Officers only', summary: '', problems: [], hints: [] });
    expect('publicBody' in neither || 'membersBody' in neither).toBe(false);
  });

  it('reads the withheld flag, the send-back note and print-as-is from a version', async () => {
    const withheld = create(ContentItemSchema, {
      id: ITEM_ID,
      slug: '',
      kind: ContentKind.ARTICLE,
      officeId: OFFICE_ID,
      state: ItemState.DRAFT,
      working: { id: 'v1', number: 1, status: VersionStatus.DRAFT, title: 'T', visibility: ItemVisibility.PUBLIC, bodyMarkupWithheld: true, sendBackNote: 'Shorter, please.', printAsIs: true, onBehalfOf: 'A guest writer', approvedAt: timestampFromDate(READY_AT) },
    });
    const server = await grpcServer((router) => router.service(ContentService, { getWorkingItem: () => ({ item: withheld }) }));
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect((await api.getWorkingItem(OFFICER, ITEM_ID)).working).toMatchObject({ markup: '', markupWithheld: true, sendBackNote: 'Shorter, please.', printAsIs: true, onBehalfOf: 'A guest writer', approvedAt: READY_AT, status: 'draft' });
  });

  it('reads a version approved and waiting to be published (EDITOR A1: CLEARED) as cleared, not as an answer it cannot read', async () => {
    const waiting = create(ContentItemSchema, {
      id: ITEM_ID,
      slug: '',
      kind: ContentKind.ARTICLE,
      officeId: OFFICE_ID,
      state: ItemState.READY,
      working: { id: 'v1', number: 1, status: VersionStatus.CLEARED, title: 'T', visibility: ItemVisibility.PUBLIC, approvedAt: timestampFromDate(READY_AT) },
    });
    const server = await grpcServer((router) => router.service(ContentService, { getWorkingItem: () => ({ item: waiting }) }));
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect((await api.getWorkingItem(OFFICER, ITEM_ID)).working).toMatchObject({ status: 'cleared', approvedAt: READY_AT });
  });

  it("says an event's venue is decided later only when asked (EDITOR E6: one save, never two)", async () => {
    const seen: unknown[] = [];
    const occurrence = create(EventOccurrenceSchema, { id: 'stored', venueId: '' });
    const server = await grpcServer((router) =>
      router.service(EventService, {
        saveOccurrence: (req) => {
          seen.push({ id: req.occurrence?.id, venueId: req.occurrence?.venueId, later: req.venueDecidedLater });
          return { occurrence };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    await api.saveOccurrence(OFFICER, { id: 'series:2026-11-18', venueId: '' }, { venueDecidedLater: true });
    await api.saveOccurrence(OFFICER, { id: 'series:2026-11-18', venueId: '' });
    await api.saveOccurrence(OFFICER, { id: 'series:2026-11-18', venueId: 'v1' }, { venueDecidedLater: false });
    expect(seen).toEqual([
      { id: 'series:2026-11-18', venueId: '', later: true },
      { id: 'series:2026-11-18', venueId: '', later: false },
      { id: 'series:2026-11-18', venueId: 'v1', later: false },
    ]);
  });

  it('saves an event date, a series and a venue, live on save; switching on or off only when asked', async () => {
    const seen: unknown[] = [];
    const occurrence = create(EventOccurrenceSchema, { id: 'series:2026-11-18', title: 'Lunch', status: OccurrenceStatus.CANCELLED, statusNote: 'Thanksgiving week' });
    const series = create(EventSeriesSchema, { id: 's1', slug: 'lunch', title: 'Lunch' });
    const venue = create(VenueSchema, { id: 'v1', kind: VenueKind.BUSINESS, name: 'Sample Bistro' });
    const server = await grpcServer((router) =>
      router.service(EventService, {
        saveOccurrence: (req) => {
          seen.push({ id: req.occurrence?.id, status: req.occurrence?.status });
          return { occurrence };
        },
        saveSeries: (req) => {
          seen.push({ id: req.series?.id, active: req.active });
          return { series };
        },
        saveVenue: (req) => {
          seen.push({ id: req.venue?.id, active: req.active });
          return { venue };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.saveOccurrence(OFFICER, { id: 'series:2026-11-18', status: OccurrenceStatus.CANCELLED })).toEqual(occurrence);
    expect(await api.saveSeries(OFFICER, { id: 's1' })).toEqual(series);
    await api.saveSeries(OFFICER, { id: 's1' }, false);
    expect(await api.saveVenue(OFFICER, { id: 'v1' })).toEqual(venue);
    await api.saveVenue(OFFICER, { id: 'v1' }, true);
    expect(seen).toEqual([
      { id: 'series:2026-11-18', status: OccurrenceStatus.CANCELLED },
      { id: 's1', active: undefined },
      { id: 's1', active: false },
      { id: 'v1', active: undefined },
      { id: 'v1', active: true },
    ]);
    expect(server.headers.every((h) => h['authorization'] === 'Bearer officer.tok-en')).toBe(true);
  });
});

const CHOICE = { kind: 'announcement', officeId: OFFICE_ID, section: 'end', size: 'small' } as const;
const NEW_ISSUE: NewIssue = { title: 'February-March 2042', kind: 'regular', slug: '2042-02', volume: 46, issueNumber: 1, periodStart: '2042-02-01', periodEnd: '2042-03-31', ranges: [{ start: '2042-02-01', end: '2042-03-31' }], deadline: '2042-01-10' };

/** Every call the client makes, by its RPC name, against an API whose every handler refuses alike. */
const CALLS: Record<string, (api: EditorApi) => Promise<unknown>> = {
  CreateItem: (api) => api.createItem(OFFICER, { kind: 'article', officeId: OFFICE_ID, slug: 'x', title: 'X' }),
  SaveDraft: (api) => api.saveDraft(OFFICER, { itemId: ITEM_ID, title: 'X', summary: '', visibility: 'public', markup: '' }),
  MarkReady: (api) => api.markReady(OFFICER, { itemId: ITEM_ID, targets: { website: true, newsletter: false, email: false } }),
  SendBack: (api) => api.sendBack(OFFICER, { itemId: ITEM_ID, note: 'n' }),
  Approve: (api) => api.approve(OFFICER, { itemId: ITEM_ID, contentHash: HASH }),
  Publish: (api) => api.publish(OFFICER, { itemId: ITEM_ID, contentHash: HASH }),
  GetItemLinks: (api) => api.getItemLinks(OFFICER, ITEM_ID),
  ConfirmLinks: (api) => api.confirmLinks(OFFICER, { itemId: ITEM_ID, linksSha256: HASH, answers: [{ url: 'https://club.example/', yes: true, note: '' }] }),
  Withdraw: (api) => api.withdraw(OFFICER, ITEM_ID),
  ListWorkingItems: (api) => api.listWorkingItems(OFFICER),
  OfficerList: (api) => api.officerList(OFFICER, 'news', 1),
  GetWorkingItem: (api) => api.getWorkingItem(OFFICER, ITEM_ID),
  ListItemHistory: (api) => api.listItemHistory(OFFICER, ITEM_ID),
  PreviewWorkingItem: (api) => api.previewWorkingItem(OFFICER, ITEM_ID),
  SaveOccurrence: (api) => api.saveOccurrence(OFFICER, { id: 'x' }),
  SaveSeries: (api) => api.saveSeries(OFFICER, { id: 'x' }),
  SaveVenue: (api) => api.saveVenue(OFFICER, { id: 'x' }),
  ListOpenEditions: (api) => api.listOpenEditions(OFFICER),
  GetEditionIssue: (api) => api.getEditionIssue(OFFICER, EDITION_ID, 'members'),
  FreezeEdition: (api) => api.freezeEdition(OFFICER, EDITION_ID, { members: HASH_M, public: HASH_P }),
  GetEditionLayout: (api) => api.getEditionLayout(OFFICER, EDITION_ID),
  SaveEditionLayout: (api) => api.saveEditionLayout(OFFICER, EDITION_ID, 'token', []),
  SaveStandingPieces: (api) => api.saveStandingPieces(OFFICER, 'token', []),
  ListLayoutPreferences: (api) => api.listLayoutPreferences(OFFICER),
  PreviewLayoutPreference: (api) => api.previewLayoutPreference(OFFICER, EDITION_ID, CHOICE),
  SaveLayoutPreference: (api) => api.saveLayoutPreference(OFFICER, EDITION_ID, CHOICE, 'token'),
  RemoveLayoutPreference: (api) => api.removeLayoutPreference(OFFICER, JOB_ID, 'token'),
  GetNextEdition: (api) => api.getNextEdition(OFFICER),
  SaveEdition: (api) => api.createEdition(OFFICER, NEW_ISSUE),
  BuildProof: (api) => api.buildProof(OFFICER, EDITION_ID, 'members'),
  GetProof: (api) => api.getProof(OFFICER, EDITION_ID, JOB_ID),
  GetTreasurerReport: (api) => api.getTreasurerReport(OFFICER, EDITION_ID),
  SaveTreasurerReport: (api) => api.saveTreasurerReport(OFFICER, EDITION_ID, { periodLabel: 'p', beginningCents: 0, depositsCents: 0, checksCents: 0, endingCents: 0 }),
  GetMembershipStats: (api) => api.getMembershipStats(OFFICER, EDITION_ID),
  SaveMembershipStats: (api) => api.saveMembershipStats(OFFICER, EDITION_ID, { periodLabel: 'p', entered: 0, exited: 0, total: 0 }),
  GetFreezeCheck: (api) => api.getFreezeCheck(OFFICER, EDITION_ID),
  GetIssueChecks: (api) => api.getIssueChecks(OFFICER, EDITION_ID),
  TickReportCompared: (api) => api.tickReportCompared(OFFICER, EDITION_ID, { minutesSha256: HASH_M, reportSha256: HASH_P }),
  GetSignoff: (api) => api.getSignoff(OFFICER, EDITION_ID),
  OpenSignoff: (api) => api.openSignoff(OFFICER, EDITION_ID, { members: HASH_M, public: HASH_P }),
  RecordSignoffTold: (api) => api.recordSignoffTold(OFFICER, JOB_ID, 'phone'),
  DeclareSignoffAway: (api) => api.declareSignoffAway(OFFICER, EDITION_ID, { standAside: true }),
  SignOffEdition: (api) => api.signOffEdition(OFFICER, JOB_ID, { members: HASH_M, public: HASH_P }),
  SendBackEdition: (api) => api.sendBackEdition(OFFICER, JOB_ID, { members: HASH_M, public: HASH_P }, 'n'),
  ListSignoffWaiting: (api) => api.listSignoffWaiting(OFFICER),
  GetPublishCheck: (api) => api.getPublishCheck(OFFICER, EDITION_ID),
  PublishEdition: (api) => api.publishEdition(OFFICER, EDITION_ID),
};

/** An API that refuses every call with `code`, its message carrying words that must never reach a log. */
async function refusingServer(code: Code) {
  const refuse = () => {
    throw new ConnectError('SECRET-MESSAGE for officer.tok-en', code);
  };
  const content = Object.fromEntries(['createItem', 'saveDraft', 'markReady', 'sendBack', 'approve', 'publish', 'getItemLinks', 'confirmLinks', 'withdraw', 'listWorkingItems', 'getWorkingItem', 'listItemHistory', 'previewWorkingItem', 'listOpenEditions', 'getEditionIssue', 'freezeEdition', 'getEditionLayout', 'saveEditionLayout', 'saveStandingPieces', 'listLayoutPreferences', 'previewLayoutPreference', 'saveLayoutPreference', 'removeLayoutPreference', 'getNextEdition', 'saveEdition', 'getTreasurerReport', 'saveTreasurerReport', 'getMembershipStats', 'saveMembershipStats', 'getFreezeCheck', 'getIssueChecks', 'tickReportCompared', 'buildProof', 'getProof', 'getSignoff', 'openSignoff', 'recordSignoffTold', 'declareSignoffAway', 'signOffEdition', 'sendBackEdition', 'listSignoffWaiting', 'getPublishCheck', 'publishEdition'].map((m) => [m, refuse]));
  const events = Object.fromEntries(['saveOccurrence', 'saveSeries', 'saveVenue'].map((m) => [m, refuse]));
  return grpcServer((router) => {
    router.service(ContentService, content);
    router.service(EventService, events);
  });
}

const MAPPING: [Code, string, abstract new (...args: never[]) => Error][] = [
  [Code.Unauthenticated, 'unauthenticated', SignInAgain],
  [Code.Aborted, 'aborted', VersionChanged],
  [Code.FailedPrecondition, 'failed_precondition', EditorRefused],
  [Code.InvalidArgument, 'invalid_argument', EditorRefused],
  [Code.PermissionDenied, 'permission_denied', NotAllowed],
  // SlugTaken for CreateItem alone (below): the slug is the only thing it can collide on.
  [Code.AlreadyExists, 'already_exists', Duplicate],
  [Code.NotFound, 'not_found', ApiNotFound],
  [Code.Internal, 'internal', ApiUnavailable],
  [Code.Unavailable, 'unavailable', ApiUnavailable],
  [Code.ResourceExhausted, 'resource_exhausted', ApiUnavailable],
];

describe('grpcEditor: every refusal, on every call, as one thing a page can act on', () => {
  it.each(MAPPING)('code %s (%s) becomes %o on every call, logged by call and code only', async (code, name, kind) => {
    const server = await refusingServer(code);
    const lines: string[] = [];
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, (line) => lines.push(line));
    for (const [rpc, call] of Object.entries(CALLS)) {
      const error = await call(api).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error, rpc).toBeInstanceOf(code === Code.AlreadyExists && rpc === 'CreateItem' ? SlugTaken : kind);
      expect((error as { rpc: string }).rpc, rpc).toBe(rpc);
    }
    expect(lines.map((l) => JSON.parse(l) as { rpc: string; code: string }).map((l) => [l.rpc, l.code])).toEqual(Object.keys(CALLS).map((rpc) => [rpc, name]));
    expect(lines.join('\n')).not.toMatch(/SECRET|tok-en/);
  });

  it('takes ALREADY_EXISTS as a taken slug on CreateItem only: a series slug or a date already held is a duplicate', async () => {
    const server = await refusingServer(Code.AlreadyExists);
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await CALLS['CreateItem']!(api).catch((e: unknown) => e)).toBeInstanceOf(SlugTaken);
    for (const rpc of ['SaveSeries', 'SaveOccurrence', 'SaveVenue']) {
      const error = await CALLS[rpc]!(api).catch((e: unknown) => e);
      expect(error, rpc).toBeInstanceOf(Duplicate);
      expect(error, rpc).not.toBeInstanceOf(SlugTaken);
    }
  });

  it('cuts the API\'s words by whole characters, never through one written as two UTF-16 units', async () => {
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        withdraw: () => {
          throw new ConnectError('😀'.repeat(REASON_MAX + 100), Code.FailedPrecondition);
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const error = (await api.withdraw(OFFICER, ITEM_ID).catch((e: unknown) => e)) as EditorRefused;
    expect(error.reason).toBe(`${'😀'.repeat(REASON_MAX - 1)}…`);
    expect(error.reason).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect([...error.reason]).toHaveLength(REASON_MAX);
  });

  it("keeps every one of an event save's URL reasons (EDITOR E6: the form shows each on its field)", async () => {
    // A3a's events/writes.ts: one reason per bad address, joined by "; ". Three run well past 300 characters.
    const reasons = ['url: the address "http://example.org/" must start with https://, not http://', ...[1, 2, 3].map((n) => `detail line ${n}: the address "https://example.org:808${n}/" names a port (a colon and a number after the site name), which is not allowed`)].join('; ');
    const server = await grpcServer((router) =>
      router.service(EventService, {
        saveOccurrence: () => {
          throw new ConnectError(reasons, Code.InvalidArgument);
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const error = (await api.saveOccurrence(OFFICER, { id: '' }).catch((e: unknown) => e)) as EditorRefused;
    expect(reasons.length).toBeGreaterThan(400);
    expect(error.reason).toBe(reasons);
    expect(REASON_MAX).toBeGreaterThanOrEqual(2000);
  });

  it("gives the API's own words for a step the item is not ready for, or a value it refused, plainly and capped", async () => {
    const long = `only a draft can be marked ready\u0007${'x'.repeat(REASON_MAX + 600)}`;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        markReady: () => {
          throw new ConnectError('the markup has 2 problem(s); fix them first', Code.FailedPrecondition);
        },
        sendBack: () => {
          throw new ConnectError('a note for the author is required', Code.InvalidArgument);
        },
        withdraw: () => {
          throw new ConnectError(long, Code.FailedPrecondition);
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    await expect(api.markReady(OFFICER, { itemId: ITEM_ID, targets: { website: true, newsletter: false, email: false } })).rejects.toMatchObject({
      reason: 'the markup has 2 problem(s); fix them first',
    });
    await expect(api.sendBack(OFFICER, { itemId: ITEM_ID, note: ' ' })).rejects.toMatchObject({ reason: 'a note for the author is required' });
    const error = (await api.withdraw(OFFICER, ITEM_ID).catch((e: unknown) => e)) as EditorRefused;
    expect(error.reason).toMatch(/^only a draft can be marked ready x+…$/);
    expect(error.reason.length).toBeLessThanOrEqual(REASON_MAX);
  });

  it('is the same sign-in-again the officer pages already handle', () => {
    expect(SignInAgain).toBe(OfficerSignInAgain);
  });

  it('refuses an answer it cannot read: no item, or an item, state, kind, status or visibility unset', async () => {
    const bad = (patch: Record<string, unknown>) => create(ContentItemSchema, { ...ITEM, ...patch } as never);
    const answers = [
      undefined,
      bad({ state: ItemState.UNSPECIFIED }),
      bad({ kind: ContentKind.UNSPECIFIED }),
      bad({ working: { ...ITEM.working, status: VersionStatus.UNSPECIFIED } }),
      bad({ live: { ...ITEM.live, visibility: ItemVisibility.UNSPECIFIED } }),
    ];
    let next = 0;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getWorkingItem: () => (answers[next++] === undefined ? {} : { item: answers[next - 1] }),
        saveDraft: () => ({}),
      }),
    );
    const lines: string[] = [];
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, (line) => lines.push(line));
    for (let i = 0; i < answers.length; i++) await expect(api.getWorkingItem(OFFICER, ITEM_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.saveDraft(OFFICER, { itemId: ITEM_ID, title: 'T', summary: '', visibility: 'public', markup: '' })).rejects.toBeInstanceOf(ApiUnavailable);
    expect(new Set(lines.map((l) => (JSON.parse(l) as { code: string }).code))).toEqual(new Set(['data_loss']));
  });

  it('refuses an event answer with nothing in it', async () => {
    const server = await grpcServer((router) => router.service(EventService, { saveOccurrence: () => ({}), saveSeries: () => ({}), saveVenue: () => ({}) }));
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    await expect(api.saveOccurrence(OFFICER, { id: 'x' })).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.saveSeries(OFFICER, { id: 'x' })).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.saveVenue(OFFICER, { id: 'x' })).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('never sends a bearer that is not one b64token: it asks to sign in again instead', async () => {
    const server = await refusingServer(Code.Internal);
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    for (const call of Object.values(CALLS)) {
      await expect(call(rebind(api, { bearer: 'two words' }))).rejects.toBeInstanceOf(SignInAgain);
    }
    expect(server.headers).toEqual([]);
  });

  it('never sends an item id that is not one: it is not found, and nothing is asked', async () => {
    const server = await refusingServer(Code.Internal);
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const calls = [
      api.saveDraft(OFFICER, { itemId: '../x', title: 'T', summary: '', visibility: 'public', markup: '' }),
      api.markReady(OFFICER, { itemId: 'nope', targets: { website: true, newsletter: false, email: false } }),
      api.sendBack(OFFICER, { itemId: '', note: 'n' }),
      api.approve(OFFICER, { itemId: 'C0000000-0000-4000-8000-000000000001', contentHash: HASH }),
      api.withdraw(OFFICER, 'x'),
      api.getWorkingItem(OFFICER, 'x'),
      api.listItemHistory(OFFICER, 'x'),
      api.previewWorkingItem(OFFICER, 'x'),
    ];
    for (const call of calls) await expect(call).rejects.toBeInstanceOf(ApiNotFound);
    expect(server.headers).toEqual([]);
  });

  it('is unavailable everywhere when the API is set up wrongly', async () => {
    const api = unavailableEditor();
    for (const [rpc, call] of Object.entries(CALLS)) await expect(call(api), rpc).rejects.toMatchObject({ name: 'ApiUnavailable', rpc });
  });
});

/** Every call of `api`, made as `as` whatever reader the test passes. */
function rebind(api: EditorApi, as: { bearer: string }): EditorApi {
  return Object.fromEntries(Object.entries(api).map(([name, fn]) => [name, (_reader: unknown, ...rest: unknown[]) => (fn as (...a: unknown[]) => unknown)(as, ...rest)])) as unknown as EditorApi;
}

describe('grpcEditor: the issue (PR2a)', () => {
  const EDITION = create(EditionSchema, {
    id: EDITION_ID,
    slug: '2027-02',
    title: 'February–March 2027',
    volume: 31,
    issueNumber: 1,
    status: EditionStatus.COLLECTING,
    kind: EditionKind.REGULAR,
  });

  it('lists the open editions with the officer\'s bearer, in the API\'s order', async () => {
    let auth: string | undefined;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        listOpenEditions: (_req, ctx) => {
          auth = ctx.requestHeader.get('authorization') ?? undefined;
          return { editions: [EDITION, { ...EDITION, id: 'e0000000-0000-4000-8000-000000000002', slug: '2027-04', status: EditionStatus.PLANNING, volume: 0, issueNumber: 0 }] };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.listOpenEditions(OFFICER)).toEqual([
      { id: EDITION_ID, slug: '2027-02', title: 'February–March 2027', volume: 31, issueNumber: 1, status: 'collecting' },
      { id: 'e0000000-0000-4000-8000-000000000002', slug: '2027-04', title: 'February–March 2027', volume: 0, issueNumber: 0, status: 'planning' },
    ]);
    expect(auth).toBe('Bearer officer.tok-en');
  });

  it('reads an edition\'s issue for the audience asked, and freezes it', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getEditionIssue: (req) => {
          seen.push([req.editionId, req.audience]);
          return {
            edition: { ...EDITION, status: EditionStatus.PROOF },
            items: [{ editionId: EDITION_ID, itemId: ITEM_ID, kind: ContentKind.PRESIDENT_REPORT, title: "President's report", versionNumber: 2 }],
            pending: [ITEM],
            unplaced: [ITEM, ITEM],
            pinCount: 1,
            contentJson: '{"audience":"members"}',
            contractVersion: '1',
          };
        },
        freezeEdition: (req) => {
          seen.push(['freeze', req.editionId, req.membersInputSha256, req.publicInputSha256, req.printWithoutMinutes]);
          return { edition: { ...EDITION, status: EditionStatus.PROOF }, pinnedItems: 3 };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const issue = await api.getEditionIssue(OFFICER, EDITION_ID, 'public');
    expect(issue).toMatchObject({
      edition: { id: EDITION_ID, status: 'proof', volume: 31, issueNumber: 1 },
      items: [{ itemId: ITEM_ID, kind: 'president_report', title: "President's report" }],
      pinCount: 1,
      contentJson: '{"audience":"members"}',
      contractVersion: '1',
    });
    expect(issue.pending.map((i) => i.id)).toEqual([ITEM_ID]);
    expect(issue.unplaced).toHaveLength(2);
    await api.getEditionIssue(OFFICER, EDITION_ID, 'members');
    expect(await api.freezeEdition(OFFICER, EDITION_ID, { members: HASH_M, public: HASH_P })).toEqual({ pinnedItems: 3 });
    // R3a (S11): a hash that is not 64 hex characters is sent as none (the API then refuses the freeze).
    await api.freezeEdition(OFFICER, EDITION_ID, { members: 'zz', public: HASH_P.toUpperCase() });
    // COMPOSE C1-6: the Editor's choice to print without minutes, only when given.
    await api.freezeEdition(OFFICER, EDITION_ID, { members: HASH_M, public: HASH_P }, true);
    expect(seen).toEqual([
      [EDITION_ID, Audience.PUBLIC],
      [EDITION_ID, Audience.MEMBERS],
      ['freeze', EDITION_ID, HASH_M, HASH_P, false],
      ['freeze', EDITION_ID, '', '', false],
      ['freeze', EDITION_ID, HASH_M, HASH_P, true],
    ]);
  });

  it('never sends an edition id that is not one, and refuses an answer with no edition or a status it cannot read', async () => {
    let asked = 0;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getEditionIssue: () => {
          asked += 1;
          return {};
        },
        freezeEdition: () => {
          asked += 1;
          return { edition: { ...EDITION, status: EditionStatus.UNSPECIFIED } };
        },
        listOpenEditions: () => ({ editions: [{ ...EDITION, status: EditionStatus.UNSPECIFIED }] }),
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    await expect(api.getEditionIssue(OFFICER, 'next', 'members')).rejects.toBeInstanceOf(ApiNotFound);
    await expect(api.freezeEdition(OFFICER, 'next', { members: HASH_M, public: HASH_P })).rejects.toBeInstanceOf(ApiNotFound);
    expect(asked).toBe(0);
    await expect(api.getEditionIssue(OFFICER, EDITION_ID, 'members')).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.listOpenEditions(OFFICER)).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('grpcEditor: the proof (NEWS-RENDER R5a)', () => {
  const JOB = {
    id: JOB_ID,
    editionId: EDITION_ID,
    audience: Audience.MEMBERS,
    status: ProofStatus.DONE,
    pages: 12,
    sizeBytes: 4321n,
    refusal: '',
    warnings: [
      { code: 'pending', count: 2, detail: '' },
      { code: 'glyph-missing', count: 1, detail: 'U+1F989' },
    ],
    kept: true,
    outOfDate: false,
    createdAt: timestampFromDate(new Date('2026-12-10T15:00:00Z')),
    finishedAt: timestampFromDate(new Date('2026-12-10T15:00:20Z')),
  };
  const VIEW = {
    id: JOB_ID,
    audience: 'members',
    status: 'done',
    pages: 12,
    sizeBytes: 4321,
    refusal: '',
    warnings: [
      { code: 'pending', count: 2, detail: '' },
      { code: 'glyph-missing', count: 1, detail: 'U+1F989' },
    ],
    kept: true,
    outOfDate: false,
    final: false,
    again: false,
    createdAt: new Date('2026-12-10T15:00:00Z'),
    finishedAt: new Date('2026-12-10T15:00:20Z'),
  };

  it('builds a proof of the copy asked and reads a job back, with the officer\'s bearer', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        buildProof: (req) => {
          seen.push(['build', req.editionId, req.audience]);
          return { job: { ...JOB, status: ProofStatus.QUEUED, pages: 0, sizeBytes: 0n, kept: false, finishedAt: undefined } };
        },
        getProof: (req) => {
          seen.push(['get', req.editionId, req.jobId]);
          return { job: { ...JOB, audience: Audience.PUBLIC, status: ProofStatus.REFUSED, refusal: 'timeout' } };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.buildProof(OFFICER, EDITION_ID, 'public')).toEqual({ ...VIEW, status: 'queued', pages: 0, sizeBytes: 0, kept: false, finishedAt: undefined });
    expect(await api.getProof(OFFICER, EDITION_ID, JOB_ID)).toEqual({ ...VIEW, audience: 'public', status: 'refused', refusal: 'timeout' });
    expect(seen).toEqual([
      ['build', EDITION_ID, Audience.PUBLIC],
      ['get', EDITION_ID, JOB_ID],
    ]);
    expect(server.headers.every((h) => h['authorization'] === 'Bearer officer.tok-en')).toBe(true);
  });

  // NEWS-RENDER R5b-1 fix round 1 (B-3): the Editor asks for the final PDFs again.
  it('asks for the finals again with the officer\'s bearer and reads back the newest of each copy', async () => {
    const seen: unknown[] = [];
    const final = { ...JOB, status: ProofStatus.QUEUED, final: true, again: true };
    const server = await grpcServer((router) => router.service(ContentService, { remakeFinals: (req) => (seen.push(req.editionId), { finals: [final] }) }));
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.remakeFinals(OFFICER, EDITION_ID)).toEqual([{ ...VIEW, status: 'queued', final: true, again: true }]);
    expect(seen).toEqual([EDITION_ID]);
    expect(server.headers.every((h) => h['authorization'] === 'Bearer officer.tok-en')).toBe(true);
  });

  it('reads a proof that is out of date as such (A21.5)', async () => {
    const server = await grpcServer((router) => router.service(ContentService, { getProof: () => ({ job: { ...JOB, kept: false, outOfDate: true } }) }));
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.getProof(OFFICER, EDITION_ID, JOB_ID)).toEqual({ ...VIEW, kept: false, outOfDate: true });
  });

  // FIX-R5a-1 S-1: the other answers a page acts on.
  it('reads a job with no times, refuses one of no copy, and never sends a job id that is not one', async () => {
    let asked = 0;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        buildProof: () => ({ job: { ...JOB, status: ProofStatus.QUEUED, createdAt: undefined, finishedAt: undefined } }),
        getProof: () => {
          asked += 1;
          return { job: { ...JOB, audience: Audience.UNSPECIFIED } };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.buildProof(OFFICER, EDITION_ID, 'members')).toMatchObject({ status: 'queued', createdAt: undefined, finishedAt: undefined });
    await expect(api.getProof(OFFICER, EDITION_ID, JOB_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.getProof(OFFICER, EDITION_ID, '../x')).rejects.toBeInstanceOf(ApiNotFound);
    expect(asked).toBe(1);
  });

  it('refuses a proof stream that ends before its head, sends a second head, or runs past its size', async () => {
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        async *readProof(req) {
          if (req.editionId === EDITION_ID) return;
          yield { part: { case: 'head', value: { filename: 'x.pdf', sizeBytes: 4n } } };
          if (req.editionId === 'e0000000-0000-4000-8000-000000000002') yield { part: { case: 'head', value: { filename: 'y.pdf', sizeBytes: 4n } } };
          else yield { part: { case: 'chunk', value: new Uint8Array(8) } };
        },
      }),
    );
    const lines: string[] = [];
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, (line) => lines.push(line));
    await expect(api.readProof(OFFICER, EDITION_ID, JOB_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    for (const edition of ['e0000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000003']) {
      const read = await api.readProof(OFFICER, edition, JOB_ID);
      if (read.kind !== 'pdf') throw new Error(read.kind);
      await expect(new Response(read.body).arrayBuffer(), edition).rejects.toBeInstanceOf(ApiUnavailable);
    }
    const codes = lines.map((l) => (JSON.parse(l) as { code?: string }).code);
    expect(codes).toEqual(expect.arrayContaining(['unexpected_message', 'too_long']));
  });

  it('lists the issue\'s proofs, and (R5b-1) its final PDFs', async () => {
    const final = { ...JOB, id: 'f0000000-0000-4000-8000-0000000000bb', audience: Audience.PUBLIC, status: ProofStatus.QUEUED, final: true, again: true };
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getEditionIssue: () => ({ edition: { id: EDITION_ID, slug: '2027-02', status: 3 }, proofs: [JOB], finals: [final] }),
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const issue = await api.getEditionIssue(OFFICER, EDITION_ID, 'members');
    expect(issue.proofs).toEqual([VIEW]);
    expect(issue.finals).toEqual([{ ...VIEW, id: 'f0000000-0000-4000-8000-0000000000bb', audience: 'public', status: 'queued', final: true, again: true }]);
  });

  it('refuses a job it cannot read: no job, or a status or copy it does not know', async () => {
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        buildProof: () => ({}),
        getProof: () => ({ job: { ...JOB, status: ProofStatus.UNSPECIFIED } }),
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    await expect(api.buildProof(OFFICER, EDITION_ID, 'members')).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.getProof(OFFICER, EDITION_ID, JOB_ID)).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('streams a proof\'s PDF after its head; a missing proof is not found; an id that is not one is never sent', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(200_000, 7)]);
    let asked = 0;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        async *readProof(req) {
          asked += 1;
          if (req.jobId !== JOB_ID) throw new ConnectError('proof not found', Code.NotFound);
          yield { part: { case: 'head', value: { filename: 'proof-2027-02-members.pdf', sizeBytes: BigInt(pdf.length) } } };
          for (let at = 0; at < pdf.length; at += 65536) yield { part: { case: 'chunk', value: pdf.subarray(at, at + 65536) } };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const read = await api.readProof(OFFICER, EDITION_ID, JOB_ID);
    if (read.kind !== 'pdf') throw new Error(read.kind);
    expect([read.filename, read.size]).toEqual(['proof-2027-02-members.pdf', pdf.length]);
    expect(Buffer.from(await new Response(read.body).arrayBuffer()).equals(pdf)).toBe(true);
    expect(await api.readProof(OFFICER, EDITION_ID, 'f0000000-0000-4000-8000-0000000000bb')).toEqual({ kind: 'not_found' });
    expect(await api.readProof(OFFICER, 'next', JOB_ID)).toEqual({ kind: 'not_found' });
    expect(await api.readProof(OFFICER, EDITION_ID, '../x')).toEqual({ kind: 'not_found' });
    expect(asked).toBe(2);
  });

  it('refuses a proof stream that does not start with its head, or is over 20 MiB, and makes the others what a page acts on', async () => {
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        async *readProof(req) {
          if (req.editionId === EDITION_ID) yield { part: { case: 'chunk', value: new Uint8Array([1]) } };
          else if (req.editionId === 'e0000000-0000-4000-8000-000000000002') yield { part: { case: 'head', value: { filename: 'x.pdf', sizeBytes: 20n * 1024n * 1024n + 1n } } };
          else throw new ConnectError('no', Code.PermissionDenied);
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    await expect(api.readProof(OFFICER, EDITION_ID, JOB_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.readProof(OFFICER, 'e0000000-0000-4000-8000-000000000002', JOB_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.readProof(OFFICER, 'e0000000-0000-4000-8000-000000000003', JOB_ID)).rejects.toBeInstanceOf(NotAllowed);
    await expect(api.readProof({ bearer: '' }, EDITION_ID, JOB_ID)).rejects.toBeInstanceOf(SignInAgain);
  });

  it('is busy when the API, or the site, has no room for another file, and asks for a few at once', async () => {
    let open = 0;
    let most = 0;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        async *readProof(req) {
          if (req.editionId !== EDITION_ID) throw new ConnectError('full', Code.ResourceExhausted);
          most = Math.max(most, ++open);
          try {
            yield { part: { case: 'head', value: { filename: 'x.pdf', sizeBytes: 4n } } };
            await new Promise((resolve) => setTimeout(resolve, 10));
            yield { part: { case: 'chunk', value: new Uint8Array(4) } };
          } finally {
            open--;
          }
        },
      }),
    );
    const lines: string[] = [];
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, (line) => lines.push(line));
    await expect(api.readProof(OFFICER, 'e0000000-0000-4000-8000-000000000002', JOB_ID)).rejects.toBeInstanceOf(ApiBusy);
    const read = async () => {
      const got = await api.readProof(OFFICER, EDITION_ID, JOB_ID);
      return got.kind === 'pdf' ? (await new Response(got.body).arrayBuffer()).byteLength : 0;
    };
    expect(await Promise.all(Array.from({ length: 30 }, read))).toEqual(Array.from({ length: 30 }, () => 4));
    expect(most).toBeLessThanOrEqual(8);
    const take = vi.spyOn(filePlaces, 'take').mockResolvedValue(undefined);
    await expect(read()).rejects.toBeInstanceOf(ApiBusy);
    take.mockRestore();
    expect(JSON.parse(lines.at(-1)!)).toEqual({ level: 'warn', msg: 'no place for the file', rpc: 'ReadProof' });
  });

  it('takes a signed-in reader\'s place, and gives it back when the proof is let go unread', async () => {
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        async *readProof(_req, ctx) {
          yield { part: { case: 'head', value: { filename: 'x.pdf', sizeBytes: 1_000_000n } } };
          await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const take = vi.spyOn(filePlaces, 'take');
    // One more than there are places: the last is served only when an earlier one came back.
    for (let n = 0; n <= FILE_PLACES.all; n++) {
      const read = await api.readProof(OFFICER, EDITION_ID, JOB_ID);
      if (read.kind !== 'pdf') throw new Error(read.kind);
      await read.body.cancel();
    }
    expect(take.mock.calls).toEqual(Array.from({ length: FILE_PLACES.all + 1 }, () => [true]));
    take.mockRestore();
  });

  it('fails the body when the stream breaks off short of its head\'s size', async () => {
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        async *readProof() {
          yield { part: { case: 'head', value: { filename: 'x.pdf', sizeBytes: 10n } } };
          yield { part: { case: 'chunk', value: new Uint8Array(4) } };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const read = await api.readProof(OFFICER, EDITION_ID, JOB_ID);
    if (read.kind !== 'pdf') throw new Error(read.kind);
    await expect(new Response(read.body).arrayBuffer()).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('fails the body when the stream errors after its head, and lets the stream go when the body is cancelled', async () => {
    const lines: string[] = [];
    let ended = false;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        async *readProof(req, ctx) {
          yield { part: { case: 'head', value: { filename: 'x.pdf', sizeBytes: 1_000_000n } } };
          yield { part: { case: 'chunk', value: new Uint8Array(8) } };
          if (req.editionId === EDITION_ID) throw new ConnectError('broke', Code.Internal);
          await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
          ended = true;
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, (line) => lines.push(line));
    const broken = await api.readProof(OFFICER, EDITION_ID, JOB_ID);
    if (broken.kind !== 'pdf') throw new Error(broken.kind);
    await expect(new Response(broken.body).arrayBuffer()).rejects.toBeInstanceOf(ApiUnavailable);
    expect(lines.map((l) => JSON.parse(l) as { rpc: string; code: string })).toContainEqual(expect.objectContaining({ rpc: 'ReadProof', code: 'internal' }));
    const held = await api.readProof(OFFICER, 'e0000000-0000-4000-8000-000000000002', JOB_ID);
    if (held.kind !== 'pdf') throw new Error(held.kind);
    const reader = held.body.getReader();
    expect((await reader.read()).value).toHaveLength(8);
    const count = lines.length;
    await reader.cancel();
    await vi.waitFor(() => expect(ended).toBe(true));
    expect(lines).toHaveLength(count);
  });
});

describe('grpcEditor: the layout (NEWS-RENDER R2)', () => {
  const EDITION = create(EditionSchema, { id: EDITION_ID, slug: '2027-02', title: 'February–March 2027', volume: 31, issueNumber: 1, status: EditionStatus.COLLECTING, kind: EditionKind.REGULAR });
  const PAGE_ID = 'c0000000-0000-4000-8000-0000000000aa';
  const answer = {
    edition: EDITION,
    pieces: [
      { item: ITEM, place: { itemId: ITEM_ID, section: LayoutSection.FRONT, position: 2, size: PieceSize.LARGE }, printPlace: { section: LayoutSection.FRONT, turn: 3 } },
      { item: { ...ITEM, id: PAGE_ID }, printPlace: { section: LayoutSection.UNSPECIFIED, turn: 1 } },
    ],
    standing: [{ item: { ...ITEM, id: PAGE_ID }, place: { itemId: PAGE_ID, section: LayoutSection.BACK, position: 1, size: PieceSize.UNSPECIFIED }, printPlace: { section: LayoutSection.BACK, turn: 1 } }],
    pageItems: [ITEM],
    layoutToken: 'lay-tok',
    standingToken: 'stand-tok',
  };

  it('reads the layout and sends each save with its token and places, by name both ways', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getEditionLayout: (req) => {
          seen.push(['get', req.editionId]);
          return answer;
        },
        saveEditionLayout: (req) => {
          seen.push(['save', req.editionId, req.layoutToken, req.places.map((p) => [p.itemId, p.section, p.position, p.size])]);
          return { layout: answer };
        },
        saveStandingPieces: (req) => {
          seen.push(['standing', req.standingToken, req.places.map((p) => [p.itemId, p.section, p.position, p.size])]);
          return { standing: answer.standing, standingToken: 'stand-2' };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const layout = await api.getEditionLayout(OFFICER, EDITION_ID);
    expect(layout).toMatchObject({
      edition: { id: EDITION_ID },
      layoutToken: 'lay-tok',
      standingToken: 'stand-tok',
    });
    expect(layout.pieces.map((p) => [p.item.id, p.place])).toEqual([
      [ITEM_ID, { itemId: ITEM_ID, section: 'front', position: 2, size: 'large' }],
      [PAGE_ID, undefined],
    ]);
    expect(layout.standing.map((p) => p.place)).toEqual([{ itemId: PAGE_ID, section: 'back', position: 1, size: 'normal' }]);
    // C1-7: where each prints in the proof; none where the answer gives none (or an unspecified section).
    expect(layout.pieces.map((p) => p.prints)).toEqual([{ section: 'front', turn: 3 }, undefined]);
    expect(layout.standing.map((p) => p.prints)).toEqual([{ section: 'back', turn: 1 }]);
    expect(layout.pageItems.map((i) => i.id)).toEqual([ITEM_ID]);
    const saved = await api.saveEditionLayout(OFFICER, EDITION_ID, 'lay-tok', [{ itemId: ITEM_ID, section: 'column', position: 1, size: 'small' }]);
    expect(saved.layoutToken).toBe('lay-tok');
    expect(await api.saveStandingPieces(OFFICER, 'stand-tok', [{ itemId: PAGE_ID, section: 'cover', position: 3, size: 'normal' }])).toMatchObject({ standingToken: 'stand-2' });
    expect(seen).toEqual([
      ['get', EDITION_ID],
      ['save', EDITION_ID, 'lay-tok', [[ITEM_ID, LayoutSection.COLUMN, 1, PieceSize.SMALL]]],
      ['standing', 'stand-tok', [[PAGE_ID, LayoutSection.COVER, 3, PieceSize.NORMAL]]],
    ]);
  });

  it('never sends an edition id that is not one, and refuses an answer with no edition, no layout or a section it cannot read', async () => {
    let asked = 0;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getEditionLayout: () => {
          asked += 1;
          return asked === 1 ? {} : { ...answer, pieces: [{ item: ITEM, place: { itemId: ITEM_ID, section: 77 as LayoutSection, position: 1 } }] };
        },
        saveEditionLayout: () => ({}),
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    await expect(api.getEditionLayout(OFFICER, 'next')).rejects.toBeInstanceOf(ApiNotFound);
    await expect(api.saveEditionLayout(OFFICER, 'next', 't', [])).rejects.toBeInstanceOf(ApiNotFound);
    expect(asked).toBe(0);
    await expect(api.getEditionLayout(OFFICER, EDITION_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.getEditionLayout(OFFICER, EDITION_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.saveEditionLayout(OFFICER, EDITION_ID, 't', [])).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('grpcEditor: the saved choices and a new issue (COMPOSE C2)', () => {
  const EDITION = create(EditionSchema, { id: EDITION_ID, slug: '2027-02', title: 'February-March 2027', volume: 31, issueNumber: 1, status: EditionStatus.COLLECTING, kind: EditionKind.REGULAR });
  const CHOICE_ID = 'c0000000-0000-4000-8000-0000000000c2';
  const SPOTS = [
    { where: ChoiceWhere.USUAL },
    { where: ChoiceWhere.FIRST },
    { where: ChoiceWhere.AFTER_KIND, kind: ContentKind.MINUTES },
    { where: ChoiceWhere.AFTER_CHOICE, kind: ContentKind.ARTICLE, choiceId: CHOICE_ID, officeTitle: 'Secretary' },
  ];
  const READ = [{ at: 'usual' }, { at: 'first' }, { at: 'kind', kind: 'minutes' }, { at: 'choice', id: CHOICE_ID, kind: 'article', officeTitle: 'Secretary' }] as const;
  const PREFERENCE = { id: CHOICE_ID, kind: ContentKind.ANNOUNCEMENT, officeId: OFFICE_ID, officeTitle: 'Secretary', section: LayoutSection.END, size: PieceSize.SMALL, spot: SPOTS[1] };
  const printed = (title: string, turn: number) => ({ itemId: ITEM_ID, title, kind: ContentKind.ANNOUNCEMENT, officeTitle: 'Secretary', place: { section: LayoutSection.END, turn }, size: PieceSize.LARGE });
  const ORDER = { edition: EDITION, before: [printed('A', 1)], after: [printed('A', 2)], keepOwnPlace: 1, notShown: 2 };
  const VIEW = { edition: expect.objectContaining({ id: EDITION_ID }) as unknown, before: [{ itemId: ITEM_ID, title: 'A', section: 'end', turn: 1, size: 'large' }], after: [{ itemId: ITEM_ID, title: 'A', section: 'end', turn: 2, size: 'large' }], keepOwnPlace: 1, notShown: 2 };
  const SAVED = { id: CHOICE_ID, kind: 'announcement', officeId: OFFICE_ID, officeTitle: 'Secretary', section: 'end', size: 'small', spot: { at: 'first' } };

  it('lists, previews, saves and removes a choice, by name both ways, with each token', async () => {
    const seen: unknown[] = [];
    let next = true;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        listLayoutPreferences: () => ({ preferences: [PREFERENCE], preferencesToken: 'list-tok' }),
        previewLayoutPreference: (req) => {
          seen.push(['preview', req.editionId, req.change?.spot?.where, req.change?.spot?.kind, req.change?.spot?.choiceId]);
          return { preference: PREFERENCE, spots: SPOTS, thisIssue: ORDER, ...(next ? { nextIssue: ORDER } : {}), previewToken: 'look-tok' };
        },
        saveLayoutPreference: (req) => {
          seen.push(['save', req.editionId, req.previewToken, req.change?.kind, req.change?.officeId, req.change?.section, req.change?.size, req.change?.spot]);
          return { preference: PREFERENCE };
        },
        removeLayoutPreference: (req) => {
          seen.push(['remove', req.preferenceId, req.preferencesToken]);
          return {};
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.listLayoutPreferences(OFFICER)).toEqual({ choices: [SAVED], token: 'list-tok' });
    expect(await api.previewLayoutPreference(OFFICER, EDITION_ID, { ...CHOICE, spot: READ[0] })).toEqual({ choice: SAVED, spots: READ, thisIssue: VIEW, nextIssue: VIEW, token: 'look-tok' });
    next = false;
    for (const spot of READ.slice(1)) expect((await api.previewLayoutPreference(OFFICER, EDITION_ID, { ...CHOICE, spot })).nextIssue).toBeUndefined();
    expect(await api.saveLayoutPreference(OFFICER, EDITION_ID, CHOICE, 'look-tok')).toBe(CHOICE_ID);
    await api.removeLayoutPreference(OFFICER, CHOICE_ID, 'list-tok');
    expect(seen).toEqual([
      ['preview', EDITION_ID, ChoiceWhere.USUAL, ContentKind.UNSPECIFIED, ''],
      ['preview', EDITION_ID, ChoiceWhere.FIRST, ContentKind.UNSPECIFIED, ''],
      ['preview', EDITION_ID, ChoiceWhere.AFTER_KIND, ContentKind.MINUTES, ''],
      ['preview', EDITION_ID, ChoiceWhere.AFTER_CHOICE, ContentKind.UNSPECIFIED, CHOICE_ID],
      ['save', EDITION_ID, 'look-tok', ContentKind.ANNOUNCEMENT, OFFICE_ID, LayoutSection.END, PieceSize.SMALL, undefined],
      ['remove', CHOICE_ID, 'list-tok'],
    ]);
  });

  it('marks a piece that prints by a saved choice, and fails a choice or an order it cannot read', async () => {
    let spot: { where: ChoiceWhere } = { where: 77 as ChoiceWhere };
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getEditionLayout: () => ({ edition: EDITION, pieces: [{ item: ITEM, printPlace: { section: LayoutSection.END, turn: 1 }, byChoice: true }, { item: ITEM }] }),
        listLayoutPreferences: () => ({ preferences: [{ ...PREFERENCE, spot }] }),
        previewLayoutPreference: () => ({ preference: PREFERENCE }),
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect((await api.getEditionLayout(OFFICER, EDITION_ID)).pieces.map((p) => p.byChoice)).toEqual([true, undefined]);
    await expect(api.listLayoutPreferences(OFFICER)).rejects.toBeInstanceOf(ApiUnavailable);
    spot = { where: ChoiceWhere.FIRST };
    expect((await api.listLayoutPreferences(OFFICER)).choices).toHaveLength(1);
    await expect(api.previewLayoutPreference(OFFICER, EDITION_ID, CHOICE)).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('an API from before C2 has none of these calls: unavailable, and the layout still reads and saves (C2-12)', async () => {
    const server = await grpcServer((router) => router.service(ContentService, { getEditionLayout: () => ({ edition: EDITION }), saveEditionLayout: () => ({ layout: { edition: EDITION } }) }));
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    for (const call of [() => api.listLayoutPreferences(OFFICER), () => api.previewLayoutPreference(OFFICER, EDITION_ID, CHOICE), () => api.saveLayoutPreference(OFFICER, EDITION_ID, CHOICE, 't'), () => api.removeLayoutPreference(OFFICER, CHOICE_ID, 't'), () => api.getNextEdition(OFFICER)]) {
      await expect(call()).rejects.toBeInstanceOf(ApiUnavailable);
    }
    expect((await api.saveEditionLayout(OFFICER, EDITION_ID, 't', [])).edition.id).toBe(EDITION_ID);
  });

  it('reads the next issue, and sends a new one as typed', async () => {
    const day = (iso: string) => ({ year: Number(iso.slice(0, 4)), month: Number(iso.slice(5, 7)), day: Number(iso.slice(8)) });
    const suggested = {
      slug: '2042-02', title: NEW_ISSUE.title, kind: EditionKind.REGULAR, volume: 46, issueNumber: 1, periodStart: day('2042-02-01'), periodEnd: day('2042-03-31'),
      calendarRanges: [{ start: day('2042-02-01'), end: day('2042-03-31') }], submissionDeadline: day('2042-01-10'),
    };
    const answers = [{ last: EDITION, suggested }, { last: EDITION, suggested: { ...suggested, kind: EditionKind.XTRA, submissionDeadline: undefined } }, {}];
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getNextEdition: () => answers.shift() ?? {},
        saveEdition: (req) => {
          const e = req.edition!;
          seen.push([e.id, e.slug, e.title, e.kind, e.volume, e.issueNumber, e.status, e.periodStart?.day, e.periodEnd?.month, e.calendarRanges.length, e.submissionDeadline?.day]);
          return { edition: EDITION };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.getNextEdition(OFFICER)).toMatchObject({ last: { id: EDITION_ID }, next: NEW_ISSUE });
    expect((await api.getNextEdition(OFFICER))?.next).toEqual({ ...NEW_ISSUE, kind: 'xtra', deadline: '' });
    expect(await api.getNextEdition(OFFICER)).toBeUndefined();
    expect((await api.createEdition(OFFICER, NEW_ISSUE)).id).toBe(EDITION_ID);
    await api.createEdition(OFFICER, { ...NEW_ISSUE, kind: 'xtra', ranges: [], deadline: '' });
    expect(seen).toEqual([
      ['', '2042-02', NEW_ISSUE.title, EditionKind.REGULAR, 46, 1, EditionStatus.UNSPECIFIED, 1, 3, 1, 10],
      ['', '2042-02', NEW_ISSUE.title, EditionKind.XTRA, 46, 1, EditionStatus.UNSPECIFIED, 1, 3, 0, undefined],
    ]);
  });
});

describe('grpcEditor: the issue figures and the freeze check (NEWS-RENDER R3a)', () => {
  const EDITION = create(EditionSchema, { id: EDITION_ID, slug: '2027-02', title: 'February–March 2027', volume: 31, issueNumber: 1, status: EditionStatus.COLLECTING, kind: EditionKind.REGULAR });
  const REPORT = { periodLabel: 'Made-up period', beginningCents: 731911n, depositsCents: 4417n, checksCents: 919n, endingCents: 735409n };
  const STATS = { periodLabel: 'Made-up period', entered: 4, exited: 2, total: 131 };

  it('reads and saves each form\'s figures, amounts in cents both ways', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getTreasurerReport: (req) => {
          seen.push(['get-t', req.editionId]);
          return { edition: EDITION };
        },
        saveTreasurerReport: (req) => {
          seen.push(['save-t', req.editionId, req.report]);
          return { edition: EDITION, report: REPORT };
        },
        getMembershipStats: (req) => {
          seen.push(['get-m', req.editionId]);
          return { edition: EDITION, stats: STATS };
        },
        saveMembershipStats: (req) => {
          seen.push(['save-m', req.editionId, req.stats]);
          return { edition: EDITION, stats: STATS };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.getTreasurerReport(OFFICER, EDITION_ID)).toEqual({ edition: expect.objectContaining({ id: EDITION_ID, status: 'collecting' }) });
    const report = { periodLabel: 'Made-up period', beginningCents: 731911, depositsCents: 4417, checksCents: 919, endingCents: 735409 };
    expect(await api.saveTreasurerReport(OFFICER, EDITION_ID, report)).toMatchObject({ figures: report });
    expect(await api.getMembershipStats(OFFICER, EDITION_ID)).toMatchObject({ figures: STATS });
    expect(await api.saveMembershipStats(OFFICER, EDITION_ID, STATS)).toMatchObject({ figures: STATS });
    expect(seen.map((x) => JSON.stringify(x, (k, v: unknown) => (k === '$typeName' ? undefined : typeof v === 'bigint' ? `${v}n` : v)))).toEqual([
      JSON.stringify(['get-t', EDITION_ID]),
      JSON.stringify(['save-t', EDITION_ID, { periodLabel: 'Made-up period', beginningCents: '731911n', depositsCents: '4417n', checksCents: '919n', endingCents: '735409n' }]),
      JSON.stringify(['get-m', EDITION_ID]),
      JSON.stringify(['save-m', EDITION_ID, STATS]),
    ]);
  });

  it('reads the freeze check: the figures, and both hashes as hex (none while the issue cannot be built, or not hex)', async () => {
    let call = 0;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getFreezeCheck: () => {
          call += 1;
          return call === 1
            ? { edition: EDITION, treasurer: REPORT, membership: STATS, membersInputSha256: HASH_M, publicInputSha256: HASH_P }
            : { edition: EDITION, membersInputSha256: 'not-hex', publicInputSha256: HASH_P.toUpperCase() };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.getFreezeCheck(OFFICER, EDITION_ID)).toEqual({
      edition: expect.objectContaining({ id: EDITION_ID }),
      treasurer: { periodLabel: 'Made-up period', beginningCents: 731911, depositsCents: 4417, checksCents: 919, endingCents: 735409 },
      membership: STATS,
      hashes: { members: HASH_M, public: HASH_P },
    });
    expect(await api.getFreezeCheck(OFFICER, EDITION_ID)).toEqual({ edition: expect.objectContaining({ id: EDITION_ID }), hashes: { members: '', public: '' } });
  });

  it('COMPOSE C1: reads what an issue still needs, by name; the amounts only where given; and sends the tick as compared', async () => {
    let call = 0;
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getIssueChecks: (req) => {
          call += 1;
          seen.push(['checks', req.editionId]);
          if (call === 1) return { edition: EDITION, minutes: MinutesState.MISSING, treasurer: ReportState.MISSING, membership: FiguresState.MISSING, figuresWithheld: true };
          if (call === 2) {
            return {
              edition: EDITION,
              minutes: MinutesState.WAITING,
              treasurer: ReportState.COMPARED,
              membership: FiguresState.IN,
              newerMinutesWaiting: true,
              report: REPORT,
              inMinutes: {
                beginning: [{ before: 'We began with $', amount: '7,319.11', after: ' in all.', clippedBefore: false, clippedAfter: false }],
                deposits: [],
                checks: [{ before: 'Paid ', amount: '9.19', after: '', clippedBefore: true, clippedAfter: false }, { before: 'and ', amount: '9.19', after: ' again', clippedBefore: false, clippedAfter: true }],
                ending: [],
                minutesSha256: HASH_M,
                reportSha256: HASH_P,
                ticked: true,
                tickLapsed: false,
              },
              balance: { earlier: EDITION, earlierEndingCents: 731900n, beginningCents: 731911n, differenceCents: 11n },
              carriedMembership: { earlier: EDITION, earlierTotal: 6000, entered: 4413, exited: 2917, total: 6271, expectedTotal: 7496 },
            };
          }
          if (call === 3) return { edition: EDITION, minutes: MinutesState.IN, treasurer: ReportState.IN, membership: FiguresState.IN, balance: { beginningCents: 5n }, carriedMembership: { total: 3 } };
          return { edition: EDITION, minutes: 9 as MinutesState, treasurer: ReportState.IN, membership: FiguresState.IN };
        },
        tickReportCompared: (req) => {
          seen.push(['tick', req.editionId, req.minutesSha256, req.reportSha256]);
          return {};
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.getIssueChecks(OFFICER, EDITION_ID)).toEqual({ edition: expect.objectContaining({ id: EDITION_ID }), minutes: 'missing', treasurer: 'missing', membership: 'missing', figuresWithheld: true, newerMinutesWaiting: false });
    expect(await api.getIssueChecks(OFFICER, EDITION_ID)).toEqual({
      edition: expect.objectContaining({ id: EDITION_ID }),
      minutes: 'waiting',
      treasurer: 'compared',
      membership: 'in',
      figuresWithheld: false,
      newerMinutesWaiting: true,
      report: { periodLabel: 'Made-up period', beginningCents: 731911, depositsCents: 4417, checksCents: 919, endingCents: 735409 },
      inMinutes: {
        passages: {
          beginning: [{ before: 'We began with $', amount: '7,319.11', after: ' in all.', clippedBefore: false, clippedAfter: false }],
          deposits: [],
          checks: [{ before: 'Paid ', amount: '9.19', after: '', clippedBefore: true, clippedAfter: false }, { before: 'and ', amount: '9.19', after: ' again', clippedBefore: false, clippedAfter: true }],
          ending: [],
        },
        minutesSha256: HASH_M,
        reportSha256: HASH_P,
        ticked: true,
        tickLapsed: false,
      },
      balance: { earlier: expect.objectContaining({ id: EDITION_ID }), earlierEndingCents: 731900, beginningCents: 731911 },
      carriedMembership: { earlier: expect.objectContaining({ id: EDITION_ID }), earlierTotal: 6000, entered: 4413, exited: 2917, total: 6271 },
    });
    expect(await api.getIssueChecks(OFFICER, EDITION_ID)).toMatchObject({ balance: { earlierEndingCents: 0, beginningCents: 5 }, carriedMembership: { total: 3 } });
    expect((await api.getIssueChecks(OFFICER, EDITION_ID).catch((error: Error) => error)) instanceof ApiUnavailable).toBe(true);
    await api.tickReportCompared(OFFICER, EDITION_ID, { minutesSha256: HASH_M, reportSha256: 'NOT-HEX' });
    await expect(api.getIssueChecks(OFFICER, 'next')).rejects.toBeInstanceOf(ApiNotFound);
    await expect(api.tickReportCompared(OFFICER, 'next', { minutesSha256: HASH_M, reportSha256: HASH_P })).rejects.toBeInstanceOf(ApiNotFound);
    expect(seen).toEqual([['checks', EDITION_ID], ['checks', EDITION_ID], ['checks', EDITION_ID], ['checks', EDITION_ID], ['tick', EDITION_ID, HASH_M, '']]);
  });

  it('never sends an edition id that is not one, and refuses an answer with no edition or an amount it cannot hold exactly', async () => {
    let asked = 0;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getTreasurerReport: () => {
          asked += 1;
          return asked === 1 ? {} : { edition: EDITION, report: { ...REPORT, endingCents: 2n ** 60n } };
        },
        getFreezeCheck: () => ({}),
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    for (const call of [
      () => api.getTreasurerReport(OFFICER, 'next'),
      () => api.saveTreasurerReport(OFFICER, 'next', { periodLabel: 'p', beginningCents: 0, depositsCents: 0, checksCents: 0, endingCents: 0 }),
      () => api.getMembershipStats(OFFICER, 'next'),
      () => api.saveMembershipStats(OFFICER, 'next', { periodLabel: 'p', entered: 0, exited: 0, total: 0 }),
      () => api.getFreezeCheck(OFFICER, 'next'),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(ApiNotFound);
    }
    expect(asked).toBe(0);
    await expect(api.getTreasurerReport(OFFICER, EDITION_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.getTreasurerReport(OFFICER, EDITION_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.getFreezeCheck(OFFICER, EDITION_ID)).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('grpcEditor: the sign-off and Publish (NEWS-RENDER R5b-2)', () => {
  const EDITION = create(EditionSchema, { id: EDITION_ID, slug: '2027-02', title: 'February–March 2027', volume: 31, issueNumber: 1, status: EditionStatus.COLLECTING, kind: EditionKind.REGULAR });
  const AT = timestampFromDate(new Date('2027-01-05T15:00:00Z'));
  const REQUEST = {
    id: JOB_ID,
    editionId: EDITION_ID,
    membersInputSha256: HASH_M,
    publicInputSha256: HASH_P,
    status: SignoffStatus.SENT_BACK,
    requestedAt: AT,
    toldAt: AT,
    toldHow: SignoffHow.IN_PERSON,
    turns: [
      { tier: 1, opensAt: AT, open: true, barred: false, reason: 'holder', hoursAfterTold: 0, waitHours: 72 },
      { tier: 2, open: false, barred: true, reason: '', hoursAfterTold: 72, waitHours: 72 },
    ],
    decision: { decision: 'sent_back', tier: 1, reason: 'holder', decidedAt: AT, note: 'Made-up note' },
  };
  const VIEW = {
    id: JOB_ID,
    editionId: EDITION_ID,
    hashes: { members: HASH_M, public: HASH_P },
    status: 'sent_back',
    requestedAt: new Date('2027-01-05T15:00:00Z'),
    toldAt: new Date('2027-01-05T15:00:00Z'),
    toldHow: 'in_person',
    turns: [
      { tier: 1, opensAt: new Date('2027-01-05T15:00:00Z'), open: true, barred: false, reason: 'holder', hoursAfterTold: 0, waitHours: 72 },
      { tier: 2, opensAt: undefined, open: false, barred: true, reason: '', hoursAfterTold: 72, waitHours: 72 },
    ],
    decision: { decision: 'sent_back', tier: 1, reason: 'holder', decidedAt: new Date('2027-01-05T15:00:00Z'), note: 'Made-up note' },
  };

  it('sends each call with its ids, hashes, how, away and note, and reads each answer into the pages\' shape', async () => {
    const seen: unknown[] = [];
    const strip = (x: unknown) => JSON.parse(JSON.stringify(x, (k, v: unknown) => (k === '$typeName' ? undefined : v))) as unknown;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getSignoff: (req) => {
          seen.push(['get', strip(req)]);
          return {
            edition: { ...EDITION, publicPdfFileId: ITEM_ID },
            signoff: REQUEST,
            earlier: [{ ...REQUEST, status: SignoffStatus.SUPERSEDED, decision: undefined, toldHow: SignoffHow.UNSPECIFIED }],
            proofs: [],
            pieces: [{ office: 'Made-up Office', title: 'Made-up Title' }],
            membersInputSha256: HASH_M,
            publicInputSha256: 'nope',
            canAsk: true,
            canDecide: false,
            myTier: 0,
            whyNot: 'Made-up reason',
            canDeclare: true,
            rosterNotes: ['Made-up note'],
          };
        },
        openSignoff: (req) => {
          seen.push(['open', strip(req)]);
          return { signoff: REQUEST };
        },
        recordSignoffTold: (req) => {
          seen.push(['told', strip(req)]);
          return { signoff: REQUEST };
        },
        declareSignoffAway: (req) => {
          seen.push(['away', strip(req)]);
          return {};
        },
        signOffEdition: (req) => {
          seen.push(['sign', strip(req)]);
          return { signoff: REQUEST };
        },
        sendBackEdition: (req) => {
          seen.push(['back', strip(req)]);
          return { signoff: REQUEST };
        },
        listSignoffWaiting: () => ({ waiting: [{ edition: EDITION, requestId: JOB_ID, tier: 1 }], rosterNotes: ['Made-up roster'] }),
        getPublishCheck: (req) => {
          seen.push(['check', strip(req)]);
          return { edition: EDITION, finals: [], signoff: REQUEST, ready: false, whyNot: 'Made-up why' };
        },
        publishEdition: (req) => {
          seen.push(['publish', strip(req)]);
          return { edition: { ...EDITION, status: EditionStatus.PUBLISHED, publicPdfFileId: ITEM_ID, membersPdfFileId: JOB_ID } };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const page = await api.getSignoff(OFFICER, EDITION_ID);
    expect(page).toEqual({
      edition: expect.objectContaining({ id: EDITION_ID, publicPdfFileId: ITEM_ID }),
      signoff: VIEW,
      earlier: [{ ...VIEW, status: 'superseded', toldHow: '', decision: undefined }].map((view) => Object.fromEntries(Object.entries(view).filter(([key]) => key !== 'decision'))),
      proofs: [],
      pieces: [{ office: 'Made-up Office', title: 'Made-up Title' }],
      hashes: { members: HASH_M, public: '' },
      canAsk: true,
      canDecide: false,
      myTier: 0,
      whyNot: 'Made-up reason',
      canDeclare: true,
      rosterNotes: ['Made-up note'],
    });
    expect(page.edition.membersPdfFileId).toBeUndefined();
    expect(await api.openSignoff(OFFICER, EDITION_ID, { members: HASH_M, public: HASH_P })).toEqual(VIEW);
    expect(await api.recordSignoffTold(OFFICER, JOB_ID, 'in_person')).toEqual(VIEW);
    await api.declareSignoffAway(OFFICER, EDITION_ID, { standAside: true });
    await api.declareSignoffAway(OFFICER, EDITION_ID, { until: '2027-02-14' });
    expect(await api.signOffEdition(OFFICER, JOB_ID, { members: HASH_M, public: HASH_P })).toEqual(VIEW);
    expect(await api.sendBackEdition(OFFICER, JOB_ID, { members: HASH_M, public: HASH_P }, 'Made-up note')).toEqual(VIEW);
    expect(await api.listSignoffWaiting(OFFICER)).toEqual({ waiting: [{ edition: expect.objectContaining({ id: EDITION_ID }), requestId: JOB_ID, tier: 1 }], rosterNotes: ['Made-up roster'] });
    expect(await api.getPublishCheck(OFFICER, EDITION_ID)).toEqual({ edition: expect.objectContaining({ id: EDITION_ID }), finals: [], signoff: VIEW, ready: false, whyNot: 'Made-up why' });
    expect(await api.publishEdition(OFFICER, EDITION_ID)).toMatchObject({ status: 'published', publicPdfFileId: ITEM_ID, membersPdfFileId: JOB_ID });
    expect(seen).toEqual([
      ['get', { editionId: EDITION_ID }],
      ['open', { editionId: EDITION_ID, membersInputSha256: HASH_M, publicInputSha256: HASH_P }],
      ['told', { requestId: JOB_ID, how: SignoffHow.IN_PERSON }],
      ['away', { editionId: EDITION_ID, standAside: true }],
      ['away', { editionId: EDITION_ID, standAside: false, awayUntil: { year: 2027, month: 2, day: 14 } }],
      ['sign', { requestId: JOB_ID, membersInputSha256: HASH_M, publicInputSha256: HASH_P }],
      ['back', { requestId: JOB_ID, membersInputSha256: HASH_M, publicInputSha256: HASH_P, note: 'Made-up note' }],
      ['check', { editionId: EDITION_ID }],
      ['publish', { editionId: EDITION_ID }],
    ]);
  });

  it('refuses a request it cannot read (no request, a decision of another kind), and never sends an id that is not one', async () => {
    let asked = 0;
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        openSignoff: () => {
          asked += 1;
          return asked === 1 ? {} : { signoff: { ...REQUEST, decision: { decision: 'withdrawn' } } };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    await expect(api.openSignoff(OFFICER, EDITION_ID, { members: HASH_M, public: HASH_P })).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.openSignoff(OFFICER, EDITION_ID, { members: HASH_M, public: HASH_P })).rejects.toBeInstanceOf(ApiUnavailable);
    for (const call of [() => api.signOffEdition(OFFICER, 'x', { members: HASH_M, public: HASH_P }), () => api.getSignoff(OFFICER, '../x'), () => api.publishEdition(OFFICER, 'x')]) {
      await expect(call()).rejects.toBeInstanceOf(ApiNotFound);
    }
    expect(asked).toBe(2);
  });
});

describe('editorFromEnv', () => {
  it('is off without API_URL and in the public-only build, unavailable when set wrongly, on otherwise', () => {
    const lines: string[] = [];
    expect(editorFromEnv({}, { publicOnly: false, log: () => {} })).toBeUndefined();
    expect(editorFromEnv({ API_URL: 'http://127.0.0.1:1' }, { publicOnly: true, log: () => {} })).toBeUndefined();
    expect(editorFromEnv({ API_URL: 'ftp://x' }, { publicOnly: false, log: (l) => lines.push(l) })).toBeDefined();
    expect(lines).toHaveLength(1);
    expect(editorFromEnv({ API_URL: 'http://127.0.0.1:1' }, { publicOnly: false, log: () => {} })).toBeDefined();
  });
});

describe('editorApi', () => {
  it('is made once per process, from its environment', () => {
    expect(editorApi()).toBe(editorApi());
  });
});

describe('editorReader', () => {
  const NOW = 1_800_000_000;
  const signedIn = (groups: string[]) => {
    const store = new TokenStore<Tokens>();
    const session = newSession({ sub: '0f8e2c4a-1b3d-4e5f-8a9b-0c1d2e3f4a5b', groups }, NOW - 60);
    store.put(session.sid, { access_token: 'tok.en', expires_at: NOW + 3600 }, session.exp);
    return { session, deps: { tokens: store, now: () => NOW } };
  };

  it('gives the token of an officer, the Admin or the Webmaster, each without the officers group too', () => {
    for (const groups of [['nwfl-officers'], ['nwfl-admin'], ['nwfl-webmaster'], ['nwfl-users', 'nwfl-webmaster']]) {
      const { session, deps } = signedIn(groups);
      expect(editorReader(session, deps), groups.join()).toEqual({ reader: { bearer: 'tok.en' }, lapsed: false });
    }
  });

  it('gives nothing to no session, a member, or a stray group name', () => {
    expect(editorReader(undefined, signedIn([]).deps)).toEqual({ reader: undefined, lapsed: false });
    for (const groups of [['nwfl-members'], ['nwfl-membership-approvers'], ['mensa-nwfl-webmaster']]) {
      const { session, deps } = signedIn(groups);
      expect(editorReader(session, deps), groups.join()).toEqual({ reader: undefined, lapsed: false });
    }
  });

  it('gives nothing to a near-miss name that the session keeps, so it reaches the gate', () => {
    for (const group of ['nwfl-webmasters', 'nwfl-officer', 'nwfl-officers-old', 'nwfl-admins', 'nwfl-admin-x', 'nwfl-web']) {
      const { session, deps } = signedIn([group]);
      expect(session.groups, group).toEqual([group]);
      expect(editorReader(session, deps), group).toEqual({ reader: undefined, lapsed: false });
    }
  });

  it("gives each session its own token, never another's", () => {
    const store = new TokenStore<Tokens>();
    const writer = newSession({ sub: '00000000-0000-4000-8000-0000000000a1', groups: ['nwfl-officers'] }, NOW - 60);
    const approver = newSession({ sub: '00000000-0000-4000-8000-0000000000eb', groups: ['nwfl-webmaster'] }, NOW - 60);
    store.put(writer.sid, { access_token: 'writer.tok', expires_at: NOW + 3600 }, writer.exp);
    store.put(approver.sid, { access_token: 'approver.tok', expires_at: NOW + 3600 }, approver.exp);
    const deps = { tokens: store, now: () => NOW };
    expect(editorReader(writer, deps).reader).toEqual({ bearer: 'writer.tok' });
    expect(editorReader(approver, deps).reader).toEqual({ bearer: 'approver.tok' });
    const stranger = newSession({ sub: '00000000-0000-4000-8000-0000000000ad', groups: ['nwfl-admin'] }, NOW - 60);
    expect(editorReader(stranger, deps)).toEqual({ reader: undefined, lapsed: true });
  });
});

// EDITOR E3: the two public reads the writer screens need beside the workflow, sent as the public
// (no bearer, no cookie): the roster, for the office ids an item is posted as, and the office's
// upcoming events, for the President's report's events box.
describe('grpcEditor: the public reads beside the workflow (E3)', () => {
  const at = (iso: string) => timestampFromDate(new Date(iso));

  it('reads the roster as the public: each active office by id, slug and title, in roster order', async () => {
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getRoster: () => ({
          offices: [
            { id: OFFICE_ID, slug: 'president', title: 'President', sortOrder: 1, active: true, roleAlias: 'president@nwflorida.us' },
            { id: '22222222-2222-4222-8222-222222222222', slug: 'social', title: 'Social Chair', sortOrder: 7, active: true },
            { id: '33333333-3333-4333-8333-333333333333', slug: 'retired', title: 'Retired Office', sortOrder: 9, active: false },
          ],
        }),
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.offices()).toEqual([
      { id: OFFICE_ID, slug: 'president', title: 'President' },
      { id: '22222222-2222-4222-8222-222222222222', slug: 'social', title: 'Social Chair' },
    ]);
    expect(server.headers[0]?.['authorization']).toBeUndefined();
    expect(server.headers[0]?.['cookie']).toBeUndefined();
  });

  it("reads an office's events as the public: its one-offs, and its series' dates by the series' host", async () => {
    const SERIES_ID = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
    const OTHER = '22222222-2222-4222-8222-222222222222';
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(EventService, {
        listOccurrences: (req) => {
          const day = (d: { year: number; month: number; day: number } | undefined) => d && { year: d.year, month: d.month, day: d.day };
          seen.push({ from: day(req.from), to: day(req.to), includeCancelled: req.includeCancelled });
          return {
            occurrences: [
              { id: `${SERIES_ID}:2026-11-18`, seriesId: SERIES_ID, title: 'Wednesday Lunchers', startsAt: at('2026-11-18T17:30:00Z'), endsAt: at('2026-11-18T19:00:00Z'), status: OccurrenceStatus.SCHEDULED, localDate: { year: 2026, month: 11, day: 18 } },
              { id: 'a0000000-0000-4000-8000-000000000001', title: 'Board games', status: OccurrenceStatus.CANCELLED, statusNote: 'Snow', localDate: { year: 2026, month: 11, day: 20 }, ownerOfficeId: OFFICE_ID },
              { id: 'a0000000-0000-4000-8000-000000000002', title: 'Happy hour', status: OccurrenceStatus.TENTATIVE, startsAt: at('2026-11-21T23:00:00Z'), localDate: { year: 2026, month: 11, day: 21 }, ownerOfficeId: OTHER },
              { id: 'a0000000-0000-4000-8000-000000000003', title: 'Unknown status', status: OccurrenceStatus.UNSPECIFIED, localDate: { year: 2026, month: 11, day: 22 }, ownerOfficeId: OFFICE_ID },
            ],
          };
        },
        listSeries: () => ({ series: [{ id: SERIES_ID, slug: 'lunch', title: 'Wednesday Lunchers', hostOfficeId: OFFICE_ID, active: true }] }),
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    expect(await api.officeEvents(OFFICE_ID, '2026-11-17', '2027-01-15')).toEqual([
      { id: `${SERIES_ID}:2026-11-18`, title: 'Wednesday Lunchers', date: '2026-11-18', start: '11:30', end: { date: '2026-11-18', time: '13:00' }, status: 'scheduled', statusNote: '' },
      { id: 'a0000000-0000-4000-8000-000000000001', title: 'Board games', date: '2026-11-20', status: 'cancelled', statusNote: 'Snow' },
    ]);
    expect(seen).toEqual([{ from: { year: 2026, month: 11, day: 17 }, to: { year: 2027, month: 1, day: 15 }, includeCancelled: true }]);
    for (const h of server.headers) {
      expect(h['authorization']).toBeUndefined();
      expect(h['cookie']).toBeUndefined();
    }
  });

  it('is unavailable when a public read fails, whatever the code, logged by call and code only', async () => {
    for (const code of [Code.NotFound, Code.PermissionDenied, Code.Unavailable]) {
      const refuse = () => {
        throw new ConnectError('SECRET-MESSAGE', code);
      };
      const server = await grpcServer((router) => {
        router.service(ContentService, { getRoster: refuse });
        router.service(EventService, { listOccurrences: refuse, listSeries: refuse });
      });
      const lines: string[] = [];
      const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, (line) => lines.push(line));
      await expect(api.offices()).rejects.toMatchObject({ name: 'ApiUnavailable', rpc: 'GetRoster' });
      await expect(api.officeEvents(OFFICE_ID, '2026-11-17', '2026-12-17')).rejects.toMatchObject({ name: 'ApiUnavailable' });
      expect(lines.length).toBeGreaterThanOrEqual(2);
      expect(lines.join('\n')).not.toContain('SECRET');
    }
    const api = unavailableEditor();
    await expect(api.offices()).rejects.toMatchObject({ name: 'ApiUnavailable', rpc: 'GetRoster' });
    await expect(api.officeEvents(OFFICE_ID, '2026-11-17', '2026-12-17')).rejects.toMatchObject({ name: 'ApiUnavailable', rpc: 'ListOccurrences' });
  });
});

describe('editorAdmits (E3)', () => {
  it('admits an officer, the Admin and the Webmaster, and nobody else', () => {
    for (const groups of [['nwfl-officers'], ['nwfl-admin'], ['nwfl-webmaster'], ['nwfl-members', 'nwfl-office-president', 'nwfl-officers']]) expect(editorAdmits({ groups }), groups.join()).toBe(true);
    for (const groups of [[], ['nwfl-members'], ['nwfl-office-president'], ['nwfl-membership-approvers'], ['nwfl-officers-x']]) expect(editorAdmits({ groups }), groups.join()).toBe(false);
    expect(editorAdmits(undefined)).toBe(false);
  });
});

describe('grpcEditor: when an item last changed (E3 fix 1)', () => {
  // The API is released first, so it can give a kind of piece this site was built without.
  describe('a kind the site does not know', () => {
    const LATER = 99 as ContentKind;
    const serve = async (items: object[], older = false) => {
      const lines: string[] = [];
      const server = await grpcServer((router) =>
        router.service(ContentService, {
          listWorkingItems: (req) => ({ items: older && req.states.length > 0 ? [] : items, total: 7, ...(older ? {} : { list: req.list }) }),
          getWorkingItem: () => ({ item: items[0]! }),
        }),
      );
      return { lines, api: grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, (line) => lines.push(line)) };
    };
    const later = { ...ITEM, id: 'c0e20000-0000-4000-8000-0000000000aa', slug: 'a-later-one', kind: LATER };

    it.each(['news', 'issues'] as const)('is left out of every list (%s), counted, with one log line that names no piece', async (list) => {
      const { api, lines } = await serve([later, ITEM, later]);
      const paged = await api.officerList(OFFICER, list, 1);
      expect(paged).toMatchObject({ total: 7, pages: 1, leftOut: 2 });
      const queue = await api.listWorkingItems(OFFICER);
      expect(queue.leftOut).toBe(2);
      for (const { items } of [paged, queue]) expect(items.map((item) => [item.id, item.kind])).toEqual([[ITEM_ID, 'announcement']]);
      expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual(['OfficerList', 'ListWorkingItems'].map((rpc) => ({ level: 'warn', msg: 'pieces of a kind the site does not know were left out', rpc, count: 2 })));
    });

    it('is left out of the lists made from an API that has none', async () => {
      const { api, lines } = await serve([later, ITEM], true);
      const made = await api.officerList(OFFICER, 'news', 1);
      expect(made).toMatchObject({ total: 1, pages: 1, leftOut: 1 });
      expect(made.items.map((item) => item.id)).toEqual([ITEM_ID]);
      expect(lines).toHaveLength(1);
    });

    it('is not found when opened by its address', async () => {
      const { api } = await serve([later]);
      await expect(api.getWorkingItem(OFFICER, ITEM_ID)).rejects.toBeInstanceOf(ApiNotFound);
    });

    it('is no excuse for an answer the site cannot read: no kind at all, or a state it does not know, still fails', async () => {
      for (const wrong of [{ ...ITEM, kind: ContentKind.UNSPECIFIED }, { ...ITEM, state: 99 as ItemState }]) {
        const { api } = await serve([wrong]);
        await expect(api.officerList(OFFICER, 'news', 1)).rejects.toBeInstanceOf(ApiUnavailable);
        await expect(api.listWorkingItems(OFFICER)).rejects.toBeInstanceOf(ApiUnavailable);
        await expect(api.getWorkingItem(OFFICER, ITEM_ID)).rejects.toBeInstanceOf(ApiUnavailable);
      }
    });
  });

  it('reads last_changed_at, and lists published and taken-down items by their states', async () => {
    const CHANGED = new Date('2026-11-12T20:05:00Z');
    const seen: number[][] = [];
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        listWorkingItems: (req) => {
          seen.push([...req.states]);
          return { items: [{ ...ITEM, lastChangedAt: timestampFromDate(CHANGED) }] };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const [listed] = (await api.listWorkingItems(OFFICER, { states: ['published', 'withdrawn'] })).items;
    expect(listed?.lastChangedAt).toEqual(CHANGED);
    expect(seen).toEqual([[ItemState.PUBLISHED, ItemState.WITHDRAWN]]);
    const server2 = await grpcServer((router) => router.service(ContentService, { getWorkingItem: () => ({ item: ITEM }) }));
    expect((await grpcEditor({ baseUrl: server2.url, timeoutMs: 2000 }, () => {}).getWorkingItem(OFFICER, ITEM_ID)).lastChangedAt).toBeUndefined();
  });
});

describe('grpcEditor: auto-save (E3 round 2)', () => {
  it('reads each version\'s base to the microsecond, and sends it back with a save, automatic or not', async () => {
    const seen: unknown[] = [];
    const stamp = { seconds: 1794528300n, nanos: 123456000 };
    const answer = clone(ContentItemSchema, ITEM);
    answer.working!.updatedAt = create(TimestampSchema, stamp);
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        getWorkingItem: () => ({ item: answer }),
        saveDraft: (req) => {
          seen.push({ base: req.baseUpdatedAt === undefined ? undefined : { seconds: req.baseUpdatedAt.seconds, nanos: req.baseUpdatedAt.nanos }, auto: req.auto });
          return { item: answer };
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const base = (await api.getWorkingItem(OFFICER, ITEM_ID)).working?.base;
    expect(base).toBe('1794528300.123456000');
    const draft = { itemId: ITEM_ID, title: 'T', summary: '', visibility: 'public' as const, markup: 'x' };
    await api.saveDraft(OFFICER, { ...draft, base: base!, auto: true });
    await api.saveDraft(OFFICER, draft);
    expect(seen).toEqual([
      { base: stamp, auto: true },
      { base: undefined, auto: false },
    ]);
  });

  it('tells a save from a base someone else has changed since from any other refusal', async () => {
    let message = 'This draft was changed by someone else since you opened it';
    const server = await grpcServer((router) =>
      router.service(ContentService, {
        saveDraft: () => {
          throw new ConnectError(message, Code.FailedPrecondition);
        },
      }),
    );
    const api = grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, () => {});
    const draft = { itemId: ITEM_ID, title: 'T', summary: '', visibility: 'public' as const, markup: 'x', base: '1.0' };
    await expect(api.saveDraft(OFFICER, draft)).rejects.toBeInstanceOf(DraftChanged);
    message = 'an automatic save only saves a draft';
    await expect(api.saveDraft(OFFICER, draft)).rejects.toMatchObject({ name: 'EditorRefused', reason: 'an automatic save only saves a draft' });
  });

  it('turns a base into a timestamp and back exactly; a base that is no number is no current base', () => {
    expect(baseToken(create(TimestampSchema, { seconds: 5n, nanos: 7000 }))).toBe('5.000007000');
    expect(baseTimestamp('1794528300.123456000')).toMatchObject({ seconds: 1794528300n, nanos: 123456000 });
    expect(baseTimestamp('')).toBeUndefined();
    for (const junk of ['x', '1.2.3', '-1.0', '1.1234567890', '1e9.0']) expect(baseTimestamp(junk), junk).toMatchObject({ seconds: 0n, nanos: 0 });
  });
});
