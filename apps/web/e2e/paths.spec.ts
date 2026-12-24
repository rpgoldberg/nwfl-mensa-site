// Answer each page at one address only: the table of scripts/path-table.mjs against the built site,
// signed out, as a member, as an officer, and as an officer who waits for the membership check, each path
// as written. And every link the site itself makes is a clean address that answers.
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { asker, runTable, TARGETS } from '../scripts/path-table.mjs';
import { readPath } from '../server/path.mjs';
import { signInCookie } from './http-signin.mjs';
import { crawlSeeds } from './routes';
import { BACKEND_URL, SITE_URL, TLS_CERT_FILE } from './servers';
import { BOARD_GAMES, LINKS, NEWSLETTER, centralToday } from './stand-in';
import { OWN_VISITOR } from './visitor';

// It searches.
test.use(OWN_VISITOR);

const issue = NEWSLETTER.issues[0]!;
const targets = [
  ...TARGETS,
  { name: 'a members issue', path: `/read/${issue.membersPdf}` },
  { name: 'a members file', path: `/documents/${issue.membersPdf}.pdf` },
  { name: 'a leaving link', path: `/out/${LINKS.web.id}` },
];

for (const who of [undefined, 'member', 'officer', 'officer-unverified'] as const) {
  test(`every way to write an address is not found or sent to the clean one: ${who ?? 'signed out'}`, async () => {
    test.setTimeout(120_000);
    const cookie = who === undefined ? {} : { Cookie: await signInCookie(SITE_URL, who, readFileSync(TLS_CERT_FILE, 'utf8')) };
    const ask = asker(BACKEND_URL, { Host: new URL(SITE_URL).host, 'X-Forwarded-Proto': 'https', Origin: SITE_URL, ...cookie });
    // Whoever asks, the clean address answers as it should for them, before the table and after it.
    const officers = {
      'signed out': { status: 303, location: '/sign-in?return=%2Fofficer-area%2Fnews' },
      member: { status: 404, location: undefined },
      officer: { status: 200, location: undefined },
      'officer-unverified': { status: 303, location: '/account' },
    }[who ?? 'signed out'];
    const cleanAnswers = async () => {
      if (who !== 'officer-unverified') expect(await ask('GET', `/read/${issue.membersPdf}`)).toEqual({ status: who === undefined ? 404 : 200, location: undefined });
      expect(await ask('GET', '/officer-area/news')).toEqual(officers);
    };
    await cleanAnswers();
    const rows = await runTable(ask, { targets });
    // The officer area sends one who waits to /account from every address under it, whether a page is there or not.
    const gate = (answers: string) => who === 'officer-unverified' && /^(?:301 \/officer-area\/[^ /]+ > )?303 \/account$/.test(answers);
    expect(rows.filter((row) => row.verdict === 'WRONG' && !(gate(row.answers) && row.asked.startsWith('/officer-area/')))).toEqual([]);
    await cleanAnswers();
  });
}

test('every link on every page the site serves is a clean address', async ({ request }) => {
  const seen = new Set<string>();
  for (const seed of crawlSeeds({ eventIds: [BOARD_GAMES], months: [centralToday().slice(0, 7)], fileIds: [issue.publicPdf], linkIds: [LINKS.web.id] })) {
    const res = await request.get(seed, { maxRedirects: 0 });
    if (!/^text\/html/.test(res.headers()['content-type'] ?? '')) continue;
    for (const [, link = ''] of (await res.text()).matchAll(/\s(?:href|src|action)="(\/[^"#?]*)/g)) seen.add(link);
  }
  expect(seen.size).toBeGreaterThan(30);
  for (const link of seen) expect(readPath(link)?.address, link).toBe(link);
});
