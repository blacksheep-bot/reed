# Notes
- Task: Postgres schema for bookings app (businesses, practitioners, services, customers, appointments) + short rationale.
- Assumptions: single-location businesses, multi-tenant by business_id, no auth/user tables.
- Payments added: deposit_cents on services/appointments, payments + refunds tables (provider-agnostic, provider_ref/idempotency unique). Assumed deposit-only (no full-balance/tips/invoices). Refund-total limit left to trigger/app code, not written.
- Added beyond request: practitioner_services, practitioner_working_hours, practitioner_time_off (needed for availability).
- SQL not executed against a live Postgres; written from knowledge (needs btree_gist, citext).
- Possible follow-ups: locations, RLS policies, reminders, refund-limit trigger, cancellation-policy rules for auto-refund.
- Multi-tenant pass: added business_id + composite FK to practitioner_working_hours and practitioner_time_off; added missing UNIQUE (business_id, id) on appointments (payments FK needed it). All other tables already scoped. RLS policies not written yet (next step if wanted).
- Soft delete + audit pass: deleted_at on all 12 tables; UNIQUEs on slug/email/tag name -> partial unique indexes; exclusion constraint also excludes deleted; provider_ref/idempotency_key left globally unique. Hard DELETE blocked by trigger (app.allow_purge override). audit_log (jsonb old/new, actor via app.actor GUC, append-only, trigger attached via DO loop). No cascade on soft delete (app must do it). Not executed against live Postgres. Open: GDPR scrubbing of audit PII, audit partitioning, *_live views/RLS, whether payments/refunds should really be soft-deletable.
- Tags added: tags + customer_tags (customers only; free-form per-business, optional color). Could extend to appointments via same pattern.
