# Indexes assumptions
- Request: "Add an indexes section covering the main query patterns." (no detail given)
- Added reply/068-indexes.md: one table by query pattern, consolidating the per-table "Indexes:" lines (those remain in their sections, so keep them in sync if either changes).
- New indexes proposed beyond earlier ones: appointments (business_id, practitioner_id, starts_at) and (business_id, service_id, starts_at); working_hours; time_off GiST; practitioner_services reverse; customers phone; optional pg_trgm name search.
- Assumed query patterns (calendar, availability, customer history, lookups, payments/webhooks, series generator, audit); no real workload or EXPLAIN. Not run against Postgres.
- Not decided: whether to remove the duplicated per-table index lines; whether to adopt pg_trgm.
