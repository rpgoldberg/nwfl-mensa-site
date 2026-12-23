// Which token clients the service accepts, read from the environment: each
// client is on only when its issuer is set; issuer and JWKS must be https.
import { describe, expect, it } from 'vitest';
import { CALLERS, CALLER_ENV, CHECKER, STRANGER, TUNNEL, WEB, WEB_CANARY } from '../../test/helpers/callers.js';
import { rejectAllTokens } from './caller.js';
import { readAuthConfig as readConfig, toClientConfigs, verifierFrom } from './config.js';

const ISS = 'https://login.nwflorida.us/application/o/nwfl-site/';

/** The settings under test, beside the caller names every start needs. */
const readAuthConfig = (env: Record<string, string | undefined>) => readConfig({ ...CALLER_ENV, ...env });

describe('readAuthConfig', () => {
  it('accepts no client at all when nothing is set: every token is then refused', () => {
    expect(readAuthConfig({})).toEqual({ clients: [], callers: CALLERS, groupPrefix: 'nwfl-', officerVerify: null });
  });

  // OFFICER-VERIFY: the switch rolls dark. Unset, empty or off is off; on is on, with the chapter's own local
  // group; anything else refuses to start, so a typo never leaves an operator believing the check is on.
  it.each([
    [undefined, null],
    ['', null],
    ['off', null],
    ['on', { chapterGroup: 'Northwest Florida Mensa' }],
  ])('reads OFFICER_VERIFY=%j as %j', (value, mode) => {
    const chapter = { CHAPTER_GROUP_NAME: 'Northwest Florida Mensa' };
    expect(readAuthConfig(value === undefined ? chapter : { ...chapter, OFFICER_VERIFY: value }).officerVerify).toEqual(mode);
  });

  it.each(['ON', 'true', '1', ' on', 'yes'])('refuses to start on OFFICER_VERIFY=%j', (value) => {
    expect(() => readAuthConfig({ OFFICER_VERIFY: value, CHAPTER_GROUP_NAME: 'Northwest Florida Mensa' })).toThrow(/OFFICER_VERIFY must be on or off/);
  });

  // OFFICER-VERIFY: the chapter's own local group name, which tells a chapter member from a guest; switched on only.
  it('switched on, reads CHAPTER_GROUP_NAME, trimmed, when it is one of the known local groups', () => {
    expect(readAuthConfig({ OFFICER_VERIFY: 'on', CHAPTER_GROUP_NAME: 'Northwest Florida Mensa' }).officerVerify).toEqual({ chapterGroup: 'Northwest Florida Mensa' });
    expect(readAuthConfig({ OFFICER_VERIFY: 'on', CHAPTER_GROUP_NAME: '  Boston Mensa ' }).officerVerify).toEqual({ chapterGroup: 'Boston Mensa' });
  });

  it.each(['Northwest Florida', 'northwest florida mensa', 'No group assigned'])('switched on, refuses to start on CHAPTER_GROUP_NAME=%j', (value) => {
    expect(() => readAuthConfig({ OFFICER_VERIFY: 'on', CHAPTER_GROUP_NAME: value })).toThrow(/CHAPTER_GROUP_NAME must be one of the local group names/);
  });

  it.each([undefined, '', '   '])('refuses to start with OFFICER_VERIFY on and CHAPTER_GROUP_NAME %j: no officer could ever be a chapter member', (value) => {
    const env = value === undefined ? { OFFICER_VERIFY: 'on' } : { OFFICER_VERIFY: 'on', CHAPTER_GROUP_NAME: value };
    expect(() => readAuthConfig(env)).toThrow(/CHAPTER_GROUP_NAME must be set when OFFICER_VERIFY is on/);
  });

  // Fix round 1: switched off, CHAPTER_GROUP_NAME is not read at all (develop never read it): unset, empty,
  // blank or not a known group, the API starts, and no chapter group is in use.
  it.each([undefined, '', '   ', 'Northwest Florida', 'No group assigned', 'Northwest Florida Mensa'])('switched off, ignores CHAPTER_GROUP_NAME=%j', (value) => {
    for (const off of [undefined, '', 'off']) {
      const env: Record<string, string> = {};
      if (off !== undefined) env['OFFICER_VERIFY'] = off;
      if (value !== undefined) env['CHAPTER_GROUP_NAME'] = value;
      expect(readAuthConfig(env).officerVerify).toBeNull();
    }
  });

  it('reads the chapter\'s group prefix from SITE_GROUP_PREFIX (CF-ISO-0), and refuses to start on a bad one', () => {
    expect(readAuthConfig({ SITE_GROUP_PREFIX: 'mensa-nwfl-' }).groupPrefix).toBe('mensa-nwfl-');
    expect(() => readAuthConfig({ SITE_GROUP_PREFIX: '' })).toThrow(/SITE_GROUP_PREFIX/);
    expect(() => readAuthConfig({ SITE_GROUP_PREFIX: 'nwfl-office-' })).toThrow(/SITE_GROUP_PREFIX/);
  });

  it('turns a client on by its issuer, with defaults for audience, JWKS, scope and subject', () => {
    const config = readAuthConfig({
      SITE_OIDC_ISSUER: ISS,
      AGENT_OIDC_ISSUER: 'https://login.nwflorida.us/application/o/nwfl-agent/',
      VERIFIER_OIDC_ISSUER: 'https://login.nwflorida.us/application/o/nwfl-verifier/',
    });
    expect(config.clients).toEqual([
      { kind: 'site', issuer: ISS, audience: 'nwfl-site', jwksUrl: `${ISS}jwks/` },
      {
        kind: 'agent',
        issuer: 'https://login.nwflorida.us/application/o/nwfl-agent/',
        audience: 'nwfl-agent',
        jwksUrl: 'https://login.nwflorida.us/application/o/nwfl-agent/jwks/',
        scope: 'newsletter.read',
        subject: 'svc-nwfl-newsletter',
      },
      {
        kind: 'verifier',
        issuer: 'https://login.nwflorida.us/application/o/nwfl-verifier/',
        audience: 'nwfl-verifier',
        jwksUrl: 'https://login.nwflorida.us/application/o/nwfl-verifier/jwks/',
        scope: 'membership.verify',
        subject: 'svc-nwfl-verifier',
      },
    ]);
  });

  it('reads every override', () => {
    const config = readAuthConfig({
      SITE_OIDC_ISSUER: ISS,
      SITE_OIDC_AUDIENCE: 'abc123',
      SITE_OIDC_JWKS_URL: 'https://keys.example.org/site.json',
      AGENT_OIDC_ISSUER: ISS,
      AGENT_OIDC_AUDIENCE: 'def456',
      AGENT_SCOPE: 'newsletter:read',
      AGENT_SUBJECT: 'ak-agent',
    });
    expect(config.clients[0]).toEqual({ kind: 'site', issuer: ISS, audience: 'abc123', jwksUrl: 'https://keys.example.org/site.json' });
    expect(config.clients[1]).toMatchObject({ audience: 'def456', scope: 'newsletter:read', subject: 'ak-agent' });
  });

  it.each([
    [{ SITE_OIDC_ISSUER: 'http://login.nwflorida.us/' }, /SITE_OIDC_ISSUER must be an https URL/],
    [{ SITE_OIDC_ISSUER: ISS, SITE_OIDC_JWKS_URL: 'http://keys/' }, /SITE_OIDC_JWKS_URL must be an https URL/],
    [{ AGENT_OIDC_ISSUER: 'not a url' }, /AGENT_OIDC_ISSUER must be an https URL/],
    [{ SITE_OIDC_ISSUER: ISS, AGENT_OIDC_ISSUER: ISS, AGENT_OIDC_AUDIENCE: 'nwfl-site' }, /audiences must differ/],
    [{ LINKCHECK_OIDC_ISSUER: 'http://login.nwflorida.us/' }, /LINKCHECK_OIDC_ISSUER must be an https URL/],
    [{ LINKCHECK_OIDC_ISSUER: ISS, LINKCHECK_OIDC_JWKS_URL: 'http://keys/' }, /LINKCHECK_OIDC_JWKS_URL must be an https URL/],
  ])('refuses %j', (env, message) => {
    expect(() => readAuthConfig(env)).toThrow(message);
  });

  // L-ITEM: the link checker's client, on by LINKCHECK_OIDC_ISSUER (links SPEC section 6).
  const LINKCHECK_ISS = 'https://login.nwflorida.us/application/o/nwfl-linkcheck/';

  it('turns the link checker on by its issuer: audience nwfl-linkcheck, scope links.check, subject svc-nwfl-linkcheck', () => {
    expect(readAuthConfig({ LINKCHECK_OIDC_ISSUER: LINKCHECK_ISS }).clients).toEqual([
      { kind: 'linkcheck', issuer: LINKCHECK_ISS, audience: 'nwfl-linkcheck', jwksUrl: `${LINKCHECK_ISS}jwks/`, scope: 'links.check', subject: 'svc-nwfl-linkcheck' },
    ]);
    expect(
      readAuthConfig({
        LINKCHECK_OIDC_ISSUER: LINKCHECK_ISS,
        LINKCHECK_OIDC_AUDIENCE: 'ghi789',
        LINKCHECK_OIDC_JWKS_URL: 'https://keys.example.org/linkcheck.json',
        LINKCHECK_SCOPE: 'links:check',
        LINKCHECK_SUBJECT: 'ak-linkcheck',
      }).clients,
    ).toEqual([{ kind: 'linkcheck', issuer: LINKCHECK_ISS, audience: 'ghi789', jwksUrl: 'https://keys.example.org/linkcheck.json', scope: 'links:check', subject: 'ak-linkcheck' }]);
  });

  it.each([
    ['the site', { SITE_OIDC_ISSUER: ISS, LINKCHECK_OIDC_AUDIENCE: 'nwfl-site' }],
    ['the agent', { AGENT_OIDC_ISSUER: ISS, LINKCHECK_OIDC_AUDIENCE: 'nwfl-agent' }],
    ['the verifier', { VERIFIER_OIDC_ISSUER: ISS, LINKCHECK_OIDC_AUDIENCE: 'nwfl-verifier' }],
    ['the verifier (its audience set to the checker one)', { VERIFIER_OIDC_ISSUER: ISS, VERIFIER_OIDC_AUDIENCE: 'nwfl-linkcheck' }],
  ])('refuses to start when the link checker audience is that of %s', (_label, env) => {
    expect(() => readAuthConfig({ LINKCHECK_OIDC_ISSUER: LINKCHECK_ISS, ...env })).toThrow(/audiences must differ/);
  });
});

