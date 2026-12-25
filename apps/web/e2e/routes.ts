// Every route the site serves, one entry per file under src/pages/, and how a
// test reaches it (REDACT R2b). test/routes.test.ts fails while a file there
// has no entry, or an entry has no file, so a new page or endpoint cannot ship
// until the redaction leak test (e2e/redaction/) crawls it.
//
//   LIVE    reads the API (liveData): reached with the ids and months the API
//           itself gave, so the crawl sees exactly what the public is served.
//   STATIC  reads nothing from the API (test/routes.test.ts checks its source),
//           and is crawled all the same.
//   OFFICER reads the API for a signed-in officer only; the public is sent to
//           sign in. Crawled as STATIC is.
//   SIGNED_IN reads the API for any signed-in person, about their own account
//           only (W-SIGNUP); the public is sent to sign in. Crawled as STATIC is.
import { eventPath } from '../src/lib/calendar';

export interface RouteContext {
  /** API event ids: a stored event's id, or <series>:<date>. */
  eventIds: readonly string[];
  /** YYYY-MM months to open the calendar at. */
  months: readonly string[];
  /** API file ids: a published item's PDF (REDACT R3c). */
  fileIds?: readonly string[];
  /** LINKS L4: link ids in the PDF copies, for the leaving page. */
  linkIds?: readonly string[];
  /** Ids of pictures the public may not have: a draft's. */
  pictureIds?: readonly string[];
}

export const LIVE: Readonly<Record<string, (c: RouteContext) => string[]>> = {
  '/': () => ['/'],
  '/events': (c) => ['/events', ...c.months.map((m) => `/events?month=${m}`)],
  '/events/[id]': (c) => c.eventIds.map(eventPath),
  '/events/[id].ics': (c) => c.eventIds.map((id) => `${eventPath(id)}.ics`),
  '/calendar.ics': () => ['/calendar.ics'],
  '/events.ics': () => ['/events.ics'],
  '/documents/[id].pdf': (c) => (c.fileIds ?? []).map((id) => `/documents/${id}.pdf`),
  // PDFVIEW: the issue read in the site, for each file id the test knows; the PDF itself is fetched above.
  '/read/[id]': (c) => (c.fileIds ?? []).map((id) => `/read/${id}`),
  // LINKS L4: the leaving page, for each link id the test knows, and one that is no link.
  '/out/[id]': (c) => ['/out/aaaaaaaaaaaaaaaaaaaaaaaaaa', ...(c.linkIds ?? []).map((id) => `/out/${id}`)],
  // A picture's address: one that is no picture, and each the test knows; the picture tests read published ones.
  '/pictures/[id]/[size]': (c) => ['0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20', ...(c.pictureIds ?? [])].map((id) => `/pictures/${id}/1024`),
  // The site's own words, with the pictures the API gives for them.
  '/about': () => ['/about'],
  '/join': () => ['/join'],
  '/finances': () => ['/finances'],
  '/minutes': () => ['/minutes'],
  // The newsletter's issues, once the issue loader has published one; the bundled sample until then.
  '/news': () => ['/news'],
  // A year with issues, one with another, and one with none.
  '/news/[year]': () => ['/news/2026', '/news/2025', '/news/2007'],
  '/officers': () => ['/officers'],
  // ARCHIVE-SEARCH S4: the form, and a search; test/search-contract.test.ts holds what the page may read.
  '/search': () => ['/search', '/search?q=picnic'],
};

/**
 * OFFICER: reads the API for a signed-in officer only, with the officer's own token
 * (src/lib/api/officer.ts, SOLO-APPROVE); the public is sent to sign in, so it reads
 * nothing for the public, and is crawled as STATIC is.
 */
