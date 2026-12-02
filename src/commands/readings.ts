// diagnostics, maintenance, temps and odometer: readings from sensors and
// schedules. Each reading keeps its own time: a reading hours or months old is
// shown with its age, never as the current state.

import type { CommandInput } from '../cli/table.ts';
import { usage } from '../errors.ts';
import {
  exportFile,
  exportOptions,
  exportPages,
  stoppedRead,
} from '../output/export.ts';
import { normalizePlate } from '../plates.ts';
import { age, clamped, windowOf } from '../time.ts';
import { pickColumns } from './catalog.ts';
import {
  account,
  api,
  type Ctx,
  countLine,
  type FetchPage,
  intFlag,
  listOutput,
  MAX_PAGE,
  open,
  type Row,
  rowsOf,
  str,
  totalOf,
  walkAll,
} from './common.ts';
import { flatScalars } from './trips.ts';

const obj = (v: unknown): Row =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};
const DIAGNOSTIC_COLUMNS = [
  'plate',
  'channel',
  'label',
  'value',
  'time',
  'age',
  'speed',
];
const ODOMETER_COLUMNS = ['plate', 'km', 'reliability', 'time', 'age'];

function readingRows(
  plate: unknown,
  items: unknown,
  now: Date,
  zone: string,
  extra: Row = {},
): Row[] {
  if (!Array.isArray(items)) return [];
  return items.map((d) => {
    const f = flatScalars(obj(d));
    const time = str(f.timestamp) ?? str(f.time) ?? str(extra.time);
    return {
      plate: plate ?? null,
      channel: f.name ?? f.diagnostic_name ?? f.key ?? null,
      label: f.label ?? f.description ?? null,
      value: f.value ?? f.diagnostic_value ?? null,
      age: age(time, now, zone),
      ...extra,
      time: time ?? null,
    };
  });
}

