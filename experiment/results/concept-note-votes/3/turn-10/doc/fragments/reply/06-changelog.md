## Changelog

- Initial schema: businesses, practitioners (originally "staff"), services, customers, appointments.
- Added payments: deposits and refunds.
- Added customer tagging (`tags`, `customer_tags`). Later removed at your request and not in the design now.
- Renamed staff to practitioners everywhere.
- Multi-tenant pass: `business_id` and composite FKs on all tables, plus RLS policies.
- Soft deletes and an audit log.
- Recurring appointments (`appointment_series`).
- Index pass for the main query patterns.
