// trips, trip and totals. Ituran matches a trip to a window by its end time,
// and lists a trip only some hours after it ends; the output says so when it
// matters. It cuts a trip that runs on past a window's last day at 23:59:59
// until it settles that day, so a past window is read up to the next midnight
// (tripSpans) and keeps the trips that really end in it. Ituran can also list a trip still under way, with a provisional end
// past the window: trips keeps only the trips that end inside the window it
// prints, and says how many it left out. Pages run over Ituran's list, so a
// page that is not the whole list gives Ituran's count only as an upper bound,
// and a page that keeps no trip says so rather than claiming an empty window.
// Totals for the whole account take dates, not times.

import type { Account } from '../account.ts';
import type { CommandInput } from '../cli/table.ts';
import { AxiError, usage } from '../errors.ts';
import {
  type ExportOptions,
  exportFile,
  exportOptions,
  exportPages,
  type WriteRows,
} from '../output/export.ts';
import { normalizePlate } from '../plates.ts';
import {
  clamped,
  durationSeconds,
  hoursMinutes,
  localTime,
  naiveMs,
  outside,
  tripSpans,
  type Window,
  windowOf,
} from '../time.ts';
import {
  account,
  api,
  type Ctx,
  columnsFlag,
  countLine,
  everyRow,
  type FetchPage,
  intFlag,
  joinedRows,
  listOutput,
  MAX_PAGE,
  MIN_PAGE,
  open,
  plural,
  type Row,
  recordOutput,
  rowsOf,
  str,
  totalOf,
  walkAll,
} from './common.ts';
import { listPage, searchPage, WALK_PAGE } from './vehicles.ts';

const obj = (v: unknown): Row =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};
const round1 = (v: unknown) =>
  typeof v === 'number' ? Math.round(v * 10) / 10 : null;
const RECENT_HOURS = 6;
/** Ituran fails an account-wide month of trips with HTTP 500, but answers a week. */
export const TRIP_SPAN_DAYS = 7;
const MAX_TRIP_DAYS = 56;
const LATE_NOTE =
  'Ituran matches trips by their end time and lists a trip up to a few hours after it ends.';
const MATCHED = 'by trip end time: a trip belongs to the window it ends in';

const endOf = (t: Row) => obj(t.end_location).timestamp;

/**
 * The head's `left_out` line for trips Ituran listed that end outside the
 * window, such as a trip still under way whose provisional end is now.
 */
function leftOut(strays: Row[]): { left_out?: string } {
  if (!strays.length) return {};
  const named = strays
    .slice(0, 3)
    .map((t) => `${String(t.trip_id ?? 'no id')} ends ${String(endOf(t))}`)
    .join(', ');
  return {
    left_out: `${plural(strays.length, 'trip')} Ituran listed ${strays.length === 1 ? 'ends' : 'end'} outside the window (${named}${strays.length > 3 ? ', ...' : ''}); one that ends after it counts in the window it ends in, or may still be under way. Not in the rows and not counted.`,
  };
}

function windowFlags(values: CommandInput['values']) {
  return {
    since: str(values.since),
    from: str(values.from),
    to: str(values.to),
    date: str(values.date),
  };
}

function addressOf(end: Row): string | null {
  const address = obj(obj(end.location).address);
  return str(address.location) ?? null;
}

/** A trip end's coordinate; (0,0) is Ituran's "no fix", so it is no coordinate. */
function coordinate(end: Row, key: 'lat' | 'lon'): number | null {
  const point = obj(obj(end.location).point);
  if (point.lat === 0 && point.lon === 0) return null;
  return typeof point[key] === 'number' ? (point[key] as number) : null;
}

function driverOf(t: Row): string | null {
  const name = str(t.driver_name);
  if (name?.trim()) return name;
  const code = t.driver_code;
  return code !== undefined && code !== null && code !== 0 && code !== -1
    ? `code ${String(code)}`
    : null;
}

