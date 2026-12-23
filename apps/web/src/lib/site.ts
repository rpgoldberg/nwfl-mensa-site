// The site's map: the nine public sections (R1), the pages around them, the
// primary navigation (R30) and the breadcrumb trail every non-home page shows.

export const SITE_NAME = 'Northwest Florida Mensa';

export interface Page {
  path: string;
  /** The page heading, and its name in breadcrumbs and Back links. */
  title: string;
  description: string;
  /** Built once at deploy time: the page reads nothing from the API. */
  prerender?: boolean;
}

export interface Crumb {
  label: string;
  href: string;
}

export const SECTIONS: readonly Page[] = [
  { path: '/', title: 'Home', description: 'What is on this week, the current newsletter, and how to join.' },
  {
    path: '/about',
    title: 'About us',
    description: 'Who we are: the Northwest Florida local group of American Mensa, and our history.',
  },
  {
    path: '/join',
    title: 'Join Mensa',
    description: 'How to join American Mensa and come to our events.',
  },
  { path: '/officers', title: 'Officers', description: 'Who holds each office, and the email address for each one.' },
  {
    path: '/governance',
    title: 'Governance',
    description: 'Our charter, our bylaws and the rules for elections.',
    prerender: true,
  },
  // The newsletter; "News" is its word in the nav (W-LOOK), and the page's heading.
  { path: '/news', title: 'News', description: 'The current issue, and every past issue we can share.' },
  {
    path: '/minutes',
    title: 'Meeting minutes',
    description: 'The approved minutes of each Executive Committee meeting, newest first.',
  },
  // R1's Events section, the calendar. /calendar and /newsletter answer 301 (server/redirects.mjs).
  {
    path: '/events',
    title: 'Events',
    description: 'Lunches, happy hours, meetups and meetings, with dates and places.',
  },
  { path: '/finances', title: 'Finances', description: "The treasurer's summary for each period." },
];

const HELP: Page = {
  path: '/help',
  title: 'Help',
  description: 'How to use this site, and who to ask when something is hard.',
};

const HOME_SCREEN: Page = {
  path: '/home-screen',
  title: 'Put the club on your home screen',
  description: "Add the club's icon to your phone, so the site opens like an app.",
};

const SEARCH: Page = { path: '/search', title: 'Search', description: 'Search the newsletter archive.' };

/** LAUNCH-FIX-1: what the site keeps about a person; linked from the footer of every page, the sign-up form and /account. */
export const PRIVACY: Page = {
  path: '/privacy',
  title: 'Privacy',
  description: 'What this site keeps about you, who can see it, and how to ask about it.',
  prerender: true,
};

/** What the More page lists: every section but Home, then Search, Help and the home-screen how-to. */
export const MORE_PAGES: readonly Page[] = [...SECTIONS.filter((s) => s.path !== '/'), SEARCH, HELP, HOME_SCREEN];

/** Icons the More page's rows use (drawn in components/Icon.astro). */
export type MoreIcon = 'info' | 'users' | 'scale' | 'doc' | 'coin' | 'calendar' | 'newsletter' | 'search' | 'join' | 'help' | 'mail' | 'phone';

export interface MoreRow {
  title: string;
  description: string;
  href: string;
  icon: MoreIcon;
}

export interface MoreGroup {
  /** Names the group's colour tokens (--grp-<id>-tile, -icon, -edge). */
  id: 'club' | 'on' | 'join';
  title: string;
  rows: readonly MoreRow[];
}

/** The More page: three groups of rows (the editor approved, 2026-10-24). Every page in MORE_PAGES is a row. */
export const MORE_GROUPS: readonly MoreGroup[] = [
  {
    id: 'club',
    title: 'The club',
    rows: [
      { title: 'About us', description: 'Who we are and how to visit', href: '/about', icon: 'info' },
      { title: 'Officers', description: 'Who holds each office, and how to reach them', href: '/officers', icon: 'users' },
      { title: 'Governance', description: 'Bylaws and how the group is run', href: '/governance', icon: 'scale' },
      { title: 'Meeting minutes', description: 'What the ExComm decided', href: '/minutes', icon: 'doc' },
      { title: 'Finances', description: 'Treasurer reports', href: '/finances', icon: 'coin' },
    ],
  },
  {
    id: 'on',
    title: 'What\u2019s on',
    rows: [
      { title: 'Events', description: 'Lunches, happy hours and meetings', href: '/events', icon: 'calendar' },
      { title: 'News', description: 'Pensa Mensa, the newsletter, and every issue', href: '/news', icon: 'newsletter' },
      { title: 'Search', description: 'Find anything on the site', href: '/search', icon: 'search' },
    ],
  },
  {
    id: 'join',
    title: 'Join and get help',
    rows: [
      { title: 'Join Mensa', description: 'Take the test or bring a qualifying score', href: '/join', icon: 'join' },
      { title: 'Help', description: 'Using this site, step by step', href: '/help', icon: 'help' },
      { title: 'Contact an officer', description: 'Ask a question or send an idea', href: '/officers', icon: 'mail' },
      { title: 'Put the club on your home screen', description: 'One tap from your phone, like an app', href: '/home-screen', icon: 'phone' },
    ],
  },
];

