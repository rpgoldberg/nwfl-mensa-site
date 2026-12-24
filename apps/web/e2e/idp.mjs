// @ts-check
// A local OpenID provider for the e2e suite only (oidc-provider), standing in
// for the club's Authentik: never a shared host. It knows twenty-two made-up
// people, requires PKCE, takes the client secret in the body
// (client_secret_post), puts name and groups in the ID token as Authentik does,
// and offers RP-initiated logout, reached through a cancel view as
// Authentik's is (SIGNOUT-A). Consent is skipped for the one client, as a
// first-party provider would. Its own pages are plain forms that load nothing
// from elsewhere (the library's samples import a web font, and WebKit then
// lost a sign-in now and then). Settings come from the environment.
//
// A14: as A16 provisions Authentik, the access token is a JWT for the API
// alone (aud nwfl-site, RS256), with the groups claim, a UUID subject, and an
// hour's life at most (the API refuses a longer one). Three people exist for the
// edge cases: "lapsed", whose token lives 20 s (under the site's 30 s margin,
// so it is never forwarded), "refused", whose token the stand-in API
// refuses (e2e/api.mjs), and "articles-down", a member whose articles read the
// stand-in API cannot answer. With IDP_TLS_KEY and IDP_TLS_CERT (PEM) it serves
// https, as the real API requires of an issuer (the redaction lane).
import http from 'node:http';
import https from 'node:https';
import Provider, { errors } from 'oidc-provider';

const env = process.env;
const port = Number(env['IDP_PORT'] ?? 9090);
const tls = env['IDP_TLS_KEY'] && env['IDP_TLS_CERT'] ? { key: env['IDP_TLS_KEY'], cert: env['IDP_TLS_CERT'] } : undefined;
const issuer = `${tls ? 'https' : 'http'}://127.0.0.1:${port}`;
/** The oidc-provider's end-session route (its default); the one path the cancel view goes on to. */
const END_SESSION_PATH = '/session/end';

/** The API as a resource: the access token's audience is its client id, as Authentik sets it. */
const RESOURCE = 'urn:nwfl:api';
const AUDIENCE = 'nwfl-site';

/**
 * By the login typed at the sign-in form. Each id is the subject, a UUID as Authentik's user_uuid mode
 * makes it (the API refuses any other). Kept in step with e2e/stand-in.ts (ACCOUNTS).
 * @type {Record<string, { id: string, name: string, givenName?: string, groups: string[], tokenSeconds?: number }>}
 */