export function tripRow(t: Row): Row {
  const start = obj(t.start_location);
  const end = obj(t.end_location);
  const safety = obj(t.safety);
  return {
    id: t.trip_id ?? null,
    plate: str(t.license_plate) ?? null,
    start: str(start.timestamp) ?? null,
    end: str(end.timestamp) ?? null,
    km: round1(t.distance),
    driver: driverOf(t),
    duration: hoursMinutes(t.duration_in_seconds),
    idle: hoursMinutes(t.idle_duration_in_minutes, 'minutes'),
    max_speed: typeof t.max_speed === 'number' ? t.max_speed : null,
    safety:
      typeof safety.safety_grade === 'number' ? safety.safety_grade : null,
    events:
      typeof safety.safety_events_count === 'number'
        ? safety.safety_events_count
        : null,
    from: addressOf(start),
    to: addressOf(end),
    start_lat: coordinate(start, 'lat'),
    start_lon: coordinate(start, 'lon'),
    end_lat: coordinate(end, 'lat'),
    end_lon: coordinate(end, 'lon'),
    status: str(t.trip_status) ?? null,
  };
}

const KNOWN = [
  'id',
  'plate',
  'start',
  'end',
  'km',
  'driver',
  'duration',
  'idle',
  'max_speed',
  'safety',
  'events',
  'from',
  'to',
  'status',
  'start_lat',
  'start_lon',
  'end_lat',
  'end_lon',
];

/** One week's trips, page by page, for one plate or the whole account. */
function tripPages(
  ctx: Ctx,
  plate: string | undefined,
  span: Window,
): FetchPage {
  return async (page_number, page_size) => {
    const json = await ctx.client.read({
      method: 'GET',
      path: api(ctx, '/trips'),
      query: {
        ...(plate ? { license_plates: plate } : {}),
        from_date: span.from,
        to_date: span.to,
        page_number,
        page_size,
      },
      ctx: { what: 'trips', trips: true, ...(plate ? { plate } : {}) },
      emptyOn404: '404',
    });
    return {
      rows: rowsOf(json, 'trips'),
      total: json === null ? 0 : totalOf(json),
    };
  };
}

/** A trip of the time read past the window, which the window never touched. */
const pastWindow = (t: Row, w: Window) =>
  outside(obj(t.start_location).timestamp, w) === 'after' &&
  outside(endOf(t), w) === 'after';

interface TripList {
  /** The list's one vehicle; none when it covers the whole account. */
  plate?: string;
  /** The list goes on past the window's end. */
  past: boolean;
  fetchPage: FetchPage;
}

/**
 * The lists that together hold the window's trips: a week at a time, newest
 * first, and one vehicle at a time, since Ituran matches only the first
 * license_plates value it is sent and ignores the others.
 */
function tripLists(
  ctx: Ctx,
  plates: string[],
  w: Window,
  zone: string,
): TripList[] {
  const spans = tripSpans(w, ctx.now, zone, TRIP_SPAN_DAYS);
  return (plates.length ? plates : [undefined]).flatMap((plate) =>
    spans.map((span) => ({
      ...(plate ? { plate } : {}),
      past: span.to > w.to || span.to.endsWith('T00:00:00'),
      fetchPage: tripPages(ctx, plate, span),
    })),
  );
}

/**
 * Why one list's rows are not all of it. A page that repeats earlier rows has
 * left others out, though the number of rows adds up to Ituran's count.
 */
function shortfall(
  ids: Iterable<unknown>,
  total: number | null,
): string | undefined {
  const known = new Set<unknown>();
  let distinct = 0;
  for (const id of ids) {
    if (id != null && known.has(id)) continue;
    known.add(id);
    distinct++;
  }
  return total !== null && distinct < total
    ? `Ituran listed ${total} trips but sent only ${distinct} different ones.`
    : undefined;
}

