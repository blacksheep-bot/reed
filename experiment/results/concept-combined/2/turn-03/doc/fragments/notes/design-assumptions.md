# Design assumptions
- Multi-tenant (business_id everywhere), Postgres 13+ (gen_random_uuid built in), needs btree_gist and citext.
- Buffers between appointments, recurrence, and user logins deliberately left out; offer if asked.
- Weekday convention: 0 = Sunday.
- Payments: ledger of deposit/refund rows, provider-agnostic (provider + provider_ref). Refund cap via trigger on INSERT only; a status update to succeeded on a refund is not re-checked. Partial refunds allowed. Deposit amount comes from services.deposit_cents, snapshotted on appointments.
- Tags: per-business `tags` + `customer_tags` join (customers only, not staff/appointments). Colour optional. No tag limit or categories; offer if asked.
