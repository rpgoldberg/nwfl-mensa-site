// Where each page's layout and accessibility checks are. e2e/pages.ts holds the pages every spec walks; every other
// page under src/pages/ stands here, once (test/page-checks.test.ts). An address is taken from e2e/routes.ts, the first
// one there, unless the entry has its own.
import { SIGN_IN_OFF_URL } from './servers';
import type { Login } from './signin';
import { OFFICER, SIGNED_IN, STATIC } from './routes';
import { BOARD_GAMES, LINKS } from './stand-in';

export interface Opened {
  /** Who opens it: nobody signed in, when left out. */
  as?: Login;
  /** <set> and <picture> stand for a set of pictures the spec makes first. */
  at?: string;
  /** What the server answers with the page: 200, when left out. */
  status?: number;
  /** Another of the test's sites than the main one. */
  site?: string;
}

/** Opened on the stand-in, one by one. */
export const OPENED: Readonly<Record<string, Opened>> = {
  '/404': { at: '/no-such-page', status: 404 },
  '/500': { status: 500 },
  '/gone': { status: 410 },
  // A way back from the provider that nobody asked for: refused, in words.
  '/auth/callback': { status: 400 },
  // What a Sign out from anywhere but a page of ours shows.
  '/sign-out/again': { status: 403 },
  // Sign-in shows a page of its own only when it is not set up.
  '/sign-in': { site: SIGN_IN_OFF_URL, status: 503 },
  '/events/[id]': { at: `/events/${BOARD_GAMES}` },
  '/news/[year]': { at: '/news/2026' },
  '/out/[id]': { at: `/out/${LINKS.web.id}` },
  '/read/[id]': { at: `/read/${LINKS.file}` },
  '/account': { as: 'member' },
  '/officer-area': { as: 'officer' },
  '/officer-area/approval-rules': { as: 'admin' },
  '/officer-area/approvals': { as: 'admin' },
  '/officer-area/approvals/[id]': { as: 'admin' },
  '/officer-area/approvals/[id]/publish': { as: 'admin' },
  '/officer-area/approvals/[id]/take-down': { as: 'admin' },
  '/officer-area/events': { as: 'officer' },
  '/officer-area/events/new': { as: 'officer' },
  '/officer-area/events/[id]': { as: 'admin' },
  '/officer-area/events/series/[id]': { as: 'officer' },
  '/officer-area/member-records': { as: 'admin' },
  '/officer-area/news': { as: 'officer' },
  '/officer-area/news/new': { as: 'officer' },
  '/officer-area/news/[id]': { as: 'officer' },
  '/officer-area/news/[id]/preview': { as: 'officer' },
  '/officer-area/pictures': { as: 'pictures-admin' },
  '/officer-area/pictures/new': { as: 'pictures-admin' },
  '/officer-area/pictures/rule': { as: 'pictures-admin' },
  '/officer-area/pictures/[id]': { as: 'pictures-admin', at: '/officer-area/pictures/<set>' },
  '/officer-area/pictures/[id]/add': { as: 'pictures-admin', at: '/officer-area/pictures/<set>/add' },
  '/officer-area/pictures/[id]/[picture]': { as: 'pictures-admin', at: '/officer-area/pictures/<set>/<picture>' },
  '/officer-area/pictures/[id]/preview': { as: 'pictures-admin', at: '/officer-area/pictures/<set>/preview' },
  '/officer-area/pictures/take-down/[picture]': { as: 'pictures-admin', at: '/officer-area/pictures/take-down/<picture>?set=<set>' },
  '/officer-area/sign-ups': { as: 'admin' },
};

/** The pages the stand-in has no data for: checked on the real API, each by the spec named, where it opens the page. */
export const REAL_STACK: Readonly<Record<string, { spec: string; opens: string }>> = {
  '/officer-area/issues': { spec: 'issue-setup', opens: 'accessible(e, ISSUES)' },
  '/officer-area/issues/[id]': { spec: 'issue-setup', opens: 'accessible(e, `${ISSUES}/${x}`)' },
  '/officer-area/issues/[id]/freeze': { spec: 'issue-setup', opens: 'accessible(e, `${ISSUES}/${x}/freeze`)' },
  '/officer-area/issues/[id]/keep': { spec: 'issue-prefs', opens: "accessible(browser, ids['keep'], 'keep')" },
  '/officer-area/issues/[id]/layout': { spec: 'issue-layout', opens: 'accessible(p, `${ISSUES}/${e}/layout`)' },
  '/officer-area/issues/[id]/proof/[job]': { spec: 'proof', opens: 'expect(await axe(p), `${path} at ${width}`)' },
  '/officer-area/issues/[id]/publish': { spec: 'signoff', opens: "accessible(web.page, `${ISSUES}/${ids['e']}/publish`)" },
  '/officer-area/issues/[id]/sign': { spec: 'signoff', opens: "accessible(editor.page, `${ISSUES}/${ids['b']}/sign`)" },
  '/officer-area/issues/[id]/sign/[job]': { spec: 'signoff', opens: 'accessible(mal.page, copy)' },
  '/officer-area/issues/choices': { spec: 'issue-prefs', opens: "accessible(browser, `${ISSUES}/choices`, 'choices')" },
  '/officer-area/issues/new': { spec: 'issue-prefs', opens: "accessible(browser, `${ISSUES}/new`, 'new')" },
  '/officer-area/figures': { spec: 'issue-figures', opens: 'accessible(p, FIGURES)' },
  '/officer-area/figures/[id]/membership': { spec: 'issue-figures', opens: 'accessible(p, membershipPath())' },
  '/officer-area/figures/[id]/treasurer': { spec: 'issue-figures', opens: 'accessible(p, treasurerPath())' },
};

/** Addresses that take a form and show nothing to a reader who opens them: they lead on to the issue. */
export const NO_PAGE: Readonly<Record<string, string>> = {
  '/officer-area/issues/[id]/finals': 'on to /officer-area/issues/[id]',
  '/officer-area/issues/[id]/proof': 'on to /officer-area/issues/[id]',
};

/** The address OPENED means for a page. */
export function addressOf(route: string): string {
  const at = OPENED[route]?.at ?? (STATIC[route] ?? SIGNED_IN[route] ?? OFFICER[route])?.[0];
  if (at === undefined) throw new Error(`no address for ${route}`);
  return at;
}

/** What is wrong with the lists, in words: a page in none or in more than one, and an entry that is no page. */
export function misplaced(pages: readonly string[], places: Readonly<Record<string, readonly string[]>>): string[] {
  const all = new Set([...pages, ...Object.values(places).flat()]);
  return [...all].sort().flatMap((route) => {
    const found = Object.entries(places).flatMap(([name, routes]) => routes.filter((r) => r === route).map(() => name));
    if (!pages.includes(route)) return [`${route}: in ${found.join(', ')}, but no page`];
    return found.length === 1 ? [] : [`${route}: in ${found.join(', ') || 'no list'}`];
  });
}
