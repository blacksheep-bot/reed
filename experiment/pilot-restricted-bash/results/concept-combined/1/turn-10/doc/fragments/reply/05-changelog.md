## Changelog

- Initial schema: businesses, practitioners, services, customers, appointments, with a no-double-booking constraint.
- Added payments: deposits and refunds.
- Added customer tags, then removed them again (see below).
- Made every table tenant-scoped with `business_id`.
- Renamed staff to practitioners.
- Added soft deletes on every table and an audit log.
- Dropped the tagging system: the `tags` and `customer_tags` tables and everything that referred to them.
- Added recurring appointments.
- Added an indexes section.