export async function diagnostics(input: CommandInput): Promise<string> {
  const ctx = open(input);
  const { values } = input;
  const output = exportOptions(values);
  const plates = [...new Set(input.positionals.map(normalizePlate))];
  const every = values.all === true;
  if (every === plates.length > 0)
    throw usage('Give plates, or --all for every vehicle, not both.');
  if (every && values.history === true)
    throw usage('--history reads one vehicle: give one plate.');
  const acc = await account(ctx);
  const limit = intFlag(values.limit, 'limit', 20, 1, MAX_PAGE);
  const page = intFlag(values.page, 'page', 1, 1, 100_000);
  const offset = (page - 1) * limit;
  const names =
    typeof values.names === 'string'
      ? values.names
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  let rows: Row[] = [];
  let summary: string;
  const matchChannel = (r: Row) => names.includes(String(r.channel));
  if (values.history === true) {
    if (plates.length !== 1)
      throw usage('--history reads one vehicle: give one plate.');
    // Ituran keeps history reads to one day.
    const w = windowOf({ date: str(values.date) }, acc.zone, ctx.now, '24h');
    const fetchPage: FetchPage = async (page_number, page_size) => {
      const json = await ctx.client.read({
        method: 'POST',
        path: api(ctx, '/diagnostics/history'),
        body: {
          filter: { license_plates: plates, from_date: w.from, to_date: w.to },
        },
        query: { page_number, page_size },
        ctx: {
          what: `diagnostics history for ${plates[0]}`,
          plate: plates[0] as string,
        },
        emptyOn404: true,
      });
      return {
        rows: rowsOf(json, 'records'),
        total: json === null ? 0 : totalOf(json),
      };
    };
    const readings = (batch: Row[]) =>
      batch.flatMap((rec) =>
        readingRows(rec.license_plate, rec.diagnostics, ctx.now, acc.zone, {
          time: rec.timestamp,
          speed: rec.speed ?? null,
        }),
      );
    if (output) {
      return exportFile(output, DIAGNOSTIC_COLUMNS, async (write) => {
        let leftOut = 0;
        const partial = await exportPages(fetchPage, 100, async (batch) => {
          const all = readings(batch);
          const hits = names.length ? all.filter(matchChannel) : all;
          leftOut += all.length - hits.length;
          await write(hits);
        });
        return {
          window: `${w.from} to ${w.to}`,
          zone: acc.zone,
          matched: names.length
            ? 'requested channels on the vehicle'
            : 'all channels on the vehicle',
          left_out: leftOut,
          clamped: clamped(w).clamped ?? false,
          ...(partial ? { partial } : {}),
        };
      });
    }
    const all = await walkAll(fetchPage, 100);
    rows = readings(all.rows);
    if (names.length) rows = rows.filter(matchChannel);
    summary = `${rows.length} readings for ${plates[0]} from ${w.from} to ${w.to}${all.partial ? ` (partial: ${all.partial})` : ''}`;
  } else {
    // "*" asks for every vehicle the account sees; pages go by vehicle.
    const fetchPage: FetchPage = async (page_number, page_size) => {
      const json = await ctx.client.read({
        method: 'POST',
        path: api(ctx, '/diagnostics'),
        body: {
          filter: {
            license_plates: every ? ['*'] : plates,
            ...(names.length ? { diagnostic_names: names } : {}),
          },
        },
        query: { page_number, page_size },
        ctx: {
          what: 'diagnostics',
          ...(plates.length === 1 ? { plate: plates[0] as string } : {}),
        },
        emptyOn404: true,
      });
      return {
        rows: rowsOf(json, 'vehicles'),
        total: json === null ? 0 : totalOf(json),
      };
    };
    const size = every ? 500 : Math.max(10, plates.length);
    const readings = (v: Row) =>
      readingRows(v.license_plate, v.diagnostics, ctx.now, acc.zone);
    if (output) {
      return exportFile(output, DIAGNOSTIC_COLUMNS, async (write) => {
        let leftOut = 0;
        const partial = await exportPages(
          fetchPage,
          Math.min(size, 500),
          async (batch) => {
            const all = batch.flatMap(readings);
            const hits = names.length ? all.filter(matchChannel) : all;
            leftOut += all.length - hits.length;
            await write(hits);
          },
        );
        return {
          zone: acc.zone,
          matched: names.length
            ? 'latest readings for requested channels'
            : 'latest readings',
          left_out: leftOut,
          ...(partial ? { partial } : {}),
        };
      });
    }
    const all = await walkAll(fetchPage, size);
    let reporting = 0;
    for (const v of all.rows) {
      const found = readings(v);
      if (found.length) reporting++;
      rows.push(...found);
    }
    summary = every
      ? `${rows.length} latest readings from ${reporting} of ${all.rows.length} vehicles; each has its own time, and many are old${all.partial ? ` (partial: ${all.partial})` : ''}`
      : `${rows.length} latest readings for ${plates.join(' ')}; each has its own time, and many are old`;
  }
  return listOutput({
    key: 'readings',
    summary,
    head: { zone: acc.zone },
    rows: rows.slice(offset, offset + limit),
    columns: ['plate', 'channel', 'label', 'value', 'age'],
    help:
      rows.length > offset + limit
        ? [
            `Run the same command with --page ${page + 1} --limit ${limit} for the next ${Math.min(limit, rows.length - offset - limit)} readings`,
          ]
        : [],
    full: values.full === true,
    narrower: 'ituran-axi diagnostics <plate> --names <a,b>',
  });
}

