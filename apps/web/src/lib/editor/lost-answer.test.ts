// A step whose answer was lost (NotConfirmed) says to look first, and where; the pages' own test
// (test/components/not-confirmed.test.ts) covers the steps a page posts straight on.
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentKind, ContentService } from '../../gen/nwfl/mensa/v1/content_pb.js';
import { EventOccurrenceSchema, EventSeriesSchema, EventService } from '../../gen/nwfl/mensa/v1/event_pb.js';
import { AlreadyMade, type EditorApi, ID_IN_USE, grpcEditor } from '../api/editor';
import { NotConfirmed } from '../api/saving';
import { runTick, tickedLine } from './checks';
import { runKeep } from './choices';
import { runLayoutSave } from './layout';
import { actingChoice, rowKey, runReview } from './review';
import { runSignStep } from './signoff';

const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const ME = { bearer: 'x' };
const HASH = 'a'.repeat(64);
const field = (form: Record<string, string>) => (name: string) => form[name];
/** An API whose reads are given, and whose every other call was sent and its answer lost. */
const lost = (reads: Record<string, unknown> = {}) => new Proxy({}, { get: (_t, name: string) => () => (name in reads ? Promise.resolve(reads[name]) : Promise.reject(new NotConfirmed(name))) }) as EditorApi;
const SAVED = 'We could not confirm that this was saved. Please look first, then try again only if it is missing.';
const step = (done: string) => `We could not confirm that this was ${done}. Please look first, then try again only if it was not.`;

describe('a lost answer', () => {
  it('on the tick: back to the issue, which says so', async () => {
    const done = await runTick(lost(), ME, ID, field({ confirm: 'yes', minutes: HASH, report: HASH }));
    expect(done).toEqual({ redirect: `/officer-area/issues/${ID}?tick=unknown#still-needed` });
    expect(tickedLine(new URLSearchParams('tick=unknown'))).toBe(`${step('ticked')} The page below shows it as it is now.`);
  });
  it('on a choice kept for later issues, and on either layout form', async () => {
    const choice = { kind: 'article', officeId: '', section: 'article', size: 'normal', spot: undefined } as never;
    expect(await runKeep(lost(), ME, ID, choice, HASH, [])).toMatchObject({ status: 503, unavailable: true, notice: SAVED, look: { href: '/officer-area/issues/choices' } });
    for (const what of ['layout', 'standing'] as const) expect(await runLayoutSave(lost(), ME, ID, what, HASH, [])).toMatchObject({ notice: SAVED, look: { href: `/officer-area/issues/${ID}/layout` } });
  });
  it('on the answers saved before an approval: stops there, and the approval is not sent', async () => {
    const link = { url: 'https://club.example/a', label: 'a', where: 'in the text', loginWalled: false, neverFetched: false, answeredByLabel: '', reviewerAnswer: 'none' as const, accepted: false };
    const api = { getWorkingItem: { id: ID, state: 'ready' }, getItemLinks: { linksSha256: new Uint8Array(32), links: [link] } };
    const form = { hash: HASH, links_hash: '0'.repeat(64), 'row-0': rowKey(link), 'answer-0': 'yes', 'note-0': 'It opens.' };
    const kept = { notes: { [rowKey(link)]: 'It opens.' } };
    const look = { href: `/officer-area/approvals/${ID}` };
    expect(await runReview(lost(api), ME, ID, field({ step: 'links', ...form }), actingChoice([], []))).toMatchObject({ status: 503, notice: SAVED, look, kept });
    expect(await runReview(lost(api), ME, ID, field({ step: 'approve', ...form }), actingChoice([], []))).toMatchObject({ status: 503, notice: `Your answers: ${SAVED} It was not approved.`, look, kept });
  });
  it('on each step of the sign-off', async () => {
    const hashes = { members_hash: HASH, public_hash: HASH };
    const steps: [Record<string, string>, string][] = [
      [{ step: 'ask', ...hashes }, 'asked for'],
      [{ step: 'told', request: ID, how: 'phone' }, 'recorded'],
      [{ step: 'aside' }, 'recorded'],
      [{ step: 'away', until: '2031-02-01' }, 'recorded'],
      [{ step: 'sign', request: ID, ...hashes }, 'signed off'],
      [{ step: 'back', request: ID, ...hashes, note: 'The date is wrong.' }, 'sent back'],
    ];
    for (const [form, done] of steps) expect(await runSignStep(lost(), ME, ID, field(form)), form['step']).toMatchObject({ status: 503, notice: step(done), look: { href: `/officer-area/issues/${ID}/sign` } });
  });
});

describe('a form that made it before', () => {
  let url = '';
  let close = () => {};
  const seen: string[] = [];
  beforeAll(async () => {
    const routes = (router: ConnectRouter) => {
      router.service(ContentService, { createItem: (r) => (seen.push(r.newId), { item: { id: ID, slug: 'a', kind: ContentKind.ARTICLE, state: 1 }, already: r.newId !== '' }) });
      router.service(EventService, {
        saveOccurrence: (r) => (seen.push(r.newId), { occurrence: create(EventOccurrenceSchema, { id: ID }), already: r.newId !== '' }),
        saveSeries: (r) => (seen.push(r.newId), { series: create(EventSeriesSchema, { id: ID }), already: r.newId !== '' }),
      });
    };
    const adapter = connectNodeAdapter({ routes, grpc: true, grpcWeb: false, connect: false });
    const sessions = new Set<http2.ServerHttp2Session>();
    const server = http2.createServer((req, res) => void adapter(req, res));
    server.on('session', (s) => sessions.add(s));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => {
      for (const s of sessions) s.destroy();
      server.close();
    };
  });
  afterAll(() => close());

  it('and one whose id is in use for something else is told apart from any other refusal', async () => {
    const refusing = async (words: string) => {
      const adapter = connectNodeAdapter({ routes: (router) => void router.service(ContentService, { createItem: () => Promise.reject(new ConnectError(words, Code.FailedPrecondition)) }), grpc: true, grpcWeb: false, connect: false });
      const sessions = new Set<http2.ServerHttp2Session>();
      const server = http2.createServer((req, res) => void adapter(req, res));
      server.on('session', (s) => sessions.add(s));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const api = grpcEditor({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs: 2000 }, () => {});
      const error = await api.createItem(ME, { kind: 'article', officeId: ID, slug: 'a', title: 'A', newId: ID }).catch((e: Error) => e.name);
      for (const s of sessions) s.destroy();
      server.close();
      return error;
    };
    expect([await refusing(ID_IN_USE), await refusing('not allowed in this state')]).toEqual(['FormUsed', 'EditorRefused']);
  });

  it('is told apart from one that makes it now, with what is stored', async () => {
    const api = grpcEditor({ baseUrl: url, timeoutMs: 2000 }, () => {});
    const calls = [
      (newId?: string) => api.createItem(ME, { kind: 'article', officeId: ID, slug: 'a', title: 'A', ...(newId === undefined ? {} : { newId }) }),
      (newId?: string) => api.saveOccurrence(ME, { title: 'A' }, newId === undefined ? {} : { newId }),
      (newId?: string) => api.saveSeries(ME, { title: 'A' }, undefined, newId),
    ];
    for (const call of calls) {
      expect((await call()).id).toBe(ID);
      const again = await call(ID).catch((error: unknown) => error);
      expect(again).toBeInstanceOf(AlreadyMade);
      expect((again as AlreadyMade).made.id).toBe(ID);
    }
    expect(seen).toEqual(['', ID, '', ID, '', ID]);
  });
});