/** Every trip of the lists, each once, and why that is not all when it is not. */
async function everyTrip(
  lists: TripList[],
  w: Window,
): Promise<{ rows: Row[]; partial?: string }> {
  const walks = await Promise.all(
    lists.map((list) => everyRow(list.fetchPage, MAX_PAGE, BY_CAP)),
  );
  // A trip on a week's or a page's edge can come twice; it counts once.
  const seen = new Set<unknown>();
  const rows = walks
    .flatMap((walk) => walk.rows)
    .filter((t) => {
      if (pastWindow(t, w)) return false;
      if (t.trip_id == null) return true;
      if (seen.has(t.trip_id)) return false;
      seen.add(t.trip_id);
      return true;
    });
  const partial = walks
    .map(
      (walk) =>
        walk.partial ??
        shortfall(
          walk.rows.map((t) => t.trip_id),
          walk.total,
        ),
    )
    .find(Boolean);
  return { rows, ...(partial ? { partial } : {}) };
}

/**
 * A page of one vehicle's trips, or the account's. A list that goes on past
 * the window is read whole, so that pages hold only the window's trips.
 */
async function listedTrips(
  lists: TripList[],
  w: Window,
  page: number,
  limit: number,
) {
  let partial: string | undefined;
  const pages = lists.map((list): FetchPage => {
    if (!list.past) return list.fetchPage;
    let whole: ReturnType<typeof everyTrip> | undefined;
    return async (n, size) => {
      whole ??= everyTrip([list], w);
      const got = await whole;
      partial ??= got.partial;
      return {
        rows: got.rows.slice((n - 1) * size, n * size),
        total: got.rows.length,
      };
    };
  });
  const got = await joinedRows(pages, page, limit);
  return { ...got, partial };
}

/** A page of several vehicles' trips, read whole and put newest first. */
async function mergedTrips(
  lists: TripList[],
  w: Window,
  page: number,
  limit: number,
) {
  const { rows, partial } = await everyTrip(lists, w);
  const at = (t: Row) => str(endOf(t)) ?? '';
  rows.sort((a, b) => (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0));
  return {
    rows: rows.slice((page - 1) * limit, page * limit),
    total: rows.length,
    partial,
  };
}

// A trips 404 can mean an empty window even when the plate does not exist.
async function resolveTripPlates(ctx: Ctx, requested: string[]) {
  const found = new Set<string>();
  for (let i = 0; i < requested.length; i += MAX_PAGE) {
    const batch = requested.slice(i, i + MAX_PAGE);
    const { rows } = await searchPage(ctx, { license_plates: batch })(
      1,
      Math.max(MIN_PAGE, batch.length),
    );
    for (const row of rows) {
      if (typeof row.license_plate === 'string')
        found.add(normalizePlate(row.license_plate));
    }
  }
  const plates = requested.filter((p) => found.has(p));
  const missing = requested.filter((p) => !found.has(p));
  const message = `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in the account.`;
  if (missing.length && !plates.length) {
    throw new AxiError('not_found', message, { plate: missing.join(' ') });
  }
  return { plates, missing: missing.length ? { not_found: message } : {} };
}

