// vehicles, vehicle and where. One read with Ituran's realtime blocks gives a
// vehicle's last position (with its address), its current driver and the
// saved places it is in, so a vehicle and the positions of every vehicle each
// take one or two requests.

import type { CommandInput } from '../cli/table.ts';
import { AxiError } from '../errors.ts';
import { distanceKm, parsePoint, pointOf, roundKm } from '../geo.ts';
import { exportFile, exportOptions, exportPages } from '../output/export.ts';
import { normalizePlate } from '../plates.ts';
import { age, ageMinutes, ageSeconds, parseSpan } from '../time.ts';
import {
  account,
  api,
  type Ctx,
  columnsFlag,
  countLine,
  type FetchPage,
  intFlag,
  listOutput,
  MAX_PAGE,
  open,
  type Row,
  recordOutput,
  rowsOf,
  shellWord,
  str,
  strings,
  totalOf,
  walkAll,
  windowRows,
} from './common.ts';

const REALTIME = ['LastLocation', 'Driver', 'Places'];
export const WALK_PAGE = 500;

const obj = (v: unknown): Row =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};

/** "Toyota Corolla 2022"; a model year of 0 means unset. */
function modelOf(v: Row): string | null {
  const year = v.model_year;
  const parts = [
    str(v.make_name),
    str(v.model_name),
    year && year !== '0' && year !== 0 ? String(year) : undefined,
  ];
  const text = parts.filter((p) => p?.trim()).join(' ');
  return text || null;
}

function driverName(d: Row): string | null {
  const name = [str(d.first_name), str(d.last_name)]
    .filter((p) => p?.trim())
    .join(' ');
  return name || null;
}

/** One vehicle as the flat row every list and view is cut from. */
export function vehicleRow(v: Row, now: Date, zone: string): Row {
  const loc = obj(v.last_location ?? v.location);
  const place = obj(loc.location);
  const point = obj(place.point ?? loc.point);
  const address = place.address;
  const driver = obj(v.current_driver);
  const places = Array.isArray(v.places)
    ? (v.places as unknown[]).map((p) => str(obj(p).place_name)).filter(Boolean)
    : [];
  const odometer =
    typeof loc.odometer === 'number' && loc.odometer > 0 ? loc.odometer : null;
  return {
    plate: str(v.license_plate) ?? null,
    name: str(v.nickname) ?? null,
    model: modelOf(v),
    make: str(v.make_name) ?? null,
    year:
      v.model_year && v.model_year !== '0' && v.model_year !== 0
        ? Number(v.model_year)
        : null,
    status: str(v.motion_status) ?? null,
    color: str(v.color) ?? null,
    age: age(loc.timestamp, now, zone),
    age_seconds: ageSeconds(loc.timestamp, now, zone),
    time: str(loc.timestamp) ?? null,
    speed: typeof loc.speed === 'number' ? loc.speed : null,
    limit:
      typeof obj(address).speedlimit === 'number'
        ? obj(address).speedlimit
        : null,
    lat: typeof point.lat === 'number' ? point.lat : null,
    lon: typeof point.lon === 'number' ? point.lon : null,
    address:
      typeof address === 'string'
        ? address
        : (str(obj(address).location) ?? null),
    odometer,
    driver: driverName(driver),
    driver_id: driver.driver_id ?? null,
    groups: Array.isArray(v.vehicle_groups)
      ? (v.vehicle_groups as Row[])
          .map((g) => str(g.name))
          .filter(Boolean)
          .join('; ') || null
      : null,
    group_ids: Array.isArray(v.vehicle_groups)
      ? (v.vehicle_groups as Row[]).map((g) => String(g.id)).join(' ') || null
      : null,
    places: places.length ? places.join('; ') : null,
  };
}

const LIST_COLUMNS = ['plate', 'name', 'model', 'status'];
const WHERE_COLUMNS = ['plate', 'age', 'status', 'speed', 'address'];
const VEHICLE_COLUMNS = [
  'plate',
  'name',
  'model',
  'make',
  'year',
  'status',
  'color',
  'age',
  'age_seconds',
  'driver_id',
  'groups',
  'group_ids',
  'time',
  'speed',
  'limit',
  'lat',
  'lon',
  'address',
  'odometer',
  'driver',
  'places',
];
const KNOWN = [...VEHICLE_COLUMNS, 'km'];

