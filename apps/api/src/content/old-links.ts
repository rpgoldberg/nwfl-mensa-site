// What an officer is told of a link to the group's earlier site (links/old-site.ts) in a piece's text: saved as written,
// and never a link for a reader (tree.ts withoutOldLinks). No problem: nothing has to be fixed.
import { shownUrl } from '../links/rule.js';
import { isOldSiteUrl } from '../links/old-site.js';
import { textLinks } from './item-links.js';
import { parseMarkup } from './markup.js';

/** One hint for each line of the text with such a link, counting from 1. */
export function oldLinkHints(source: string): Array<{ line: number; message: string }> {
  const old = [...new Set(textLinks(parseMarkup(source).tree).flatMap(({ url, label }) => (label !== '' && isOldSiteUrl(url) ? [url] : [])))];
  return source
    .split(/\r\n?|\n/)
    .flatMap((text, index) =>
      old.flatMap((url) =>
        text.includes(`](${url}`) ? [{ line: index + 1, message: `the address "${shownUrl(url)}" is not linked on the site, readers see it as plain text; use a page of nwflmensa.us if there is one` }] : [],
      ),
    );
}