export async function trips(input: CommandInput): Promise<string> {
  const ctx = open(input);
  const { values } = input;
  const output = exportOptions(values);
  const requested = [...new Set(input.positionals.map(normalizePlate))];
  const acc = await account(ctx);
  const w = windowOf(windowFlags(values), acc.zone, ctx.now, '24h');
  // joinedRows reads every week's count, even for --limit 1. Bound that
  // work before scheduling any trip requests, including --by plate.
  if (
    (naiveMs(w.to) as number) - (naiveMs(w.from) as number) >=
    MAX_TRIP_DAYS * 86_400_000
  ) {
    throw usage(
      'Trips cover at most 56 days per command. Ask for a shorter window; --limit only limits output rows.',
    );
  }
  const by = str(values.by);
  if (by !== undefined && by !== 'plate')
    throw usage('--by takes plate: one row per vehicle over the window.');
  const { plates, missing } = await resolveTripPlates(ctx, requested);
  if (by === 'plate') {
    return tripsByPlate(input, ctx, acc, w, plates, missing, output);
  }
  if (output) {
    return exportFile(output, TRIP_EXPORT_COLUMNS, async (write) => {
      const facts = await exportTrips(ctx, plates, w, acc.zone, (rows) =>
        write(rows.map(tripExportRow)),
      );
      return { ...tripExportWindow(w, acc.zone), ...missing, ...facts };
    });
  }
  const limit = intFlag(values.limit, 'limit', 20, 1, MAX_PAGE);
  const page = intFlag(values.page, 'page', 1, 1, 100_000);
  const one = plates.length === 1 ? plates[0] : undefined;
  const columns = columnsFlag(
    values.fields,
    one
      ? ['id', 'start', 'end', 'km', 'driver']
      : ['id', 'plate', 'start', 'km', 'driver'],
    KNOWN,
  );
  // Long windows are read a week at a time, newest first, as one list.
  const lists = tripLists(ctx, plates, w, acc.zone);
  const got = await (plates.length > 1 ? mergedTrips : listedTrips)(
    lists,
    w,
    page,
    limit,
  );
  const strays = got.rows.filter((t) => outside(endOf(t), w));
  const rows = got.rows.filter((t) => !outside(endOf(t), w)).map(tripRow);
  const whose = plates.length ? `for ${plates.join(' ')}` : 'for all vehicles';
  const nowLocal = naiveMs(localTime(ctx.now, acc.zone)) as number;
  const recent = nowLocal - (naiveMs(w.to) as number) < RECENT_HOURS * 3600_000;
  // Pages run over Ituran's list, trips that end outside the window included,
  // and only this page is checked: the window's count is known only when this
  // page holds Ituran's whole list.
  const listed = got.total;
  const pages = listed === null ? null : Math.ceil(listed / limit);
  const whole =
    listed === 0 ||
    (page === 1 && listed !== null && got.rows.length >= listed);
  const summary = whole
    ? `${plural(rows.length, 'trip')} ${whose}${rows.length ? ` · ${kmOf(rows)} km` : ''}`
    : pageSummary(rows.length, page, pages, listed, whose);
  const shownTo = (page - 1) * limit + got.rows.length;
  const more = listed === null ? got.rows.length === limit : shownTo < listed;
  const help: string[] = [];
  if (more) {
    const args = [
      ...plates,
      ...flagWords(values),
      '--page',
      String(page + 1),
      ...(limit !== 20 ? ['--limit', String(limit)] : []),
    ];
    help.push(
      `Run \`ituran-axi trips ${args.join(' ')}\` for page ${page + 1}${pages === null ? '' : ` of ${pages}`}`,
    );
  }
  if (rows.length)
    help.push(
      "Run `ituran-axi trip <id>` for a trip's addresses, duration and speed",
    );
  if (rows.length)
    help.push(
      `Run \`${['ituran-axi totals', ...(one ? [one] : []), ...flagWords(values)].join(' ')}\` for the totals of this window`,
    );
  return listOutput({
    key: 'trips',
    summary,
    head: {
      window: `${w.from} to ${w.to}`,
      matched: MATCHED,
      ...clamped(w),
      zone: acc.zone,
      ...missing,
      ...leftOut(strays),
      ...(got.partial ? { partial: got.partial } : {}),
      ...(recent || (whole && !rows.length) ? { note: LATE_NOTE } : {}),
    },
    rows,
    columns,
    help: help.slice(0, 3),
    full: values.full === true,
    narrower: 'ituran-axi trips <plate> --since 24h',
  });
}

const TRIP_EXPORT_COLUMNS = [
  'id',
  'plate',
  'start',
  'end',
  'km',
  'driver',
  'duration_seconds',
  'idle_minutes',
  'max_speed',
  'safety',
  'events',
  'from',
  'to',
  'status',
  'start_lat',
  'start_lon',
  'end_lat',
  'end_lon',
];
const BY_EXPORT_COLUMNS = [
  'plate',
  'trips',
  'km',
  'km_per_day',
  'max_speed',
  'driving_seconds',
  'days',
];