export async function maintenance(input: CommandInput): Promise<string> {
  const ctx = open(input);
  const { values } = input;
  const limit = intFlag(values.limit, 'limit', 20, 1, MAX_PAGE);
  const plate = input.positionals[0]
    ? normalizePlate(input.positionals[0])
    : undefined;
  if (values.types === true) {
    const json = await ctx.client.read({
      method: 'GET',
      path: '/api/v1/maintenance/type',
      ctx: { what: 'maintenance types' },
      emptyOn404: true,
    });
    const all = rowsOf(json, 'treatments').map(flatScalars);
    return listOutput({
      key: 'types',
      summary: all.length
        ? countLine(Math.min(limit, all.length), all.length, 'treatment type')
        : '0 treatment types',
      rows: all.slice(0, limit),
      columns: pickColumns(all, ['id', 'name']),
      help: [],
      full: values.full === true,
      narrower: 'ituran-axi maintenance --types --limit <n>',
    });
  }
  // A 404 here means the account keeps no maintenance records.
  const json = await ctx.client.read({
    method: 'GET',
    path: plate
      ? `/api/v1/vehicles/${plate}/maintenance`
      : '/api/v1/maintenance/treatments',
    ctx: {
      what: plate ? `maintenance for ${plate}` : 'maintenance',
      ...(plate ? { plate } : {}),
    },
    emptyOn404: true,
  });
  const first =
    json && typeof json === 'object' && !Array.isArray(json)
      ? Object.keys(json).find((k) => Array.isArray((json as Row)[k]))
      : undefined;
  const all = rowsOf(json, first ?? 'treatments').map(flatScalars);
  return listOutput({
    key: 'treatments',
    summary: all.length
      ? `${countLine(Math.min(limit, all.length), all.length, 'treatment record')}${plate ? ` for ${plate}` : ''}`
      : `0 treatment records${plate ? ` for ${plate}` : ''}: this account keeps no maintenance records in Ituran`,
    head: {
      without_due_target: all.filter(
        (r) =>
          !r['next.date'] &&
          !['next.odometer', 'next.engine_hours'].some(
            (key) =>
              typeof r[key] === 'number' &&
              Number.isFinite(r[key]) &&
              r[key] > 0,
          ),
      ).length,
      note: 'Due targets are next.date, next.odometer and next.engine_hours. Missing targets do not mean overdue; verify stale or inconsistent schedules before planning service.',
    },
    rows: all.slice(0, limit),
    columns: [
      ...new Set([
        ...pickColumns(all, [
          'license_plate',
          'treatment_name',
          'name',
          'date',
          'odometer',
          'next',
        ]),
        ...['next.date', 'next.odometer', 'next.engine_hours'].filter((k) =>
          all.some((r) => k in r),
        ),
      ]),
    ],
    help: [],
    full: values.full === true,
    narrower: 'ituran-axi maintenance <plate>',
  });
}

export async function temps(input: CommandInput): Promise<string> {
  const ctx = open(input);
  const { values } = input;
  const view = input.positionals[0] ?? 'current';
  const limit = intFlag(values.limit, 'limit', 20, 1, MAX_PAGE);
  const acc = await account(ctx);
  const what = 'temperature sensors (ITC)';
  if (view === 'current') {
    const json = await ctx.client.read({
      method: 'GET',
      path: '/api/v1/temperatures/current',
      ctx: { what },
      emptyOn404: true,
    });
    const rows: Row[] = [];
    for (const v of rowsOf(json, 'vehicles')) {
      for (const s of Array.isArray(v.sensors_data)
        ? (v.sensors_data as Row[])
        : []) {
        const f = flatScalars(obj(s));
        rows.push({
          plate: v.license_plate ?? null,
          sensor: f.sensor_number ?? f.sensor_id ?? null,
          celsius: f.temperature ?? f.value ?? null,
          age: age(v.timestamp, ctx.now, acc.zone),
        });
      }
    }
    return listOutput({
      key: 'sensors',
      summary: `${rows.length} sensor readings; a reading of -50 means a disconnected sensor`,
      head: { zone: acc.zone },
      rows: rows.slice(0, limit),
      columns: ['plate', 'sensor', 'celsius', 'age'],
      help: [],
      full: values.full === true,
      narrower: 'ituran-axi temps current --limit <n>',
    });
  }
  if (view !== 'history' && view !== 'breaches')
    throw usage('temps takes current, history <plate> or breaches.');
  const plate = input.positionals[1]
    ? normalizePlate(input.positionals[1])
    : undefined;
  if (view === 'history' && !plate) throw usage('temps history needs a plate.');
  const w = windowOf(
    {
      since: str(values.since),
      from: str(values.from),
      to: str(values.to),
      date: str(values.date),
    },
    acc.zone,
    ctx.now,
    '24h',
  );
  const json = await ctx.client.read({
    method: 'GET',
    path:
      view === 'history'
        ? '/api/v1/temperatures/report'
        : '/api/v1/temperatures/exceptions',
    query: {
      ...(plate ? { license_plate: plate } : {}),
      from_date: w.from,
      // The report samples every this many minutes; Ituran requires it.
      ...(view === 'history' ? { to_date: w.to, data_frequency: 60 } : {}),
    },
    ctx: { what, ...(plate ? { plate } : {}) },
    emptyOn404: true,
  });
  const first =
    json && typeof json === 'object' && !Array.isArray(json)
      ? Object.keys(json).find((k) => Array.isArray((json as Row)[k]))
      : undefined;
  const all = rowsOf(json, first ?? 'records').map(flatScalars);
  return listOutput({
    key: view === 'history' ? 'readings' : 'breaches',
    summary: `${countLine(Math.min(limit, all.length), all.length, view === 'history' ? 'reading' : 'breach', view === 'history' ? 'readings' : 'breaches')} from ${w.from}`,
    head: { zone: acc.zone },
    rows: all.slice(0, limit),
    columns: pickColumns(all),
    help: [],
    full: values.full === true,
    narrower: `ituran-axi temps ${view} --limit <n>`,
  });
}

