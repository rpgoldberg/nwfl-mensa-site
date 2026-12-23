// @ts-check
// Signing in at the local test identity provider (e2e/idp.mjs) over plain HTTP, no browser: the
// session's Cookie header, for checks that send their own requests.
import http from 'node:http';
import https from 'node:https';

/**
 * One request with this jar's cookies, by host name; what it sets is kept.
 *
 * @param {Map<string, Map<string, string>>} jar
 * @param {URL} url
 * @param {string} [form] a form body to post
 * @param {string} [ca] the one certificate trusted over https (PEM)
 * @returns {Promise<{ status: number, location: string | undefined, body: string }>}
 */
function ask(jar, url, form, ca) {
  const cookies = jar.get(url.host) ?? new Map();
  jar.set(url.host, cookies);
  const headers = {
    Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    ...(form === undefined ? {} : { Origin: url.origin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(Buffer.byteLength(form)) }),
  };
  const options = { method: form === undefined ? 'GET' : 'POST', headers };
  return new Promise((resolve, reject) => {
    /** @param {http.IncomingMessage} res */
    const read = (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('error', reject);
      res.on('end', () => {
        for (const set of res.headers['set-cookie'] ?? []) {
          const [pair = '', ...attributes] = set.split(';');
          const name = pair.slice(0, pair.indexOf('='));
          if (attributes.some((a) => /^\s*max-age=0$/i.test(a))) cookies.delete(name);
          else cookies.set(name, pair.slice(name.length + 1));
        }
        resolve({ status: res.statusCode ?? 0, location: res.headers.location, body });
      });
    };
    const req = url.protocol === 'https:' ? https.request(url, { ...options, ca }, read) : http.request(url, options, read);
    req.on('error', reject);
    req.end(form);
  });
}

/**
 * @param {string} site the site's own address (the test TLS edge)
 * @param {string} login one of the provider's made-up people
 * @param {string} [ca] the test TLS edge's own certificate, PEM (e2e/servers.ts TLS_CERT_FILE)
 * @returns {Promise<string>} the Cookie header of their session
 */
export async function signInCookie(site, login, ca) {
  /** @type {Map<string, Map<string, string>>} */
  const jar = new Map();
  let url = new URL('/sign-in?return=%2Fabout', site);
  /** @type {string | undefined} */
  let form;
  for (let step = 0; step < 15; step += 1) {
    const answer = await ask(jar, url, form, ca);
    form = undefined;
    if (answer.location !== undefined) {
      url = new URL(answer.location, url);
      // Back on the site and past the callback: the page asked for, or the person's first stop (/account).
      if (url.origin === new URL(site).origin && url.pathname !== '/auth/callback') return [...(jar.get(url.host) ?? [])].map(([name, value]) => `${name}=${value}`).join('; ');
      continue;
    }
    const action = /<form method="post" action="(\/interaction\/[\w-]+)">/.exec(answer.body)?.[1];
    if (action === undefined) throw new Error(`sign-in stopped at ${url.pathname} with ${answer.status}`);
    url = new URL(action, url);
    form = new URLSearchParams({ login, password: 'any' }).toString();
  }
  throw new Error('sign-in took too many steps');
}