function tripExportRow(t: Row): Row {
  return {
    ...tripRow(t),
    duration_seconds: durationSeconds(t.duration_in_seconds),
    idle_minutes:
      typeof t.idle_duration_in_minutes === 'number'
        ? t.idle_duration_in_minutes
        : null,
  };
}

function tripExportWindow(w: Window, zone: string): Row {
  return {
    window: `${w.from} to ${w.to}`,
    matched: MATCHED,
    clamped: clamped(w).clamped ?? false,
    zone,
  };
}

async function exportTrips(
  ctx: Ctx,
  plates: string[],
  w: Window,
  zone: string,
  consume: WriteRows,
) {
  const seen = new Set<unknown>();
  let leftOut = 0;
  let short: string | undefined;
  for (const { plate, fetchPage } of tripLists(ctx, plates, w, zone)) {
    const ids: unknown[] = [];
    let total: number | null = null;
    const stopped = await exportPages(
      async (page, size) => {
        const got = await fetchPage(page, size);
        total ??= got.total;
        return got;
      },
      MAX_PAGE,
      async (rows) => {
        for (const t of rows) ids.push(t.trip_id);
        const hits = rows.filter((t) => {
          if (t.trip_id != null) {
            if (seen.has(t.trip_id)) return false;
            seen.add(t.trip_id);
          }
          if (!outside(endOf(t), w)) return true;
          if (!pastWindow(t, w)) leftOut++;
          return false;
        });
        await consume(hits);
      },
    );
    if (stopped) {
      const unread = plate ? plates.slice(plates.indexOf(plate)) : [];
      return {
        left_out: leftOut,
        partial:
          plates.length > 1
            ? `${stopped} Not read in full: ${unread.join(', ')}.`
            : stopped,
      };
    }
    short ??= shortfall(ids, total);
  }
  return { left_out: leftOut, ...(short ? { partial: short } : {}) };
}

const kmOf = (rows: Row[]) =>
  Math.round(
    rows.reduce((s, r) => s + (typeof r.km === 'number' ? r.km : 0), 0) * 10,
  ) / 10;

/**
 * The summary of one page of a longer list: the trips kept on it, and Ituran's
 * count only as an upper bound, since other pages may hold trips that end
 * outside the window. An empty page is never an empty window.
 */
function pageSummary(
  kept: number,
  page: number,
  pages: number | null,
  listed: number | null,
  whose: string,
): string {
  if (kept)
    return listed === null
      ? `${plural(kept, 'trip')} on page ${page} ${whose}`
      : `${kept} of up to ${listed} trips ${whose}`;
  if (pages !== null && page > pages)
    return `none on page ${page} ${whose}; Ituran's list ends at page ${pages}`;
  return `none on page ${page}${pages === null ? '' : ` of ${pages}`} ${whose}; the total in the window is unknown${listed === null ? '' : `: Ituran listed ${listed}, trips that end outside the window included`}`;
}

const BY_KNOWN = [
  'plate',
  'trips',
  'km',
  'km_per_day',
  'max_speed',
  'driving',
  'days',
];
/** Trips read per week of a --by plate window before the totals say partial. */
const BY_CAP = 50_000;

interface Tally {
  trips: number;
  km: number;
  max: number | null;
  seconds: number;
  days: Set<string>;
}

/**
 * One row per vehicle over the window: its trips, km, km a day (km over the
 * window's days), top speed, driving time and days with a trip. Every trip of
 * the window is read, a week at a time; with no plates, every vehicle of the
 * account has a row, those that did not drive included.
 */
