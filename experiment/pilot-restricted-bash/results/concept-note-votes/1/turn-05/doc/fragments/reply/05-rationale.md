## Rationale

- **Overlap exclusion constraint:** a gist exclusion on `practitioner_id` plus a time range makes double-booking impossible even under concurrent requests. App-level checks alone race. Cancelled and no-show rows are excluded so slots free up.
- **`timestamptz` plus a business timezone:** instants are stored in UTC. Working hours are local `time` values, interpreted in `businesses.timezone`, so DST changes behave correctly.
- **Stored `ends_at`:** it is derived from service duration at booking time. If a service's duration changes later, existing appointments keep their original length. `price_cents` is snapshotted for the same reason.
- **Customers per business:** the same person at two businesses is two rows. This keeps tenant isolation simple and avoids sharing personal data across businesses. A global identity table can be added later.
- **`practitioner_services` join table:** it models which practitioners perform which services, with optional per-practitioner pricing.
- **Soft deletes on practitioners and customers:** history stays intact for past appointments. Use anonymisation for erasure requests.
- **`text` plus check constraints instead of enums:** easier to evolve than Postgres enum types.
- **Append-only payment ledger:** refunds are separate rows linked to the original charge, so partial and multiple refunds work and history is auditable. The unique `idempotency_key` and provider id guard against double charges and duplicate webhooks.
- **Deliberately left out:** time off and holidays (add a `practitioner_time_off` table with a range type), multi-service or group appointments (add an `appointment_items` table), reminders, and auth or user accounts for practitioners.
