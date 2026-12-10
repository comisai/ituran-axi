// One day asked for in different ways, on the day after and later: always the
// trips that really end in it. Ituran answers a window that stops at the day's
// end with trips cut at 23:59:59 at first, and with a vehicle missing later.

import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { decode } from '@toon-format/toon';
import {
  LATE,
  MIDNIGHT_TRIP,
  NIGHT,
  PLATES,
  startFake,
} from '../fake/ituran-fake.ts';
import { fakeEnv, runBinary, tempDir } from '../helpers.ts';

type Doc = Record<string, unknown>;

const FORMS = [
  ['--date', '2026-11-06'],
  ['--from', '2026-11-06', '--to', '2026-11-06'],
  ['--from', '2026-11-06T00:00:00', '--to', '2026-11-06T23:59:59'],
  ['--from', '2026-11-06T00:00', '--to', '2026-11-06T23:59'],
  ['--from', '2026-11-06T00:00:00', '--to', '2026-11-07T00:00:00'],
];

for (const midnight of ['provisional', 'settled'] as const) {
  describe(`a whole day while Ituran's list is ${midnight}`, () => {
    for (const form of FORMS) {
      it(form.join(' '), async (t) => {
        const fake = await startFake({ midnight });
        t.after(() => fake.close());
        const dir = tempDir();
        t.after(() => rm(dir, { recursive: true }));
        const env = fakeEnv(fake.url);
        const ok = async (...args: string[]): Promise<Doc> => {
          const r = await runBinary(['trips', ...args, ...form], env);
          assert.equal(r.code, 0, r.stdout);
          return decode(r.stdout) as Doc;
        };
        const path = join(dir, 'day.jsonl');

        const file = await ok('--out', path);
        const rows = (await readFile(path, 'utf8'))
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line) as Doc);
        assert.deepEqual(rows.map((r) => r.id).sort(), [9400, 9401]);
        assert.equal(file.complete, true);
        // Only the trip over midnight; the next day's own trips are no loss.
        assert.equal(file.left_out, 1);

        const list = await ok('--fields', 'id,plate,end');
        assert.deepEqual(
          (list.trips as Doc[]).map((r) => r.id),
          [9401, 9400],
        );
        assert.match(String(list.summary), /^2 trips for all vehicles/);
        assert.match(
          String(list.left_out),
          new RegExp(`^1 trip .*${MIDNIGHT_TRIP} ends 2026-11-07T01:20:00`),
        );

        const by = await ok('--by', 'plate');
        assert.match(String(by.summary), / 2 trips /);
        const trips = new Map(
          (by.vehicles as Doc[]).map((r) => [r.plate, r.trips]),
        );
        assert.equal(trips.get(NIGHT), 1);
        assert.equal(trips.get(LATE), 1);
        assert.equal(trips.get(PLATES[0]), 0);
      });
    }
  });
}

it('counts a trip over midnight once, on the day it ends', async (t) => {
  for (const midnight of ['provisional', 'settled'] as const) {
    const fake = await startFake({ midnight });
    t.after(() => fake.close());
    const env = fakeEnv(fake.url);
    const ids: unknown[] = [];
    for (const day of ['2026-11-06', '2026-11-07']) {
      const r = await runBinary(['trips', NIGHT, '--date', day], env);
      assert.equal(r.code, 0, r.stdout);
      ids.push((decode(r.stdout) as { trips: Doc[] }).trips.map((x) => x.id));
    }
    assert.deepEqual(ids, [[9400], [MIDNIGHT_TRIP]]);
  }
});

it('pages a past day without rows of the next one', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const env = fakeEnv(fake.url);
  // 7 November has 12 trips; the newer trip of the 8th must not take a place.
  const ids: unknown[] = [];
  for (const page of ['1', '2', '3']) {
    const r = await runBinary(
      ['trips', '--date', '2026-11-07', '--limit', '5', '--page', page],
      env,
    );
    assert.equal(r.code, 0, r.stdout);
    ids.push(...(decode(r.stdout) as { trips: Doc[] }).trips.map((x) => x.id));
  }
  assert.equal(new Set(ids).size, 12);
  assert.equal(ids.length, 12);
  assert.ok(!ids.includes(6000));
});

it('keeps account-wide reads within the days Ituran answers', async (t) => {
  const fake = await startFake();
  t.after(() => fake.close());
  const r = await runBinary(
    ['trips', '--from', '2026-10-08T15:00', '--to', '2026-10-24T15:00'],
    fakeEnv(fake.url),
  );
  assert.equal(r.code, 0, r.stdout);
  // One trip a day ends at 10:30: 9 to 24 October.
  assert.match(r.stdout, /16 trips for all vehicles/);
});

it('states the rule in --help', async () => {
  const r = await runBinary(['trips', '--help'], {});
  assert.match(r.stdout, /--date.*same trips as --from/);
  assert.match(r.stdout, /over midnight.*day it ends/);
});