async function tripsByPlate(
  input: CommandInput,
  ctx: Ctx,
  acc: Account,
  w: Window,
  plates: string[],
  missing: { not_found?: string },
  output: ExportOptions | undefined,
): Promise<string> {
  const { values } = input;
  const limit = intFlag(values.limit, 'limit', 20, 1, MAX_PAGE);
  const page = intFlag(values.page, 'page', 1, 1, 100_000);
  const columns = columnsFlag(
    values.fields,
    ['plate', 'trips', 'km', 'km_per_day', 'max_speed'],
    BY_KNOWN,
  );
  const key = (plate: string) => plate.replace(/[\s-]+/g, '').toUpperCase();
  const tally = new Map<string, Tally & { plate: string }>();
  const fresh = (plate: string) => ({
    plate,
    trips: 0,
    km: 0,
    max: null,
    seconds: 0,
    days: new Set<string>(),
  });
  const includePlate = (plate: string) => {
    if (!tally.has(key(plate))) tally.set(key(plate), fresh(plate));
  };
  let tripCount = 0;
  const addTrip = (t: Row, plate: string) => {
    tripCount++;
    const a = tally.get(key(plate)) ?? fresh(plate);
    a.trips++;
    if (typeof t.distance === 'number' && t.distance > 0) a.km += t.distance;
    if (typeof t.max_speed === 'number')
      a.max = a.max === null ? t.max_speed : Math.max(a.max, t.max_speed);
    if (typeof t.duration_in_seconds === 'number')
      a.seconds += t.duration_in_seconds;
    const day = (
      str(obj(t.start_location).timestamp) ?? str(obj(t.end_location).timestamp)
    )?.slice(0, 10);
    if (day) a.days.add(day);
    tally.set(key(plate), a);
  };
  const days =
    ((naiveMs(w.to) as number) - (naiveMs(w.from) as number) + 1000) /
    86_400_000;
  const summedRows = () =>
    [...tally.values()]
      .map(
        (a): Row => ({
          plate: a.plate,
          trips: a.trips,
          km: round1(a.km),
          km_per_day: days > 0 ? round1(a.km / days) : null,
          max_speed: a.max,
          ...(output
            ? { driving_seconds: a.seconds }
            : { driving: hoursMinutes(a.seconds) }),
          days: a.days.size,
        }),
      )
      .sort(
        (x, y) =>
          (y.km as number) - (x.km as number) ||
          String(x.plate).localeCompare(String(y.plate)),
      );
  if (output) {
    return exportFile(output, BY_EXPORT_COLUMNS, async (write) => {
      // Include explicit plates first so their spelling matches the normal view.
      plates.forEach(includePlate);
      const facts = await exportTrips(
        ctx,
        plates,
        w,
        acc.zone,
        async (rows) => {
          for (const row of rows) {
            const plate = str(row.license_plate);
            if (plate) addTrip(row, plate);
          }
        },
      );
      const fleetPartial =
        !plates.length && !facts.partial
          ? await exportPages(listPage(ctx), WALK_PAGE, async (rows) => {
              for (const row of rows) {
                const plate = str(row.license_plate);
                if (plate) includePlate(plate);
              }
            })
          : undefined;
      await write(summedRows());
      return {
        ...tripExportWindow(w, acc.zone),
        ...missing,
        ...facts,
        ...(fleetPartial ? { partial: `Vehicle roster: ${fleetPartial}` } : {}),
      };
    });
  }
  const [{ rows: found, partial }, fleet] = await Promise.all([
    everyTrip(tripLists(ctx, plates, w, acc.zone), w),
    plates.length
      ? Promise.resolve(plates)
      : walkAll(listPage(ctx), WALK_PAGE).then((all) =>
          all.rows
            .map((v) => str(v.license_plate))
            .filter((p) => p !== undefined),
        ),
  ]);
  fleet.forEach(includePlate);
  const strays: Row[] = [];
  for (const t of found) {
    const plate = str(t.license_plate);
    if (!plate) continue;
    if (outside(endOf(t), w)) strays.push(t);
    else addTrip(t, plate);
  }
  const all = summedRows();
  const rows = all.slice((page - 1) * limit, page * limit);
  const totalKm = round1(all.reduce((s, r) => s + (r.km as number), 0));
  const summary = `${rows.length ? countLine(rows.length, all.length, 'vehicle') : '0 vehicles'} · ${tripCount} trips · ${totalKm} km over ${round1(days)} days`;
  const shownTo = (page - 1) * limit + rows.length;
  const nowLocal = naiveMs(localTime(ctx.now, acc.zone)) as number;
  const recent = nowLocal - (naiveMs(w.to) as number) < RECENT_HOURS * 3600_000;
  const help: string[] = [];
  if (shownTo < all.length)
    help.push(
      `Run \`ituran-axi trips ${[...plates, ...flagWords(values), '--by', 'plate', '--page', String(page + 1), ...(limit !== 20 ? ['--limit', String(limit)] : [])].join(' ')}\` for the next ${Math.min(limit, all.length - shownTo)}`,
    );
  help.push("Run `ituran-axi odometer --all` for each vehicle's odometer");
  help.push(
    `Run \`ituran-axi trips <plate> ${flagWords(values).join(' ')}\` for one vehicle's trips`,
  );
  return listOutput({
    key: 'vehicles',
    summary,
    head: {
      window: `${w.from} to ${w.to}`,
      matched: MATCHED,
      ...clamped(w),
      zone: acc.zone,
      ...missing,
      ...leftOut(strays),
      ...(partial
        ? { partial: `${partial.replace(/\.$/, '')}; the totals are low` }
        : {}),
      ...(recent ? { note: LATE_NOTE } : {}),
    },
    rows,
    columns,
    help: help.slice(0, 3),
    full: values.full === true,
    narrower: 'ituran-axi trips --by plate --limit <n>',
  });
}

