// COMPOSE C1: what an issue still needs, on a live database. In order:
//   C1-1  STILL NEEDED  minutes missing / waiting / in; the report missing / in / compared; the membership figures
//                       missing / in.
//   C1-2  IN MINUTES    where each of the report's four amounts appears (the passages) in the text of the minutes the freeze prints
//                       (never a version still waiting, which is named);
//                       the tick: given for exactly what was compared, refused when stale, and it stops counting when
//                       the minutes or the report change; who may tick, and when.
//   C1-3  BALANCE       beginning against the last earlier report's ending: both and the difference; nothing to
//                       compare with when there is no earlier report; a same-day tie goes to the later period end,
//                       then the later made. Never refused.
//   C1-4  MEMBERSHIP    last total + joined - left against the new total, the same rules.
//   C1-9  WHO           only the Editor and the Admin; amounts and passages only to a caller who reads the members'
//                       copy; no amount and no passage in a log line, an audit row or an error text.
// Every name, text and amount is made up.
import { type Client, Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentKind, ContentService, FiguresState, MinutesState, type ReportInMinutes, ReportState } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { MarkField, MarkSubjectKind, RedactionCategory, RedactionPolicyService } from '../../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { type Api, as, dumpSteady, insertId, startApi } from '../helpers/api.js';
import { freezeChecked } from '../helpers/content.js';
import { live } from '../helpers/pg.js';

const ADMIN = as('admin-token');
const LONE_ADMIN = as('lone-admin-token');
const EDITOR = as('editor-token');
const TREASURER = as('treasurer-token');
const MEMBERSHIP = as('approver-token');
const PUB = as('pub-token');
const WEBMASTER = as('webmaster-token');
const OFFICER = as('officer-token');
const MEMBER = as('member-token');

/** 8,213.47 + 1,062.38 - 377.29 = 8,898.56: amounts no other value here shares. */
const REPORT = { periodLabel: 'Made-up period', beginningCents: 821347n, depositsCents: 106238n, checksCents: 37729n, endingCents: 889856n };
const AMOUNT_WORDS = ['821347', '106238', '37729', '889856', '8213.47', '1062.38', '377.29', '8898.56', '8,213.47', '1,062.38', '8,898.56'];
const STATS = { periodLabel: 'Made-up period', entered: 7, exited: 3, total: 4129 };

