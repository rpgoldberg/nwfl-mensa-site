// ============================================================================
// NEWS-RENDER R5a (FIX-R5a-2, A21.2): a frozen copy's events, as today's
// redaction allows them.
//
// An event can be changed at any time, so a frozen copy keeps the words its
// snapshot has, with a pin beside each event: whose it is, its venue, how much
// of it the copy prints, and the marks already applied to it at the freeze.
// Every read of the copy (a proof now, R5b's finals) goes through keptEvents:
//
//   dropped   its visibility, or its venue's, now excludes the copy; a mark on
//             it or its series that was not applied at the freeze withholds
//             something from this audience now; a mark or its policy hides it
//             whole; or its record is gone. Dropping fails closed: the frozen
//             words already have marks applied, so a new mark is never matched
//             against them (one that overlaps an old one would not be found);
//   no phone  the venue no longer shows the copy the number it printed;
//   dropped   (A23 N-1, R5b-1) its venue's kind is not the kind pinned at the
//             freeze (a business made a home, then virtual, would print its
//             old street address again); a pin with no kind (frozen before
//             R5b-1) counts as changed, for a copy that prints any of its words;
//   kept      anything else: an event only changed, moved or cancelled, or
//             whose series was stopped, stays as frozen.
//
// A date of a series may be stored as an event of its own after the freeze
// (EventService's writes), with its own visibility and marks: those count too.
// ============================================================================
import type { Db } from '../db/pool.js';
import { entrySubjects } from '../events/redact.js';
import type { Entry } from '../events/service.js';
import { localDateOf } from '../events/zone.js';
import type { ExportAudience } from '../newsletter/content-json.js';
import { loadLens } from '../redaction/lens.js';
import { type Lens, subjectKey, venueCategory } from '../redaction/render.js';
import type { RenderEvent } from './issue-input.js';

/** How much of an event a copy prints: its date and area only; its own words; or its venue's name, address and phone too. */
export type EventPrints = 'date' | 'event' | 'venue';

export interface EventPin {
  series: string | null;
  /** The stored event's id; null for a date its series' rule gives. */
  occurrence: string | null;
  /** The event's own local date (an event carried into the grid prints on another). */
  date: string;
  venue: string | null;
  /** Its venue's kind at the freeze (A23 N-1); absent in a pin made before R5b-1. */
  kind?: string | null;
  /** The marks on it or its series that withhold something from this audience: already applied to the words kept. */
  marks: string[];
  prints: EventPrints;
}

/** What a venue adds to what the copy prints: its details only where it is no member's home and the policy shows it. */
const showsVenue = (kind: string, lens: Lens): boolean => kind !== 'member_home' && lens.action(venueCategory(kind)) === 'show';

/** The pin of an event the copy prints (`entry` as calendarLens's `lens` gave it). */
export function eventPin(entry: Entry, audience: ExportAudience, lens: Lens): EventPin {
  return {
    series: entry.series?.id ?? null,
    occurrence: entry.id.includes(':') ? null : entry.id,
    date: entry.localDate,
    venue: entry.venue?.id ?? null,
    kind: entry.venue?.kind ?? null,
    marks: lens.withholding(entrySubjects(entry)).map((mark) => mark.id),
    prints: audience === 'public' && entry.visibility === 'members' ? 'date' : entry.venue !== undefined && showsVenue(entry.venue.kind, lens) ? 'venue' : 'event',
  };
}

/** The snapshot's events this copy may still print, in its order. `pins` are theirs, one each. */
export async function keptEvents(db: Pick<Db, 'query'>, audience: ExportAudience, events: readonly RenderEvent[], pins: readonly EventPin[]): Promise<RenderEvent[]> {
  const ids = (of: (pin: EventPin) => string | null): string[] => [...new Set(pins.flatMap((pin) => of(pin) ?? []))];
  const seriesIds = ids((pin) => pin.series);
  const stored = (
    await db.query<{ id: string; series_id: string | null; starts_at: Date; visibility: string }>(
      `SELECT id, series_id, starts_at, visibility FROM event_occurrence WHERE id = ANY($1::uuid[]) OR series_id = ANY($2::uuid[])`,
      [ids((pin) => pin.occurrence), seriesIds],
    )
  ).rows;
  const seriesRows = (await db.query<{ id: string; visibility: string }>(`SELECT id, visibility FROM event_series WHERE id = ANY($1::uuid[])`, [seriesIds])).rows;
  const venueRows = (await db.query<{ id: string; kind: string; phone: string | null }>(`SELECT id, kind, phone FROM venue WHERE id = ANY($1::uuid[])`, [ids((pin) => pin.venue)])).rows;
  const seriesOf = new Map(seriesRows.map((row) => [row.id, row]));
  const venueOf = new Map(venueRows.map((row) => [row.id, row]));
  /** The stored events that are this one now: its own record, or one stored for its date of the series. */
  const recordsOf = (pin: EventPin) => stored.filter((row) => row.id === pin.occurrence || (pin.series !== null && row.series_id === pin.series && localDateOf(row.starts_at) === pin.date));
  const lens = await loadLens(db, audience, { series: seriesIds, occurrences: [...new Set(pins.flatMap((pin) => recordsOf(pin).map((row) => row.id)))] });

  const kept = (event: RenderEvent, pin: EventPin): RenderEvent[] => {
    const records = recordsOf(pin);
    if (pin.occurrence !== null && !records.some((row) => row.id === pin.occurrence)) return [];
    // A date the rule gives has its series' visibility until an event is stored for it.
    const source = records.length > 0 ? records : [seriesOf.get(pin.series as string)];
    if (source.includes(undefined)) return [];
    if (audience === 'public' && pin.prints !== 'date' && source.some((row) => row?.visibility !== 'public')) return [];
    const subjects = [...records.map((row) => subjectKey('event_occurrence', row.id)), ...(pin.series === null ? [] : [subjectKey('event_series', pin.series)])];
    // A copy that prints none of its words has nothing for a passage mark to withhold.
    if (lens.withholding(subjects).some((mark) => mark.hides || (pin.prints !== 'date' && !pin.marks.includes(mark.id)))) return [];
    if (pin.venue === null) return [event];
    const venue = venueOf.get(pin.venue);
    if (venue === undefined || lens.action(venueCategory(venue.kind)) === 'hide') return [];
    // A23 N-1: a venue whose kind changed since the freeze no longer means what the copy printed of it.
    if (pin.prints !== 'date' && pin.kind !== venue.kind) return [];
    if (pin.prints !== 'venue') return [event];
    if (!showsVenue(venue.kind, lens)) return [];
    return [event.phone === (venue.phone ?? '') ? event : { ...event, phone: '' }];
  };
  return events.flatMap((event, i) => kept(event, pins[i] as EventPin));
}
