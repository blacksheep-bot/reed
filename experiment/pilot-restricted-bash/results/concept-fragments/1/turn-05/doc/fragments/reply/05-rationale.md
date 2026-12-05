## Rationale

- **Double-booking is prevented by the database.** The `EXCLUDE ... gist` constraint rejects overlapping `pending`/`confirmed` appointments for one practitioner, so races between concurrent requests can't slip through. Cancelled and no-show rows drop out of the constraint and keep history.
- **Every table is scoped to a business.** This includes the join tables `practitioner_working_hours`, `practitioner_services` and `customer_tags`. Each has its own `business_id`, so row-level security and per-tenant exports or deletes need no joins.
- **Tenant integrity via composite FKs.** `(business_id, x_id)` references stop an appointment from pointing at a practitioner, service or customer from a different business. It also makes row-level security simple (`business_id = current_setting(...)`).
- **`timestamptz` everywhere, timezone on the business.** Instants are stored in UTC. `businesses.timezone` is used to interpret `practitioner_working_hours` and to render times.
- **`ends_at` is stored, not derived.** If a service's duration changes later, existing appointments keep their original length. `price_cents`/`currency` are snapshotted for the same reason.
- **Customers are per business.** The same person at two businesses is two rows. That avoids cross-tenant data sharing. Add a global `users` table later if you want customer logins across businesses.
- **Tags are per business and many-to-many.** Composite FKs on `customer_tags` stop a customer from getting another business's tag. Names are unique per business and case-insensitive. Deleting a tag removes only its links, and deleting a customer removes their links.
- **`practitioner_services` join table** models who can perform what, which is needed for availability queries.
- **Money as integer cents** plus a currency code, so there are no float rounding issues.
- **Text + CHECK instead of enums.** It is easier to change statuses in a migration. `citext` makes emails case-insensitive.
- **Soft state, not soft deletes.** `is_active` and `status` retire practitioners, services and appointments without breaking history. FKs from `appointments` have no cascade, so records with bookings can't be deleted by accident.
- **Payments are an append-only ledger.** Deposits and refunds are separate rows, never edits to a balance, so history is auditable. Amounts are positive and `kind` gives direction. Refunds link to their deposit and a locking trigger prevents over-refunding under concurrency. `idempotency_key` and `UNIQUE (provider, provider_ref)` make retries and duplicate webhooks safe. Deposit amounts are snapshotted on the appointment like price.
- **Not included, on purpose:** time off or holidays, recurring appointments, balance payments beyond the deposit, payouts, reminders. Card data is never stored; keep only the provider's reference ids. Each fits as a new table keyed on `practitioner_id` or `appointment_id`.
