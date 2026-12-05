# Bookings app: Postgres schema

Multi-tenant schema: every row belongs to a `business`. Tables: `businesses`, `staff`, `services`, `staff_services` (join), `staff_working_hours`, `staff_time_off`, `customers`, `appointments`, `payments`, `tags`, `customer_tags` (join).