const LOGINS = {
  officer: { id: '00000000-0000-4000-8000-0000000000a1', name: 'Alex Sample', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-president'] },
  member: { id: '00000000-0000-4000-8000-0000000000b2', name: 'Jordan Example', groups: ['nwfl-members'] },
  // PDFVIEW fix 2: a member to whom the API lists two issues as their public copy alone (api.mjs MIXED_PUBLIC_ONLY).
  mixed: { id: '00000000-0000-4000-8000-0000000000b3', name: 'Ellis Example', groups: ['nwfl-members'] },
  pending: { id: '00000000-0000-4000-8000-0000000000c3', name: 'Casey Placeholder', groups: ['nwfl-pending'] },
  // A long name, for the header's layout on a narrow phone at large text.
  'long-name': { id: '00000000-0000-4000-8000-0000000000d4', name: 'Maximiliana Bartholomew-Fitzgerald Examplesworth', groups: ['nwfl-members', 'nwfl-officers'] },
  refused: { id: '00000000-0000-4000-8000-0000000000e5', name: 'Riley Testcase', groups: ['nwfl-members'] },
  lapsed: { id: '00000000-0000-4000-8000-0000000000f6', name: 'Quinn Example', groups: ['nwfl-members'], tokenSeconds: 20 },
  'articles-down': { id: '00000000-0000-4000-8000-0000000000a7', name: 'Morgan Example', groups: ['nwfl-members'] },
  // D4: member standing in the API's records, but no members group in the claim (a stale or missing group).
  stale: { id: '00000000-0000-4000-8000-0000000000b8', name: 'Avery Sample', groups: [] },
  // D4: the officers group alone, without the members group: the site does not read it as a member's.
  'officer-only': { id: '00000000-0000-4000-8000-0000000000a9', name: 'Drew Example', groups: ['nwfl-officers'] },
  // AC6 (b): every enrolee is in nwfl-users alone; standing lives only in the API's records (member here, pending next).
  enrolee: { id: '00000000-0000-4000-8000-0000000000c1', name: 'Sam Sample', groups: ['nwfl-users'] },
  'enrolee-pending': { id: '00000000-0000-4000-8000-0000000000c2', name: 'Robin Example', groups: ['nwfl-users'] },
  // No enrolee group and a token that lapses at once: never told to sign in again for members reading.
  'lapsed-outsider': { id: '00000000-0000-4000-8000-0000000000c4', name: 'Jamie Placeholder', groups: ['nwfl-officers'], tokenSeconds: 20 },
  // SOLO-APPROVE: the Admin, who alone sets the approval rule, and the Webmaster, who approves but is not the Admin.
  // EDITOR E4: the Admin holds the Publications Officer's and the Newsletter Editor's seats too, as the club's Admin does.
  admin: { id: '00000000-0000-4000-8000-0000000000ad', name: 'Pat Example', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-publications', 'nwfl-office-editor', 'nwfl-admin'] },
  webmaster: { id: '00000000-0000-4000-8000-0000000000eb', name: 'Lee Placeholder', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-webmaster'] },
  // SOLO-APPROVE: the Admin's group alone, without the officers group (the API serves the Admin either way).
  'lone-admin': { id: '00000000-0000-4000-8000-0000000000ae', name: 'Rowan Example', groups: ['nwfl-admin'] },
  // S2: the Admin, an officer, whose token lapses at once: each officer page then says to sign in again.
  'lapsed-admin': { id: '00000000-0000-4000-8000-0000000000af', name: 'Hollis Sample', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-admin'], tokenSeconds: 20 },
  // EDITOR E3: the Treasurer, whose token outlives the site's 30-second margin by 15 seconds: time to open
  // an item and type, then the sign-in runs out before Save draft.
  'writer-lapsing': { id: '00000000-0000-4000-8000-0000000000f7', name: 'Sage Example', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-treasurer'], tokenSeconds: 45 },
  // W-SIGNUP: an enrolee with no account yet; one an officer invited (fc INVITE1's groups); and the
  // Membership Officer, a membership approver, who also has a sign-up of their own in the queue.
  // PROFILE-ID: a given name, which the sign-up's first name is prefilled from.
  newcomer: { id: '00000000-0000-4000-8000-0000000000d1', name: 'Sky Sample', givenName: 'Sky', groups: ['nwfl-users'] },
  invitee: { id: '00000000-0000-4000-8000-0000000000d2', name: 'Taylor Example', groups: ['nwfl-users', 'nwfl-members', 'nwfl-invited'] },
  approver: { id: '00000000-0000-4000-8000-0000000000d3', name: 'Blair Example', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-membership', 'nwfl-membership-approvers'] },
  // W-SIGNUP fix 1: an enrolee whose sign-up an approver rejected (the API removed the account with it);
  // a membership approver who is not an officer; and a Webmaster who is not in the officers group.
  'turned-down': { id: '00000000-0000-4000-8000-0000000000d5', name: 'Dana Sample', groups: ['nwfl-users'] },
  // A member whose account ended: the API takes a new sign-up from them.
  ended: { id: '00000000-0000-4000-8000-0000000000d9', name: 'Sasha Sample', givenName: 'Sasha', groups: ['nwfl-users'] },
  // A member again after their account ended, whose officer tools are off for now.
  returned: { id: '00000000-0000-4000-8000-0000000000dc', name: 'Casey Returned', givenName: 'Casey', groups: ['nwfl-users', 'nwfl-officers', 'nwfl-office-secretary'] },
  'lone-approver': { id: '00000000-0000-4000-8000-0000000000d6', name: 'Jordan Placeholder', groups: ['nwfl-users', 'nwfl-membership-approvers'] },
  'lone-webmaster': { id: '00000000-0000-4000-8000-0000000000d7', name: 'Kai Example', groups: ['nwfl-users', 'nwfl-webmaster'] },
  // REOPEN: rejected sign-ups (the API removed each account with it), one per browser project, which
  // that project's run reopens (api.mjs REJECTED).
  'reopen-desktop': { id: '00000000-0000-4000-8000-0000000000e1', name: 'Ari Example', groups: ['nwfl-users'] },
  'reopen-phone': { id: '00000000-0000-4000-8000-0000000000e2', name: 'Bo Sample', groups: ['nwfl-users'] },
  'reopen-iphone': { id: '00000000-0000-4000-8000-0000000000e3', name: 'Cam Placeholder', groups: ['nwfl-users'] },
  // REOPEN: the Membership Officer's seat without the approvers group: reopens, never decides; and the
  // same seat whose token the stand-in API refuses (api.mjs REFUSED_SEAT_SUBJECT).
  'seat-only': { id: '00000000-0000-4000-8000-0000000000e6', name: 'Quinn Placeholder', groups: ['nwfl-users', 'nwfl-officers', 'nwfl-office-membership'] },
  'seat-refused': { id: '00000000-0000-4000-8000-0000000000e7', name: 'Morgan Sample', groups: ['nwfl-users', 'nwfl-officers', 'nwfl-office-membership'] },
  // EDITOR E6: the Treasurer, an officer whose seat owns none of the President's events.
  treasurer: { id: '00000000-0000-4000-8000-0000000000f8', name: 'Treasurer Sample', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-treasurer'] },
  // EDITOR E4: an officer in two seats, the Member at Large's and the Secretary's, who picks which one they act for.
  'two-seats': { id: '00000000-0000-4000-8000-0000000000f9', name: 'Rory Placeholder', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-member-at-large', 'nwfl-office-secretary'] },
  // OFFICER-VERIFY: an officer with no member account, whose tools wait for the membership check (api.mjs).
  'officer-unverified': { id: '00000000-0000-4000-8000-0000000000fa', name: 'Avery Placeholder', givenName: 'Avery', groups: ['nwfl-users', 'nwfl-officers', 'nwfl-office-treasurer'] },
  // OFFICER-VERIFY fix round 3: an approved member given an officer power later, whose first name the check never
  // confirmed (a fresh check is theirs to ask for), and an approved guest member who waits for the Admin's grant.
  'officer-recheck': { id: '00000000-0000-4000-8000-0000000000fb', name: 'Robbie Placeholder', givenName: 'Robbie', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-secretary'] },
  'officer-guest': { id: '00000000-0000-4000-8000-0000000000fc', name: 'Gale Placeholder', givenName: 'Gale', groups: ['nwfl-members', 'nwfl-officers'] },
  // SIGNUP-RETRY: a sign-up the check did not confirm, and one whose check could not be completed. NAME-LOCK: a member
  // whose names the check confirmed, one whose names are being checked, and an officer with confirmed names who may ask for a fresh check.
  unconfirmed: { id: '00000000-0000-4000-8000-000000000101', name: 'Sunny Madeup', givenName: 'Sunny', groups: ['nwfl-users'] },
  'check-failed': { id: '00000000-0000-4000-8000-000000000102', name: 'Frankie Madeup', groups: ['nwfl-users'] },
  'name-confirmed': { id: '00000000-0000-4000-8000-000000000103', name: 'Marley Madeup', groups: ['nwfl-users'] },
  'name-checking': { id: '00000000-0000-4000-8000-000000000104', name: 'Remi Madeup', groups: ['nwfl-users'] },
  'officer-confirmed': { id: '00000000-0000-4000-8000-000000000105', name: 'Toni Madeup', groups: ['nwfl-members', 'nwfl-officers'] },
  // PR2a: the Newsletter Editor alone (no Admin), who puts an issue together and freezes it.
  editor: { id: '00000000-0000-4000-8000-0000000000fd', name: 'Ellery Placeholder', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'] },
  // Event pictures: the three for whom the stand-in has picture sets open (picture-sets.mjs OPEN_FOR): one who makes a
  // set, one who approves it, and the Admin. For everybody else they are closed.
  'pictures-officer': { id: '00000000-0000-4000-8000-000000000201', name: 'Perry Madeup', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-president'] },
  'pictures-approver': { id: '00000000-0000-4000-8000-000000000202', name: 'Pip Madeup', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-treasurer'] },
  'pictures-admin': { id: '00000000-0000-4000-8000-000000000203', name: 'Paz Madeup', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-admin'] },
};
const BY_ID = new Map(Object.values(LOGINS).map((a) => [a.id, a]));

/** @param {string} title @param {string} body */
const page = (title, body) =>
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;

const provider = new Provider(issuer, {
  clients: [
    {
      client_id: String(env['CLIENT_ID']),
      client_secret: String(env['CLIENT_SECRET']),
      redirect_uris: [String(env['REDIRECT_URI'])],
      post_logout_redirect_uris: [String(env['POST_LOGOUT_REDIRECT_URI'])],
      token_endpoint_auth_method: 'client_secret_post',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    },
  ],
  pkce: { required: () => true },
  // VET: the site asks for the email scope by default (server/auth-config.mjs), as Authentik offers it.
  claims: { openid: ['sub'], profile: ['name', 'given_name', 'groups'], email: ['email', 'email_verified'] },
  conformIdTokenClaims: false,
  cookies: { keys: ['e2e-only-not-a-secret'] },
  features: {
    devInteractions: { enabled: false },
    resourceIndicators: {
      enabled: true,
      defaultResource: () => RESOURCE,
      // The client asks for no resource at the token endpoint: the granted one is used, so the access token is the API's JWT.
      useGrantedResource: () => true,
      /** @param {import('oidc-provider').KoaContextWithOIDC} ctx @param {string} indicator */
      getResourceServerInfo(ctx, indicator) {
        if (indicator !== RESOURCE) throw new errors.InvalidTarget();
        const accountId = ctx.oidc.entities.AuthorizationCode?.accountId;
        const seconds = (accountId && BY_ID.get(accountId)?.tokenSeconds) || 3600;
        return { scope: 'site', audience: AUDIENCE, accessTokenTTL: seconds, accessTokenFormat: 'jwt', jwt: { sign: { alg: 'RS256' } } };
      },
    },
    rpInitiatedLogout: {
      enabled: true,
      /** @param {import('oidc-provider').KoaContextWithOIDC} ctx @param {string} form */
      async logoutSource(ctx, form) {
        ctx.body = page(
          'Sign out of the provider?',
          `${form}<button type="submit" form="op.logoutForm" name="logout" value="yes">Yes, sign me out</button> <button type="submit" form="op.logoutForm">No, stay signed in</button>`,
        );
      },
    },
  },
  /** The groups claim in the API's access token, as Authentik's scope mapping puts it there. @param {unknown} _ctx @param {any} token */
  async extraTokenClaims(_ctx, token) {
    return token.kind === 'AccessToken' ? { groups: BY_ID.get(String(token.accountId))?.groups ?? [] } : undefined;
  },
  /** @param {unknown} _ctx @param {string} id */
  async findAccount(_ctx, id) {
    const account = BY_ID.get(id);
    const claims = account ? { name: account.name, ...(account.givenName ? { given_name: account.givenName } : {}), groups: account.groups } : { name: id, groups: [] };
    return { accountId: id, claims: async () => ({ sub: id, ...claims }) };
  },
  /** @param {import('oidc-provider').KoaContextWithOIDC} ctx */
  async loadExistingGrant(ctx) {
    const { oidc } = ctx;
    const grantId = oidc.result?.consent?.grantId || oidc.session?.grantIdFor(String(oidc.client?.clientId));
    if (grantId) return oidc.provider.Grant.find(grantId);
    const grant = new oidc.provider.Grant({ clientId: String(oidc.client?.clientId), accountId: String(oidc.session?.accountId) });
    grant.addOIDCScope('openid profile email');
    grant.addOIDCClaims(['name', 'groups']);
    grant.addResourceScope(RESOURCE, 'site');
    await grant.save();
    return grant;
  },
});

/** @param {http.IncomingMessage} req */
async function form(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return new URLSearchParams(body);
}

const app = provider.callback();

// The sign-in step (the library's own interaction pages are off): a login
// form, any password, and a Cancel link that answers access_denied.
// SIGNIN-SLOW (e2e/signin-slow.spec.ts only, with IDP_TEST_CONTROL=1): counts of /auth and /token, and
// the next N token calls taken and never answered, as a slow path out through the edge would.
const control = env['IDP_TEST_CONTROL'] === '1';
const counts = { auth: 0, token: 0 };
let stalls = 0;

/** @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} pathname @returns {boolean} handled */
function testControl(req, res, pathname) {
  if (pathname === '/auth') counts.auth++;
  if (pathname === '/token') {
    counts.token++;
    if (stalls > 0) {
      stalls--;
      req.resume();
      return true;
    }
  }
  if (pathname === '/test/stall-tokens') {
    stalls = Number(new URL(req.url ?? '/', issuer).searchParams.get('n') ?? 0);
    counts.auth = counts.token = 0;
    res.writeHead(204).end();
    return true;
  }
  if (pathname === '/test/counts') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(counts));
    return true;
  }
  return false;
}

/**
 * SIGNOUT-A: Authentik's cancel view (/flows/-/cancel/), which sign-out passes through. Authentik drops any
 * unfinished flow there, then goes on to `next`, decoded once, only when it has no host, dropping login_hint;
 * otherwise it goes to its default sign-out flow. This stand-in keeps no flows and is never more lenient: it
 * goes on only to its own end-session path, with no space or control character, and sends anything else to
 * the default sign-out flow.
 * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {URL} url
 */
async function cancelFlow(req, res, url) {
  // As on a slow phone, for a browser that carries this cookie (e2e/signout.spec.ts): time for another request.
  const slow = Number(/(?:^|; )idp-slow-ms=(\d{1,4})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1] ?? 0);
  if (slow > 0) await new Promise((resolve) => setTimeout(resolve, slow));
  // For a browser that carries this one: signed out with no page of its own, straight back by redirects.
  if (/(?:^|; )idp-straight-back=1(?:;|$)/.test(req.headers.cookie ?? '')) {
    res.writeHead(302, { Location: String(env['POST_LOGOUT_REDIRECT_URI']), 'Set-Cookie': ['_session=; Path=/; Max-Age=0', '_session.legacy=; Path=/; Max-Age=0'], 'Cache-Control': 'no-store' }).end();
    return;
  }

  const next = url.searchParams.get('next') ?? '';
  const plain = !/\s/.test(next) && ![...next].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
  const target = /^\/[^/\\]/.test(next) && plain ? new URL(next, issuer) : undefined;
  if (!target || target.origin !== new URL(issuer).origin || target.pathname !== END_SESSION_PATH) {
    res.writeHead(302, { Location: '/flows/-/default/invalidation/', 'Cache-Control': 'no-store' }).end();
    return;
  }
  if (target.searchParams.has('login_hint')) target.searchParams.delete('login_hint');
  res.writeHead(302, { Location: END_SESSION_PATH + target.search, 'Cache-Control': 'no-store' }).end();
}

/**
 * End-session with no ID token, as the sign-in server answers it: with a return address, refused; without one, the
 * session here ends and the sign-in page shows.
 * @param {http.ServerResponse} res @param {URL} url
 */
function endWithoutToken(res, url) {
  if (url.searchParams.has('post_logout_redirect_uri')) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('Bad Request');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': ['_session=; Path=/; Max-Age=0', '_session.legacy=; Path=/; Max-Age=0'] });
  res.end(page('Sign-in', '<p>Sign in to go on.</p>'));
}

/** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
async function listener(req, res) {
  const url = new URL(req.url ?? '/', issuer);
  const pathname = url.pathname;
  if (control && testControl(req, res, pathname)) return;
  if (pathname === '/flows/-/cancel/') return cancelFlow(req, res, url);
  if (pathname === END_SESSION_PATH && req.method === 'GET' && !url.searchParams.has('id_token_hint')) return endWithoutToken(res, url);
  const match = /^\/interaction\/([\w-]+)(\/abort)?$/.exec(pathname);
  if (!match) return app(req, res);
  try {
    const details = await provider.interactionDetails(req, res);
    if (match[2]) {
      return await provider.interactionFinished(req, res, { error: 'access_denied', error_description: 'End-User aborted interaction' }, { mergeWithLastSubmission: false });
    }
    if (req.method === 'POST') {
      const login = (await form(req)).get('login') ?? '';
      return await provider.interactionFinished(req, res, { login: { accountId: LOGINS[login]?.id ?? login } }, { mergeWithLastSubmission: false });
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(
      page(
        'Sign-in',
        `<form method="post" action="/interaction/${details.uid}"><label>Login <input required type="text" name="login"></label> <label>Password <input required type="password" name="password"></label> <button type="submit">Sign-in</button></form><p><a href="/interaction/${details.uid}/abort">[ Cancel ]</a></p>`,
      ),
    );
  } catch (error) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end(String(error));
  }
}

(tls ? https.createServer(tls, listener) : http.createServer(listener)).listen(port, '127.0.0.1', () => console.log(JSON.stringify({ msg: 'test identity provider listening', issuer })));
