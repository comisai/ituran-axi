// Ituran speaks naive local time: "2026-11-08T09:30:00" in the account's own
// zone, with no offset. users/me names that zone with a Windows id. Windows
// are built here in the account's zone and in the form each route takes.

import { AxiError, usage } from './errors.ts';

const WINDOWS_ZONES: Record<string, string> = {
  'Israel Standard Time': 'Asia/Jerusalem',
  UTC: 'UTC',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris',
  'Central Europe Standard Time': 'Europe/Budapest',
  'E. Europe Standard Time': 'Europe/Chisinau',
  'FLE Standard Time': 'Europe/Kiev',
  'GTB Standard Time': 'Europe/Bucharest',
  'Russian Standard Time': 'Europe/Moscow',
  'Turkey Standard Time': 'Europe/Istanbul',
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles',
  'Central Standard Time (Mexico)': 'America/Mexico_City',
  'E. South America Standard Time': 'America/Sao_Paulo',
  'Argentina Standard Time': 'America/Buenos_Aires',
  'SA Pacific Standard Time': 'America/Bogota',
  'South Africa Standard Time': 'Africa/Johannesburg',
  'India Standard Time': 'Asia/Kolkata',
  'Mid-Atlantic Standard Time': 'Etc/GMT+2',
};

/** Resolve the account zone used for local times and trip windows. */
export function zoneOf(name: string | undefined): string {
  if (!name) {
    throw new AxiError(
      'ituran_error',
      'Ituran did not provide the account time zone.',
    );
  }
  const candidate = Object.hasOwn(WINDOWS_ZONES, name)
    ? (WINDOWS_ZONES[name] ?? name)
    : name;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate });
    return candidate;
  } catch {
    throw new AxiError(
      'ituran_error',
      `Unsupported Ituran account time zone: ${name}.`,
    );
  }
}

/** The wall clock in `zone` at `at`, as a naive ISO string. */
export function localTime(at: Date, zone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

const NAIVE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/;

/** Milliseconds for a naive time, read as if it were UTC: only for differences. */
export function naiveMs(text: string): number | null {
  const m = NAIVE.exec(text);
  if (!m) return null;
  const [, y = '', mo = '', d = '', h = '0', mi = '0', s = '0'] = m;
  const ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  // Date.UTC rolls 2026-13-01 over to 2027-01-01; an impossible date is no date.
  const back = new Date(ms);
  if (
    !Number.isFinite(ms) ||
    back.getUTCMonth() !== +mo - 1 ||
    back.getUTCDate() !== +d ||
    +h > 23 ||
    +mi > 59 ||
    +s > 59
  ) {
    return null;
  }
  return ms;
}

function naiveFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

/** Minutes in "90m", "24h" or "7d". */
export function parseSpan(text: string, flag: string): number {
  const m = /^([1-9][0-9]{0,4})([mhd])$/.exec(text);
  if (!m) throw usage(`--${flag} takes a span such as 90m, 24h or 7d.`);
  const n = Number(m[1]);
  return n * (m[2] === 'm' ? 1 : m[2] === 'h' ? 60 : 1440);
}

export interface WindowFlags {
  since?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  date?: string | undefined;
}

export interface Window {
  /** Naive local, or date-only when the route takes dates. */
  from: string;
  to: string;
  /** The end asked for, when Ituran cannot answer up to it and `to` is earlier. */
  asked?: string;
}

/** Ituran refuses windows that end in the future; this keeps a safe margin. */
const NOW_MARGIN_MIN = 2;

/** The latest local time Ituran answers up to. */
function latestTime(now: Date, zone: string): string {
  const at = naiveMs(localTime(now, zone)) as number;
  return naiveFromMs(at - NOW_MARGIN_MIN * 60_000);
}

/** Yesterday's date in `zone`: the last whole day a daily grade covers. */
export function yesterday(now: Date, zone: string): string {
  const today = localTime(now, zone).slice(0, 10);
  return naiveFromMs((naiveMs(today) as number) - 86_400_000).slice(0, 10);
}

function readTime(text: string, flag: string, end: boolean): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    if (naiveMs(text) === null) throw usage(`--${flag} is not a date.`);
    return `${text}T${end ? '23:59:59' : '00:00:00'}`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(text)) {
    if (naiveMs(text) === null) throw usage(`--${flag} is not a time.`);
    // 23:59 is how a day's end is written, so it takes in the last minute.
    if (text.length === 16)
      return `${text}:${end && text.endsWith('T23:59') ? '59' : '00'}`;
    return text;
  }
  throw usage(
    `--${flag} takes YYYY-MM-DD or YYYY-MM-DDTHH:mm, local to the account.`,
  );
}

