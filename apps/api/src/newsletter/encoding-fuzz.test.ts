// The export's per-field encoding, fuzzed (NEWS-SITE-ISSUE S1). 3,000 seeded random editions: trees whose
// text is drawn from the strings that broke or bent the generator (a stray "<b", a typed tag, "&", named and
// numeric entities, https:// links with a query string), plus random event, officer and edition values.
// Every field the generator reads as ReportLab markup must hold no raw "<" or ">", and every "&" in it outside
// an https:// span must start one of the three numeric entities; decoding them must give back exactly the
// plain text the site meant. Every field the generator draws as plain text must be byte-equal to what is stored.
import { describe, expect, it } from 'vitest';
import { filterForPublic, normalizeTree } from '../content/tree.js';
import { MEMBERS_EVENT_TITLE, PUBLIC_PLACEHOLDER, buildContentJson, type ExportInput, treeText } from './content-json.js';

type Json = Record<string, unknown>;

function random(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return Math.floor((state / 0x100000000) * n);
  };
}

const ATOMS = ['<', '>', '&', '<b', '<img src="/x"/>', '&amp;', '&#60;', '&lt;', 'plain', ' ', 'https://example.org/a?x=1&y=2', 'https://example.org/&lt;b', 'https://example.org/<i>', 'Q&A'];
const HREFS = ['https://example.org/p?a=1&b=2', 'https://example.org/plain', 'mailto:pubs@nwflorida.us'];