export function listPage(
  ctx: Ctx,
  realtime: readonly string[] = [],
  additional: readonly string[] = [],
): FetchPage {
  return async (page_number, page_size) => {
    const json = await ctx.client.read({
      method: 'GET',
      path: api(ctx, '/vehicles'),
      query: {
        page_number,
        page_size,
        ...(additional.length ? { additional_fields: additional } : {}),
        ...(realtime.length ? { realtime_fields: realtime } : {}),
      },
      ctx: { what: 'vehicles' },
      emptyOn404: true,
    });
    return {
      rows: rowsOf(json, 'vehicles'),
      total: totalOf(json) ?? (json === null ? 0 : null),
    };
  };
}

/** Search has no documented additional_fields; join its rows to the group registry. */
async function searchGroups(ctx: Ctx, vehicles: Row[]): Promise<Row[]> {
  if (!vehicles.length) return vehicles;
  const json = await ctx.client.read({
    method: 'GET',
    path: api(ctx, '/vehicle-groups'),
    query: { additional_fields: ['license_plates'] },
    ctx: { what: 'vehicle group membership' },
    emptyOn404: true,
  });
  const byPlate = new Map<string, Row[]>();
  const key = (plate: unknown) => String(plate).replace(/[\s-]+/g, '');
  const visit = (groups: Row[]) => {
    for (const g of groups) {
      const ref = {
        id: g.vehicle_group_id ?? g.id ?? null,
        name: g.vehicle_group_name ?? g.name ?? null,
      };
      for (const plate of Array.isArray(g.license_plates)
        ? g.license_plates
        : []) {
        const refs = byPlate.get(key(plate)) ?? [];
        if (!refs.some((r) => r.id === ref.id)) refs.push(ref);
        byPlate.set(key(plate), refs);
      }
      if (Array.isArray(g.child_groups)) visit(g.child_groups as Row[]);
    }
  };
  visit(rowsOf(json, 'vehicle_groups'));
  return vehicles.map((v) => ({
    ...v,
    vehicle_groups: byPlate.get(key(v.license_plate)) ?? [],
  }));
}

export function searchPage(
  ctx: Ctx,
  body: Row,
  realtime: readonly string[] = [],
  additional: readonly string[] = [],
): FetchPage {
  return async (page_number, page_size) => {
    // No match comes back as 404 404.3, which means an empty list.
    const json = await ctx.client.read({
      method: 'POST',
      path: api(ctx, '/vehicles/search'),
      body,
      query: {
        page_number,
        page_size,
        ...(realtime.length ? { realtime_fields: realtime } : {}),
      },
      ctx: { what: 'matching vehicles' },
      emptyOn404: '404.3',
    });
    const rows = rowsOf(json, 'vehicles');
    return {
      rows: additional.includes('VehicleGroup')
        ? await searchGroups(ctx, rows)
        : rows,
      total: json === null ? 0 : totalOf(json),
    };
  };
}