/**
 * The window the flags describe, in the account's zone. `fallback` is the
 * span used when no flag is given. With form "date" the bounds are dates.
 */
export function windowOf(
  flags: WindowFlags,
  zone: string,
  now: Date,
  fallback: string,
  form: 'naive' | 'date' = 'naive',
): Window {
  const given = [flags.since, flags.from, flags.date].filter(Boolean).length;
  if (given > 1)
    throw usage('Use one of --since, --from or --date, not several.');
  if (flags.to && !flags.from) throw usage('--to needs --from.');
  const nowLocal = localTime(now, zone);
  const nowMs = naiveMs(nowLocal) as number;
  const latest = latestTime(now, zone);
  let from: string;
  let to: string;
  if (flags.date) {
    from = readTime(flags.date, 'date', false);
    to = readTime(flags.date, 'date', true);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(flags.date))
      throw usage('--date takes YYYY-MM-DD.');
  } else if (flags.from) {
    from = readTime(flags.from, 'from', false);
    to = flags.to ? readTime(flags.to, 'to', true) : latest;
  } else {
    const minutes = parseSpan(flags.since ?? fallback, 'since');
    from = naiveFromMs(nowMs - minutes * 60_000);
    to = latest;
  }
  // An end given with --to or --date that Ituran cannot answer up to yet is
  // cut to now; the window says so.
  let asked: string | undefined;
  if ((naiveMs(to) as number) > nowMs - NOW_MARGIN_MIN * 60_000) {
    if (flags.to || flags.date) asked = to;
    to = latest;
  }
  if ((naiveMs(from) as number) > (naiveMs(to) as number)) {
    throw usage('The window starts after it ends, or lies in the future.');
  }
  if (form === 'date') {
    const day = to.slice(0, 10);
    return {
      from: from.slice(0, 10),
      to: day,
      ...(asked && asked.slice(0, 10) !== day
        ? { asked: asked.slice(0, 10) }
        : {}),
    };
  }
  return { from, to, ...(asked ? { asked } : {}) };
}

/** A list head's `clamped` line, when the window ends earlier than asked. */
export function clamped(w: Window): { clamped?: string } {
  if (!w.asked) return {};
  return {
    clamped: /T/.test(w.to)
      ? `the end asked, ${w.asked}, is in the future or less than ${NOW_MARGIN_MIN} minutes ago; Ituran answers only up to ${NOW_MARGIN_MIN} minutes ago, so the window ends ${w.to}`
      : `the end asked, ${w.asked}, is in the future; the window ends today, ${w.to}, and covers today up to now`,
  };
}

/**
 * Where a naive local time lies against a window, to the whole second:
 * 'before', 'after', or null when inside it or not a time.
 */
export function outside(time: unknown, w: Window): 'before' | 'after' | null {
  const at = typeof time === 'string' ? naiveMs(time) : null;
  if (at === null) return null;
  if (at < (naiveMs(w.from) as number)) return 'before';
  const end = naiveMs(/T/.test(w.to) ? w.to : `${w.to}T23:59:59`) as number;
  return at > end ? 'after' : null;
}

/**
 * A naive window cut into spans of at most `days` days, newest first, as
 * Ituran lists trips. The spans meet without overlap: each ends one second
 * before the next one starts.
 */
export function splitWindow(w: Window, days: number): Window[] {
  const start = naiveMs(w.from) as number;
  const span = days * 86_400_000;
  const out: Window[] = [];
  let end = naiveMs(w.to) as number;
  while (end - start >= span) {
    const from = end - span + 1000;
    out.push({ from: naiveFromMs(from), to: naiveFromMs(end) });
    end = from - 1000;
  }
  if (end >= start) out.push({ from: w.from, to: naiveFromMs(end) });
  return out;
}