const PAGES: readonly Page[] = [
  ...SECTIONS,
  SEARCH,
  HELP,
  HOME_SCREEN,
  PRIVACY,
  { path: '/more', title: 'More', description: 'The club, what\u2019s on, and how to join or get help.' },
  { path: '/sign-in', title: 'Sign in', description: 'Sign in to the site, for officers and members.' },
  { path: '/signed-out', title: "You're signed out", description: 'You have signed out of this site. You can sign in again at any time.' },
  { path: '/officer-area', title: 'Officer area', description: 'Where officers write reports and approve what goes on the site.' },
  // SOLO-APPROVE: the Admin's alone; never linked for anyone else (robots.txt keeps /officer-area out of search).
  { path: '/officer-area/approval-rules', title: 'Approval setting', description: 'Whether a second person must approve before something is published.' },
  // The officers' event picture sets (robots.txt keeps /officer-area out of search).
  { path: '/officer-area/pictures', title: 'Event pictures', description: 'Pictures of our events, a set for each, and where each set stands.' },
  { path: '/officer-area/pictures/new', title: 'Start a new set of pictures', description: 'Name a new set of event pictures.' },
  { path: '/officer-area/pictures/rule', title: 'What pictures may show', description: 'What the group decided about people and names in its event pictures.' },
  // EDITOR E3: the writer screens, for the officers, the Admin and the Webmaster (robots.txt keeps /officer-area out of search).
  { path: '/officer-area/news', title: 'Our news', description: "News, announcements and reports your office is writing, and where each one stands." },
  { path: '/officer-area/news/new', title: 'Write something new', description: 'Start a new announcement, news article or President\u2019s report.' },
  // EDITOR E4: the approvers' queue (S6), for every reviewer (robots.txt keeps /officer-area out of search).
  { path: '/officer-area/approvals', title: 'Approve news', description: 'Pieces waiting for approval, and approved pieces waiting to be published.' },
  // W-SIGNUP D4: the membership approvers' and the Admin's alone; never linked for anyone else.
  { path: '/officer-area/sign-ups', title: 'Sign-ups to approve', description: 'New sign-ups waiting for an officer to approve or reject them.' },
  // PROFILE-ERASE: the Admin's alone; never linked for anyone else (robots.txt keeps /officer-area out of search).
  { path: '/officer-area/member-records', title: 'Member records', description: 'Decided sign-ups: correct a membership number, or erase a record when the person asks.' },
  // EDITOR E6: the officers' event screens (S10, S11); robots.txt keeps /officer-area out of search.
  { path: '/officer-area/events', title: 'Our events', description: "Your office's events in the next 90 days: cancel a date, move it, or change its details." },
  { path: '/officer-area/events/new', title: 'Add a one-off event', description: 'Put an event on one date on the calendar, such as a picnic or a talk.' },
  // W-SIGNUP D3: a signed-in person's own account: their sign-up, or their standing (robots.txt keeps it out of search).
  { path: '/account', title: 'Your account', description: 'Your sign-up for member access, or your account\u2019s standing.' },
];

export type NavIcon = 'home' | 'calendar' | 'newsletter' | 'more';

export interface NavItem {
  label: string;
  href: string;
  icon: NavIcon;
}

/** Four, so the bottom bar is always one row; Search and Help are on More (W-LOOK). */
export const PRIMARY_NAV: readonly NavItem[] = [
  { label: 'Home', href: '/', icon: 'home' },
  { label: 'Events', href: '/events', icon: 'calendar' },
  { label: 'News', href: '/news', icon: 'newsletter' },
  { label: 'More', href: '/more', icon: 'more' },
];

export interface Link {
  label: string;
  href: string;
}

/** The design draft's About subnav, on each page it names. */
export const ABOUT_NAV: readonly Link[] = [
  { label: 'Who we are', href: '/about' },
  { label: 'Officers', href: '/officers' },
  { label: 'Governance', href: '/governance' },
  { label: 'Minutes', href: '/minutes' },
  { label: 'Finances', href: '/finances' },
];

/** The old Home page's outbound links (R1), on Home and in About. */
export const MENSA_LINKS: readonly Link[] = [
  { label: 'American Mensa', href: 'https://www.us.mensa.org/' },
  { label: 'Region 10 of American Mensa', href: 'https://region10.us.mensa.org/' },
  { label: 'Mensa International', href: 'https://www.mensa.org/' },
  { label: 'Our group on Facebook', href: 'https://www.facebook.com/groups/167192940095851/' },
];

function normalise(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

export function sectionFor(path: string): Page | undefined {
  const p = normalise(path);
  return PAGES.find((page) => page.path === p);
}

/** The nav item a page sits under: its own, or More for the pages listed there. */
export function currentNav(path: string): string | undefined {
  const p = normalise(path);
  const own = PRIMARY_NAV.find((n) => n.href !== '/' && (p === n.href || p.startsWith(`${n.href}/`)));
  if (own) return own.href;
  if (p === '/') return '/';
  return MORE_PAGES.some((m) => m.path === p) ? '/more' : undefined;
}

/** Home, each named ancestor, then the page itself; empty on Home. */
export function trailFor(path: string, title: string): Crumb[] {
  const p = normalise(path);
  if (p === '/') return [];
  const trail: Crumb[] = [{ label: 'Home', href: '/' }];
  const parts = p.split('/').filter(Boolean);
  for (let i = 1; i < parts.length; i++) {
    const href = `/${parts.slice(0, i).join('/')}`;
    const page = sectionFor(href);
    if (page) trail.push({ label: page.title, href });
  }
  trail.push({ label: title, href: p });
  return trail;
}

const SLIM = /^\/(?:events|news|read\/[^/]+)$/;
/**
 * W-LOOK3: a page whose breadcrumb is one slim line, Home (with its icon) and the page, and no separate
 * Back link: the reader, Events and News, one step from Home, where the Home crumb is the way back.
 */
export function slimCrumbs(path: string): boolean {
  return SLIM.test(normalise(path));
}

/** A page that must exist; a typo in a page file fails the build, not a reader. */
export function page(path: string): Page {
  const found = sectionFor(path);
  if (!found) throw new Error(`no page registered at ${path}`);
  return found;
}