function odometerFleet(ctx: Ctx): FetchPage {
  return async (page_number, page_size) => {
    const json = await ctx.client.read({
      method: 'GET',
      path: api(ctx, '/vehicles'),
      query: { page_number, page_size },
      ctx: { what: 'vehicles' },
      emptyOn404: true,
    });
    return {
      rows: rowsOf(json, 'vehicles'),
      total: json === null ? 0 : totalOf(json),
    };
  };
}

function listedPlates(rows: Row[]): string[] {
  return rows.map((v) => str(v.license_plate)).filter((p): p is string => !!p);
}

async function readOdometers(ctx: Ctx, chunk: string[]) {
  // This route pages through its body, not its query. The batch fits on one page.
  return ctx.client.read({
    method: 'POST',
    path: api(ctx, '/virtual-odometer'),
    body: {
      license_plates: chunk,
      page_number: 1,
      page_size: Math.max(10, chunk.length),
    },
    ctx: { what: 'odometer estimates' },
    emptyOn404: true,
  });
}

function odometerRow(p: Row, now: Date, zone: string): Row {
  return {
    plate: p.license_plate ?? null,
    km:
      typeof p.virtual_odometer === 'number'
        ? Math.round(p.virtual_odometer)
        : null,
    reliability: p.reliability ?? null,
    age: age(p.timestamp, now, zone),
  };
}

export async function odometer(input: CommandInput): Promise<string> {
  const ctx = open(input);
  const { values } = input;
  const output = exportOptions(values);
  const limit = intFlag(values.limit, 'limit', 20, 1, MAX_PAGE);
  const acc = await account(ctx);
  let plates = [...new Set(input.positionals.map(normalizePlate))];
  if (!plates.length && values.all !== true)
    throw usage('Give plates, or --all for every vehicle.');
  const toRow = (p: Row) => odometerRow(p, ctx.now, acc.zone);
  if (output) {
    return exportFile(output, ODOMETER_COLUMNS, async (write) => {
      const readBatch = async (chunk: string[]) => {
        if (!chunk.length) return;
        const json = await readOdometers(ctx, chunk);
        await write(
          rowsOf(json, 'plates').map((p) => ({
            ...toRow(p),
            time: p.timestamp,
          })),
        );
      };
      let partial: string | undefined;
      try {
        if (!plates.length) {
          partial = await exportPages(odometerFleet(ctx), 500, (rows) =>
            readBatch(listedPlates(rows)),
          );
        } else {
          for (let i = 0; i < plates.length; i += 500)
            await readBatch(plates.slice(i, i + 500));
        }
      } catch (error) {
        partial = stoppedRead(error);
      }
      return {
        zone: acc.zone,
        matched: 'available GPS odometer estimates',
        ...(partial ? { partial } : {}),
      };
    });
  }
  if (!plates.length) {
    plates = listedPlates((await walkAll(odometerFleet(ctx), 500)).rows);
  }
  const rows: Row[] = [];
  for (let i = 0; i < plates.length; i += 500) {
    const json = await readOdometers(ctx, plates.slice(i, i + 500));
    rows.push(...rowsOf(json, 'plates').map(toRow));
  }
  return listOutput({
    key: 'odometers',
    summary: `${rows.length} of ${plates.length} vehicles have a GPS odometer estimate; check reliability before trusting one`,
    head: { zone: acc.zone },
    rows: rows.slice(0, limit),
    columns: ['plate', 'km', 'reliability', 'age'],
    help:
      rows.length > limit
        ? [
            `Run the same command with --limit ${Math.min(MAX_PAGE, rows.length)} for all ${rows.length}`,
          ]
        : [],
    full: values.full === true,
    narrower: 'ituran-axi odometer <plate>...',
  });
}
