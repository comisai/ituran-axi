# Changelog

## 0.3.3 — 2026-12-10

- `trips` with several plates reads every plate. Ituran matches only the first plate of a request, so the list, `--by plate` and `--out` held the first vehicle's trips alone, and the export still said `complete: true`.
- An export says `complete: false`, with the reason in `partial`, when a plate was not read in full or when Ituran's pages repeat trips in place of others. The list and `--by plate` print `partial` for repeated trips too.
- One day gives the same trips however it is written (`--date`, dates, `T00:00` to `T23:59`, `T23:59:59` or the next midnight) and whether it is read the next day or later. `trips` reads a past window up to the next midnight and keeps the trips that really end in it. Before, a trip over midnight showed as cut at 23:59:59 until Ituran settled the day. `left_out` counts the trips that touch the window but end outside it.
- `--to <day>T23:59` takes in the last minute of the day, in every command with a window.

## 0.3.2 — 2026-12-04

- Inside Comis, report the Gate's `gate_sign_in_failed` refusal as its own code, `gate_sign_in_failed`, with words that say reconnecting will not help, instead of a generic `refused`.

## 0.3.1 — 2026-12-03

- Commands that need the account time zone exit 1 with `code: ituran_error` if the zone is missing or unsupported. The CLI refreshes cached UTC guesses from older versions.
- When every explicit plate in a `trips` request is absent from the account, the command exits 1 with `code: not_found` and lists the missing plates. For a mixed request, the successful TOON result or export receipt includes a top-level `not_found` text field naming the missing plates. Trip rows, per-plate totals and exported rows cover only the matched vehicles. A matched vehicle with no trips can still have a zero total.

## 0.3.0 — 2026-12-02

- Export trips, per-vehicle trip totals, BI and operational reports, and fleet lists to UTF-8 CSV or JSON Lines with `--out`. Read each weekly trip window once, keep stdout compact, and label saved results from interrupted reads.
- Publish exports atomically with a 128 MiB file limit. Use `--force` to replace an existing export.

## 0.2.2 — 2026-11-20

- Cap `places --limit` at 500 for listings and name searches, returning a usage error before requests for larger values. The true service maximum is not established by the repository evidence; 500 is the conservative fallback already used by the name index. Use `--page` for more rows.

## 0.2.1 — 2026-11-20

- Make reads follow the caller's `COMIS_DEADLINE`, keeping the 25-second default when no deadline is supplied. Confirmed writes keep at most 55 seconds or the earlier caller deadline.

## 0.2.0 — 2026-11-19

- Add saved-place create, change and delete commands.
- Add account and per-vehicle alert create, change and delete commands, plus custom alert contact-channel changes.
- Add vehicle-group create, change, membership patch and delete commands.
- Preview the exact request by default or with `--dry-run`; send once only with `--confirm`. Writes never retry or follow redirects. Preserve new record IDs, Ituran error codes, and Comis approval wait instructions.
- Give confirmed writes a 55-second budget while respecting shorter task deadlines; uncertain outcomes and pending cards prohibit repetition and point to actions or account reads.
- Bound receipts to allowed result fields, report partial failures with exit 1, preserve non-plain DELETE 404 errors, and forget a refused cached token without replaying.
- Keep device commands, driver changes, drive sharing and contact writes unavailable. Prove the 14 allowed routes with fakes and the Comis catalog fixture. The owner's QA-account run remains pending.
