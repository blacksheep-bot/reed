## Rationale

- **Tenant isolation in the schema.** Every table except `businesses` itself carries `business_id NOT NULL`, including the join and child tables (`practitioner_working_hours`, `practitioner_time_off`, `practitioner_services`, `payments`). All cross-table FKs are composite `(business_id, id)`, so nothing can link across businesses. Indexes on tenant tables should lead with `business_id`.
- **Row-level security as a backstop.** Enable RLS on every tenant table with a policy like `USING (business_id = current_setting('app.business_id')::uuid)`, and have the app `SET LOCAL app.business_id` per transaction. The app role must not own the tables or have `BYPASSRLS`.
- **Exclusion constraint over app-level checks.** The `EXCLUDE ... gist` constraint makes double-booking impossible even under concurrent requests. Cancelled and no-show rows are excluded so slots free up.
- **Snapshots on appointments.** `ends_at`, `price_cents` and `currency` are copied at booking time. Later edits to a service won't rewrite history.
- **`timestamptz` plus a business timezone.** Instants are stored in UTC. Recurring working hours are local `time` values interpreted in `businesses.timezone`, which keeps them correct across DST.
- **Money as integer cents** avoids float rounding. Currency is stored per row.
- **`practitioner_services` join table** lets each provider offer a subset of services, with optional price overrides.
- **Customers per business.** The same person at two businesses is two rows. This avoids cross-tenant data sharing. A global identity can be added later.
- **Text + CHECK for status** is easier to evolve than a Postgres enum, since adding a value is a constraint change rather than a type migration.
- **Append-only payment ledger.** Deposits and refunds are separate rows; `appointments.payment_status` is just a cached summary. An idempotency key and a unique gateway id guard against double charges and refunds.
- **Soft deletes with partial unique indexes.** Rows are never removed, so history, FKs and payments stay intact. Uniqueness rules apply only to live rows, so a deleted email can be reused.
- **Trigger-based audit log.** Triggers catch every writer (app, migrations, manual SQL). The log is append-only, and it stores before/after JSON so any row's history can be rebuilt.
- **Recurrence as rule plus materialised rows.** Each visit is a normal appointment, so double-booking protection, payments and per-visit edits need no special handling. Local `start_time` plus the business timezone keeps visits at the same wall-clock time across DST. The cost is a generation job and a horizon.
- **Left out on purpose:** card data (the gateway holds it), tax/invoicing, multi-service bookings, reminders and auth/users. A `appointment_services` join table is the usual next step if one booking needs several services.