export async function vehicles(input: CommandInput): Promise<string> {
  const ctx = open(input);
  const { values, positionals } = input;
  const output = exportOptions(values);
  const limit = intFlag(values.limit, 'limit', 20, 1, MAX_PAGE);
  const page = intFlag(values.page, 'page', 1, 1, 100_000);
  const columns = output
    ? VEHICLE_COLUMNS
    : columnsFlag(values.fields, LIST_COLUMNS, KNOWN);
  const text = positionals.join(' ').trim();
  // These columns come from the realtime blocks: position, driver, places.
  const needsRealtime = columns.some((c) =>
    [
      'age',
      'age_seconds',
      'driver_id',
      'time',
      'speed',
      'limit',
      'lat',
      'lon',
      'address',
      'odometer',
      'driver',
      'places',
    ].includes(c),
  );
  const realtime = needsRealtime ? REALTIME : [];
  const additional = columns.some((c) => ['groups', 'group_ids'].includes(c))
    ? ['VehicleGroup']
    : [];
  const acc = needsRealtime ? await account(ctx) : null;
  const zone = acc?.zone ?? 'UTC';
  const allVehicles = listPage(ctx, realtime, additional);
  const plateSearch = /^[\d\s-]+$/.test(text);
  const part = plateSearch ? text.replace(/[\s-]+/g, '') : '';
  const search = searchPage(
    ctx,
    {
      wildcard_filter: plateSearch
        ? { license_plate: part }
        : { nickname: text },
    },
    realtime,
    additional,
  );
  const needle = text.toLowerCase();
  const matchesModel = (v: Row) =>
    [v.make_name, v.model_name, v.color, v.model_year].some(
      (f) => typeof f === 'string' && f.toLowerCase().includes(needle),
    );
  if (output) {
    return exportFile(output, columns, async (write) => {
      let leftOut = 0;
      let found = false;
      let matched = text
        ? plateSearch
          ? 'plate search'
          : 'name search'
        : 'all vehicles';
      const emit = async (rows: Row[]) => {
        if (rows.length) found = true;
        await write(rows.map((v) => vehicleRow(v, ctx.now, zone)));
      };
      let partial = await exportPages(
        text ? search : allVehicles,
        WALK_PAGE,
        emit,
      );
      if (text && !plateSearch && !found && !partial) {
        matched = 'make, model, color or year search';
        partial = await exportPages(allVehicles, WALK_PAGE, async (rows) => {
          const hits = rows.filter(matchesModel);
          leftOut += rows.length - hits.length;
          await emit(hits);
        });
      }
      return {
        zone,
        matched,
        left_out: leftOut,
        ...(partial ? { partial } : {}),
      };
    });
  }
  let got: { rows: Row[]; total: number | null };
  let how = '';
  if (!text) {
    got = await windowRows(allVehicles, page, limit);
  } else if (plateSearch) {
    got = await windowRows(search, page, limit);
    how = ` with ${part} in the plate`;
  } else {
    got = await windowRows(search, page, limit);
    how = ` named like "${text}"`;
    if (got.total === 0 && page === 1) {
      // Ituran searches names only; make, model and color are matched here.
      const all = await walkAll(allVehicles, WALK_PAGE);
      const hits = all.rows.filter(matchesModel);
      got = { rows: hits.slice(0, limit), total: hits.length };
      how = ` matching "${text}" by make, model or color`;
    }
  }
  const rows = got.rows.map((v) => vehicleRow(v, ctx.now, zone));
  const total = got.total;
  const shownTo = (page - 1) * limit + rows.length;
  const more = total !== null && shownTo < total;
  const words = text ? [shellWord(text)] : [];
  const help: string[] = [];
  if (more)
    help.push(
      `Run \`ituran-axi vehicles ${[...words, '--page', String(page + 1), ...(limit !== 20 ? ['--limit', String(limit)] : [])].join(' ')}\` for the next ${Math.min(limit, total - shownTo)}`,
    );
  if (rows.length)
    help.push(
      'Run `ituran-axi vehicle <plate>` for one vehicle with its position and driver',
    );
  if (!text && rows.length)
    help.push("Run `ituran-axi where --all` for every vehicle's last position");
  const summary = rows.length
    ? `${countLine(rows.length, total, 'vehicle')}${how}${page > 1 ? `, page ${page}` : ''}`
    : `0 vehicles${how}`;
  return listOutput({
    key: 'vehicles',
    summary,
    rows,
    columns,
    help: help.slice(0, 3),
    full: values.full === true,
    narrower: 'ituran-axi vehicles --limit <n>',
  });
}

