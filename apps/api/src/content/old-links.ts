// What an officer is told of a link to the group's earlier site (links/old-site.ts) in a piece's text: saved as written,
// and never a link for a reader (tree.ts withoutOldLinks). No problem: nothing has to be fixed.
import { shownUrl } from '../links/rule.js';
import { isOldSiteUrl } from '../links/old-site.js';
import { textLinks } from './item-links.js';
import { parseMarkup } from './markup.js';

/** One hint for each address of such a link, at the line it first stands on, counting from 1; in the order of the text. */
export function oldLinkHints(source: string): Array<{ line: number; message: string }> {
  const old = [...new Set(textLinks(parseMarkup(source).tree).flatMap(({ url, label }) => (label !== '' && isOldSiteUrl(url) ? [url] : [])))];
  const lines = source.split(/\r\n?|\n/);
  return old.map((url) => ({
    // With its closing bracket: one address may begin like another. 0, for the text as a whole, if it is not found.
    line: lines.findIndex((text) => text.includes(`](${url})`)) + 1,
    message: `the address "${shownUrl(url)}" is not linked on the site, readers see it as plain text; use a page of nwflmensa.us if there is one`,
  }));
}
