// LAUNCH-FIX-1: the privacy page, the error page and the footer's link, rendered by Astro's container.
// The privacy page's statements are held to the code by name: each test below names the file that
// makes its statement true.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { readdirSync, readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { LINKS_COOKIE, SIZE_COOKIE, THEME_COOKIE } from '../../server/prefs.mjs';
import { AUTH_COOKIE, SIGNED_OUT_COOKIE } from '../../server/session.mjs';
import { SESSION_COOKIE } from '../../server/policy.mjs';
import NotFound from '../../src/pages/404.astro';
import ServerError from '../../src/pages/500.astro';
import Privacy from '../../src/pages/privacy.astro';
import { POST as postPrefs } from '../../src/pages/prefs';

let container: AstroContainer;
const render = (page: Parameters<AstroContainer['renderToString']>[0], path: string) => container.renderToString(page, { request: new Request(`https://nwflorida.us${path}`) });
/** The words a reader sees in <main>, tags dropped. */
const mainText = (html: string) =>
  (/<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;|&#\d+;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

beforeAll(async () => {
  container = await AstroContainer.create();
});

describe('/privacy', () => {
  let html = '';
  let text = '';
  beforeAll(async () => {
    html = await render(Privacy, '/privacy');
    text = mainText(html);
  });

  // OFFICER-VERIFY: 580 (was 520): the local group and first-name text and the later erasure text (PROFILE-ERASE).
  // NAME-HISTORY: 600, for the 20 words on earlier names; 620, for the 18 on the sign-in account;
  // 660, for the 35 on what an erasure leaves and who sees it when somebody signs up again;
  // 650, the text said shorter, one fact to a line; 660, for the date and who alone sees an earlier name.
  it('is a page in the site layout, headed Privacy, under 660 words, and never says draft', () => {
    expect(html).toContain('<title>Privacy | Northwest Florida Mensa</title>');
    expect(html).toMatch(/<h1[^>]*>Privacy<\/h1>/);
    expect(html).toContain('class="skip-link"');
    expect(text.split(' ').length).toBeLessThan(660);
    expect(text.split(' ').length).toBeGreaterThan(150);
    expect(text).not.toMatch(/draft/i);
  });

  it('lists what a sign-up stores: the columns of signup_request and member_account (migrations 0005 to 0036)', () => {
    for (const words of ['first name, last name', 'Mensa membership number', 'name and email address on your sign-in', 'date you signed up', 'who decided', 'result of the membership check', 'last confirmed']) expect(text, words).toContain(words);
    const schema = ['0005_membership.sql', '0007_a2_fix.sql', '0009_membership_fix.sql', '0026_signup_reopen.sql', '0027_signup_vetting.sql', '0028_member_profile.sql', '0033_officer_verify.sql', '0036_profile_erase.sql'].map((f) => readFileSync(`../api/migrations/${f}`, 'utf8')).join('\n');
    // OFFICER-VERIFY (0033): the check also reports the member's local group, and whether the typed first name matched.
    for (const column of ['first_name', 'last_name', 'membership_number', 'display_name', 'email', 'created_at', 'decided_by_sub', 'decided_at', 'verification', 'verified_on', 'local_group', 'first_name_matched', 'recheck_local_group']) expect(schema, column).toMatch(new RegExp(`\\b${column}\\b`));
    // OFFICER-VERIFY (0033): the local group the check reports, whether that makes a chapter or a guest member,
    // whether it confirmed the first name; and that an invited person's check may decide.
    expect(text).toContain('your local group as the check reports it (it makes you a chapter or a guest member), and whether the check confirmed your first name;');
    expect(text).toContain('who decided (an officer, or the check) and when;');
    // A fresh check an approved officer asks for, and what it said (recheck_requested_at, recheck_outcome in 0033).
    expect(schema).toMatch(/\brecheck_requested_at\b/);
    expect(schema).toMatch(/\brecheck_outcome\b/);
    expect(text).toContain('the result of the membership check, and of any new check you ask for, and the date your membership was last confirmed.');
    // What the page says we do not keep has no column anywhere in the schema.
    expect(text).toContain('We do not keep your address, phone number or birthday.');
    expect(schema).not.toMatch(/^\s+(address|street|phone|birth\w*|password)\s/m);
  });

  it('says we never ask for or keep a Mensa sign-in or password, and names the check only as Mensa\'s own records', () => {
    expect(text).toMatch(/never ask for the user name or password you use at American Mensa.s website\./);
    expect(text).toContain("We check your membership with Mensa's own records.");
    // The sign-up form's only fields (src/pages/account.astro).
    const form = readFileSync('src/pages/account.astro', 'utf8');
    expect([...form.matchAll(/<input\s+type="(?:text|password|email)"\s+id="([A-Za-z]+)"/g)].map((m) => m[1])).toEqual(['firstName', 'lastName', 'membershipNumber']);
    expect(form).not.toMatch(/type="password"/);
  });

  it('says who can see a sign-up: the approving officers and the Admin; a rejected one, the Admin and the Membership Officer (api/src/auth/roles.ts)', () => {
    expect(text).toContain('The officers who approve sign-ups, and the site\'s Admin');
    expect(text).toContain('The Admin and the Membership Officer: also a sign-up that was not approved.');
    const roles = readFileSync('../api/src/auth/roles.ts', 'utf8');
    expect(roles).toContain('if (!roles.membershipApprover && !roles.admin) throw denied();');
    // MEMBERS-PAGE: the rule as a yes or no (isSignupReopener), which requireSignupReopener refuses on.
    expect(roles).toContain('return roles.admin || roles.offices.includes(MEMBERSHIP_OFFICE);');
    expect(roles).toContain('if (!isSignupReopener(caller)) throw denied();');
  });

  it('lists exactly who can see it, the membership check with the four fields it is sent (api/src/membership/verifier.ts), and that no page shows it to anyone else', () => {
    const who = /<h2[^>]*>Who can see it<\/h2>\s*<ul>([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? '';
    expect([...who.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1]!.replace(/&#39;/g, "'"))).toEqual([
      'You.',
      "The officers who approve sign-ups, and the site's Admin: what you typed, your email address and the result of the check.",
      'The Admin and the Membership Officer: also a sign-up that was not approved.',
      'The membership check: your membership number, first name, last name and email address, to confirm you are a member.',
    ]);
    expect(text).toContain('No page on this site shows it to other members or to the public.');
    // What the check is sent: the columns ListPendingVerifications reads, and the fields it returns.
    const verifier = readFileSync('../api/src/membership/verifier.ts', 'utf8');
    expect(/SELECT id, ([a-z_, ]+) FROM signup_request WHERE \$\{WAITING\}/.exec(verifier)?.[1]?.split(', ')).toEqual(['membership_number', 'last_name', 'email']);
    // Beside the four, two ids that say nothing of the person: the sign-up's and the question's. No other field.
    const listed = /pending: given\.map\(\(row\) => \(\{([\s\S]*?)\}\)\)/.exec(verifier)?.[1] ?? '';
    expect(listed.split(/,\s+/).map((field) => field.trim().replace(/,$/, '')).filter((field) => field !== '')).toEqual([
      'requestId: row.id', 'membershipNumber: row.membership_number', 'lastName: row.last_name', 'email: row.email', 'firstName: row.first_name', 'checkId: questions.get(row.id) as string',
    ]);
    // OFFICER-VERIFY (OFFICER_VERIFY on): and the typed first name, read for the listed sign-ups only.
    expect(verifier).toContain('SELECT id, first_name FROM signup_request WHERE id = ANY($1::uuid[])');
  });

  it('says the Your account page shows the name, number and local group, and the name can be corrected there', () => {
    expect(text).toContain('Once you are approved, the Your account page shows your name, number and local group. You can correct your name there.');
    expect(readFileSync('src/pages/account.astro', 'utf8')).toContain('<dt>Local group</dt>');
  });

  it('SIGNUP-RETRY: says a sign-up\'s earlier tries are kept (api/src/membership/signup-try.ts)', () => {
    expect(text).toContain('If your sign-up needs more than one try, we keep the earlier entries too.');
  });

  it('OFFICER-VERIFY: says officers pass the same check before their officer tools open (api/src/auth/caller.ts)', () => {
    expect(text).toContain("Before the members' pages or an officer's tools open for you, we have to know you are a member.");
    expect(readFileSync('../api/src/auth/caller.ts', 'utf8')).toContain('held || (officerVerify && !holdsOfficerPower(kind)) ? withholdPower(all)');
  });

  it('gives the 13 months of api/src/auth/standing.ts, and that access then pauses until an officer confirms it', () => {
    const VERIFICATION_MONTHS = Number(/export const VERIFICATION_MONTHS = (\d+);/.exec(readFileSync('../api/src/auth/standing.ts', 'utf8'))?.[1]);
    expect(VERIFICATION_MONTHS).toBe(13);
    expect(text).toContain(`Member access lasts ${VERIFICATION_MONTHS} months from the last time your membership was confirmed. Then it is paused until an officer confirms it again.`);
  });

  // PROFILE-ERASE (11-22) replaced the rule this test held before ("the record of your sign-up stays ... we remove
  // it by hand"): a removal now erases the profile, and the Admin erases the rest on request.
  // Fix 1 (F2, F3): the sentence speaks of a member's account, and holds for every sign-up of that member, a
  // reopened earlier one included. A person removed while still waiting is rejected and keeps what was typed;
  // the Admin's erasure on request covers that. The API suite (apps/api test/membership/profile-erase.test.ts)
  // holds this same sentence to the database's outcome.
  // Merge with OFFICER-VERIFY: the local group the check reported (0033) goes with them, and so does whatever a
  // fresh check holds (the recheck_* columns).
  it('says a member\'s removal erases the names, the number and the local group at once: migration 0036\'s trigger, on every decided sign-up of that member, in the same statement', () => {
    expect(text).toContain("If an officer removes a member's account, we erase their typed names, the earlier ones too, their membership number and local group.");
    expect(text).not.toContain('If an officer removes your account');
    const m0036 = readFileSync('../api/migrations/0036_profile_erase.sql', 'utf8');
    expect(m0036).toMatch(
      /CREATE FUNCTION signup_request_erase_profile\(p_sub text\)[\s\S]*?a\.status = 'removed'[\s\S]*?s\.decision = 'approved'[\s\S]*?UPDATE signup_request s SET first_name = NULL, last_name = NULL, membership_number = NULL,\s+first_name_matched = NULL, local_group = NULL, recheck_requested_at = NULL, recheck_outcome = NULL,\s+recheck_first_name_matched = NULL, recheck_local_group = NULL\s+WHERE s\.sub = p_sub AND s\.decision <> 'pending'/,
    );
    expect(m0036).toMatch(/CREATE TRIGGER member_account_removed_erases_profile AFTER INSERT OR UPDATE ON member_account\s+FOR EACH ROW WHEN \(NEW\.status = 'removed'\)/);
    expect(m0036).toMatch(/CREATE FUNCTION member_account_removed_erases_profile\(\)[\s\S]*?signup_request_erase_profile\(NEW\.sub\)/);
    // And it stays erased: the sign-up's own trigger refuses putting it back.
    expect(m0036).toContain("a removed account''s profile stays erased");
    // The officer's removal is that status change (api/src/membership/service.ts RemoveMember).
    expect(readFileSync('../api/src/membership/service.ts', 'utf8')).toContain("UPDATE member_account SET status = 'removed', removed_at = now(), updated_at = now() WHERE sub = $1");
  });

  it('says the earlier names go too, at a removal and on request: migration 0047 deletes them with the names on file', () => {
    const m0047 = readFileSync('../api/migrations/0047_name_history.sql', 'utf8');
    expect(m0047).toMatch(/IF num_nonnulls\(NEW\.first_name, NEW\.last_name\) = 0 THEN\s+DELETE FROM member_name_history WHERE sub = OLD\.sub;/);
  });

  it('gives each fact a line of its own: no paragraph of more than three sentences', () => {
    const main = /<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? '';
    for (const [, paragraph = ''] of main.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)) expect(paragraph.split(/[.?] /).length, paragraph).toBeLessThanOrEqual(3);
  });

  it('erases no more than that at a removal: the sign-in\'s name and email wait for the person to ask', () => {
    // The removal's erasure touches the three profile columns only.
    const erase = /CREATE FUNCTION signup_request_erase_profile\([\s\S]*?\$fn\$;/.exec(readFileSync('../api/migrations/0036_profile_erase.sql', 'utf8'))?.[0] ?? '';
    expect(erase).toContain('UPDATE signup_request s SET');
    // Nor the check's outcome and its date: the result stays, what it reported about the person goes.
    for (const column of ['display_name', 'email', 'created_at', 'decision', 'decided_at', 'verification', 'verified_on']) expect(erase, column).not.toMatch(new RegExp(`\\b${column}\\s*=\\s*NULL`));
  });

  it('says the Admin erases the rest on request, and what is then left: migration 0036\'s signup_request_erase, which only the Admin may call', () => {
    expect(text).toContain('If you ask us to remove your record, the Admin also erases your name and email address, and your access ends. The Admin removes your sign-in account too. It is kept apart and holds your name and email address. We keep the dates, the decisions and who made them, the result of the check, and a record of changes made from the account. They are stored under an id that holds no name or address. If you sign up again with the same sign-in, the officers who approve sign-ups see those dates.');
    expect(text).not.toContain('we remove it by hand');
    // The audit log: each row by the account's id, and neither erasure touches it.
    expect(readFileSync('../api/src/audit/audit.ts', 'utf8')).toContain('INSERT INTO audit_event (trace_id, actor_kind, actor_sub,');
    expect(readFileSync('../api/migrations/0036_profile_erase.sql', 'utf8')).not.toMatch(/(UPDATE|DELETE FROM) audit_event/);
    // No free text can hang on a sign-up or an account, so no officer's note about the person stays.
    expect(readFileSync('../api/migrations/0004_audit.sql', 'utf8')).toContain("CHECK (note IS NULL OR subject_kind NOT IN ('member_account', 'signup_request'))");
    expect(readFileSync('../api/migrations/0009_membership_fix.sql', 'utf8')).toContain("CHECK (payload = '{}'::jsonb OR subject_kind NOT IN ('member_account', 'signup_request'))");
    const m0036 = readFileSync('../api/migrations/0036_profile_erase.sql', 'utf8');
    const erase = /CREATE FUNCTION signup_request_erase\([\s\S]*?\$fn\$;/.exec(m0036)?.[0] ?? '';
    // Only the Admin, by the verified token's groups; every name, the number and the email, and nothing else.
    expect(erase).toContain("NOT coalesce('nwfl-admin' = ANY (p_groups), false)");
    expect(erase).toContain(
      'UPDATE signup_request s SET display_name = NULL, email = NULL, first_name = NULL, last_name = NULL, membership_number = NULL,\n' +
        '           first_name_matched = NULL, local_group = NULL, recheck_requested_at = NULL, recheck_outcome = NULL,\n' +
        '           recheck_first_name_matched = NULL, recheck_local_group = NULL, erased_at = now(), erased_by_sub = p_sub',
    );
    expect([...erase.matchAll(/UPDATE signup_request/g)]).toHaveLength(1);
    // An approved member's account is removed with it.
    expect(erase).toContain("UPDATE member_account a SET status = 'removed'");
    // The dates and the decision stay: the erasure sets no other column, and an erased row holds none of the five, by a CHECK.
    const set = /UPDATE signup_request s SET([\s\S]*?)WHERE/.exec(erase)?.[1] ?? 'created_at';
    for (const column of ['created_at', 'decided_at', 'decision', 'verification', 'verified_on']) expect(set, column).not.toMatch(new RegExp(`\\b${column}\\b`));
    expect(m0036).toContain(
      'CHECK (erased_at IS NULL OR num_nonnulls(display_name, email, first_name, last_name, membership_number, first_name_matched, local_group,\n' +
        '                                               recheck_requested_at, recheck_outcome, recheck_first_name_matched, recheck_local_group) = 0)',
    );
    // The API's call is the Admin's alone, and the Admin's page is what makes it.
    const service = readFileSync('../api/src/membership/service.ts', 'utf8');
    expect(/eraseSignup: async \(request, ctx\) => \{\s+const caller = callerIn\(ctx\);\s+requireAdmin\(caller\);/.test(service)).toBe(true);
    expect(readFileSync('../api/src/auth/roles.ts', 'utf8')).toContain('if (!requireUser(caller).admin) throw denied();');
    const records = readFileSync('src/pages/officer-area/member-records.astro', 'utf8');
    expect(records).toContain("if (!isAdmin(session)) return Astro.rewrite('/404');");
    expect(records).toContain('await api.eraseSignup(reader, form.requestId)');
  });

  // Fix 1 (F4): pg-nwfl's backups (fc-infra tenants/nwfl/pg-nwfl.yaml, retentionPolicy "3m", daily base backups)
  // keep what was erased until they age out. The API's README records the setting this sentence rests on.
  it('says how long backups keep erased details: the API README records pg-nwfl\'s backup retention of three months', () => {
    expect(text).toContain('Backups keep erased details for about three months.');
    expect(readFileSync('../api/README.md', 'utf8')).toContain('pg-nwfl\'s backup retention (fc-infra `tenants/nwfl/pg-nwfl.yaml`, `retentionPolicy: "3m"`, a daily base backup) bounds how long: about three months.');
  });

  it('still never deletes a decided sign-up: migration 0026 takes DELETE from the app and refuses it for a decided row; no app code deletes one', () => {
    const m0026 = readFileSync('../api/migrations/0026_signup_reopen.sql', 'utf8');
    expect(m0026).toContain('REVOKE DELETE ON signup_request FROM nwfl;');
    expect(m0026).toMatch(/CREATE TRIGGER signup_request_keep_decided BEFORE DELETE ON signup_request\s+FOR EACH ROW EXECUTE FUNCTION signup_request_keep_decided\(\);/);
    expect(m0026).toContain("IF OLD.decision <> 'pending' THEN\n    RAISE EXCEPTION 'signup_request % is decided and is kept'");
    // No later migration gives the app its DELETE back or drops the trigger.
    const later = readdirSync('../api/migrations').filter((f) => f.endsWith('.sql') && f > '0026_signup_reopen.sql');
    expect(later.length).toBeGreaterThan(0);
    for (const f of later) {
      const sql = readFileSync(`../api/migrations/${f}`, 'utf8').replace(/--.*$/gm, '');
      expect(sql, f).not.toMatch(/GRANT[^;]*\b(DELETE|ALL)\b[^;]*\bON\s+(TABLE\s+)?signup_request\b/i);
      expect(sql, f).not.toMatch(/signup_request_keep_decided[^;]*\b(DROP|DISABLE)\b|\b(DROP|DISABLE)\b[^;]*signup_request_keep_decided/i);
    }
    // No app code deletes a sign-up (generated code aside).
    const sources = (readdirSync('../api/src', { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.startsWith('gen'));
    expect(sources.length).toBeGreaterThan(20);
    for (const f of sources) expect(readFileSync(`../api/src/${f}`, 'utf8'), f).not.toMatch(/DELETE\s+FROM\s+signup_request\b/i);
  });

  it('names every cookie the site sets by what it is for, and no tracking: six cookies, scripts from this site only', () => {
    expect([SESSION_COOKIE, AUTH_COOKIE, SIGNED_OUT_COOKIE, SIZE_COOKIE, THEME_COOKIE, LINKS_COOKIE]).toEqual(['__Host-nwfl-session', '__Host-nwfl-auth', '__Host-nwfl-signed-out', '__Host-nwfl-size', '__Host-nwfl-theme', '__Host-nwfl-links']);
    const set = ['policy.mjs', 'prefs.mjs', 'session.mjs'].flatMap((f) => [...readFileSync(`server/${f}`, 'utf8').matchAll(/'(__Host-[a-z-]+)'/g)].map((m) => m[1]));
    expect([...new Set(set)].sort()).toEqual(['__Host-nwfl-auth', '__Host-nwfl-links', '__Host-nwfl-session', '__Host-nwfl-signed-out', '__Host-nwfl-size', '__Host-nwfl-theme']);
    for (const words of ['only to sign you in or out, to keep you signed in', 'your text size, your theme', 'links that leave the site', 'no tracking and no advertising']) expect(text, words).toContain(words);
    const policy = readFileSync('server/policy.mjs', 'utf8');
    expect(policy).toContain(`"script-src 'self'"`);
    expect(policy).toContain(`"connect-src 'self'"`);
  });

  it('says what the log holds: the time, what was asked for and a request number (server/log.mjs, api/src/grpc/interceptors.ts)', () => {
    expect(text).toContain('the time, what was asked for and a request number');
    expect(text).toContain('It does not record what a page says or what you type into a form.');
    expect(readFileSync('server/log.mjs', 'utf8')).toContain('trace_id: trace?.traceId');
    expect(readFileSync('../api/src/grpc/interceptors.ts', 'utf8')).toContain('request_id: requestId');
  });

  it("says this site's password stays with the sign-in service: a code grant with PKCE (src/lib/auth/oidc.ts), bearer tokens at the API (api/src/auth/jwt.ts), no password field", () => {
    expect(text).toContain("Your password for this site, if you have one, is kept by our sign-in service. This site's own pages never see your password or passkey.");
    const oidc = readFileSync('src/lib/auth/oidc.ts', 'utf8');
    expect(oidc).toMatch(/\bclient\s*\.authorizationCodeGrant\(/);
    expect(oidc).toContain("code_challenge_method: 'S256'");
    expect(readFileSync('../api/src/auth/jwt.ts', 'utf8')).toContain('jwtVerify(token, client.jwks');
    const pages = (readdirSync('src', { recursive: true }) as string[]).filter((f) => f.endsWith('.astro'));
    expect(pages.length).toBeGreaterThan(20);
    for (const f of pages) expect(readFileSync(`src/${f}`, 'utf8'), f).not.toMatch(/type=["']?password/i);
    const protos = (readdirSync('../api/proto', { recursive: true }) as string[]).filter((f) => f.endsWith('.proto'));
    expect(protos.length).toBeGreaterThan(5);
    for (const f of protos) expect(readFileSync(`../api/proto/${f}`, 'utf8'), f).not.toMatch(/\bpassword\b/i);
  });

  it('says Cloudflare carries the traffic and keeps its own records, with no period of its own (api/src/auth/caller.ts: the edge is cloudflared)', () => {
    const sentence = "Cloudflare carries the site's traffic and keeps its own records under its own privacy policy.";
    expect(text).toContain(sentence);
    const log = /The server.s log (.*?) To see your record/.exec(text)?.[1] ?? '';
    expect(log).toContain(sentence);
    // Cloudflare's period is its own: the page claims none for it (only the sign-in service's year follows).
    expect(log.split(' Our sign-in service ')[0]).not.toMatch(/\d|day|week|month|year/i);
    expect(readFileSync('../api/src/auth/caller.ts', 'utf8')).toContain("DEFAULT_EDGE_CLIENT_IDS: readonly string[] = ['cloudflared.nwfl-edge.serviceaccount.identity.linkerd.cluster.local']");
  });

  // The year and the fields are the sign-in service's own settings (live: event retention 365 days, the default;
  // each sign-in event records the IP with its GeoIP location and ASN); no code in this repo holds them, so the
  // test holds the sentence and its place.
  it('says the sign-in service keeps its own record of each sign-in for a year, after the Cloudflare sentence', () => {
    const sentence = 'Our sign-in service keeps a record of each sign-in for a year: the time, your internet address, and the approximate location and internet provider that address points to.';
    const log = /The server.s log (.*?) To see your record/.exec(text)?.[1] ?? '';
    expect(log.endsWith(`keeps its own records under its own privacy policy. ${sentence}`)).toBe(true);
    expect(log.split(sentence)).toHaveLength(2);
  });

  it('sends a request for a copy or for removal to the officers page, and links nowhere behind sign-in', () => {
    const main = /<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? '';
    expect([...main.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual(['/officers']);
    expect(text).toMatch(/ask for a copy of what we keep about you, or ask us to remove it/);
  });

  it('says nothing the tests above do not hold: the page is exactly these words, so a new statement needs a test first', () => {
    expect(text).toBe(
      [
        'Privacy What this site keeps about you, who can see it, and how to ask about it.',
        "What we keep when you sign up Before the members' pages or an officer's tools open for you, we have to know you are a member. So we keep:",
        'your first name, last name and Mensa membership number, as you typed them; the name and email address on your sign-in;',
        'the date you signed up, whether your sign-up was approved, who decided (an officer, or the check) and when;',
        'your local group as the check reports it (it makes you a chapter or a guest member), and whether the check confirmed your first name;',
        'the result of the membership check, and of any new check you ask for, and the date your membership was last confirmed.',
        'If your sign-up needs more than one try, we keep the earlier entries too.',
        'Once you are approved, the Your account page shows your name, number and local group. You can correct your name there.',
        // NAME-HISTORY (0047, api membership/service.ts): held by apps/api/test/membership/name-history.test.ts.
        'If you change your name on the site, we keep the earlier one and the date, and only the Admin and the Membership Officer can see it.',
        "What we do not keep We check your membership with Mensa's own records. We never ask for the user name or password you use at American Mensa's website.",
        "Your password for this site, if you have one, is kept by our sign-in service. This site's own pages never see your password or passkey. We do not keep your address, phone number or birthday.",
        "Who can see it You. The officers who approve sign-ups, and the site's Admin: what you typed, your email address and the result of the check.",
        'The Admin and the Membership Officer: also a sign-up that was not approved.',
        'The membership check: your membership number, first name, last name and email address, to confirm you are a member.',
        'No page on this site shows it to other members or to the public.',
        'How long we keep it Member access lasts 13 months from the last time your membership was confirmed. Then it is paused until an officer confirms it again.',
        "If an officer removes a member's account, we erase their typed names, the earlier ones too, their membership number and local group.",
        'If you ask us to remove your record, the Admin also erases your name and email address, and your access ends. The Admin removes your sign-in account too. It is kept apart and holds your name and email address. We keep the dates, the decisions and who made them, the result of the check, and a record of changes made from the account. They are stored under an id that holds no name or address. If you sign up again with the same sign-in, the officers who approve sign-ups see those dates.',
        'Backups keep erased details for about three months.',
        'Cookies A cookie is a small note a site leaves in your browser.',
        'We use cookies only to sign you in or out, to keep you signed in, and to remember your text size, your theme and your choice about links that leave the site.',
        'There is no tracking and no advertising here, and nothing follows what you read.',
        "The server's log Our server keeps a log so that we can find faults: the time, what was asked for and a request number. It does not record what a page says or what you type into a form.",
        "Cloudflare carries the site's traffic and keeps its own records under its own privacy policy. Our sign-in service keeps a record of each sign-in for a year: the time, your internet address, and the approximate location and internet provider that address points to.",
        'To see your record, or have it removed Write to an officer. Their addresses are on the Officers page . You can ask for a copy of what we keep about you, or ask us to remove it.',
      ].join(' '),
    );
  });

  it('never says how the membership check is done', () => {
    expect(text).not.toMatch(/verif|roster|scrap|robot|automat|national office|us\.mensa\.org/i);
  });
});

describe('the footer of every page', () => {
  it('links to /privacy', async () => {
    for (const html of [await render(NotFound, '/no-such-page'), await render(Privacy, '/privacy'), await render(ServerError, '/500')]) {
      const footer = /<footer[\s\S]*<\/footer>/.exec(html)?.[0] ?? '';
      expect(footer).toContain('<a href="/privacy">Privacy</a>');
    }
  });
});

describe('the error page (500)', () => {
  it('says so in plain words in the site layout, with a link to the officers, and is kept out of search', async () => {
    const html = await render(ServerError, '/500');
    expect(html).toContain('class="skip-link"');
    expect(html).toContain('<meta name="robots" content="noindex"');
    expect(html).toMatch(/<h1[^>]*>Something went wrong on our side<\/h1>/);
    expect(mainText(html)).toBe('Something went wrong on our side Please try again in a few minutes. If it keeps happening, tell an officer .');
    expect(/<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1]).toContain('<a href="/officers">tell an officer</a>');
  });

  it('has no control that leads back to /500: every link, form, return and the 303 after each Aa press', async () => {
    const html = await render(ServerError, '/500');
    const decode = (s: string) => s.replace(/&amp;/g, '&');
    const targets = [
      ...[...html.matchAll(/\shref="([^"]*)"/g)].map((m) => decode(m[1]!)),
      ...[...html.matchAll(/<form[^>]*\saction="([^"]*)"/g)].map((m) => decode(m[1]!)),
      ...[...html.matchAll(/<button[^>]*\sformaction="([^"]*)"/g)].map((m) => decode(m[1]!)),
    ];
    expect(targets.length).toBeGreaterThan(10);
    const backs = [...html.matchAll(/<input type="hidden" name="(?:back|return)" value="([^"]*)"/g)].map((m) => decode(m[1]!));
    expect(backs.length).toBeGreaterThan(0);
    const returns = targets.flatMap((t) => [...new URL(t, 'https://nwflorida.us').searchParams.entries()].filter(([k]) => /^(return|back|next)$/.test(k)).map(([, v]) => v));
    for (const t of [...targets, ...backs, ...returns]) expect(new URL(t, 'https://nwflorida.us').pathname, t).not.toMatch(/^\/500(\.html)?\/?$/);
    // Each Aa press, posted with the page's own hidden fields: where does the reader land?
    const form = /<form class="reader-form" method="post" action="\/prefs">([\s\S]*?)<\/form>/.exec(html)?.[1] ?? '';
    const hidden = Object.fromEntries([...form.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)"/g)].map((m) => [m[1]!, decode(m[2]!)]));
    const presses = [...form.matchAll(/<button[^>]*type="submit" name="([a-z]+)" value="([a-z-]+)"/g)].map((m) => [m[1]!, m[2]!] as const);
    expect(presses.length).toBeGreaterThanOrEqual(10);
    for (const [name, value] of presses) {
      const url = new URL('https://nwflorida.us/prefs');
      const request = new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...hidden, [name]: value }).toString() });
      const res = (await postPrefs({ request, url } as unknown as Parameters<typeof postPrefs>[0])) as Response;
      expect(res.status).toBe(303);
      const location = res.headers.get('location') ?? '';
      expect(new URL(location, url).pathname, `${name}=${value} -> ${location}`).toBe('/');
    }
  });
});