export async function vehicle(input: CommandInput): Promise<string> {
  const ctx = open(input);
  const plate = normalizePlate(input.positionals[0] as string);
  const acc = await account(ctx);
  const full = input.values.full === true;
  const v = (await ctx.client.read({
    method: 'GET',
    path: api(ctx, `/vehicles/${plate}`),
    query: { realtime_fields: REALTIME, additional_fields: ['VehicleGroup'] },
    ctx: { what: `vehicle ${plate}`, plate },
  })) as Row | null;
  if (!v || typeof v !== 'object')
    throw new AxiError('ituran_error', 'Ituran sent no vehicle.');
  const r = vehicleRow(v, ctx.now, acc.zone);
  const driver = obj(v.current_driver);
  const places = Array.isArray(v.places)
    ? (v.places as unknown[]).map((p) => obj(p))
    : [];
  const doc: Row = {
    plate: r.plate,
    name: r.name,
    model: r.model,
    color: r.color,
    status: r.status,
    position: r.time
      ? {
          time: r.time,
          age: r.age,
          age_seconds: r.age_seconds,
          speed: r.speed,
          speed_limit: r.limit,
          address: r.address,
          lat: r.lat,
          lon: r.lon,
          odometer_km: r.odometer,
        }
      : 'no position reported',
    driver: Object.keys(driver).length
      ? {
          name: driverName(driver),
          id: driver.driver_id,
          ...(full ? { phone: driver.phone, cellular: driver.cellular } : {}),
        }
      : 'none assigned now',
    groups: Array.isArray(v.vehicle_groups) ? v.vehicle_groups : [],
    places: places.length
      ? places.map((p) => str(p.place_name) ?? String(p.place_id ?? ''))
      : 'in no saved place',
    ...(full
      ? {
          vin: v.vin,
          vehicle_id: v.vehicle_id,
          model_year: v.model_year,
          telematics_units: Array.isArray(v.telematics_units)
            ? v.telematics_units.length
            : undefined,
        }
      : {}),
    zone: acc.zone,
  };
  return recordOutput(doc, full, `ituran-axi vehicle ${plate}`);
}

