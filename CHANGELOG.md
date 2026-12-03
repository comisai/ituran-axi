# Changelog

## Unreleased

- Report a missing or unsupported account time zone before reading local times or trip windows. Refresh cached UTC guesses from earlier versions.
- Check explicit trip plates against the account. Report missing plates by name and keep the mileage for account vehicles in mixed requests and exports.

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