describe('toClientConfigs', () => {
  it('gives each client a remote key set for its JWKS URL', () => {
    const urls: string[] = [];
    const configs = toClientConfigs(readAuthConfig({ SITE_OIDC_ISSUER: ISS }).clients, (url) => {
      urls.push(url.toString());
      return () => Promise.reject(new Error('unused'));
    });
    expect(configs.map((c) => [c.kind, c.issuer, c.audience])).toEqual([['site', ISS, 'nwfl-site']]);
    expect(urls).toEqual([`${ISS}jwks/`]);
  });

  it('uses a remote, cached key set by default', () => {
    const [site] = toClientConfigs(readAuthConfig({ SITE_OIDC_ISSUER: ISS }).clients);
    expect(typeof site?.jwks).toBe('function');
  });
});

describe('verifierFrom', () => {
  it('refuses every token when no client is on', () => {
    expect(verifierFrom(readAuthConfig({}))).toBe(rejectAllTokens);
  });

  it('verifies against the configured clients when one is on', async () => {
    const verifier = verifierFrom(readAuthConfig({ SITE_OIDC_ISSUER: ISS }), () => () => Promise.reject(new Error('no keys')));
    expect(verifier).not.toBe(rejectAllTokens);
    await expect(verifier.verify('not.a.jwt')).rejects.toThrow();
  });
  // Fix round 1 (F3): an audience, scope or subject set to nothing would switch that check off (a token is
  // matched to a client by audience; an empty scope or subject is one no token is asked for). Refused at start, by name.
  describe('refuses to start on an empty or blank audience, scope or subject of a configured client', () => {
    const LC = 'https://login.nwflorida.us/application/o/nwfl-linkcheck/';
    it.each([
      ['site', 'SITE_OIDC_AUDIENCE', { SITE_OIDC_ISSUER: ISS }],
      ['agent', 'AGENT_OIDC_AUDIENCE', { AGENT_OIDC_ISSUER: ISS }],
      ['agent', 'AGENT_SCOPE', { AGENT_OIDC_ISSUER: ISS }],
      ['agent', 'AGENT_SUBJECT', { AGENT_OIDC_ISSUER: ISS }],
      ['verifier', 'VERIFIER_OIDC_AUDIENCE', { VERIFIER_OIDC_ISSUER: ISS }],
      ['verifier', 'VERIFIER_SCOPE', { VERIFIER_OIDC_ISSUER: ISS }],
      ['verifier', 'VERIFIER_SUBJECT', { VERIFIER_OIDC_ISSUER: ISS }],
      ['linkcheck', 'LINKCHECK_OIDC_AUDIENCE', { LINKCHECK_OIDC_ISSUER: LC }],
      ['linkcheck', 'LINKCHECK_SCOPE', { LINKCHECK_OIDC_ISSUER: LC }],
      ['linkcheck', 'LINKCHECK_SUBJECT', { LINKCHECK_OIDC_ISSUER: LC }],
    ])('the %s client: %s', (_kind, name, env) => {
      for (const value of ['', ' ', '\t\n', ' ']) {
        expect(() => readAuthConfig({ ...env, [name]: value }), JSON.stringify(value)).toThrow(new Error(`${name} must not be empty (unset it for the default)`));
      }
    });

    // Fix round 2 (R1-N3): a value made only of characters nobody sees (the ones a reviewer's note sheds:
    // links/urls.ts CONTROLS, then format, ignorable and blank characters) is blank too. Written as escapes.
    const UNSEEN: [string, string][] = [
      ['a zero-width space', '\u200b'],
      ['a byte order mark', '\ufeff'],
      ['a right-to-left override', '\u202e'],
      ['an escape and a NUL', '\u001b\u0000'],
      ['a soft hyphen and a word joiner', '\u00ad\u2060'],
      ['an ideographic space and a line separator', '\u3000\u2028'],
      ['a Hangul filler and a blank braille cell', '\u3164\u2800'],
      ['a variation selector and a combining mark', '\ufe0f\u0301'],
      ['an object replacement character and a null notehead', '\ufffc\u{1d159}'],
      ['all of them among spaces', ' \u200b\u202e\ufeff\u00a0\u2066\u2069\u061c\t\u00ad\u3164\ufffc '],
    ];
    it.each([
      ['site', ['SITE_OIDC_AUDIENCE'], { SITE_OIDC_ISSUER: ISS }],
      ['agent', ['AGENT_OIDC_AUDIENCE', 'AGENT_SCOPE', 'AGENT_SUBJECT'], { AGENT_OIDC_ISSUER: ISS }],
      ['verifier', ['VERIFIER_OIDC_AUDIENCE', 'VERIFIER_SCOPE', 'VERIFIER_SUBJECT'], { VERIFIER_OIDC_ISSUER: ISS }],
      ['linkcheck', ['LINKCHECK_OIDC_AUDIENCE', 'LINKCHECK_SCOPE', 'LINKCHECK_SUBJECT'], { LINKCHECK_OIDC_ISSUER: LC }],
    ])('the %s client: a value made only of characters nobody sees is refused by name', (_kind, names, env) => {
      for (const name of names) {
        for (const [label, value] of UNSEEN) {
          expect(() => readAuthConfig({ ...env, [name]: value }), `${name}: ${label}`).toThrow(new Error(`${name} must not be empty (unset it for the default)`));
        }
      }
    });

    it('takes a value with something to see as it is, hidden characters and all: it then matches no token', () => {
      expect(readAuthConfig({ SITE_OIDC_ISSUER: ISS, SITE_OIDC_AUDIENCE: 'nwfl\u200b-site' }).clients[0]).toMatchObject({ audience: 'nwfl\u200b-site' });
      expect(readAuthConfig({ AGENT_OIDC_ISSUER: ISS, AGENT_SCOPE: '\u{1f44d}' }).clients[0]).toMatchObject({ scope: '\u{1f44d}' });
    });

    it('leaves a client that is off alone, and takes a set value as it is', () => {
      expect(readAuthConfig({ LINKCHECK_OIDC_AUDIENCE: '', AGENT_SCOPE: ' ' }).clients).toEqual([]);
      expect(readAuthConfig({ LINKCHECK_OIDC_ISSUER: LC, LINKCHECK_OIDC_AUDIENCE: 'abc', LINKCHECK_SCOPE: 'links.check', LINKCHECK_SUBJECT: 'svc' }).clients[0]).toMatchObject({ audience: 'abc', scope: 'links.check', subject: 'svc' });
    });
  });
});

