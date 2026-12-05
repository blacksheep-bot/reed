# Bookings app: Postgres schema

Multi-tenant schema: every row belongs to a `business`. Tables: `businesses`, `practitioners`, `services`, `practitioner_services` (join), `practitioner_working_hours`, `practitioner_time_off`, `customers`, `appointments`, `payments`, `tags`, `customer_tags` (join), plus `audit_log`. Every table has a `deleted_at` column (soft delete), and every change is recorded in `audit_log`.
