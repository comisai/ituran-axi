import assert from 'node:assert/strict';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { exportFile } from '../../src/output/export.ts';
import { tempDir } from '../helpers.ts';

it('refuses oversized UTF-8 output and keeps the old file with --force', async (t) => {
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'size.csv');
  await writeFile(path, 'old export');
  // Each character is two UTF-8 bytes. The file crosses 128 MiB before
  // reaching 128 million JavaScript characters.
  const row = { driver: 'é'.repeat(1024 * 1024) };
  await assert.rejects(
    exportFile(
      { path, format: 'csv', force: true },
      ['driver'],
      async (write) => {
        for (let i = 0; i < 64; i++) await write([row]);
        return {};
      },
    ),
    { code: 'output_too_large' },
  );
  assert.equal(await readFile(path, 'utf8'), 'old export');
  assert.deepEqual(await readdir(dir), ['size.csv']);
});

it('atomically refuses a destination created while the export was running', async (t) => {
  const dir = tempDir();
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'race.jsonl');
  await assert.rejects(
    exportFile(
      { path, format: 'jsonl', force: false },
      ['plate'],
      async (write) => {
        await write([{ plate: '00000000' }]);
        await writeFile(path, 'other process');
        return {};
      },
    ),
    /already exists/,
  );
  assert.equal(await readFile(path, 'utf8'), 'other process');
  assert.deepEqual(await readdir(dir), ['race.jsonl']);
});
