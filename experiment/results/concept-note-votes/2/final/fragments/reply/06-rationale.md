## Rationale

- **Tenant scoping:** `business_id` on every table, composite FKs everywhere, and RLS on top. The database rejects cross-tenant references, so a bug in app code can't leak or mix data. The cost is one extra column per table and a `(business_id, id)` unique index on each parent.
- **Double-booking is enforced by the database:** the exclusion constraint on `tstzrange` is race-free, unlike an app-level check. It applies only to `booked` rows, so cancelled slots free up.
- **`timestamptz` plus a business timezone:** instants are stored in UTC and rendered in the business's zone. Working hours are local `time` values, so they stay correct across DST.
- **Price and duration snapshot:** `ends_at` and `price_cents` are stored on the appointment, so later edits to a service don't rewrite history.
- **`practitioners_services` join table:** models many-to-many skills without duplicating services per person.
- **Customers per business:** the same person at two businesses is two rows, which avoids cross-tenant data sharing. Add a global `users` table later if customers need one login.
- **Soft state over deletes:** `deleted_at` on every table, partial unique indexes, and a trigger that rewrites `DELETE` into a soft delete, so history survives and mistakes are reversible. `active` flags and `status` still carry business meaning; use `on delete restrict` on appointment FKs.
- **Audit by trigger:** one append-only `audit_log` with before and after JSON, written by the database so no code path can skip it, and scoped by tenant with RLS.
- **Payments are a ledger:** deposits and refunds are separate rows linked by `refund_of_id`, so history is never edited and partial or multiple refunds work. Amounts are positive and `kind` sets the sign. The gateway reference is unique, which makes webhook retries idempotent.
- **Recurrence is materialized:** a series row holds the rule and real appointment rows hold the occurrences, so the exclusion constraint catches conflicts and nothing else needs to know about recurrence. The unique `(series_id, occurrence_date)` index makes extending a series safe to re-run.
- **Not covered yet:** time off or holidays (add `practitioners_time_off`), balance payments beyond the deposit, payouts, and multi-location businesses.
