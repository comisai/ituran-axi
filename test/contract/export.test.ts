import assert from 'node:assert/strict';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { decode } from '@toon-format/toon';
import { localTime } from '../../src/time.ts';
import {
  DRIVING,
  NOT_TRACKED,
  PLATES,
  startFake,
} from '../fake/ituran-fake.ts';
import { fakeEnv, runBinary, tempDir } from '../helpers.ts';

const OCTOBER = ['--from', '2026-10-01', '--to', '2026-10-31'];
type Doc = Record<string, unknown>;

function summary(result: Awaited<ReturnType<typeof runBinary>>): Doc {
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.stderr, '');
  assert.ok(result.stdout.length < 1000);
  return decode(result.stdout) as Doc;
}

async function jsonLines(path: string): Promise<Doc[]> {
  const content = (await readFile(path, 'utf8')).trimEnd();
  return content ? content.split('\n').map((line) => JSON.parse(line)) : [];
}

it('exports a month of trips with one traversal of each weekly window', async (t) => {
  for (const count of [40, 2001]) {
    await t.test(`${count} trips per window`, async (t) => {
      const fake = await startFake({ tripsPerWindow: count });
      const env = fakeEnv(fake.url);
      const dir = tempDir();
      t.after(() => fake.close());
      t.after(() => rm(dir, { recursive: true }));
      const path = join(dir, 'trips.jsonl');
      const d = summary(
        await runBinary(['trips', ...OCTOBER, '--out', path], env),
      );
      const byWindow = new Map<string, number[]>();
      for (const req of fake.state.requests.filter(
        (r) => r.path === '/api/v2/trips',
      )) {
        const q = new URLSearchParams(req.query);
        const span = `${q.get('from_date')} ${q.get('to_date')}`;
        const pages = byWindow.get(span) ?? [];
        pages.push(Number(q.get('page_number')));
        byWindow.set(span, pages);
      }
      assert.equal(byWindow.size, 5);
      assert.deepEqual(
        [...byWindow.values()],
        Array(5).fill(count > 2000 ? [1, 2] : [1]),
      );
      assert.equal(d.path, path);
      assert.equal(d.format, 'jsonl');
      assert.equal(d.complete, true);
      assert.equal(d.clamped, false);
      assert.match(String(d.matched), /end time/);
      assert.equal(d.left_out, 0);
      assert.equal(d.rows, 5 * count);
      assert.ok(!('trips' in d) && !('help' in d));
      const rows = await jsonLines(path);
      assert.equal(rows.length, d.rows);
      assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
      assert.deepEqual(Object.keys(rows[0] ?? {}), d.columns);
      assert.equal(rows[0]?.driver, 'דנה, "test"\nDriver');
      assert.equal(rows[0]?.duration_seconds, 1800);
      assert.equal(rows[0]?.idle_minutes, 4);
      if (count > 2000) assert.ok((await stat(path)).size > 256 * 1024);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    });
  }
});

it('identifies missing plates in exports without publishing zero-mileage rows', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const env = fakeEnv(fake.url);
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'vehicles.jsonl');
  const flags = ['--by', 'plate', '--date', '2026-11-07', '--out', path];
  const absent = await runBinary(['trips', 'GHOST42', ...flags], env);
  assert.equal(absent.code, 1, absent.stdout);
  assert.equal((decode(absent.stdout) as Doc).code, 'not_found');
  assert.deepEqual(await readdir(dir), []);
  const d = summary(
    await runBinary(['trips', '12345678', 'GHOST42', ...flags], env),
  );
  assert.match(String(d.not_found), /GHOST42 is not in the account/);
  assert.deepEqual(
    (await jsonLines(path)).map((r) => [r.plate, r.km]),
    [['12345678', 149.5]],
  );
});