describe('who may call, by mesh name (caller-names.ts)', () => {
  const VARIABLES = ['WEB_CLIENT_IDS', 'EDGE_CLIENT_IDS', 'VERIFIER_CLIENT_IDS'] as const;
  const identity = (account: string, namespace: string, domain = 'demo.mesh.example'): string => `${account}.${namespace}.serviceaccount.identity.linkerd.${domain}`;

  it('reads the names of each caller, one or several', () => {
    expect(readConfig(CALLER_ENV).callers).toEqual({ web: [WEB, WEB_CANARY], tunnel: [TUNNEL], verifier: [CHECKER] });
    expect(readConfig({ ...CALLER_ENV, NODE_ENV: 'production', CALLER_NAMES: 'on' }).callers).toEqual(CALLERS);
  });

  it.each(VARIABLES)('has no default for %s: unset or naming nobody, it refuses to start, in production and out', (variable) => {
    for (const value of [undefined, '', ' ', ', ,']) {
      for (const mode of ['production', undefined]) {
        expect(() => readConfig({ ...CALLER_ENV, [variable]: value, NODE_ENV: mode }), JSON.stringify([value, mode])).toThrow(`${variable} must name at least one caller`);
      }
    }
  });

  it('runs without names only by CALLER_NAMES=off, which production refuses', () => {
    expect(readConfig({ CALLER_NAMES: 'off' }).callers).toBe('unchecked');
    expect(readConfig({ ...CALLER_ENV, CALLER_NAMES: 'off', NODE_ENV: 'development' }).callers).toBe('unchecked');
    expect(() => readConfig({ ...CALLER_ENV, CALLER_NAMES: 'off', NODE_ENV: 'production' })).toThrow('CALLER_NAMES must not be off in production');
  });

  it.each(['', 'OFF', 'false', '0', ' off', 'no'])('refuses to start on CALLER_NAMES=%j', (value) => {
    expect(() => readConfig({ ...CALLER_ENV, CALLER_NAMES: value })).toThrow(/CALLER_NAMES must be on or off/);
  });

  it.each([
    ['EDGE_CLIENT_IDS', 'a short name', 'sample-tunnel'],
    ['EDGE_CLIENT_IDS', 'another namespace', identity('sample-tunnel', 'sample-site')],
    ['EDGE_CLIENT_IDS', 'the site in the edge namespace', identity('nwfl-web', 'nwfl-edge')],
    ['EDGE_CLIENT_IDS', 'a capital letter', TUNNEL.replace('s', 'S')],
    ['EDGE_CLIENT_IDS', 'no trust domain', 'sample-tunnel.nwfl-edge.serviceaccount.identity.linkerd'],
    ['EDGE_CLIENT_IDS', 'one good and one typo', `${TUNNEL},sample`],
    ['WEB_CLIENT_IDS', 'the edge namespace', identity('sample-web', 'nwfl-edge')],
    ['WEB_CLIENT_IDS', 'the API itself', identity('nwfl-api', 'sample-site')],
    ['WEB_CLIENT_IDS', 'a wildcard', identity('*', 'sample-site')],
    ['WEB_CLIENT_IDS', 'a name with a tail', `${WEB}.`],
    ['VERIFIER_CLIENT_IDS', 'the edge namespace', identity('sample-checker', 'nwfl-edge')],
    ['VERIFIER_CLIENT_IDS', 'the API itself', identity('nwfl-api', 'sample-site')],
  ])('refuses to start with %s naming %s', (variable, _label, value) => {
    expect(() => readConfig({ ...CALLER_ENV, [variable]: value })).toThrow(new RegExp(`${variable}: .* is not such a caller`));
  });

  it('refuses one name for two callers, or twice for one', () => {
    expect(() => readConfig({ ...CALLER_ENV, VERIFIER_CLIENT_IDS: WEB })).toThrow(/VERIFIER_CLIENT_IDS: .* is named twice/);
    expect(() => readConfig({ ...CALLER_ENV, WEB_CLIENT_IDS: `${WEB},${WEB}` })).toThrow(/WEB_CLIENT_IDS: .* is named twice/);
  });

  it('refuses names of two trust domains: one of them can match no caller', () => {
    expect(() => readConfig({ ...CALLER_ENV, EDGE_CLIENT_IDS: identity('sample-tunnel', 'nwfl-edge', 'cluster.local') })).toThrow(/one trust domain/);
  });

  // The names a mesh policy lists are the names this service is given: a made-up policy of the deployment's form.
  it('takes the names as a mesh policy writes them', () => {
    const policy = `
apiVersion: policy.linkerd.io/v1alpha1
kind: MeshTLSAuthentication
metadata:
  name: sample-callers
  namespace: sample-site
spec:
  identities:
    - "${WEB}"
    - "${TUNNEL}"
    - "${CHECKER}"
`;
    const [web, tunnel, verifier] = [...policy.matchAll(/^ {4}- "([^"]+)"$/gm)].map((match) => match[1]);
    expect(readConfig({ WEB_CLIENT_IDS: web, EDGE_CLIENT_IDS: tunnel, VERIFIER_CLIENT_IDS: verifier }).callers).toEqual({ web: [WEB], tunnel: [TUNNEL], verifier: [CHECKER] });
    expect(STRANGER).toMatch(/^[-a-z]+\.[-a-z]+\.serviceaccount\.identity\.linkerd\.demo\.mesh\.example$/);
  });
});