/** The oracle's own reading of the encoding, independent of the code under test. */
const decode = (text: string): string => text.replace(/&#(38|60|62);/g, (_m, code: string) => String.fromCharCode(Number(code)));
const outsideSpans = (text: string): string => text.replace(/https:\/\/[^\s<>]*/g, '');
const ENTITY_SHAPED = /&[A-Za-z0-9#]+;/g;

/** Every way `text`, a markup-read field, breaks the encoding; empty when it holds. */
function markupProblems(text: string): string[] {
  const problems: string[] = [];
  if (/[<>]/.test(text)) problems.push('raw < or >');
  if (/&(?!#(38|60|62);)/.test(outsideSpans(text))) problems.push('raw & outside an https:// span');
  if ((text.match(ENTITY_SHAPED) ?? []).some((entity) => !/^&#(38|60|62);$/.test(entity))) problems.push('an entity the generator would decode');
  return problems;
}

function generator(seed: number): { text: () => string; tree: () => Json; rnd: (n: number) => number } {
  const rnd = random(seed);
  const text = (): string => Array.from({ length: 1 + rnd(4) }, () => ATOMS[rnd(ATOMS.length)]).join(rnd(2) === 0 ? '' : ' ');
  const inlines = (depth: number): Json[] => Array.from({ length: 1 + rnd(3) }, () => inline(depth + 1));
  const inline = (depth: number): Json => {
    const pick = depth > 4 ? 0 : rnd(4);
    if (pick === 1) return { type: 'link', href: HREFS[rnd(HREFS.length)], children: inlines(depth) };
    if (pick === 2) return { type: 'members', children: inlines(depth) };
    return { type: 'text', text: text() };
  };
  const blocks = (depth: number): Json[] => Array.from({ length: 1 + rnd(3) }, () => block(depth + 1));
  const block = (depth: number): Json => {
    const pick = depth > 3 ? 0 : rnd(5);
    if (pick === 1) return { type: 'heading', level: 1 + rnd(2), children: inlines(depth) };
    if (pick === 2) return { type: 'list', ordered: rnd(2) === 0, items: Array.from({ length: 1 + rnd(2) }, () => blocks(depth + 1)) };
    if (pick === 3) return { type: 'quote', children: blocks(depth) };
    if (pick === 4) return { type: 'members', children: blocks(depth) };
    return { type: 'paragraph', children: inlines(depth) };
  };
  return { text, tree: () => ({ blocks: blocks(0) }), rnd };
}

const KINDS = ['president_report', 'announcement', 'article', 'treasurer_summary', 'document', 'page', 'minutes'];
const STATUSES = ['scheduled', 'cancelled', 'tentative', 'moved'];

describe('the export encoding, fuzzed', () => {
  it('encodes every markup-read field and only those, in 3,000 random editions, and decodes back to the plain text', () => {
    const { text, tree, rnd } = generator(0x5eedc0de);
    const totals = { angles: 0, ampersands: 0, entityShaped: 0, rawSpanAmpersands: 0, minutes: 0, membersItems: 0, membersEvents: 0, plainSpecial: 0, officerSpecial: 0 };
    for (let n = 0; n < 3000; n += 1) {
      const audience = rnd(2) === 0 ? 'members' : 'public';
      const items = Array.from({ length: rnd(4) }, () => {
        const full = normalizeTree(tree());
        const visibility: 'public' | 'members' = rnd(4) === 0 ? 'members' : 'public';
        return { kind: KINDS[rnd(KINDS.length)] as string, title: text(), summary: rnd(2) === 0 ? null : text(), visibility, tree: audience === 'public' ? filterForPublic(full) : full };
      });
      const offices = ['president', 'treasurer', 'editor', 'historian'].map((slug) => ({ slug, title: text(), holders: Array.from({ length: rnd(3) }, text), roleAlias: '' }));
      const events: ExportInput['events'] = Array.from({ length: rnd(4) }, (_v, index) => ({
        date: `2027-02-${String(10 + index).padStart(2, '0')}`,
        time: rnd(2) === 0 ? null : '7:00 PM',
        title: text(),
        location: rnd(3) === 0 ? '' : text(),
        url: rnd(2) === 0 ? '' : 'https://example.org/e?a=1&b=2',
        status: STATUSES[rnd(STATUSES.length)] as string,
        statusNote: rnd(2) === 0 ? '' : text(),
        visibility: rnd(3) === 0 ? 'members' : 'public',
        area: rnd(2) === 0 ? '' : text(),
      }));
      const input: ExportInput = {
        audience,
        edition: { slug: 'x', title: text(), volume: rnd(2) === 0 ? null : 31, issueNumber: rnd(2) === 0 ? null : 2, calendarMonths: [{ year: 2027, month: 2 }] },
        items,
        offices,
        events,
      };
      const exported = buildContentJson(input);
      const context = JSON.stringify(input).slice(0, 2000);

      // Plain-text fields: byte-equal to the stored text.
      expect(exported.config.month_year, context).toBe(input.edition.title);
      expect(exported.config.volume).toBe(input.edition.volume === null ? '' : '31');
      expect(exported.config.issue).toBe(input.edition.issueNumber === null ? '' : '2');
      const nonMinutes = input.items.filter((item) => item.kind !== 'minutes');
      expect(exported.articles.map((a) => a.title)).toEqual(nonMinutes.map((item) => item.title));
      expect(exported.articles.map((a) => a.kind)).toEqual(nonMinutes.map((item) => item.kind));
      expect(Object.keys(exported.officers)).toHaveLength(9);
      expect(exported.roster.map((r) => r.office)).toEqual(offices.map((o) => o.title));
      if (/[<>&]/.test(input.edition.title + nonMinutes.map((item) => item.title).join(''))) totals.plainSpecial += 1;

      // Markup-read fields: encoded, and decoding gives back the plain text exactly.
      const expectedContent = (item: ExportInput['items'][number]): string =>
        item.visibility === 'members' && audience === 'public' ? [item.summary ?? '', PUBLIC_PLACEHOLDER].filter((part) => part !== '').join('\n\n') : treeText(item.tree, audience);
      exported.articles.forEach((article, index) => {
        const item = nonMinutes[index] as ExportInput['items'][number];
        expect(markupProblems(article.content), article.content).toEqual([]);
        expect(decode(article.content), context).toBe(expectedContent(item));
        if (item.visibility === 'members' && audience === 'public') totals.membersItems += 1;
      });
      const minuteItems = input.items.filter((item) => item.kind === 'minutes');
      if (minuteItems.length > 0) {
        totals.minutes += 1;
        expect(markupProblems(exported.minutes as string)).toEqual([]);
        expect(decode(exported.minutes as string)).toBe(minuteItems.map((item) => `${item.title}\n\n${expectedContent(item)}`).join('\n\n'));
      } else expect(exported.minutes).toBeUndefined();
      for (const [key, value] of Object.entries(exported.officers)) {
        expect(markupProblems(value), `${key}: ${value}`).toEqual([]);
        if (/[<>&]/.test(decode(value))) totals.officerSpecial += 1;
      }
      expect(decode(exported.officers['President'] as string)).toBe(offices[0]?.holders.length === 0 ? 'Vacant' : (offices[0]?.holders.join(' and ') as string));
      const flat = Object.values(exported.events).flat();
      expect(flat).toHaveLength(events.length);
      flat.forEach((entry, index) => {
        const source = events[index] as ExportInput['events'][number];
        expect(markupProblems(entry.title)).toEqual([]);
        if (entry.location !== undefined) expect(markupProblems(entry.location)).toEqual([]);
        if (source.visibility === 'members' && audience === 'public') {
          totals.membersEvents += 1;
          expect(entry.title).toBe(MEMBERS_EVENT_TITLE);
          expect(entry.location === undefined ? '' : decode(entry.location)).toBe(source.area);
        } else {
          expect(decode(entry.title).startsWith(source.title)).toBe(true);
          expect(entry.location === undefined ? '' : decode(entry.location)).toBe(source.location);
          expect(entry.url ?? '').toBe(source.url);
        }
      });

      const all = JSON.stringify(input);
      totals.angles += (all.match(/[<>]/g) ?? []).length;
      totals.ampersands += (all.match(/&/g) ?? []).length;
      totals.entityShaped += (all.match(ENTITY_SHAPED) ?? []).length;
      for (const article of exported.articles) totals.rawSpanAmpersands += (article.content.match(/https:\/\/[^\s<>]*&(?!#)/g) ?? []).length;
    }
    // Not vacuous: every case the fuzz aims at turned up.
    expect(totals.angles).toBeGreaterThan(10_000);
    expect(totals.ampersands).toBeGreaterThan(10_000);
    expect(totals.entityShaped).toBeGreaterThan(1000);
    expect(totals.rawSpanAmpersands).toBeGreaterThan(500);
    expect(totals.minutes).toBeGreaterThan(300);
    expect(totals.membersItems).toBeGreaterThan(300);
    expect(totals.membersEvents).toBeGreaterThan(300);
    expect(totals.plainSpecial).toBeGreaterThan(1000);
    expect(totals.officerSpecial).toBeGreaterThan(1000);
  });
});