/**
 * The spans to ask Ituran for so that every trip that ends in `w` comes with
 * its real end: at most `days` days each, newest first.
 *
 * Ituran's answer for a window that stops at a day's end is not the day's
 * trips. Until it settles the day, a trip that runs on is cut at 23:59:59; a
 * day later a vehicle can be missing. A window that reaches the next midnight
 * has neither fault, so the newest span goes on to there, or to now. Ituran
 * takes a midnight end as that whole day: the caller drops what lies past `w`.
 */
export function tripSpans(
  w: Window,
  now: Date,
  zone: string,
  days: number,
): Window[] {
  const DAY = 86_400_000;
  const end = naiveMs(w.to) as number;
  const latest = naiveMs(latestTime(now, zone)) as number;
  const to = Math.min(Math.ceil(end / DAY) * DAY, latest);
  if (to < end || end === latest) return splitWindow(w, days);
  // Whole days, so that the extra day stays within what Ituran answers.
  const first = Math.max(
    Math.ceil(end / DAY) * DAY - days * DAY,
    naiveMs(w.from) as number,
  );
  const newest = { from: naiveFromMs(first), to: naiveFromMs(to) };
  return first > (naiveMs(w.from) as number)
    ? [
        newest,
        ...splitWindow({ from: w.from, to: naiveFromMs(first - 1000) }, days),
      ]
    : [newest];
}

/**
 * Elapsed whole seconds from an account-local timestamp. Try the zone offsets
 * on both sides of a possible DST transition, then validate the wall time.
 * Repeated or nonexistent local times have no unique instant and stay unknown.
 */
export function ageSeconds(
  timestamp: unknown,
  now: Date,
  zone: string,
): number | null {
  if (typeof timestamp !== 'string') return null;
  const wall = naiveMs(timestamp);
  if (wall === null) return null;
  const offsets = new Set<number>();
  for (const delta of [-36, 0, 36]) {
    const sample = wall + delta * 3600_000;
    offsets.add(
      (naiveMs(localTime(new Date(sample), zone)) as number) - sample,
    );
  }
  const matches = [...offsets]
    .map((offset) => wall - offset)
    .filter((instant) => naiveMs(localTime(new Date(instant), zone)) === wall);
  if (matches.length !== 1) return null;
  return Math.floor((now.getTime() - (matches[0] as number)) / 1000);
}

/** How long ago a naive local time was: "3m", "2h", "5d", or null. */
export function age(
  timestamp: unknown,
  now: Date,
  zone: string,
): string | null {
  if (typeof timestamp !== 'string') return null;
  const then = naiveMs(timestamp);
  if (then === null) return null;
  const minutes = Math.round(
    ((naiveMs(localTime(now, zone)) as number) - then) / 60_000,
  );
  if (minutes < 0) return 'future';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

/** Minutes in a naive-time age string, for --stale comparisons. */
export function ageMinutes(
  timestamp: unknown,
  now: Date,
  zone: string,
): number | null {
  if (typeof timestamp !== 'string') return null;
  const then = naiveMs(timestamp);
  if (then === null) return null;
  return Math.round(
    ((naiveMs(localTime(now, zone)) as number) - then) / 60_000,
  );
}

/** Seconds from an Ituran duration (ISO 8601, clock text, or a number). */
export function durationSeconds(
  value: unknown,
  unit: 'seconds' | 'minutes' = 'seconds',
): number | null {
  let seconds: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    seconds = unit === 'minutes' ? value * 60 : value;
  } else if (typeof value === 'string') {
    const iso =
      /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
        value,
      );
    const clock = /^(\d{1,4}):(\d{2}):(\d{2})$/.exec(value);
    if (iso && value !== 'P' && value !== 'PT') {
      seconds =
        +(iso[1] ?? 0) * 86400 +
        +(iso[2] ?? 0) * 3600 +
        +(iso[3] ?? 0) * 60 +
        +(iso[4] ?? 0);
    } else if (clock) {
      seconds =
        Number(clock[1] ?? 0) * 3600 +
        Number(clock[2] ?? 0) * 60 +
        Number(clock[3] ?? 0);
    }
  }
  return seconds === null || seconds < 0 ? null : seconds;
}

/** A duration as h:mm, rounded to the nearest minute. */
export function hoursMinutes(
  value: unknown,
  unit: 'seconds' | 'minutes' = 'seconds',
): string | null {
  const seconds = durationSeconds(value, unit);
  if (seconds === null) return null;
  const total = Math.round(seconds / 60);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