export async function where(input: CommandInput): Promise<string> {
  const ctx = open(input);
  const { values } = input;
  const output = exportOptions(values);
  const plates = input.positionals.map(normalizePlate);
  if (plates.length && values.all === true)
    throw new AxiError('usage', 'Give plates or --all, not both.');
  const acc = await account(ctx);
  const limit = intFlag(values.limit, 'limit', 20, 1, MAX_PAGE);
  const page = intFlag(values.page, 'page', 1, 1, 100_000);
  const near =
    typeof values.near === 'string' ? parsePoint(values.near, 'near') : null;
  const within =
    typeof values.within === 'string' ? Number.parseFloat(values.within) : null;
  if (values.within !== undefined && (!near || !(within && within > 0))) {
    throw new AxiError(
      'usage',
      '--within takes kilometres, such as 5, and needs --near <lat,lon>.',
    );
  }
  const columns = output
    ? KNOWN
    : columnsFlag(
        values.fields,
        near ? ['plate', 'km', 'age', 'status', 'address'] : WHERE_COLUMNS,
        KNOWN,
      );
  const staleMin =
    typeof values.stale === 'string' ? parseSpan(values.stale, 'stale') : null;
  const realtime = columns.some((c) =>
    ['driver', 'driver_id', 'places'].includes(c),
  )
    ? REALTIME
    : ['LastLocation'];
  const additional = columns.some((c) => ['groups', 'group_ids'].includes(c))
    ? ['VehicleGroup']
    : [];
  const unique = [...new Set(plates)];
  const fetchPage = unique.length
    ? searchPage(ctx, { license_plates: unique }, realtime, additional)
    : listPage(ctx, realtime, additional);
  const positionRow = (v: Row) => {
    const r = vehicleRow(v, ctx.now, acc.zone);
    const at = pointOf(r.lat, r.lon);
    if (near) r.km = at ? roundKm(distanceKm(near, at)) : null;
    return r;
  };
  const threshold = staleMin ?? 24 * 60;
  const staleOf = (r: Row) => {
    const m = ageMinutes(r.time, ctx.now, acc.zone);
    return m === null || m > threshold;
  };
  const withinRange = (r: Row) =>
    r.km !== null && (within === null || (r.km as number) <= within);
  if (output) {
    return exportFile(output, columns, async (write) => {
      let leftOut = 0;
      const partial = await exportPages(fetchPage, WALK_PAGE, async (batch) => {
        const rows = batch.map(positionRow);
        const hits = rows.filter(
          (r) => (staleMin === null || staleOf(r)) && (!near || withinRange(r)),
        );
        leftOut += rows.length - hits.length;
        await write(hits);
      });
      return {
        zone: acc.zone,
        matched:
          near || staleMin !== null
            ? 'requested position filters'
            : 'last positions',
        left_out: leftOut,
        ...(partial ? { partial } : {}),
      };
    });
  }
  let raw: Row[];
  let partial: string | undefined;
  let missing: string[] = [];
  if (plates.length) {
    const got = await fetchPage(1, Math.max(10, unique.length));
    raw = got.rows;
    const found = new Set(raw.map((v) => str(v.license_plate)));
    missing = unique.filter((p) => !found.has(p));
  } else {
    const all = await walkAll(fetchPage, WALK_PAGE);
    raw = all.rows;
    partial = all.partial;
  }
  const rows = raw.map(positionRow);
  const byStatus = new Map<string, number>();
  for (const r of rows) {
    const s = typeof r.status === 'string' && r.status ? r.status : 'unknown';
    byStatus.set(s, (byStatus.get(s) ?? 0) + 1);
  }
  const noPosition = rows.filter((r) => !r.time).length;
  const stale = rows.filter((r) => r.time && staleOf(r)).length;
  const span = typeof values.stale === 'string' ? values.stale : '24h';
  const parts = [
    `${rows.length} ${rows.length === 1 ? 'vehicle' : 'vehicles'}`,
    ...[...byStatus.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([s, n]) => `${n} ${s}`),
    `${stale} last seen over ${span} ago`,
    ...(noPosition ? [`${noPosition} with no position`] : []),
  ];
  let selected = staleMin !== null ? rows.filter(staleOf) : rows;
  if (near) {
    // Nearest first; a vehicle with no position cannot be placed.
    selected = selected
      .filter(withinRange)
      .sort((a, b) => (a.km as number) - (b.km as number));
  }
  const offset = (page - 1) * limit;
  const shown = selected.slice(offset, offset + limit);
  const help: string[] = [];
  if (offset + shown.length < selected.length) {
    const args = plates.length ? plates : ['--all'];
    const nearArgs = near
      ? [
          '--near',
          `${near.lat},${near.lon}`,
          ...(within !== null ? ['--within', String(within)] : []),
        ]
      : [];
    help.push(
      `Run \`ituran-axi where ${[...args, ...nearArgs, ...(staleMin !== null ? ['--stale', span] : []), '--page', String(page + 1), ...(limit !== 20 ? ['--limit', String(limit)] : [])].join(' ')}\` for the next ${Math.min(limit, selected.length - offset - shown.length)}`,
    );
  }
  if (shown.length)
    help.push(
      "Run `ituran-axi vehicle <plate>` for one vehicle's driver and saved places",
    );
  if (shown.length)
    help.push('Run `ituran-axi trips <plate> --since 24h` for where it went');
  const listed = near
    ? `${selected.length} ${within !== null ? `within ${within} km of` : 'by distance from'} ${near.lat},${near.lon}${staleMin !== null ? `, last seen over ${span} ago` : ''}`
    : staleMin !== null
      ? `${selected.length} last seen over ${span} ago`
      : null;
  return listOutput({
    key: 'vehicles',
    summary: parts.join(' · '),
    head: {
      ...(listed ? { listed } : {}),
      ...(missing.length ? { not_found: missing.join(' ') } : {}),
      ...(partial ? { partial } : {}),
      zone: acc.zone,
    },
    rows: shown,
    columns,
    help: help.slice(0, 3),
    full: values.full === true,
    narrower: 'ituran-axi where <plate>...',
  });
}

export const plateArgs = (input: CommandInput): string[] =>
  strings(input.positionals).map(normalizePlate);
