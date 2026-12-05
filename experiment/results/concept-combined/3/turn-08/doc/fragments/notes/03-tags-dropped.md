# Tags dropped
- User first asked for a customer tagging system, then said "drop the tagging system, we're not doing that."
- Removed customer_tags and customer_tag_assignments everywhere (reply sections, tenancy table/RLS list, soft-delete rules, audit examples, rationale).
- Join-table examples now use practitioner_services; the SET NULL caveat now cites refunds.created_by_practitioner_id.
- Table count is now 11. Don't re-add tags unless asked.
