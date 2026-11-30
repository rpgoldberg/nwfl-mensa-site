// The stress edition (NEWS-SITE-ISSUE S1): a made-up issue built through the real API, whose text holds every
// character that crashed or bent the newsletter generator: a stray "<b", a typed tag, "&" alone, a link with
// a query string, and "<" and "&" in a title, an officer's name, the edition's title and an event. It is
// exported in MEMBERS and PUBLIC, open and frozen. Here it checks the encoding per field and that PUBLIC
// carries no members text. With PROBE_OUT set it also writes the four exports there, for the generator to
// render (locally, offline, never in CI); without it nothing is written.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { NewsletterService } from '../../src/gen/nwfl/mensa/v1/newsletter_pb.js';
import { type ContentJson, MEMBERS_EVENT_TITLE } from '../../src/newsletter/content-json.js';
import { type Api, as, insertId, linksCheckedOk, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';

const OUT = process.env['PROBE_OUT'];
const AGENT = as('agent-token');
const PUB = as('pub-token');
const ADMIN = as('admin-token');
const WEBMASTER = as('webmaster-token');
const CANARY = 'canarystressdues5150';

const decode = (text: string): string => text.replace(/&#(38|60|62);/g, (_m, code: string) => String.fromCharCode(Number(code)));

describe.skipIf(!live)('the stress edition, exported for the generator', () => {
  let api: Api;
  const exports = new Map<string, string>();

  beforeAll(async () => {
    api = await startApi('nwfl_stress');
    const content = api.client(ContentService);
    const newsletter = api.client(NewsletterService);
    const { pool } = api;
    const office = (slug: string, title: string, sort: number, alias: string | null = null): Promise<string> =>
      insertId(pool, `INSERT INTO office (slug, title, kind, sort_order, role_alias, role_alias_verified_on) VALUES ($1, $2, 'elected', $3, $4, $5) RETURNING id`, [
        slug,
        title,
        sort,
        alias,
        alias === null ? null : '2026-10-01',
      ]);
    const term = (officeId: string, holder: string): Promise<unknown> =>
      pool.query(`INSERT INTO office_term (office_id, holder_display_name, starts_on, status) VALUES ($1, $2, '2026-10-01', 'active')`, [officeId, holder]);
    const pres = await office('president', 'President', 1, 'president@nwflorida.us');
    await term(pres, 'Pat Example');
    await term(await office('vice-president', 'Vice President', 2), 'Pat & Sam <x>');
    await term(await office('treasurer', 'Treasurer', 3), 'Toni Ledger');
    await term(await office('editor', 'Editor', 7), 'Eddie Proof');
    const publications = await office('publications', 'Publications Officer', 8);
    await term(publications, 'Jordan Fictional');

    const grill = await insertId(
      pool,
      `INSERT INTO venue (kind, name, business_address, city, area, url) VALUES ('business', 'Example Grill & Bar', '100 Example Parkway', 'Fort Walton Beach', 'okaloosa', 'https://example.org/grill?a=1&b=2') RETURNING id`,
    );
    await pool.query(
      `INSERT INTO event_series (slug, title, category, recurrence, starts_on, default_start, default_venue_id, area, visibility, host_office_id) VALUES ('lunch', 'Lunch <Q&A>', 'lunch', 'FREQ=WEEKLY;BYDAY=WE', '2027-01-06', '11:30', $1, 'okaloosa', 'public', $2)`,
      [grill, pres],
    );
    for (const t of ['Coffee one', 'Coffee two', 'Coffee three'])
      await pool.query(`INSERT INTO event_occurrence (title, starts_at, visibility, status, owner_office_id) VALUES ($1, '2027-02-13T15:00:00Z', 'public', 'scheduled', $2)`, [t, pres]);
    await pool.query(`INSERT INTO event_occurrence (title, starts_at, visibility, status, owner_office_id) VALUES ($1, '2027-02-20T23:00:00Z', 'members', 'scheduled', $2)`, [
      `Members game night ${CANARY}`,
      pres,
    ]);

    const editionId = (
      await content.saveEdition(
        {
          edition: {
            slug: '2027-02',
            title: 'Feb & Mar <2027>',
            kind: EditionKind.REGULAR,
            volume: 31,
            issueNumber: 1,
            periodStart: { year: 2027, month: 2, day: 1 },
            periodEnd: { year: 2027, month: 3, day: 31 },
            calendarRanges: [{ start: { year: 2027, month: 2, day: 1 }, end: { year: 2027, month: 3, day: 31 } }],
            status: EditionStatus.COLLECTING,
          },
        },
        ADMIN,
      )
    ).edition?.id as string;

    const publish = async (slug: string, kind: ContentKind, title: string, markup: string, extra: { visibility?: ItemVisibility; summary?: string } = {}): Promise<void> => {
      const itemId = (await content.createItem({ kind, officeId: publications, slug, title }, PUB)).item?.id as string;
      await content.saveDraft({ itemId, title, summary: extra.summary ?? '', bodyMarkup: markup, visibility: extra.visibility ?? ItemVisibility.PUBLIC }, PUB);
      const hash = (await content.markReady({ itemId, editionId, targets: { website: true, newsletter: true, email: false } }, PUB)).item?.working?.contentHash as Uint8Array;
      await linksCheckedOk(api);
      await content.approve({ itemId, contentHash: hash }, WEBMASTER);
      await content.publish({ itemId, contentHash: hash }, WEBMASTER);
    };
    await publish('pres', ContentKind.PRESIDENT_REPORT, 'Notes from the President', 'Welcome. Q&A after lunch; 3 < 4 and 5 > 2.\n\nSee [our site](https://example.org/a?x=1&y=2).');
    await publish('past-pres', ContentKind.ARTICLE, 'Past President remembers', 'A made-up memory of an early picnic.');
    await publish('rvc', ContentKind.ARTICLE, 'From the RVC', 'Regional made-up news.');
    await publish('markup', ContentKind.ARTICLE, 'Typed angle brackets', 'Literal text: <font size="40" color="red">BIG RED</font> and <img src="/etc/hostname" width="50" height="50"/> end.');
    await publish('unclosed', ContentKind.ARTICLE, 'A stray bracket', 'Use <b to start. Then & alone.');
    await publish('qa', ContentKind.ARTICLE, 'Q&A <night> recap', 'Named &amp; and &lt; and numeric &#60; typed as text.');
    await publish('treasury', ContentKind.TREASURER_SUMMARY, "Treasurer's summary", 'Beginning balance $1,000.00\n\nEnding balance $1,050.00');
    await publish('mins', ContentKind.MINUTES, 'ExComm minutes, January 2027', 'Present: four made-up officers.\n\nMeeting called to order at 10:02.\n\nI. Old business\n\nA. Picnic\n\nMeeting adjourned at 11:15.');
    await publish('secret', ContentKind.ANNOUNCEMENT, 'Members dues', `Members only: ${CANARY} dues detail.`, { visibility: ItemVisibility.MEMBERS, summary: 'Dues for 2027' });
    await publish('styled', ContentKind.ARTICLE, 'Styled text', `This is **bold** and *italic*, and :members[${CANARY} the members part].\n\n# A heading\n\n1. one\n2. two\n\n> a quote`);

    const save = async (name: string, audience: Audience): Promise<void> => {
      const { contentJson } = await newsletter.exportEdition({ editionId, audience }, AGENT);
      exports.set(name, contentJson);
      if (OUT !== undefined && OUT !== '') writeFileSync(path.join(OUT, `${name}.json`), contentJson);
    };
    await save('open.members', Audience.MEMBERS);
    await save('open.public', Audience.PUBLIC);
    expect((await content.freezeEdition({ editionId }, ADMIN)).pinnedItems).toBe(10);
    await save('frozen.members', Audience.MEMBERS);
    await save('frozen.public', Audience.PUBLIC);
  });

  afterAll(async () => {
    await api?.close();
  });

  const parsed = (name: string): ContentJson => JSON.parse(exports.get(name) as string) as ContentJson;

  it('exports the same JSON open and frozen', () => {
    expect(exports.get('frozen.members')).toBe(exports.get('open.members'));
    expect(exports.get('frozen.public')).toBe(exports.get('open.public'));
  });

  it.each(['open.members', 'open.public'])('%s: plain-text fields as stored, markup-read fields encoded', (name) => {
    const data = parsed(name);
    expect(data.contract_version).toBe('2');
    expect(data.config.month_year).toBe('Feb & Mar <2027>');
    expect(data.articles.map((a) => a.title)).toContain('Q&A <night> recap');
    expect(data.articles.every((a) => typeof a.kind === 'string' && a.kind !== '')).toBe(true);
    expect(data.officers['Vice President']).toBe('Pat &#38; Sam &#60;x&#62;');
    const contentOf = (title: string): string => data.articles.find((a) => a.title === title)?.content as string;
    expect(contentOf('A stray bracket')).toBe('Use &#60;b to start. Then &#38; alone.');
    expect(decode(contentOf('Typed angle brackets'))).toBe('Literal text: <font size="40" color="red">BIG RED</font> and <img src="/etc/hostname" width="50" height="50"/> end.');
    expect(contentOf('Notes from the President')).toContain('(https://example.org/a?x=1&y=2)');
    expect(contentOf('Q&A <night> recap')).toBe('Named &#38;amp; and &#38;lt; and numeric &#38;#60; typed as text.');
    const markupRead = [...data.articles.map((a) => a.content), data.minutes ?? '', ...Object.values(data.officers), ...Object.values(data.events).flatMap((list) => list.flatMap((e) => [e.title, e.location ?? '']))];
    expect(markupRead.filter((text) => /[<>]/.test(text))).toEqual([]);
    const lunch = Object.values(data.events).flat().find((e) => e.title.startsWith('Lunch'));
    expect(lunch).toMatchObject({ title: 'Lunch &#60;Q&#38;A&#62;', location: 'Example Grill &#38; Bar, 100 Example Parkway, Fort Walton Beach', url: 'https://example.org/grill?a=1&b=2' });
  });

  it('carries the members text to MEMBERS and none of it to PUBLIC', () => {
    expect(exports.get('open.members')).toContain(CANARY);
    expect(exports.get('open.public')).not.toContain(CANARY);
    expect(Object.values(parsed('open.public').events).flat().map((e) => e.title)).toContain(MEMBERS_EVENT_TITLE);
  });
});
