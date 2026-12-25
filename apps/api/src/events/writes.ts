// ============================================================================
// EventService writes (R3, P19): live on save, outside the approval queue, and
// audited. Who may write:
//   venues        any officer (a venue is shared; a member's home still shows
//                 only its area and host office, and keeps no address)
//   series        the host office (the Admin for any); changing the host needs
//                 the new office too
//   occurrences   a series date: the series' host office; a one-off: its owning
//                 office; the Admin for any. A date of a series is changed by
//                 writing a stored occurrence over it (a cancellation, a move).
// A new venue or series starts active. A series date's first change takes the
// series' venue when it sends none, unless the request says the venue is
// decided later (EDITOR E6): then it has none, in the same write. A save that
// does not say who can see a date keeps the stored date's own answer.
//
// URLs (EDITOR A3a): a venue's or an occurrence's url, and every bare URL in an
// occurrence's detail, must pass the strict URL rule (links/rule.ts), or the
// save is refused with a reason for each. A url holding < > " or ' is refused
// too (PR2a), where the address parser alone would quietly encode it. Rows
// already stored are not checked until they are saved again.
//
// Text (FIX-PR2A-1): the pieces' save rule (content/save-text.ts) on a venue's
// name, address and city, a series' title and description, and an
// occurrence's title, details and calendar note: line breaks saved as LF, and
// a hidden control or direction character refused with the officer's message.
// A new event or series may carry the id it gets (new_id, db/new-id.ts): sent
// twice, it is made once.
// NEWS-RENDER R2: a business venue's phone, the same rule, then events/phone.ts.
// ============================================================================
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { recordAudit } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import { requireOffice, requireOfficer, requireUser } from '../auth/roles.js';
import { dbError } from '../db/errors.js';
import { refuseLongText } from '../grpc/text-limit.js';
import { asLf, refuseHidden } from '../content/save-text.js';
import { shownUrl, textUrlProblems, urlMessage, urlProblem } from '../links/rule.js';
import { madeBefore, newIdOf } from '../db/new-id.js';
import type { Db } from '../db/pool.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import {
  Area,
  EventCategory,
  type EventService,
  EventVisibility,
  OccurrenceStatus,
  VenueKind,
} from '../gen/nwfl/mensa/v1/event_pb.js';
import { PHONE_BUSINESS_ONLY, venuePhone } from './phone.js';
import { RecurrenceError, expand, parseRule } from './recurrence.js';
import {
  OCCURRENCE_COLUMNS,
  type OccurrenceRow,
  SERIES_COLUMNS,
  type SeriesRow,
  type VenueRow,
  generatedEntry,
  occurrenceMessage,
  seriesMessage,
  storedEntry,
  venueMessage,
} from './service.js';
import { isoDate } from './zone.js';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const OCCURRENCE_ID = new RegExp(`^(${UUID})(?::(\\d{4}-\\d{2}-\\d{2}))?$`);
const ID = new RegExp(`^${UUID}$`);

const names = <E extends number>(entries: Array<[E, string]>): Map<E, string> => new Map(entries);
const AREA_NAMES = names<Area>([
  [Area.OKALOOSA, 'okaloosa'],
  [Area.WALTON, 'walton'],
  [Area.BAY, 'bay'],
  [Area.ESCAMBIA_SANTA_ROSA, 'escambia_santa_rosa'],
  [Area.VIRTUAL, 'virtual'],
  [Area.ELSEWHERE, 'elsewhere'],
]);
const KIND_NAMES = names<VenueKind>([
  [VenueKind.BUSINESS, 'business'],
  [VenueKind.MEMBER_HOME, 'member_home'],
  [VenueKind.VIRTUAL, 'virtual'],
]);
const CATEGORY_NAMES = names<EventCategory>([
  [EventCategory.LUNCH, 'lunch'],
  [EventCategory.DINNER, 'dinner'],
  [EventCategory.HAPPY_HOUR, 'happy_hour'],
  [EventCategory.EXCOMM, 'excomm'],
  [EventCategory.PICNIC, 'picnic'],
  [EventCategory.PARTY, 'party'],
  [EventCategory.REGIONAL, 'regional'],
  [EventCategory.NATIONAL, 'national'],
  [EventCategory.VIRTUAL, 'virtual'],
  [EventCategory.OTHER, 'other'],
]);
const VISIBILITY_NAMES = names<EventVisibility>([
  [EventVisibility.PUBLIC, 'public'],
  [EventVisibility.MEMBERS, 'members'],
]);
const STATUS_NAMES = names<OccurrenceStatus>([
  [OccurrenceStatus.SCHEDULED, 'scheduled'],
  [OccurrenceStatus.TENTATIVE, 'tentative'],
  [OccurrenceStatus.CANCELLED, 'cancelled'],
  [OccurrenceStatus.MOVED, 'moved'],
]);