it('writes complete vehicle tallies including inactive vehicles, with numeric driving time', async (t) => {
  const fake = await startFake({ tripsPerWindow: 2001 });
  t.after(() => fake.close());
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'by-plate.jsonl');
  const d = summary(
    await runBinary(
      ['trips', '--by', 'plate', ...OCTOBER, '--out', path],
      fakeEnv(fake.url),
    ),
  );
  assert.equal(d.complete, true);
  const pages = fake.state.requests
    .filter((r) => r.path === '/api/v2/trips')
    .map((r) => new URLSearchParams(r.query).get('page_number'));
  assert.deepEqual(
    pages,
    Array.from({ length: 10 }, (_, i) => (i % 2 ? '2' : '1')),
  );
  const rows = await jsonLines(path);
  assert.deepEqual(
    new Set(rows.map((r) => r.plate)),
    new Set([...PLATES, NOT_TRACKED]),
  );
  assert.equal(rows[0]?.trips, 5 * 2001);
  assert.equal(rows[0]?.driving_seconds, 5 * 2001 * 1800);
  assert.equal(rows.find((r) => r.plate === PLATES[1])?.trips, 0);
});

it('quotes CSV data and confirms overwrite, including an empty result', async (t) => {
  const fake = await startFake({ tripsPerWindow: 1 });
  t.after(() => fake.close());
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'trips.csv');
  const env = fakeEnv(fake.url);
  const args = ['trips', '--date', '2026-10-05', '--out', path];
  const d = summary(await runBinary(args, env));
  const content = await readFile(path, 'utf8');
  assert.equal(d.format, 'csv');
  assert.equal(content.split('\n')[0], (d.columns as string[]).join(','));
  assert.match(content, /"דנה, ""test""\nDriver",1800,4,/);
  const count = fake.state.requests.filter(
    (r) => r.path === '/api/v2/trips',
  ).length;
  const refused = await runBinary(args, env);
  assert.equal(refused.code, 2, refused.stdout);
  assert.match(refused.stdout, /already exists/);
  assert.equal(
    fake.state.requests.filter((r) => r.path === '/api/v2/trips').length,
    count,
  );
  assert.equal(await readFile(path, 'utf8'), content);
  const emptyFake = await startFake({ tripsPerWindow: 0 });
  t.after(() => emptyFake.close());
  const replaced = summary(
    await runBinary([...args, '--force'], fakeEnv(emptyFake.url)),
  );
  assert.equal(replaced.rows, 0);
  assert.equal(replaced.complete, true);
  assert.equal(
    await readFile(path, 'utf8'),
    `${(d.columns as string[]).join(',')}\n`,
  );
  assert.deepEqual(await readdir(dir), ['trips.csv']);
});

it('flags clamping and leaves out a trip still under way', async (t) => {
  const fake = await startFake({ liveTrip: true });
  t.after(() => fake.close());
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'trips.jsonl');
  const from = localTime(
    new Date(Date.now() - 6 * 3_600_000),
    'Asia/Jerusalem',
  ).slice(0, 16);
  const future = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const d = summary(
    await runBinary(
      ['trips', DRIVING, '--from', from, '--to', future, '--out', path],
      fakeEnv(fake.url),
    ),
  );
  assert.equal(d.complete, true);
  assert.equal(d.left_out, 1);
  assert.match(String(d.clamped), /future/);
  assert.deepEqual(
    (await jsonLines(path)).map((r) => r.id),
    [9100],
  );
});

it('marks the saved rows incomplete when a later trip page fails', async (t) => {
  for (const reason of ['rate_limit', 'deadline'] as const) {
    await t.test(reason, async (t) => {
      const fake = await startFake({
        tripsPerWindow: 2001,
        tripPageStop: reason,
      });
      t.after(() => fake.close());
      const dir = tempDir();
      t.after(() => rm(dir, { recursive: true }));
      const path = join(dir, 'partial.jsonl');
      const env = fakeEnv(fake.url, {
        COMIS_DEADLINE: String(Date.now() + 3500),
      });
      const d = summary(
        await runBinary(['trips', ...OCTOBER, '--out', path], env),
      );
      assert.equal(d.complete, false);
      assert.match(String(d.summary), /incomplete/);
      assert.match(
        String(d.partial),
        reason === 'rate_limit' ? /limiting requests/ : /did not answer within/,
      );
      assert.equal(d.rows, 2000);
      assert.equal((await jsonLines(path)).length, 2000);
      assert.equal(
        fake.state.requests.filter((r) => r.path === '/api/v2/trips').length,
        2,
      );
      assert.deepEqual(await readdir(dir), ['partial.jsonl']);
    });
  }
});

