import { SIGNED_OUT_HERE } from '../src/lib/signed-out';
import { SECTIONS, sectionFor } from '../src/lib/site';

/** Every page the site serves today: the nine sections and the pages around them. */
export const ALL_PAGES = [...SECTIONS.map((s) => s.path), '/search', '/more', '/help', '/home-screen', '/privacy', '/signed-out'];

export const PRERENDERED = [...SECTIONS.filter((s) => s.prerender).map((s) => s.path), '/privacy'];

export function titleOf(path: string): string {
  // Opened by itself, not on the way back from the provider (e2e/signout.spec.ts has both).
  if (path === '/signed-out') return SIGNED_OUT_HERE;
  const page = sectionFor(path);
  if (!page) throw new Error(`no page at ${path}`);
  return page.title;
}