describe.skipIf(!live)('COMPOSE C1: what an issue still needs', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let office: string;
  let n = 0;
  /** Each issue a quarter later than the one before, so "the last earlier issue" is the one made before. */
  let quarter = 0;

  beforeAll(async () => {
    api = await startApi('nwfl_c1_checks');
    content = api.client(ContentService);
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  });

  afterAll(async () => {
    await api?.close();
  });

  const edition = async (): Promise<string> => {
    n += 1;
    quarter += 1;
    const year = 2040 + Math.floor(quarter / 4);
    const month = (quarter % 4) * 3 + 1;
    return (
      await content.saveEdition(
        {
          edition: {
            slug: `${year}-${String(month).padStart(2, '0')}-xtra-${n}`,
            title: `Made-up issue ${n}`,
            kind: EditionKind.XTRA,
            periodStart: { year, month, day: 1 },
            periodEnd: { year, month: month + 1, day: 28 },
            volume: 50,
            issueNumber: n,
          },
        },
        ADMIN,
      )
    ).edition?.id as string;
  };

  /** A piece in the edition, published or only waiting (ready), with this markup as its text. */
  const piece = async (editionId: string, markup: string, how: 'published' | 'ready' = 'published', kind = ContentKind.MINUTES): Promise<string> => {
    n += 1;
    const itemId = (await content.createItem({ kind, officeId: office, slug: `c1-piece-${n}`, title: `Made-up minutes ${n}` }, PUB)).item?.id as string;
    await revise(itemId, editionId, markup, how);
    return itemId;
  };
  /** A new version of a piece, published or only waiting; its content hash. */
  const revise = async (itemId: string, editionId: string, markup: string, how: 'published' | 'ready' = 'published'): Promise<Uint8Array> => {
    await content.saveDraft({ itemId, title: `Made-up minutes ${itemId.slice(0, 4)}`, bodyMarkup: markup }, PUB);
    const hash = (await content.markReady({ itemId, editionId, targets: { website: true, newsletter: true, email: false } }, PUB)).item?.working?.contentHash as Uint8Array;
    if (how === 'published') await publishWaiting(itemId, hash);
    return hash;
  };
  /** Approve and publish the version of a piece that waits. */
  const publishWaiting = async (itemId: string, hash: Uint8Array): Promise<void> => {
    await content.approve({ itemId, contentHash: hash }, WEBMASTER);
    await content.publish({ itemId, contentHash: hash }, WEBMASTER);
  };
  /** Each amount's passages, as the amount is written in them. */
  const written = (m: ReportInMinutes | undefined) => ({
    beginning: m?.beginning.map((p) => p.amount),
    deposits: m?.deposits.map((p) => p.amount),
    checks: m?.checks.map((p) => p.amount),
    ending: m?.ending.map((p) => p.amount),
  });
  const checks = (editionId: string, who = EDITOR) => content.getIssueChecks({ editionId }, who);

  describe('C1-1: the still-needed list', () => {
    it('says what is missing, then what waits, then what is in', async () => {
      const ed = await edition();
      expect(await checks(ed)).toMatchObject({ minutes: MinutesState.MISSING, treasurer: ReportState.MISSING, membership: FiguresState.MISSING });
      const minutes = await piece(ed, 'Made-up minutes text.', 'ready');
      expect((await checks(ed)).minutes).toBe(MinutesState.WAITING);
      await content.approve({ itemId: minutes, contentHash: (await content.getWorkingItem({ itemId: minutes }, PUB)).item?.working?.contentHash as Uint8Array }, WEBMASTER);
      expect((await checks(ed)).minutes).toBe(MinutesState.WAITING);
      await content.publish({ itemId: minutes, contentHash: (await content.getWorkingItem({ itemId: minutes }, PUB)).item?.working?.contentHash as Uint8Array }, WEBMASTER);
      expect((await checks(ed)).minutes).toBe(MinutesState.IN);
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      await content.saveMembershipStats({ editionId: ed, stats: STATS }, MEMBERSHIP);
      expect(await checks(ed)).toMatchObject({ minutes: MinutesState.IN, treasurer: ReportState.IN, membership: FiguresState.IN });
    });

    it('a piece of another kind is not minutes, and minutes in another issue are not this one\'s', async () => {
      const ed = await edition();
      const other = await edition();
      await piece(ed, 'Made-up article.', 'published', ContentKind.ARTICLE);
      await piece(other, 'Made-up minutes text.');
      expect((await checks(ed)).minutes).toBe(MinutesState.MISSING);
    });
  });

  describe('C1-2: the amounts in the minutes, and the tick', () => {
    it('shows where each amount appears in the minutes, the sign as written, never part of a longer number', async () => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      // Beginning written with its sign, deposits plain; the checks' 377.29 only inside 1,377.29; the ending bracketed (negative).
      await piece(ed, 'Treasurer: we began with $8,213.47 and took in **1,062.38**. A refund of 1,377.29 was paid. We end with ($8,898.56).');
      const got = await checks(ed);
      expect(written(got.inMinutes)).toEqual({ beginning: ['8,213.47'], deposits: ['1,062.38'], checks: [], ending: ['8,898.56'] });
      expect(got.inMinutes?.beginning[0]).toMatchObject({ before: 'Treasurer: we began with $', amount: '8,213.47' });
      // The bracket the Editor reads as negative is shown, not judged.
      expect(got.inMinutes?.ending[0]?.before.endsWith('We end with ($')).toBe(true);
      expect(got.inMinutes?.ending[0]?.after).toBe(').');
      expect(got.inMinutes).toMatchObject({ ticked: false, tickLapsed: false });
      expect(got.inMinutes?.minutesSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(got.inMinutes?.reportSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(got.report).toMatchObject({ beginningCents: REPORT.beginningCents, endingCents: REPORT.endingCents });
    });

    it('never reads waiting minutes: only minutes in waiting give no comparison', async () => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      await piece(ed, 'Deposits 1,062.38, checks $377.29.', 'ready');
      const got = await checks(ed);
      expect(got).toMatchObject({ minutes: MinutesState.WAITING, newerMinutesWaiting: false });
      expect(got.inMinutes).toBeUndefined();
    });

    it('compares the version the freeze prints, says when a newer one waits, and a tick on it lapses once the newer one is approved', async () => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      const minutes = await piece(ed, 'We began with $1.00, took in $2.00, paid $3.00 and end with $4.00.');
      expect((await checks(ed)).newerMinutesWaiting).toBe(false);
      const newer = await revise(minutes, ed, 'We began with $8,213.47, took in $1,062.38, paid $377.29 and end with $8,898.56.', 'ready');
      const got = await checks(ed);
      expect(got).toMatchObject({ minutes: MinutesState.IN, newerMinutesWaiting: true });
      expect(written(got.inMinutes)).toEqual({ beginning: [], deposits: [], checks: [], ending: [] });
      await content.tickReportCompared({ editionId: ed, minutesSha256: got.inMinutes!.minutesSha256, reportSha256: got.inMinutes!.reportSha256 }, EDITOR);
      expect((await checks(ed)).treasurer).toBe(ReportState.COMPARED);

      // The newer version is approved and published: what prints changed, so the tick on the older one no longer counts.
      await publishWaiting(minutes, newer);
      const now = await checks(ed);
      expect(now).toMatchObject({ minutes: MinutesState.IN, newerMinutesWaiting: false, treasurer: ReportState.IN });
      expect(written(now.inMinutes)).toEqual({ beginning: ['8,213.47'], deposits: ['1,062.38'], checks: ['377.29'], ending: ['8,898.56'] });
      expect(now.inMinutes).toMatchObject({ ticked: false, tickLapsed: true });
      await expect(content.tickReportCompared({ editionId: ed, minutesSha256: got.inMinutes!.minutesSha256, reportSha256: got.inMinutes!.reportSha256 }, EDITOR)).rejects.toMatchObject({ code: Code.Aborted });
    });

    it('gives no comparison without minutes or without a report', async () => {
      const ed = await edition();
      expect((await checks(ed)).inMinutes).toBeUndefined();
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      expect((await checks(ed)).inMinutes).toBeUndefined();
      const other = await edition();
      await piece(other, 'Made-up minutes text.');
      expect((await checks(other)).inMinutes).toBeUndefined();
    });

    it('stores the tick for what was compared; it stops counting when the report or the minutes change', async () => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      const minutes = await piece(ed, 'Balance $8,213.47.');
      const first = (await checks(ed)).inMinutes!;
      await content.tickReportCompared({ editionId: ed, minutesSha256: first.minutesSha256, reportSha256: first.reportSha256 }, EDITOR);
      expect(await checks(ed)).toMatchObject({ treasurer: ReportState.COMPARED, inMinutes: { ticked: true, tickLapsed: false } });
      const row = (await api.pool.query(`SELECT encode(minutes_sha256, 'hex') AS m, encode(report_sha256, 'hex') AS r, ticked_by_sub FROM issue_report_tick WHERE edition_id = $1`, [ed])).rows;
      expect(row).toEqual([{ m: first.minutesSha256, r: first.reportSha256, ticked_by_sub: 'sub-editor' }]);

      // The report changes: the tick no longer counts, and the old pair is refused.
      await content.saveTreasurerReport({ editionId: ed, report: { ...REPORT, depositsCents: 106239n, endingCents: 889857n } }, TREASURER);
      expect(await checks(ed)).toMatchObject({ treasurer: ReportState.IN, inMinutes: { ticked: false, tickLapsed: true } });
      await expect(content.tickReportCompared({ editionId: ed, minutesSha256: first.minutesSha256, reportSha256: first.reportSha256 }, EDITOR)).rejects.toMatchObject({ code: Code.Aborted });

      // Ticked again for the new report; then the minutes change.
      const second = (await checks(ed)).inMinutes!;
      expect(second.reportSha256).not.toBe(first.reportSha256);
      expect(second.minutesSha256).toBe(first.minutesSha256);
      await content.tickReportCompared({ editionId: ed, minutesSha256: second.minutesSha256, reportSha256: second.reportSha256 }, ADMIN);
      expect((await checks(ed)).treasurer).toBe(ReportState.COMPARED);
      await revise(minutes, ed, 'Balance $8,213.47, corrected.');
      expect(await checks(ed)).toMatchObject({ treasurer: ReportState.IN, inMinutes: { ticked: false, tickLapsed: true } });
      expect((await checks(ed)).inMinutes?.minutesSha256).not.toBe(second.minutesSha256);
      await expect(content.tickReportCompared({ editionId: ed, minutesSha256: second.minutesSha256, reportSha256: second.reportSha256 }, EDITOR)).rejects.toMatchObject({ code: Code.Aborted });

      // A second minutes piece changes what is compared too.
      const third = (await checks(ed)).inMinutes!;
      await content.tickReportCompared({ editionId: ed, minutesSha256: third.minutesSha256, reportSha256: third.reportSha256 }, EDITOR);
      await piece(ed, 'More made-up minutes.');
      expect((await checks(ed)).inMinutes).toMatchObject({ ticked: false, tickLapsed: true });
      const audits = (await api.pool.query<{ actor_sub: string }>(`SELECT actor_sub FROM audit_event WHERE subject_id = $1 AND action = 'report_compared' ORDER BY id`, [ed])).rows;
      expect(audits.map((a) => a.actor_sub)).toEqual(['sub-editor', 'sub-admin', 'sub-editor']);
    });

    it('binds the tick to the minutes\' versions, their text as the members\' copy prints it, and the report\'s period', async () => {
      const policy = api.client(RedactionPolicyService);
      const markup = 'We began with $8,213.47, took in $1,062.38, paid $377.29 and end with $8,898.56.';
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      const minutes = await piece(ed, markup);
      const tick = async (): Promise<void> => {
        const got = (await checks(ed)).inMinutes!;
        await content.tickReportCompared({ editionId: ed, minutesSha256: got.minutesSha256, reportSha256: got.reportSha256 }, EDITOR);
        expect((await checks(ed)).treasurer).toBe(ReportState.COMPARED);
      };
      const lapsed = async (): Promise<void> => expect(await checks(ed)).toMatchObject({ treasurer: ReportState.IN, inMinutes: { ticked: false, tickLapsed: true } });

      // Read through the members' lens: an amount marked as an email (shown to members, redacted for the public) is shown.
      await policy.addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: minutes, field: MarkField.BODY, quote: '$8,898.56', category: RedactionCategory.MEMBER_EMAIL }, OFFICER);
      expect(written((await checks(ed)).inMinutes)).toEqual({ beginning: ['8,213.47'], deposits: ['1,062.38'], checks: ['377.29'], ending: ['8,898.56'] });

      // The same text published again is another version: the tick lapses.
      await tick();
      await revise(minutes, ed, markup);
      await lapsed();

      // A mark that changes the members' text, with no new version: the tick lapses.
      await tick();
      await policy.addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: minutes, field: MarkField.BODY, quote: '$8,213.47', category: RedactionCategory.MEMBER_ADDRESS }, OFFICER);
      await lapsed();
      expect((await checks(ed)).inMinutes?.beginning).toEqual([]);

      // Only the report's period changes: the tick lapses.
      await tick();
      await content.saveTreasurerReport({ editionId: ed, report: { ...REPORT, periodLabel: 'Another made-up period' } }, TREASURER);
      await lapsed();
    });

    it('refuses a tick with no minutes, no report, a bad hash, a frozen issue, or from anyone but the Editor and the Admin who read the members\' copy', async () => {
      const ed = await edition();
      const zero = '0'.repeat(64);
      await expect(content.tickReportCompared({ editionId: ed, minutesSha256: zero, reportSha256: zero }, EDITOR)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      await expect(content.tickReportCompared({ editionId: ed, minutesSha256: zero, reportSha256: zero }, EDITOR)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await piece(ed, 'Made-up minutes text.');
      const pair = (await checks(ed)).inMinutes!;
      const tick = { editionId: ed, minutesSha256: pair.minutesSha256, reportSha256: pair.reportSha256 };
      await expect(content.tickReportCompared({ ...tick, minutesSha256: 'XYZ' }, EDITOR)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.tickReportCompared({ ...tick, editionId: 'not-an-id' }, EDITOR)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.tickReportCompared({ ...tick, editionId: '6a1f0c8e-0000-4000-8000-000000000044' }, EDITOR)).rejects.toMatchObject({ code: Code.NotFound });
      for (const who of [TREASURER, MEMBERSHIP, PUB, WEBMASTER, OFFICER, MEMBER, LONE_ADMIN]) {
        await expect(content.tickReportCompared(tick, who)).rejects.toMatchObject({ code: Code.PermissionDenied });
      }
      await expect(content.tickReportCompared(tick)).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect((await api.pool.query(`SELECT 1 FROM issue_report_tick WHERE edition_id = $1`, [ed])).rowCount).toBe(0);
      await freezeChecked(content, ed, EDITOR);
      await expect(content.tickReportCompared(tick, EDITOR)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });
  });

  describe('C1-3 and C1-4: following on from the last issue', () => {
    it('says there is nothing to compare with when no earlier issue has figures', async () => {
      // Earlier than every other issue here: a period before all of them.
      const ed = (
        await content.saveEdition(
          { edition: { slug: '2030-01-xtra-1', title: 'Made-up first issue', kind: EditionKind.XTRA, periodStart: { year: 2030, month: 1, day: 1 }, periodEnd: { year: 2030, month: 2, day: 28 } } },
          ADMIN,
        )
      ).edition?.id as string;
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      await content.saveMembershipStats({ editionId: ed, stats: STATS }, MEMBERSHIP);
      const got = await checks(ed);
      expect(got.balance).toBeDefined();
      expect(got.balance?.earlier).toBeUndefined();
      expect(got.carriedMembership).toBeDefined();
      expect(got.carriedMembership?.earlier).toBeUndefined();
    });

    it('shows both amounts and the difference when this beginning is not the last ending; the counts likewise', async () => {
      const before = await edition();
      await content.saveTreasurerReport({ editionId: before, report: { periodLabel: 'Made-up earlier', beginningCents: 700000n, depositsCents: 121347n, checksCents: 0n, endingCents: 821347n } }, TREASURER);
      await content.saveMembershipStats({ editionId: before, stats: { periodLabel: 'Made-up earlier', entered: 0, exited: 0, total: 4120 } }, MEMBERSHIP);
      const gap = await edition();
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: { ...REPORT, beginningCents: 821300n, endingCents: 889809n } }, TREASURER);
      await content.saveMembershipStats({ editionId: ed, stats: STATS }, MEMBERSHIP);
      const got = await checks(ed);
      // The issue in between has no figures: the last earlier one that has them is compared.
      expect(got.balance?.earlier?.id).toBe(before);
      expect(got.balance).toMatchObject({ earlierEndingCents: 821347n, beginningCents: 821300n, differenceCents: -47n });
      expect(got.carriedMembership?.earlier?.id).toBe(before);
      expect(got.carriedMembership).toMatchObject({ earlierTotal: 4120, entered: 7, exited: 3, expectedTotal: 4124, total: 4129 });
      expect(gap).not.toBe(before);

      // When they follow on, the difference is 0 and the totals agree.
      const next = await edition();
      await content.saveTreasurerReport({ editionId: next, report: { periodLabel: 'Made-up next', beginningCents: 889809n, depositsCents: 0n, checksCents: 0n, endingCents: 889809n } }, TREASURER);
      await content.saveMembershipStats({ editionId: next, stats: { periodLabel: 'Made-up next', entered: 1, exited: 2, total: 4128 } }, MEMBERSHIP);
      const later = await checks(next);
      expect(later.balance).toMatchObject({ earlierEndingCents: 889809n, differenceCents: 0n });
      expect(later.carriedMembership).toMatchObject({ expectedTotal: 4128, total: 4128 });
    });

    it('breaks a same-day tie by the later period end, then the later made, never by the id alone', async () => {
      const at = (month: number, day: number) => ({ year: 2049, month, day });
      const make = async (start: number, endMonth: number, endDay: number, id = ''): Promise<string> => {
        n += 1;
        const edition = { id, slug: `2049-${String(start).padStart(2, '0')}-xtra-${n}`, title: `Made-up tie ${n}`, kind: EditionKind.XTRA, periodStart: at(start, 1), periodEnd: at(endMonth, endDay), volume: 52, issueNumber: n };
        return (await content.saveEdition({ edition }, ADMIN)).edition?.id as string;
      };
      const ending = (editionId: string, cents: bigint) =>
        content.saveTreasurerReport({ editionId, report: { periodLabel: 'Made-up tie', beginningCents: cents, depositsCents: 0n, checksCents: 0n, endingCents: cents } }, TREASURER);

      // Two issues start the same day; the one with the lower id ends later, so an order by id alone picks the other.
      const a = await make(1, 1, 20);
      const b = await make(1, 1, 20);
      const [low, high] = a < b ? [a, b] : [b, a];
      await make(1, 2, 20, low);
      await ending(low, 111n);
      await ending(high, 222n);
      const after = await make(4, 4, 20);
      await ending(after, 111n);
      expect((await checks(after)).balance).toMatchObject({ earlier: { id: low }, earlierEndingCents: 111n, differenceCents: 0n });

      // The same start and end: the one made later is the last, even when its id is the lower one.
      const first = await make(7, 7, 20);
      let second = await make(7, 7, 20);
      while (second > first) second = await make(7, 7, 20);
      await ending(first, 333n);
      await ending(second, 444n);
      const next = await make(10, 10, 20);
      await ending(next, 444n);
      expect((await checks(next)).balance).toMatchObject({ earlier: { id: second }, earlierEndingCents: 444n, differenceCents: 0n });
    });
  });

  describe('C1-9: who sees it', () => {
    it('refuses everyone but the Editor and the Admin, and the signed-out', async () => {
      const ed = await edition();
      for (const who of [TREASURER, MEMBERSHIP, PUB, WEBMASTER, OFFICER, MEMBER]) await expect(checks(ed, who)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(content.getIssueChecks({ editionId: ed })).rejects.toMatchObject({ code: Code.Unauthenticated });
      await expect(checks('not-an-id')).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(checks('6a1f0c8e-0000-4000-8000-000000000044')).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('gives the Admin outside the members group the states only, never an amount', async () => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      await content.saveMembershipStats({ editionId: ed, stats: STATS }, MEMBERSHIP);
      await piece(ed, 'Balance $8,213.47 from the Quillobar raffle.');
      const got = await checks(ed, LONE_ADMIN);
      expect(JSON.stringify(got, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v))).not.toContain('Quillobar');
      expect((await checks(ed)).inMinutes?.beginning[0]?.after).toContain('Quillobar');
      expect(got).toMatchObject({ minutes: MinutesState.IN, treasurer: ReportState.IN, membership: FiguresState.IN, figuresWithheld: true });
      expect(got.report).toBeUndefined();
      expect(got.inMinutes).toBeUndefined();
      expect(got.balance).toBeUndefined();
      expect(got.carriedMembership).toBeUndefined();
      expect((await checks(ed, ADMIN)).figuresWithheld).toBe(false);
    });

    it('no amount and no passage reaches a log line, an audit row or an error text', async () => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: REPORT }, TREASURER);
      await piece(ed, 'Deposits 1,062.38 from the Zorbleton raffle.');
      expect((await checks(ed)).inMinutes?.deposits[0]?.after).toBe(' from the Zorbleton raffle.');
      const pair = (await checks(ed)).inMinutes!;
      await content.tickReportCompared({ editionId: ed, minutesSha256: pair.minutesSha256, reportSha256: pair.reportSha256 }, EDITOR);
      await content.saveTreasurerReport({ editionId: ed, report: { ...REPORT, checksCents: 37730n, endingCents: 889855n } }, TREASURER);
      const refused = await content.tickReportCompared({ editionId: ed, minutesSha256: pair.minutesSha256, reportSha256: pair.reportSha256 }, EDITOR).catch((error: Error) => error.message);
      expect(refused).toMatch(/changed/);
      const audits = dumpSteady((await api.pool.query(`SELECT * FROM audit_event WHERE subject_id = $1`, [ed])).rows);
      for (const text of [refused, dumpSteady(api.logs), audits]) {
        for (const word of [...AMOUNT_WORDS, 'Zorbleton', 'raffle']) expect(text, word).not.toContain(word);
      }
    });
  });
});