function flagWords(values: CommandInput['values']): string[] {
  const out: string[] = [];
  for (const f of ['since', 'from', 'to', 'date']) {
    const v = str(values[f]);
    if (v) out.push(`--${f}`, v);
  }
  return out;
}

const NO_FIX = (p: Row) => {
  const point = obj(obj(p.location).point);
  return (point.lat === 0 && point.lon === 0) || p.speed === -999;
};

export async function trip(input: CommandInput): Promise<string> {
  const ctx = open(input);
  const { values } = input;
  const id = input.positionals[0] as string;
  if (!/^\d{1,20}$/.test(id))
    throw usage('A trip id is a number, as `ituran-axi trips` lists it.');
  const full = values.full === true;
  const t = (await ctx.client.read({
    method: 'GET',
    path: api(ctx, `/trips/${id}`),
    ctx: { what: `trip ${id}`, trips: true },
  })) as Row | null;
  if (!t || typeof t !== 'object')
    throw new AxiError('ituran_error', 'Ituran sent no trip.');
  const r = tripRow(t);
  const start = obj(t.start_location);
  const end = obj(t.end_location);
  const doc: Row = {
    id: r.id,
    plate: r.plate,
    driver: r.driver ?? 'not identified',
    status: r.status,
    start: { time: r.start, address: r.from, odometer_km: start.odometer },
    end: { time: r.end, address: r.to, odometer_km: end.odometer },
    km: r.km,
    duration: r.duration,
    idle: r.idle,
    max_speed: r.max_speed,
  };
  const limit = intFlag(values.limit, 'limit', 50, 1, MAX_PAGE);
  if (values.points === true) {
    const json = await ctx.client.read({
      method: 'GET',
      path: api(ctx, `/trips/${id}/points`),
      query: { page_number: 1, page_size: Math.max(10, limit) },
      ctx: { what: `points of trip ${id}` },
      emptyOn404: true,
    });
    const all = rowsOf(json, 'trip_points');
    const located = all.filter((p) => !NO_FIX(p));
    const total = totalOf(json);
    doc.points_summary = `${countLine(Math.min(located.length, limit), total, 'point')}${all.length > located.length ? `; ${all.length - located.length} without a GPS fix left out` : ''}`;
    doc.points = located.slice(0, limit).map((p) => {
      const point = obj(obj(p.location).point);
      return {
        time: str(p.timestamp) ?? null,
        speed: p.speed ?? null,
        lat: point.lat ?? null,
        lon: point.lon ?? null,
      };
    });
  }
  if (values.safety === true) {
    const json = await ctx.client.read({
      method: 'GET',
      path: api(ctx, `/trips/${id}/safety`),
      ctx: { what: `safety events of trip ${id}` },
      emptyOn404: true,
    });
    const events = rowsOf(json, 'safety_events');
    doc.safety_events = events.length
      ? events.map(flatScalars)
      : '0 safety events';
  }
  if (values.speeding === true) {
    const json = await ctx.client.read({
      method: 'GET',
      path: api(ctx, `/trips/${id}/over-speeding`),
      ctx: { what: `speeding on trip ${id}` },
      emptyOn404: true,
    });
    const rows = Array.isArray(json)
      ? (json as Row[])
      : rowsOf(
          json,
          Object.keys(obj(json)).find((k) => Array.isArray(obj(json)[k])) ??
            'events',
        );
    doc.speeding = rows.length ? rows.map(flatScalars) : '0 speeding episodes';
  }
  return recordOutput(doc, full, `ituran-axi trip ${id}`);
}

