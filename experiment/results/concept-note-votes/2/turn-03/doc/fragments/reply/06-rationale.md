## Rationale

- **Tenant scoping:** `business_id` on every table keeps queries and row-level security simple. To stop cross-tenant references, make child FKs composite, e.g. `(business_id, staff_id)` against a unique `(business_id, id)` on staff.
- **Double-booking is enforced by the database:** the exclusion constraint on `tstzrange` is race-free, unlike an app-level check. It applies only to `booked` rows, so cancelled slots free up.
- **`timestamptz` plus a business timezone:** instants are stored in UTC and rendered in the business's zone. Working hours are local `time` values, so they stay correct across DST.
- **Price and duration snapshot:** `ends_at` and `price_cents` are stored on the appointment, so later edits to a service don't rewrite history.
- **`staff_services` join table:** models many-to-many skills without duplicating services per person.
- **Customers per business:** the same person at two businesses is two rows, which avoids cross-tenant data sharing. Add a global `users` table later if customers need one login.
- **Soft state over deletes:** `active` flags and `status` preserve appointment history; use `on delete restrict` on appointment FKs.
- **Payments are a ledger:** deposits and refunds are separate rows linked by `refund_of_id`, so history is never edited and partial or multiple refunds work. Amounts are positive and `kind` sets the sign. The gateway reference is unique, which makes webhook retries idempotent.
- **Not covered yet:** time off or holidays (add `staff_time_off`), recurring appointments, balance payments beyond the deposit, payouts, and multi-location businesses.
