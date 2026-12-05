## Tenant isolation

Rules applied to every table:

- Every table except `businesses` has `business_id bigint NOT NULL REFERENCES businesses(id)`. That includes join tables (`practitioners_services`, `customer_tags`) and child tables (`practitioners_working_hours`).
- Every tenant table has `UNIQUE (business_id, id)`, and every FK between tenant tables is composite: `FOREIGN KEY (business_id, x_id) REFERENCES x (business_id, id)`. A row can't reference another business's row, even by mistake or by a forged id.
- Uniqueness is per business (`UNIQUE (business_id, name)` and similar). The two global uniques are `businesses.slug` and `payments (provider, provider_ref)`, because gateway ids are global.
- Indexes lead with `business_id`.

```sql
-- example: composite FK pattern
ALTER TABLE practitioners ADD CONSTRAINT practitioners_tenant_key UNIQUE (business_id, id);

ALTER TABLE appointments
  ADD FOREIGN KEY (business_id, practitioner_id)    REFERENCES practitioners (business_id, id),
  ADD FOREIGN KEY (business_id, service_id)  REFERENCES services (business_id, id),
  ADD FOREIGN KEY (business_id, customer_id) REFERENCES customers (business_id, id);
```

Row-level security as a second layer, set per request or transaction with `SET LOCAL app.business_id = '42'`:

```sql
ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON appointments
  USING      (business_id = current_setting('app.business_id')::bigint)
  WITH CHECK (business_id = current_setting('app.business_id')::bigint);
-- repeat for every table with a business_id column; the app role must not be a superuser or table owner
```

For `businesses` itself, the policy is `id = current_setting('app.business_id')::bigint`.
