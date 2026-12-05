## Rationale

- **Tenancy**: every table carries `business_id` (`businesses` itself is the tenant root). Each parent has a `(business_id, id)` unique key and every child uses a composite FK to it, so no row can reference another business's practitioner, service, customer, tag, appointment or payment (including a refund pointing at its deposit). Queries should always filter on `business_id`.
- **No double-booking in the database**: the `EXCLUDE ... gist` constraint on `(practitioner_id, tstzrange)` makes overlaps impossible even under concurrent inserts. Cancelled, completed and no-show rows are excluded so slots free up.
- **Time**: all instants are `timestamptz` (UTC). Recurring working hours are plain `time` plus weekday, interpreted in `businesses.timezone`, which keeps DST correct.
- **Price snapshot**: `appointments.price_cents` copies the service price so later price edits don't rewrite history. `ends_at` is stored (start + duration) for the same reason, and it is what the exclusion constraint uses.
- **Money** is integer cents plus a currency code, never floats.
- **UUID keys** avoid exposing sequential IDs in public booking URLs.
- **Customers per business**: the same person booking at two businesses is two rows. This keeps data isolated. Add a global `users` table later if you need logins.
- **Deletes**: every table is soft-deleted via `deleted_at` (see Soft deletes); `is_active` remains as a separate "hidden but not deleted" flag on practitioners and services. No `ON DELETE CASCADE` on appointments.
- **Payments** are an append-only ledger: a deposit is a `payments` row, a refund is another row pointing at the deposit. Rows are meant to be inserted and status-updated, not edited or deleted; `deleted_at` exists for corrections, and the audit log records any such change. Balance = sum of succeeded deposits minus succeeded refunds.
- **Refund limit** is enforced by a trigger that locks the deposit row, so concurrent refunds can't exceed it.
- **Tags** are per business (unique case-insensitive name) and linked to customers through `customer_tags`. The composite FKs stop a customer from getting another business's tag, and deleting a customer or tag removes only the links.
- **Audit log**: one trigger function on every table writes before/after row images to an append-only `audit_log`, so it catches changes from any client. Soft deletes and restores get their own action names. Actor comes from the `app.actor` setting you set per transaction.: reminders, recurring appointments, practitioner logins. Add them as separate tables referencing `appointments`.