const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);
const denied = (): ConnectError => new ConnectError('not permitted', Code.PermissionDenied);
const orNull = (value: string): string | null => (value.trim() === '' ? null : value.trim());

function required<E extends number>(map: Map<E, string>, value: E, field: string): string {
  const name = map.get(value);
  if (name === undefined) throw invalid(`${field} is required`);
  return name;
}

/**
 * PR2a (B2's root cause): what an event's or a venue's url may not hold even where the address parser
 * would encode it: < > and the quotes. White space is the strict rule's own ("written plainly").
 */
const UNSAFE_IN_URL = /[<>"']/;
const UNSAFE_REASON = 'has a character a web address cannot have here (<, >, a double or single quote, or a space): type it again by hand';

/** Refuses a url that is not a plain public https page, and any bad bare URL in a detail, naming each (EDITOR A3a). */
function checkUrls(url: string | null, detail = ''): void {
  const problems: string[] = [];
  const problem = url === null ? null : urlProblem(url, { mail: false });
  if (problem !== null) problems.push(`url: ${urlMessage('the address', url as string, problem)}`);
  else if (url !== null && UNSAFE_IN_URL.test(url)) problems.push(`url: the address "${shownUrl(url)}" ${UNSAFE_REASON}`);
  for (const found of textUrlProblems(detail)) problems.push(`detail line ${found.line}: ${found.message}`);
  if (problems.length > 0) throw invalid(problems.join('; '));
}

function idOrNull(value: string, field: string): string | null {
  if (value === '') return null;
  if (!ID.test(value)) throw invalid(`${field} is not an id`);
  return value;
}

async function officeSlug(client: TxClient, officeId: string): Promise<string> {
  const { rows } = await client.query<{ slug: string }>(`SELECT slug FROM office WHERE id = $1`, [officeId]);
  const slug = rows[0]?.slug;
  if (slug === undefined) throw invalid('unknown office');
  return slug;
}

/** The holder of `officeId`, or the Admin. An event with no owning office is the Admin's alone. */
async function requireOwner(client: TxClient, caller: Caller, officeId: string | null): Promise<void> {
  if (officeId === null) {
    if (!requireUser(caller).admin) throw denied();
    return;
  }
  requireOffice(caller, await officeSlug(client, officeId));
}

/** new_id, for a new event only. */
function newEventId(value: string, storedId: string): string | null {
  const id = newIdOf(value);
  if (id !== null && storedId !== '') throw invalid('new_id is for a new event only');
  return id;
}

export function eventWriteHandlers(deps: { db: Db }): Partial<ServiceImpl<typeof EventService>> {
  const callerIn = (ctx: HandlerContext): Caller => callerOf(ctx.values);
  const tx = async <T>(fn: (client: TxClient) => Promise<T>): Promise<T> => {
    try {
      return await inTransaction(deps.db, fn);
    } catch (error) {
      throw dbError(error);
    }
  };

  const venuesById = async (client: TxClient, id: string | null): Promise<Map<string, VenueRow>> => {
    if (id === null) return new Map();
    const { rows } = await client.query<VenueRow>(
      'SELECT id, kind, name, business_address, city, area, host_office_id, url, accessibility_note, active, phone FROM venue WHERE id = $1',
      [id],
    );
    return new Map(rows.map((row) => [row.id, row]));
  };

  return {
    saveVenue: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireOfficer(caller);
      const venue = request.venue;
      if (venue === undefined) throw invalid('venue is required');
      refuseLongText({ name: venue.name, business_address: venue.businessAddress, city: venue.city, url: venue.url, accessibility_note: venue.accessibilityNote });
      // FIX-PR2A-1: the pieces' save rule on what the issue prints of a venue.
      const [name, address, city] = [asLf(venue.name), asLf(venue.businessAddress), asLf(venue.city)];
      refuseHidden([
        ['venueName', name],
        ['venueAddress', address],
        ['venueCity', city],
        // NEWS-RENDER R2: the phone printed beside its events; then its format, on a business only.
        ['venuePhone', venue.phone],
      ]);
      const kind = required(KIND_NAMES, venue.kind, 'kind');
      const phone = venuePhone(venue.phone);
      if (phone !== null && kind !== 'business') throw invalid(PHONE_BUSINESS_ONLY);
      const values = [
        kind,
        name.trim(),
        orNull(address),
        orNull(city),
        required(AREA_NAMES, venue.area, 'area'),
        idOrNull(venue.hostOfficeId, 'host_office_id'),
        orNull(venue.url),
        orNull(venue.accessibilityNote),
        phone,
      ];
      checkUrls(values[6] as string | null);
      return tx(async (client) => {
        const id = idOrNull(venue.id, 'id');
        const { rows } =
          id === null
            ? await client.query<VenueRow>(
                `INSERT INTO venue (kind, name, business_address, city, area, host_office_id, url, accessibility_note, phone, active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
                [...values, request.active ?? true],
              )
            : await client.query<VenueRow>(
                // Without the request's own active field, the venue keeps what it has.
                `UPDATE venue SET kind = $1, name = $2, business_address = $3, city = $4, area = $5, host_office_id = $6, url = $7, accessibility_note = $8,
                   phone = $9, active = coalesce($10, active), updated_at = now() WHERE id = $11 RETURNING *`,
                [...values, request.active ?? null, id],
              );
        const row = rows[0];
        if (row === undefined) throw new ConnectError('venue not found', Code.NotFound);
        await recordAudit(client, caller, { action: id === null ? 'create' : 'save', subjectKind: 'venue', subjectId: row.id });
        return { venue: venueMessage(row, true) };
      });
    },

    saveSeries: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireUser(caller);
      const series = request.series;
      if (series === undefined) throw invalid('series is required');
      refuseLongText({ slug: series.slug, title: series.title, recurrence: series.recurrence, cadence_label: series.cadenceLabel, description: series.description });
      // FIX-PR2A-1: the pieces' save rule on a series' title and description (its dates print under that title).
      const [seriesTitle, description] = [asLf(series.title), asLf(series.description)];
      refuseHidden([
        ['title', seriesTitle],
        ['description', description],
      ]);
      try {
        parseRule(series.recurrence);
      } catch (error) {
        if (error instanceof RecurrenceError) throw invalid(`recurrence: ${error.message}`);
        throw error;
      }
      if (series.startsOn === undefined) throw invalid('starts_on is required');
      let startsOn: string;
      try {
        startsOn = isoDate(series.startsOn);
      } catch {
        throw invalid('starts_on is not a calendar date');
      }
      const hostOfficeId = idOrNull(series.hostOfficeId, 'host_office_id');
      if (hostOfficeId === null) throw invalid('host_office_id is required');
      const newId = newEventId(request.newId, series.id);
      const start = series.defaultStart;
      const values = [
        series.slug,
        seriesTitle.trim(),
        required(CATEGORY_NAMES, series.category, 'category'),
        series.recurrence,
        orNull(series.cadenceLabel),
        startsOn,
        start === undefined ? null : `${String(start.hours).padStart(2, '0')}:${String(start.minutes).padStart(2, '0')}`,
        series.defaultDurationMinutes === 0 ? null : series.defaultDurationMinutes,
        idOrNull(series.defaultVenueId, 'default_venue_id'),
        required(AREA_NAMES, series.area, 'area'),
        hostOfficeId,
        orNull(description),
        required(VISIBILITY_NAMES, series.visibility, 'visibility'),
      ];
      return tx(async (client) => {
        const id = idOrNull(series.id, 'id');
        if (id !== null) {
          const { rows } = await client.query<{ host_office_id: string | null }>(`SELECT host_office_id FROM event_series WHERE id = $1 FOR UPDATE`, [id]);
          const existing = rows[0];
          if (existing === undefined) throw new ConnectError('series not found', Code.NotFound);
          await requireOwner(client, caller, existing.host_office_id);
        }
        await requireOwner(client, caller, hostOfficeId);
        if (newId !== null && (await madeBefore(client, caller, 'event_series', newId))) {
          const stored = await client.query<SeriesRow>(`SELECT ${SERIES_COLUMNS} FROM event_series WHERE id = $1`, [newId]);
          return { series: seriesMessage(stored.rows[0] as SeriesRow), already: true };
        }
        const { rows } =
          id === null
            ? await client.query<SeriesRow>(
                `INSERT INTO event_series (slug, title, category, recurrence, cadence_label, starts_on, default_start, default_duration_minutes, default_venue_id,
                   area, host_office_id, description, visibility, active, id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, coalesce($15::uuid, gen_random_uuid())) RETURNING ${SERIES_COLUMNS}`,
                [...values, request.active ?? true, newId],
              )
            : await client.query<SeriesRow>(
                // Without the request's own active field, the series keeps what it has.
                `UPDATE event_series SET slug = $1, title = $2, category = $3, recurrence = $4, cadence_label = $5, starts_on = $6, default_start = $7,
                   default_duration_minutes = $8, default_venue_id = $9, area = $10, host_office_id = $11, description = $12, visibility = $13,
                   active = coalesce($14, active), updated_at = now() WHERE id = $15 RETURNING ${SERIES_COLUMNS}`,
                [...values, request.active ?? null, id],
              );
        const row = rows[0] as SeriesRow;
        await recordAudit(client, caller, { action: id === null ? 'create' : 'save', subjectKind: 'event_series', subjectId: row.id, actingOfficeId: hostOfficeId });
        return { series: seriesMessage(row) };
      });
    },

    saveOccurrence: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireUser(caller);
      const occurrence = request.occurrence;
      if (occurrence === undefined) throw invalid('occurrence is required');
      refuseLongText({ title: occurrence.title, status_note: occurrence.statusNote, detail: occurrence.detail, url: occurrence.url });
      // FIX-PR2A-1: the pieces' save rule on what the issue and the calendar print of an event.
      const [title, statusNote, detail] = [asLf(occurrence.title), asLf(occurrence.statusNote), asLf(occurrence.detail)];
      refuseHidden([
        ['title', title],
        ['statusNote', statusNote],
        ['details', detail],
      ]);
      const match = occurrence.id === '' ? null : OCCURRENCE_ID.exec(occurrence.id);
      if (occurrence.id !== '' && match === null) throw invalid('malformed occurrence id');
      const newId = newEventId(request.newId, occurrence.id);
      return tx(async (client) => {
        let existing: OccurrenceRow | undefined;
        let series: SeriesRow | undefined;
        let generatedStart: Date | null = null;
        const [, matchedId, date] = (match ?? []) as unknown as [string, string | undefined, string | undefined];
        if (matchedId !== undefined && date === undefined) {
          existing = (await client.query<OccurrenceRow>(`SELECT ${OCCURRENCE_COLUMNS} FROM event_occurrence WHERE id = $1 FOR UPDATE`, [matchedId])).rows[0];
          if (existing === undefined) throw new ConnectError('occurrence not found', Code.NotFound);
        }
        // A stored row keeps its series (none, for a one-off), and a date of a series is in that
        // series: a series named in the request never moves an occurrence.
        const seriesId = existing !== undefined ? existing.series_id : date !== undefined ? (matchedId as string) : idOrNull(occurrence.seriesId, 'series_id');
        if (seriesId !== null) {
          series = (await client.query<SeriesRow>(`SELECT ${SERIES_COLUMNS} FROM event_series WHERE id = $1`, [seriesId])).rows[0];
          if (series === undefined) throw new ConnectError('series not found', Code.NotFound);
        }
        if (date !== undefined && series !== undefined) {
          // A date of the series: it must be one the rule produces; a stored row there is edited instead.
          let produced: boolean;
          try {
            produced = expand(parseRule(series.recurrence), series.starts_on, date, date).length > 0;
          } catch {
            produced = false;
          }
          if (!series.active || !produced) throw new ConnectError('that series has no occurrence on that date', Code.NotFound);
          generatedStart = generatedEntry(series, date, new Map()).startsAt;
          existing = (
            await client.query<OccurrenceRow>(
              `SELECT ${OCCURRENCE_COLUMNS} FROM event_occurrence WHERE series_id = $1 AND starts_at >= $2::date - 1 AND starts_at < $2::date + 2 FOR UPDATE`,
              [series.id, date],
            )
          ).rows.find((row) => storedEntry(row, series, new Map()).localDate === date);
        }
        // The owner is the series' host office, or a stored one-off's own office (none: the Admin's
        // alone), never an id in the request; only a new one-off takes its owner from the request.
        const ownerOfficeId =
          series !== undefined ? series.host_office_id : existing !== undefined ? existing.owner_office_id : idOrNull(occurrence.ownerOfficeId, 'owner_office_id');
        await requireOwner(client, caller, ownerOfficeId);
        if (newId !== null && (await madeBefore(client, caller, 'event_occurrence', newId))) {
          const stored = (await client.query<OccurrenceRow>(`SELECT ${OCCURRENCE_COLUMNS} FROM event_occurrence WHERE id = $1`, [newId])).rows[0] as OccurrenceRow;
          const its = stored.series_id === null ? undefined : (await client.query<SeriesRow>(`SELECT ${SERIES_COLUMNS} FROM event_series WHERE id = $1`, [stored.series_id])).rows[0];
          return { occurrence: occurrenceMessage(storedEntry(stored, its, await venuesById(client, stored.venue_id)), 'officers'), already: true };
        }
        if (existing !== undefined || date !== undefined) {
          const keptSeries = occurrence.seriesId === '' || occurrence.seriesId === (seriesId ?? '');
          const keptOwner = occurrence.ownerOfficeId === '' || occurrence.ownerOfficeId === (ownerOfficeId ?? '');
          if (!keptSeries || !keptOwner) throw invalid('an occurrence keeps its series and its owning office');
        }

        // EDITOR E6: "decided later" is no venue, in this one write, never the series' default.
        if (request.venueDecidedLater && occurrence.venueId !== '') throw invalid('venue_id must be empty when the venue is decided later');
        const startsAt = occurrence.startsAt !== undefined ? timestampDate(occurrence.startsAt) : (existing?.starts_at ?? generatedStart);
        if (startsAt === null) throw invalid('starts_at is required');
        // Not said: who could see the stored date still can, and no one else; a date's first save takes the series'.
        const visibility = VISIBILITY_NAMES.get(occurrence.visibility) ?? existing?.visibility ?? series?.visibility;
        if (visibility === undefined) throw invalid('visibility is required');
        checkUrls(orNull(occurrence.url), detail);
        const values = [
          series?.id ?? null,
          series !== undefined ? orNull(title) : title.trim() === '' ? null : title.trim(),
          startsAt,
          occurrence.endsAt !== undefined ? timestampDate(occurrence.endsAt) : null,
          idOrNull(occurrence.venueId, 'venue_id') ?? (existing === undefined && date !== undefined && !request.venueDecidedLater ? (series?.default_venue_id ?? null) : null),
          STATUS_NAMES.get(occurrence.status) ?? 'scheduled',
          orNull(statusNote),
          orNull(detail),
          orNull(occurrence.url),
          visibility,
          series === undefined ? ownerOfficeId : null,
        ];
        const { rows } =
          existing === undefined
            ? await client.query<OccurrenceRow>(
                `INSERT INTO event_occurrence (series_id, title, starts_at, ends_at, venue_id, status, status_note, detail, url, visibility, owner_office_id, id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, coalesce($12::uuid, gen_random_uuid())) RETURNING ${OCCURRENCE_COLUMNS}`,
                [...values, newId],
              )
            : await client.query<OccurrenceRow>(
                `UPDATE event_occurrence SET series_id = $1, title = $2, starts_at = $3, ends_at = $4, venue_id = $5, status = $6, status_note = $7, detail = $8,
                   url = $9, visibility = $10, owner_office_id = $11, updated_at = now() WHERE id = $12 RETURNING ${OCCURRENCE_COLUMNS}`,
                [...values, existing.id],
              );
        const row = rows[0] as OccurrenceRow;
        await recordAudit(client, caller, {
          action: existing === undefined ? 'create' : 'save',
          subjectKind: 'event_occurrence',
          subjectId: row.id,
          actingOfficeId: ownerOfficeId,
          payload: { status: row.status },
        });
        return { occurrence: occurrenceMessage(storedEntry(row, series, await venuesById(client, row.venue_id)), 'officers') };
      });
    },
  };
}