export const OFFICER: Readonly<Record<string, readonly string[]>> = {
  '/officer-area': ['/officer-area'],
  '/officer-area/approval-rules': ['/officer-area/approval-rules'],
  // EDITOR E6: the event screens, read with the officer's own token (src/lib/api/officer-events.ts); one date at a stand-in one-off's id.
  '/officer-area/events': ['/officer-area/events'],
  '/officer-area/events/new': ['/officer-area/events/new'],
  '/officer-area/events/[id]': ['/officer-area/events/3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7'],
  '/officer-area/events/series/[id]': ['/officer-area/events/series/new', '/officer-area/events/series/3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7'],
  // W-SIGNUP D4: the approvers' queue, read with their own token (src/lib/api/membership.ts).
  '/officer-area/sign-ups': ['/officer-area/sign-ups'],
  // PROFILE-ERASE: the Admin's member records, read with their own token (src/lib/api/membership.ts).
  '/officer-area/member-records': ['/officer-area/member-records'],
  // EDITOR E3: the writer screens, read with the officer's own token (src/lib/api/editor.ts), at a seeded item's id.
  // The officers' event picture sets.
  '/officer-area/pictures': ['/officer-area/pictures'],
  '/officer-area/pictures/new': ['/officer-area/pictures/new'],
  '/officer-area/pictures/rule': ['/officer-area/pictures/rule'],
  '/officer-area/pictures/take-down/[picture]': ['/officer-area/pictures/take-down/c0e20000-0000-4000-8000-000000000004'],
  '/officer-area/pictures/[id]': ['/officer-area/pictures/c0e20000-0000-4000-8000-000000000003'],
  '/officer-area/pictures/[id]/[picture]': ['/officer-area/pictures/c0e20000-0000-4000-8000-000000000003/c0e20000-0000-4000-8000-000000000004'],
  '/officer-area/pictures/[id]/[picture]/[size]': ['/officer-area/pictures/c0e20000-0000-4000-8000-000000000003/c0e20000-0000-4000-8000-000000000004/512'],
  '/officer-area/pictures/[id]/preview': ['/officer-area/pictures/c0e20000-0000-4000-8000-000000000003/preview'],
  '/officer-area/pictures/[id]/add': ['/officer-area/pictures/c0e20000-0000-4000-8000-000000000003/add'],
  '/officer-area/news': ['/officer-area/news'],
  '/officer-area/news/new': ['/officer-area/news/new'],
  '/officer-area/news/[id]': ['/officer-area/news/c0e20000-0000-4000-8000-000000000003'],
  '/officer-area/news/[id]/preview': ['/officer-area/news/c0e20000-0000-4000-8000-000000000003/preview'],
  // Round 2: the edit page's auto-save, a POST endpoint; a GET finds nothing.
  '/officer-area/news/[id]/autosave': ['/officer-area/news/c0e20000-0000-4000-8000-000000000003/autosave'],
  // EDITOR E4: the approver's and publisher's screens, read with the reviewer's own token (src/lib/api/editor.ts).
  '/officer-area/approvals': ['/officer-area/approvals'],
  '/officer-area/approvals/[id]': ['/officer-area/approvals/c0e20000-0000-4000-8000-000000000002'],
  '/officer-area/approvals/[id]/publish': ['/officer-area/approvals/c0e20000-0000-4000-8000-000000000004/publish'],
  '/officer-area/approvals/[id]/take-down': ['/officer-area/approvals/c0e20000-0000-4000-8000-000000000003/take-down'],
  // PR2a: the Newsletter Editor's and the Admin's issue pages, read with their own token (src/lib/api/editor.ts).
  '/officer-area/issues': ['/officer-area/issues'],
  '/officer-area/issues/[id]': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001'],
  '/officer-area/issues/[id]/freeze': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/freeze'],
  // The issue file's download, a POST endpoint; a GET finds nothing.
  '/officer-area/issues/[id]/download': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/download'],
  // NEWS-RENDER R2: the Editor's layout page, read with their own token.
  '/officer-area/issues/[id]/layout': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/layout'],
  // COMPOSE C2: what a "From now on" choice does, before it is saved; the saved choices; and a new issue.
  '/officer-area/issues/[id]/keep': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/keep'],
  '/officer-area/issues/choices': ['/officer-area/issues/choices'],
  '/officer-area/issues/new': ['/officer-area/issues/new'],
  // NEWS-RENDER R5a: Build proof's post (a GET goes back to the issue), one proof's page, and its PDF, each read
  // with the Editor's own token, private and no-store.
  '/officer-area/issues/[id]/proof': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/proof'],
  // NEWS-RENDER R5b-1 fix round 1 (B-3): Make the final PDFs again's post (a GET goes back to the issue).
  '/officer-area/issues/[id]/finals': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/finals'],
  '/officer-area/issues/[id]/proof/[job]': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/proof/f0e20000-0000-4000-8000-000000000001'],
  '/officer-area/issues/[id]/proof/[job].pdf': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/proof/f0e20000-0000-4000-8000-000000000001.pdf'],
  // NEWS-RENDER R5b-2: the sign-off page, a sign-off copy and its PDF (signers who read the members copy, the Editor,
  // the Admin), and the publish page (the Webmaster, the Admin), each read with the person's own token.
  '/officer-area/issues/[id]/sign': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/sign'],
  // COMPOSE C1-2: the tick's post (a GET answers 405).
  '/officer-area/issues/[id]/tick': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/tick'],
  '/officer-area/issues/[id]/sign/[job]': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/sign/f0e20000-0000-4000-8000-000000000001'],
  '/officer-area/issues/[id]/sign/[job].pdf': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/sign/f0e20000-0000-4000-8000-000000000001.pdf'],
  '/officer-area/issues/[id]/publish': ['/officer-area/issues/e0e20000-0000-4000-8000-000000000001/publish'],
  // NEWS-RENDER R3a: the issue figures' list and its two forms, read with the officer's own token.
  '/officer-area/figures': ['/officer-area/figures'],
  '/officer-area/figures/[id]/treasurer': ['/officer-area/figures/e0e20000-0000-4000-8000-000000000001/treasurer'],
  '/officer-area/figures/[id]/membership': ['/officer-area/figures/e0e20000-0000-4000-8000-000000000001/membership'],
};

