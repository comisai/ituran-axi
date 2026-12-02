// Analysis files use fixed schemas and are published only after the write closes.

import { link, lstat, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import type { Values } from '../cli/table.ts';
import type { FetchPage, Row } from '../commands/common.ts';
import { AxiError, usage } from '../errors.ts';
import { visible } from './text.ts';
import { type Doc, render } from './toon.ts';

const FILE_LIMIT = 128 * 1024 * 1024;
const WRITE_BATCH = 64 * 1024;

export interface ExportOptions {
  path: string;
  format: 'csv' | 'jsonl';
  force: boolean;
}

export function exportOptions(values: Values): ExportOptions | undefined {
  if (typeof values.out !== 'string') {
    if (values.force) throw usage('--force requires --out.');
    return;
  }
  const path = resolve(values.out);
  const extension = extname(path);
  if (extension !== '.csv' && extension !== '.jsonl')
    throw usage('--out needs a path ending in .csv or .jsonl.');
  if (
    ['page', 'limit', 'full', 'fields'].some(
      (flag) => values[flag] !== undefined,
    )
  )
    throw usage(
      '--out writes all matching rows and cannot be combined with --page, --limit, --full or --fields.',
    );
  return {
    path,
    format: extension === '.csv' ? 'csv' : 'jsonl',
    force: values.force === true,
  };
}

export type WriteRows = (rows: Row[]) => Promise<void>;

const alreadyExists = () =>
  usage('The export file already exists. Choose a new path or use --force.');

function csvCell(value: unknown): string {
  if (value === null) return '';
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return `"${text.replaceAll('"', '""')}"`;
}

export async function exportFile(
  options: ExportOptions,
  columns: readonly string[],
  produce: (write: WriteRows) => Promise<Doc & { partial?: string }>,
): Promise<string> {
  const { path, format, force } = options;
  let temp: string | undefined;
  let rows = 0;
  let bytes = 0;
  try {
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing) {
      if (!force) throw alreadyExists();
      if (!existing.isFile())
        throw usage('--force can only replace a regular export file.');
    }
    temp = await mkdtemp(join(dirname(path), '.ituran-axi-'));
    const file = join(temp, 'export');
    const handle = await open(file, 'wx', 0o600);
    let head: Doc & { partial?: string };
    try {
      const append = (line: string): number => {
        const size = Buffer.byteLength(line);
        bytes += size;
        if (bytes > FILE_LIMIT)
          throw new AxiError(
            'output_too_large',
            'The export exceeds 128 MiB. Use a shorter window or a narrower filter.',
            { limit: FILE_LIMIT },
          );
        return size;
      };
      if (format === 'csv') {
        const header = `${columns.join(',')}\n`;
        append(header);
        await handle.writeFile(header, 'utf8');
      }
      head = await produce(async (batch) => {
        let chunk = '';
        let chunkBytes = 0;
        for (const row of batch) {
          const cells = columns.map((column) => visible(row[column] ?? null));
          const line =
            format === 'csv'
              ? `${cells.map(csvCell).join(',')}\n`
              : `${JSON.stringify(Object.fromEntries(columns.map((name, i) => [name, cells[i]])))}\n`;
          chunkBytes += append(line);
          chunk += line;
          if (chunkBytes >= WRITE_BATCH) {
            await handle.writeFile(chunk, 'utf8');
            chunk = '';
            chunkBytes = 0;
          }
        }
        if (chunk) await handle.writeFile(chunk, 'utf8');
        rows += batch.length;
      });
    } finally {
      await handle.close();
    }
    if (force) await rename(file, path);
    // A hard link publishes the closed file atomically and fails if another
    // process claimed the path. A plain rename could overwrite that file.
    else
      await link(file, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') throw alreadyExists();
        throw error;
      });
    return render({
      summary: `Wrote ${rows} rows${head.partial ? ' from an incomplete read' : ''}`,
      path,
      format,
      rows,
      columns,
      complete: head.partial === undefined,
      ...head,
    });
  } catch (error) {
    if (error instanceof AxiError) throw error;
    if (error instanceof Error && 'syscall' in error)
      throw new AxiError(
        'file_error',
        'Could not write the export. Check that the output directory exists, is writable and has space.',
      );
    throw error;
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

/** A stopped read can still produce a file, labeled incomplete in stdout. */
export function stoppedRead(error: unknown): string {
  if (
    error instanceof AxiError &&
    (error.code === 'unreachable' || error.code === 'rate_limited')
  )
    return error.message;
  throw error;
}

/** Traverse a paged list once. Consume every page before requesting the next. */
export async function exportPages(
  fetchPage: FetchPage,
  size: number,
  consume: WriteRows,
): Promise<string | undefined> {
  let count = 0;
  let total: number | null = null;
  for (let page = 1; ; page++) {
    const result = await fetchPage(page, size).catch(stoppedRead);
    if (typeof result === 'string') return result;
    total ??= result.total;
    await consume(result.rows);
    count += result.rows.length;
    if (total !== null && count >= total) return;
    if (result.rows.length < size) {
      if (total !== null)
        return `Ituran listed ${total} rows but returned only ${count}.`;
      return;
    }
  }
}