it('exports BI rows using the same columns for daily, periodic and idle', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const env = fakeEnv(fake.url);
  for (const name of ['daily', 'periodic', 'idle']) {
    const path = join(dir, `${name}.jsonl`);
    const filter = name === 'idle' ? [] : [PLATES[1] as string];
    const d = summary(
      await runBinary(
        ['report', name, ...filter, '--date', '2026-11-07', '--out', path],
        env,
      ),
    );
    assert.equal(d.complete, true);
    assert.equal(d.left_out, filter.length ? PLATES.length - 1 : 0);
    const rows = await jsonLines(path);
    const target = rows.find((r) => r.license_plate === PLATES[1]);
    assert.deepEqual(Object.keys(target ?? {}), d.columns);
    assert.equal(target?.km, 10);
    assert.equal(target?.driving_seconds, 3720);
    assert.equal(target?.idle_seconds, 300);
    assert.equal(rows.length, filter.length ? 1 : PLATES.length);
  }
  assert.equal(
    fake.state.requests.filter((r) => r.path.startsWith('/api/v2/reports/bi/'))
      .length,
    3,
  );
});

it('walks inclusive event report cursors once and writes each event once', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'history.jsonl');
  const d = summary(
    await runBinary(
      [
        'report',
        'events',
        PLATES[0] as string,
        '--date',
        '2026-11-07',
        '--out',
        path,
      ],
      fakeEnv(fake.url),
    ),
  );
  assert.equal(d.complete, true);
  assert.deepEqual(
    (await jsonLines(path)).map((r) => r.id),
    [9000, 9001, 9002, 9003, 9004, 9005, 9006],
  );
  const requests = fake.state.requests.filter(
    (r) => r.path === '/api/v2/reports/events-report',
  );
  assert.deepEqual(
    requests.map((r) => JSON.parse(r.body ?? '{}').from_record_id),
    [undefined, 9002, 9004],
  );
});

it('exports current fleet lists with fixed schemas', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const env = fakeEnv(fake.url);
  for (const args of [
    ['vehicles'],
    ['where', '--all'],
    ['drivers'],
    ['diagnostics', '--all'],
    ['odometer', '--all'],
  ]) {
    const path = join(dir, `${args[0]}.jsonl`);
    const d = summary(await runBinary([...args, '--out', path], env));
    assert.equal(d.complete, true);
    const rows = await jsonLines(path);
    assert.ok(rows.length > 0);
    assert.equal(rows.length, d.rows);
    assert.deepEqual(Object.keys(rows[0] ?? {}), d.columns);
    assert.equal(rows[0]?.phone, undefined);
    assert.equal(rows[0]?.email, undefined);
  }
});

it('validates export arguments and keeps the 56-day trips bound', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'invalid.csv');
  const env = fakeEnv(fake.url);
  for (const [args, message] of [
    [['trips', '--out', path, '--since', '57d'], /56 days/],
    [['trips', '--out', path, '--limit', '2000'], /cannot be combined/],
    [['trips', '--out', join(dir, 'trips.txt')], /ending in/],
    [['trips', '--force'], /requires --out/],
  ] as const) {
    const result = await runBinary([...args], env);
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stdout, message);
  }
  assert.equal(
    fake.state.requests.filter((r) => r.path === '/api/v2/trips').length,
    0,
  );
  assert.deepEqual(await readdir(dir), []);
});
