## Context
Request 1: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments) with columns/types + short rationale.
Decisions: multi-tenant via business_id + composite FKs, gist exclusion for double-booking, uuid PKs, timestamptz, cents.
Added practitioner_services and practitioner_hours beyond the 5 requested tables.
Request 2: "Add payments. We take deposits and can refund." Added services.deposit_cents, appointments.deposit_cents (snapshot),
payments ledger (kind deposit/charge/refund, refund_of self-FK, positive amounts), refund-limit trigger, appointment_balances view.
Assumed: single provider-agnostic ledger, no tax/tips/payouts. Deposit-refund policy left to app code.
Nothing tested against a live Postgres.
Request 3 (tagging system) was added, then REVERSED by user: tags and customer_tags removed everywhere.
Request 4: "Make it multi-tenant. Every table needs to be scoped to a business." Audit found schema already scoped except practitioner_hours
(no business_id; fixed with composite FK + index) and appointment_balances view (added business_id). businesses is the tenant root, so exempt.
Left as-is: UNIQUE (provider, provider_ref) is global (provider IDs are globally unique). RLS NOT added (not asked); mentioned in rationale as next step.
Not tested against a live Postgres.
Request 5: "Add soft deletes to everything, and an audit log." Added deleted_at to all 8 tables (not audit_log, which is append-only),
replaced UNIQUE constraints (slug, practitioner/customer email) with partial unique indexes WHERE deleted_at IS NULL,
added deleted_at to the gist exclusion WHERE, payments trigger and appointment_balances view. New fragment 06-soft-deletes-audit.md:
audit_log table + generic jsonb trigger (actor via app.actor setting), hard-delete guard trigger (bypass with app.allow_hard_delete),
append-only triggers on audit_log. Decisions: soft delete does NOT cascade (documented), join tables keep PK and restore via upsert,
audit_log has no FK to businesses. Not tested against a live Postgres.
Request 6: "Add recurring appointments." Materialized design: new appointment_series table (rule: frequency daily/weekly/monthly,
interval_count, weekdays[], start_date/start_time local + timezone snapshot, until_date XOR occurrence_count, snapshots of duration/price/deposit)
in fragment 035 (placed before appointments since FK order); appointments got series_id + occurrence_date, CHECK both-or-neither, composite FK,
partial unique (series_id, occurrence_date) live. Fragment 046: materialize_series(id, through) plpgsql using ON CONFLICT DO NOTHING (conflicts skipped silently),
usage, edit semantics (this one / this and following / whole). Added appointment_series to audit + hard-delete trigger array, intro, rationale.
Not covered: nth-weekday rules, per-occurrence price overrides. Not tested against a live Postgres (function logic especially unverified).
Request 7: "Add an indexes section covering the main query patterns." New fragment 07-indexes.md (before rationale): table mapping 16 query patterns to
existing/new indexes, 5 new indexes (practitioner_start, upcoming partial, customer phone, name trgm via pg_trgm, practitioner_services reverse), notes on partial-index predicates.
Existing index definitions in other fragments left untouched. Not tested against live Postgres.
Request 8: "What did I ask for in my third request, and is it still in the design? Add a short changelog section." Third request = tagging (reversed, not in design).
Added fragment 08-changelog.md at end of order.txt. Changelog numbers follow commit order (rename was commit 5, soft deletes 6, tagging removal 7, recurring 8, indexes 9), so it differs from the notes' "Request N" numbering. Keep it updated each turn.
