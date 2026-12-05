## Rationale

- **Tenancy**: `business_id` on every table, plus composite `(business_id, id)` unique keys and composite FKs, so an appointment can't point at another business's staff, service or customer.
- **No double-booking in the database**: the `EXCLUDE ... gist` constraint on `(staff_id, tstzrange)` makes overlaps impossible even under concurrent inserts. Cancelled, completed and no-show rows are excluded so slots free up.
- **Time**: all instants are `timestamptz` (UTC). Recurring working hours are plain `time` plus weekday, interpreted in `businesses.timezone`, which keeps DST correct.
- **Price snapshot**: `appointments.price_cents` copies the service price so later price edits don't rewrite history. `ends_at` is stored (start + duration) for the same reason, and it is what the exclusion constraint uses.
- **Money** is integer cents plus a currency code, never floats.
- **UUID keys** avoid exposing sequential IDs in public booking URLs.
- **Customers per business**: the same person booking at two businesses is two rows. This keeps data isolated. Add a global `users` table later if you need logins.
- **Deletes**: soft-delete (`deleted_at` / `is_active`) for businesses, staff and services, because appointments reference them. No `ON DELETE CASCADE` on appointments.
- **Payments** are an append-only ledger: a deposit is a `payments` row, a refund is another row pointing at the deposit. Nothing is updated or deleted, so the history is auditable. Balance = sum of succeeded deposits minus succeeded refunds.
- **Refund limit** is enforced by a trigger that locks the deposit row, so concurrent refunds can't exceed it.
- **Tags** are per business (unique case-insensitive name) and linked to customers through `customer_tags`. The composite FKs stop a customer from getting another business's tag, and deleting a customer or tag removes only the links.
- **Not included**: reminders, recurring appointments, staff logins. Add them as separate tables referencing `appointments`.
