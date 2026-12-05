## Rationale

- **UUID primary keys.** They are safe to expose in URLs and easy to merge across tenants. Use `bigint identity` instead if you prefer smaller indexes.
- **`timestamptz` everywhere, plus `businesses.timezone`.** Instants are stored in UTC. The business's IANA timezone is used to render times and to interpret `staff_working_hours`, which are local wall-clock times. That keeps DST correct.
- **Tenant isolation through composite FKs.** `UNIQUE (business_id, id)` on staff, services and customers lets child rows reference `(business_id, x_id)`. An appointment therefore cannot link a staff member from one business to a customer from another. It also makes row-level security on `business_id` straightforward.
- **Double-booking prevented in the database.** The `EXCLUDE USING gist` constraint with `tstzrange` rejects overlapping `pending` or `confirmed` appointments for the same staff member, even under concurrent inserts. Cancelled and no-show rows don't block the slot. The `[)` range lets back-to-back appointments touch.
- **Snapshot price and currency on the appointment.** Changing a service's price later does not rewrite history. `ends_at` is stored rather than derived from `duration_minutes`, for the same reason.
- **`staff_services` join table.** It models who can perform what, which the availability query needs.
- **Customers are per business.** The same person at two businesses is two rows. This avoids cross-tenant data leakage and simplifies privacy and deletion requests. Email is unique per business and nullable, with a check that either email or phone is present.
- **`text` plus `CHECK` for enums.** This is easier to migrate than native `ENUM` types.
- **Soft delete and deactivation.** `deleted_at` on businesses and `active` flags on staff and services keep historical appointments valid. Appointment FKs deliberately have no cascade, so you can't accidentally delete history.
- **Not included (add when needed):** staff time off, recurring appointments, payments, notifications, and multi-service appointments (an `appointment_items` table). `staff_working_hours` already supports split shifts through multiple rows per day.
