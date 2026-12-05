## Tenant scoping

`businesses` is the tenant root, so it is scoped by its own `id`. Every other table carries `business_id uuid NOT NULL REFERENCES businesses(id)`, and it is the leading column of its indexes and unique constraints.

| Table | Scoped by | Tenant-safe because |
|---|---|---|
| practitioners, services, customers | `business_id` | each has `UNIQUE (business_id, id)` as a target for composite FKs |
| practitioner_services, practitioner_working_hours, practitioner_time_off | `business_id` | composite FKs to `practitioners` and `services` |
| appointment_series | `business_id` | composite FKs to `practitioners`, `services`, `customers`; `UNIQUE (business_id, id)` |
| appointments | `business_id` | composite FKs to `practitioners`, `services`, `customers`, `appointment_series`; `UNIQUE (business_id, id)` |
| payments | `business_id` | composite FKs to `appointments`, `customers`; `UNIQUE (business_id, id)` |
| refunds | `business_id` | composite FK to `payments` |
| audit_log | `business_id` | read-only for tenants through RLS; see Audit log |

**Two layers of enforcement**

1. **Composite FKs** stop a row from pointing at another tenant's row. They hold even if application code has a bug.
2. **Row-level security** stops queries from reading or writing another tenant's rows. Apply the same policy to every table except `businesses`:

```sql
ALTER TABLE practitioners ENABLE ROW LEVEL SECURITY;
ALTER TABLE practitioners FORCE ROW LEVEL SECURITY;   -- applies to the table owner too
CREATE POLICY tenant_isolation ON practitioners
  USING      (business_id = current_setting('app.business_id', true)::uuid)
  WITH CHECK (business_id = current_setting('app.business_id', true)::uuid);
-- repeat for services, customers,
-- practitioner_services, practitioner_working_hours, practitioner_time_off, appointment_series, appointments, payments, refunds
```

Each request sets the tenant inside its transaction:

```sql
BEGIN;
SELECT set_config('app.business_id', $1, true);  -- true = reset at transaction end
-- queries here
COMMIT;
```

If the setting is missing, `current_setting(..., true)` returns NULL, the comparison is NULL, and no rows match. A forgotten tenant therefore returns nothing, not everything.

**Caveats**

- The app must connect as a role that is not a superuser and does not have `BYPASSRLS`. Both skip policies. Use a separate role for migrations and admin jobs.
- Use `set_config(..., true)` inside a transaction. With a session-level setting, a pooled connection can carry one tenant's id into the next request.
- Don't use `ON DELETE SET NULL` on a composite FK such as `refunds.created_by_practitioner_id` or `appointments.series_id`. It would also null `business_id`, which is `NOT NULL`. Use `ON DELETE SET NULL (created_by_practitioner_id)` on Postgres 15+, or leave the default `NO ACTION` and deactivate practitioners instead of deleting them.
- `payments.provider_payment_id` and `refunds.provider_refund_id` stay globally unique on `(provider, id)`. Provider IDs are already unique across tenants, and webhooks arrive without a tenant, so the webhook handler looks up the row to find the tenant.
