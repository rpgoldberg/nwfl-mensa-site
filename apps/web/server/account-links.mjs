// @ts-check
// PASSKEY-NOTE: the account page's two links to the sign-in server (Authentik, run for the club), from
// config, each written exactly as https on login.nwflmensa.us, with no port, user part or fragment:
//   - Add a passkey (SITE_PASSKEY_ADD_URL). By default the server's sign-in, which then comes back to its
//     passkey flow (/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F, exactly as
//     written: a site session usually outlives the sign-in server's, and that server does not send a
//     signed-out visitor to sign in by itself). Also a flow of its own (/if/flow/<slug>/, the direct
//     passkey flow) or a stage's configure page (/flows/-/configure/<stage uuid>/), with no query.
//   - Change password (SITE_PASSWORD_CHANGE_URL): a stage's configure page only, known once that stage
//     exists; no default, so no link until it is set.
// Anything else is refused: that link is not shown, and start says why once (start.mjs), naming the
// setting, never the value.

const ORIGIN = 'https://login.nwflmensa.us';
export const ADD_PASSKEY_DEFAULT = `${ORIGIN}/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F`;
const FLOW = /^\/if\/flow\/[a-z0-9]+(?:-[a-z0-9]+)*\/$/;
const CONFIGURE = /^\/flows\/-\/configure\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/$/;

/** @typedef {{ addPasskey?: string, changePassword?: string }} AccountLinks */

/**
 * A path on the sign-in server, written exactly as given: what was written must be the parsed origin
 * and path, so no user part, port, query or fragment gets in, not even an empty ? or #.
 *
 * @param {string} raw
 * @param {RegExp[]} paths
 */
function onServer(raw, paths) {
  /** @type {URL} */
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return raw === url.origin + url.pathname && url.origin === ORIGIN && paths.some((path) => path.test(url.pathname));
}

const SETTINGS = /** @type {const} */ ({
  addPasskey: {
    name: 'SITE_PASSKEY_ADD_URL',
    accepted: (/** @type {string} */ raw) => raw === ADD_PASSKEY_DEFAULT || onServer(raw, [FLOW, CONFIGURE]),
    shapes: `${ADD_PASSKEY_DEFAULT}, ${ORIGIN}/if/flow/<slug>/ or ${ORIGIN}/flows/-/configure/<stage uuid>/`,
    fallback: ADD_PASSKEY_DEFAULT,
  },
  changePassword: {
    name: 'SITE_PASSWORD_CHANGE_URL',
    accepted: (/** @type {string} */ raw) => onServer(raw, [CONFIGURE]),
    shapes: `${ORIGIN}/flows/-/configure/<stage uuid>/`,
    fallback: undefined,
  },
});

/**
 * @param {Record<string, string | undefined>} env
 * @returns {{ links: AccountLinks, refused: string[] }}
 */
export function accountLinks(env) {
  /** @type {AccountLinks} */
  const links = {};
  /** @type {string[]} */
  const refused = [];
  for (const field of /** @type {const} */ (['changePassword', 'addPasskey'])) {
    const { name, accepted, shapes, fallback } = SETTINGS[field];
    const raw = env[name] || fallback;
    if (raw === undefined) continue;
    if (accepted(raw)) links[field] = raw;
    else refused.push(`${name} must be ${shapes}`);
  }
  return { links, refused };
}
