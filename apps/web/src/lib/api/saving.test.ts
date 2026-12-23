// A saving call with no clear answer is NotConfirmed; one the API says it did not make, one that was never sent, and
// every read, is plainly unavailable. Against real servers: one that saves and then answers late, or is cut off.
import { readFileSync } from 'node:fs';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalRuleService } from '../../gen/nwfl/mensa/v1/approval_pb.js';
import { ContentService } from '../../gen/nwfl/mensa/v1/content_pb.js';
import { EventService } from '../../gen/nwfl/mensa/v1/event_pb.js';
import { MembershipService } from '../../gen/nwfl/mensa/v1/membership_pb.js';
import { ApiUnavailable } from './client';
import { grpcEditor } from './editor';
import { grpcMembership } from './membership';
import { grpcOfficer } from './officer';
import { API_NOT_MADE, NotConfirmed, failureOf } from './saving';

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function serve(routes: (router: ConnectRouter) => void): Promise<{ url: string; cut: () => void }> {
  const adapter = connectNodeAdapter({ routes, grpc: true, grpcWeb: false, connect: false });
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer((req, res) => void adapter(req, res));
  server.on('session', (s) => sessions.add(s));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const cut = () => {
    for (const s of sessions) s.destroy();
  };
  closers.push(() => {
    cut();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cut };
}

const ME = { bearer: 'officer.tok-en' };
const quiet = () => {};
const caught = (call: Promise<unknown>) => call.then(() => 'answered', (error: unknown) => (error as Error).name);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One saving call of each client, against a server whose every handler does `then` once it has saved. */
async function each(then: (cut: () => void) => unknown, timeoutMs = 2000): Promise<{ heard: string[]; saved: number }> {
  let saved = 0;
  let cut = () => {};
  const handler = async () => {
    saved += 1;
    await then(cut);
    return {};
  };
  const server = await serve((router) => {
    router.service(ContentService, { withdraw: handler });
    router.service(EventService, { saveOccurrence: handler });
    router.service(MembershipService, { rejectSignup: handler });
    router.service(ApprovalRuleService, { setApprovalRule: handler });
  });
  cut = server.cut;
  const config = { baseUrl: server.url, timeoutMs };
  const editor = grpcEditor(config, quiet);
  const calls = [
    () => editor.withdraw(ME, '00000000-0000-4000-8000-000000000001'),
    () => editor.saveOccurrence(ME, { title: 'Picnic' }),
    () => grpcMembership(config, quiet).rejectSignup(ME, '00000000-0000-4000-8000-000000000001', {}),
    () => grpcOfficer(config, quiet).setApprovalRule(ME, { scope: 'content', rule: 'two_person', reason: 'x', expectedRevision: '' }),
  ];
  const heard: string[] = [];
  for (const call of calls) heard.push(await caught(call()));
  return { heard, saved };
}
const all = (name: string) => ({ heard: [name, name, name, name], saved: 4 });
const fails = (code: Code, message = 'x') => () => {
  throw new ConnectError(message, code);
};

describe('a saving call', () => {
  it('that the API says it cannot tell about is not confirmed', async () => {
    expect(await each(fails(Code.Unknown))).toEqual(all('NotConfirmed'));
  });
  it('that saved and answers after the site stopped waiting is not confirmed', async () => {
    expect(await each(() => pause(400), 100)).toEqual(all('NotConfirmed'));
  });
  it('that saved and was cut off before its answer is not confirmed', async () => {
    expect(await each((cut) => (cut(), pause(50)))).toEqual(all('NotConfirmed'));
  });
  it('whose answer the site cannot read is not confirmed', async () => {
    const { heard } = await each(() => undefined);
    // An event and a setting are missing from these empty answers; the other two calls need nothing from theirs.
    expect([heard[1], heard[3]]).toEqual(['NotConfirmed', 'NotConfirmed']);
  });
  it('that something between the two answered for, unavailable or broken in other words, is not confirmed', async () => {
    expect(await each(fails(Code.Unavailable, 'connection closed'))).toEqual(all('NotConfirmed'));
    expect(await each(fails(Code.Internal, 'stream closed'))).toEqual(all('NotConfirmed'));
  });
  it('that the API says it did not make is plainly unavailable', async () => {
    for (const code of [Code.Unavailable, Code.Internal]) expect(await each(fails(code, API_NOT_MADE[code])), Code[code]).toEqual(all('ApiUnavailable'));
    expect((await each(fails(Code.ResourceExhausted))).heard).toEqual(all('ApiUnavailable').heard);
  });
  it('that was never sent is plainly unavailable', async () => {
    const server = await serve(() => {});
    closers.splice(0).forEach((close) => close());
    await pause(20);
    expect(await caught(grpcEditor({ baseUrl: server.url, timeoutMs: 2000 }, quiet).withdraw(ME, '00000000-0000-4000-8000-000000000001'))).toBe('ApiUnavailable');
  });
});

it('a read is plainly unavailable, whatever happened to it', () => {
  for (const [service, rpc] of [[EventService, 'ListSeries'], [MembershipService, 'ListMembers'], [ContentService, 'GetWorkingItem']] as const) {
    expect(failureOf([service], rpc, new ConnectError('x', Code.Unknown))).toStrictEqual(new ApiUnavailable(rpc));
  }
  expect(failureOf([ContentService, EventService], 'SaveSeries', new Error('x'))).toStrictEqual(new NotConfirmed('SaveSeries'));
});

it("the words for a change that was not made are the API's own", () => {
  const read = (file: string) => readFileSync(new URL(`../../../../api/src/${file}`, import.meta.url), 'utf8');
  expect(read('db/errors.ts')).toContain(`UNAVAILABLE = '${API_NOT_MADE[Code.Unavailable]}'`);
  expect(read('grpc/interceptors.ts')).toContain(`new ConnectError('${API_NOT_MADE[Code.Internal]}', Code.Internal)`);
});
