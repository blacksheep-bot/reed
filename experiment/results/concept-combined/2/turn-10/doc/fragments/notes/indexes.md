# Indexes section
- Added reply/057-indexes.md: table by query pattern + 4 new partial indexes (upcoming appts, open series, working hours, practitioner_services by service). Existing indexes stay defined beside their tables.
- New index DDL NOT tested on Postgres. Not done: indexes on child-side composite FKs, trigram/name search on customers.
