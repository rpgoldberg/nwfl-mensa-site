// ============================================================================
// The group's earlier site. An address belongs to it when one whole label of
// its host name is "nwflorida", with or without www. These addresses are not
// linked: a newsletter's link there is left out when the issue is loaded
// (load/links.ts withoutOldSite), and the leaving page never follows one
// (content/link-target.ts). The name in a path, or as a part of a longer
// label, says nothing. An email address there is no link to a page, and stays.
// ============================================================================
import { type Kind, parseLink } from './urls.js';

const LABEL = 'nwflorida';

/** Whether a link, by its kind and its host, leads to a page of the earlier site: in any case, with a trailing dot or a port too. */
export const isOldSite = (link: { kind: Kind; host: string }): boolean => link.kind === 'web' && link.host.toLowerCase().replace(/:\d+$/, '').split('.').includes(LABEL);

/** Whether an address as written leads there; false for one that cannot be read. */
export function isOldSiteUrl(url: string): boolean {
  const parsed = parseLink(url);
  return parsed.ok && isOldSite(parsed.link);
}
