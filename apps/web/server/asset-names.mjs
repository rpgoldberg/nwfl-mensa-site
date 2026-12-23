// @ts-check
// The names of the build's assets under /_astro/: Astro's own, but a script that a page takes by its address
// (pdf.js, `?url`) ends in .js, never .mjs. The type is the same (text/javascript), and .js is the ending every
// browser, proxy and cache knows for it.

/** What Astro puts after a page's name for an asset of that page, and leaves out of the file's name. */
const PAGE_MARK = '@_@';

/**
 * Rolldown's assetFileNames, for astro.config.mjs.
 *
 * @param {{ names?: readonly string[] }} asset
 * @returns {string}
 */
export function assetFileNames({ names }) {
  const name = names?.[0] ?? '';
  if (name.includes(PAGE_MARK)) return `_astro/${name.split(PAGE_MARK)[0]}.[hash][extname]`;
  return name.endsWith('.mjs') ? '_astro/[name].[hash].js' : '_astro/[name].[hash][extname]';
}