/**
 * SIGNED_IN: reads the API for any signed-in person, about their own account only, with their own
 * token (src/lib/api/membership.ts, W-SIGNUP D3); the public is sent to sign in, so it reads nothing
 * for the public, and is crawled as STATIC is.
 */
export const SIGNED_IN: Readonly<Record<string, readonly string[]>> = {
  '/account': ['/account'],
};

export const STATIC: Readonly<Record<string, readonly string[]>> = {
  '/404': ['/404', '/no-such-page'],
  // LAUNCH-FIX-1: the error page, built at deploy time; the server answers its own address 500.
  '/500': ['/500'],
  '/auth/callback': ['/auth/callback', '/auth/callback?code=x&state=y'],
  '/gone': ['/gone'],
  '/governance': ['/governance'],
  '/help': ['/help'],
  '/home-screen': ['/home-screen'],
  '/more': ['/more'],
  '/prefs': ['/prefs'],
  '/privacy': ['/privacy'],
  '/robots.txt': ['/robots.txt'],
  '/sign-in': ['/sign-in'],
  '/sign-out': ['/sign-out'],
  '/sign-out/again': ['/sign-out/again'],
  '/signed-out': ['/signed-out'],
  '/sitemap.xml': ['/sitemap.xml'],
};

/** The route a file under src/pages/ serves: /events/[id].ics for events/[id].ics.ts. */
export function routeOf(file: string): string {
  const route = file
    .replaceAll('\\', '/')
    .replace(/\.(astro|ts|js|mjs|md|mdx|html)$/, '')
    .replace(/(^|\/)index$/, '');
  return `/${route}`;
}

/** The route pattern a path matches, or undefined. */
export function patternOf(pathname: string): string | undefined {
  const all = [...Object.keys(LIVE), ...Object.keys(STATIC), ...Object.keys(OFFICER), ...Object.keys(SIGNED_IN)];
  const exact = all.find((p) => p === pathname);
  if (exact) return exact;
  // As Astro has it, a fixed word before a placeholder: <set>/add is that page, not a picture called add. Then the
  // longest pattern: /events/x.ics is /events/[id].ics, not /events/[id].
  return all
    .filter((p) => p.includes('[') && new RegExp(`^${p.split(/\[[^\]]+\]/).map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+')}$`).test(pathname))
    .sort((a, b) => a.split('[').length - b.split('[').length || b.length - a.length)[0];
}

/** Every URL to start a crawl from. */
export function crawlSeeds(c: RouteContext): string[] {
  return [...Object.values(LIVE).flatMap((urls) => urls(c)), ...Object.values(STATIC).flat(), ...Object.values(OFFICER).flat(), ...Object.values(SIGNED_IN).flat()];
}