/** The scalar fields of a row, one level of nesting flattened with dots. */
export function flatScalars(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || typeof v !== 'object') out[k] = v;
    else if (!Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v as Row))
        if (v2 === null || typeof v2 !== 'object') out[`${k}.${k2}`] = v2;
    }
  }
  return out;
}

export async function totals(input: CommandInput): Promise<string> {
  const ctx = open(input);
  const { values } = input;
  const plate = input.positionals[0]
    ? normalizePlate(input.positionals[0])
    : undefined;
  const acc = await account(ctx);
  if (!plate) {
    const w = windowOf(windowFlags(values), acc.zone, ctx.now, '7d', 'date');
    const t = obj(
      await ctx.client.read({
        method: 'POST',
        path: api(ctx, '/trips/totals'),
        body: { from_date: w.from, to_date: w.to },
        ctx: { what: 'trip totals' },
      }),
    );
    return recordOutput(
      {
        window: `${w.from} to ${w.to} (whole days)`,
        ...clamped(w),
        trips: t.trips_count,
        vehicles: t.vehicles_count,
        drivers: t.drivers_count,
        km: round1(t.total_trips_distance),
        driving: hoursMinutes(t.total_trips_duration),
        idle: hoursMinutes(t.idle_duration),
        working: hoursMinutes(t.working_time_duration),
        fuel_l: t.fuel_consumption,
        note:
          typeof t.total_trips_distance === 'number' &&
          t.total_trips_distance < 0
            ? 'Ituran reported a negative distance; treat it as a fault upstream'
            : undefined,
        zone: acc.zone,
      },
      false,
      'ituran-axi totals --date <d>',
    );
  }
  const w = windowOf(windowFlags(values), acc.zone, ctx.now, '7d');
  const s = obj(
    await ctx.client.read({
      method: 'GET',
      path: api(ctx, '/trips/stats'),
      query: { license_plate: plate, from_date: w.from, to_date: w.to },
      ctx: { what: `trip statistics for ${plate}`, plate, trips: true },
    }),
  );
  const t = obj(s.totals);
  const periods = Array.isArray(s.stats) ? (s.stats as Row[]) : [];
  return recordOutput(
    {
      plate,
      window: `${w.from} to ${w.to}`,
      ...clamped(w),
      trips: t.trips_count,
      km: round1(t.distance),
      driving: hoursMinutes(t.duration),
      idle: hoursMinutes(t.idle_duration),
      safety: t.safety_grade,
      periods: periods.map((p) => ({
        start: str(p.period_start) ?? null,
        end: str(p.period_end) ?? null,
        trips: p.trips_count ?? null,
        km: round1(p.distance),
        driving: hoursMinutes(p.duration),
      })),
      zone: acc.zone,
      note:
        (naiveMs(localTime(ctx.now, acc.zone)) as number) -
          (naiveMs(w.to) as number) <
        RECENT_HOURS * 3600_000
          ? "Ituran's own totals, not checked trip by trip: a trip still under way may count here while `trips` leaves it out."
          : undefined,
    },
    values.full === true,
    `ituran-axi totals ${plate} --since 24h`,
  );
}
