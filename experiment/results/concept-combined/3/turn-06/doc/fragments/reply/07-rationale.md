## Rationale

- **Tenant isolation:** `business_id` is on every table except `businesses`, the tenant root. Child tables use composite FKs `(business_id, x_id)`, so an appointment can't link a practitioner from one business to a customer from another. Row-level security on top means a query can't see or write another tenant's rows even if it forgets a `WHERE business_id = ...`.
- **No double-booking in the app layer:** the `EXCLUDE ... gist` constraint makes Postgres reject overlapping active appointments for a practitioner, even under concurrent inserts. Cancelled and completed rows are excluded, so slots free up.
- **Time:** `timestamptz` everywhere, with the IANA zone stored on `businesses`. Convert to local time at the edge, which keeps recurring weekly hours correct across DST.
- **Snapshots:** `appointments.price_cents` and the stored `ends_at` don't change if the service is edited later. Duration is applied once at booking time.
- **Practitioners ↔ services:** many-to-many through `practitioner_services`, with an optional per-practitioner price.
- **Availability:** weekly hours plus a time-off range table. Open slots are computed by subtracting appointments and time off from working hours. They aren't stored.
- **Money:** integer cents plus a currency code, so there are no float rounding problems.
- **Text enums:** `text` + `CHECK` for status and role, which is easier to migrate than native enums.
- **Soft delete vs. active flags:** `deleted_at` on every table means "removed, restorable". `active` on practitioners and services means "retired, still shown in history". Appointments reference practitioners and services that may be retired, so both are kept.
- **Audit log:** one append-only `audit_log` table filled by triggers, so every insert, update, soft delete and restore is recorded without relying on app code.
- **Tags:** a per-business `customer_tags` table plus a join table, rather than a `text[]` column on `customers`. Renames and recolors happen in one place, tags are unique case-insensitively, and the composite FKs keep tags inside their business.
- **Left out for now:** practitioner login/auth, recurring appointments, multi-location, and reminders. Each is an additive table later.
