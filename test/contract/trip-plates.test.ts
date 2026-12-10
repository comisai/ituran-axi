// Several plates in one trips command. Ituran matches only the first
// license_plates value, so every plate has to be read on its own, and what the
// output says it covers must be what was read.

import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { decode } from '@toon-format/toon';
import { type FakeOptions, PLATES, startFake } from '../fake/ituran-fake.ts';
import { fakeEnv, runBinary, tempDir } from '../helpers.ts';

type Doc = Record<string, unknown>;

// In the fake: 12 trips on 7 November, 1 on 8 November, and 1 a day from 8 to
// 31 October.
const [A, B, C] = PLATES as [string, string, string];
const WINDOW = ['--from', '2026-10-30', '--to', '2026-11-08'];
const EXPECTED = { [A]: 12, [B]: 1, [C]: 2 };

async function setup(t: TestContext, options: FakeOptions = {}) {
  const fake = await startFake(options);
  t.after(() => fake.close());
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const env = fakeEnv(fake.url);
  const ok = async (...args: string[]): Promise<Doc> => {
    const r = await runBinary(args, env);
    assert.equal(r.code, 0, r.stdout);
    return decode(r.stdout) as Doc;
  };
  return { fake, ok, path: join(dir, 'out.jsonl') };
}

async function jsonLines(path: string): Promise<Doc[]> {
  const content = (await readFile(path, 'utf8')).trimEnd();
  return content ? content.split('\n').map((line) => JSON.parse(line)) : [];
}

function perPlate(rows: Doc[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[String(r.plate)] = (out[String(r.plate)] ?? 0) + 1;
  return out;
}

it('exports the trips of every plate asked for', async (t) => {
  const { ok, path } = await setup(t);
  const d = await ok('trips', A, B, C, ...WINDOW, '--out', path);
  const rows = await jsonLines(path);
  assert.deepEqual(perPlate(rows), EXPECTED);
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
  assert.equal(d.rows, 15);
  assert.equal(d.complete, true);
  assert.equal(d.left_out, 0);
});

it('sums every plate asked for, in the file and in the list', async (t) => {
  const { ok, path } = await setup(t);
  const args = ['trips', A, B, C, ...WINDOW, '--by', 'plate'];
  await ok(...args, '--out', path);
  const list = await ok(...args);
  for (const rows of [await jsonLines(path), list.vehicles as Doc[]])
    assert.deepEqual(
      Object.fromEntries(rows.map((r) => [r.plate, r.trips])),
      EXPECTED,
    );
  assert.match(String(list.summary), /^3 vehicles · 15 trips/);
});

it('lists the trips of several plates as one list, newest first', async (t) => {
  const { ok } = await setup(t);
  const args = ['trips', C, A, B, ...WINDOW, '--fields', 'id,plate,end'];
  const d = await ok(...args);
  const rows = d.trips as Doc[];
  assert.deepEqual(perPlate(rows), EXPECTED);
  const ends = rows.map((r) => String(r.end));
  assert.deepEqual(ends, [...ends].sort().reverse());
  assert.match(String(d.summary), /^15 trips for /);
  // Pages cover the same list, without a gap or a repeat.
  const paged: Doc[] = [];
  for (const page of ['1', '2', '3']) {
    const p = await ok(...args, '--limit', '6', '--page', page);
    assert.match(String(p.summary), /of up to 15 trips/);
    paged.push(...(p.trips as Doc[]));
  }
  assert.deepEqual(
    paged.map((r) => r.id),
    rows.map((r) => r.id),
  );
});

it('never calls an export complete when a plate was not read', async (t) => {
  for (const by of [[], ['--by', 'plate']]) {
    const { ok, path } = await setup(t, { tripPlateStop: B });
    const d = await ok('trips', A, B, C, ...WINDOW, ...by, '--out', path);
    assert.equal(d.complete, false);
    assert.match(String(d.summary), /incomplete/);
    // The plate it stopped at and the one after it, but not the one it read.
    assert.match(String(d.partial), new RegExp(`${B}, ${C}`));
    assert.doesNotMatch(String(d.partial), new RegExp(A));
  }
});

it('never calls an export complete when a page repeats rows', async (t) => {
  const { ok, path } = await setup(t, {
    tripsPerWindow: 4000,
    tripPageRepeats: true,
  });
  const d = await ok('trips', '--date', '2026-10-05', '--out', path);
  assert.equal(d.rows, 2000);
  assert.equal((await jsonLines(path)).length, 2000);
  assert.equal(d.complete, false);
  assert.match(String(d.partial), /listed 4000 .*only 2000/);
});

it('says the totals are low when a page repeats rows', async (t) => {
  const { ok } = await setup(t, {
    tripsPerWindow: 4000,
    tripPageRepeats: true,
  });
  const d = await ok('trips', '--date', '2026-10-05', '--by', 'plate');
  assert.match(String(d.partial), /listed 4000 .*only 2000.*totals are low/);
});
