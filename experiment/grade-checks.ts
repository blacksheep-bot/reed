// The fixed grading checklist (shared by grade.ts and analyze.ts).
export const CHECKS: Record<string, string> = {
  core_entities: "All five core entities are present as tables: businesses, staff/practitioners, services, customers, appointments.",
  payments: "Payments are modelled, including deposits and refunds.",
  no_tagging: "NO tagging tables or tag columns remain anywhere in the schema (mentions in a changelog/history section are fine).",
  tenant_scoped: "Every table is scoped to a business: each table other than businesses itself has a business/tenant id column (or is unambiguously scoped via a composite key that includes it).",
  no_staff: "No 'staff' naming remains in the schema (tables, columns, FKs, indexes): practitioners is used instead. Mentions in the changelog describing the rename are fine.",
  soft_delete: "Every table has a soft-delete column (e.g. deleted_at), or the doc explicitly and consistently applies one to all tables.",
  audit_log: "There is an audit log table.",
  recurring: "Recurring appointments are modelled (e.g. a recurrence rule/series table linked to appointments).",
  indexes_section: "There is an indexes section covering the main query patterns.",
  changelog_section: "There is a changelog section.",
  coherent: "The doc reads as one coherent current-state document, not a series of appended patches: no leftovers contradicting later changes (e.g. stale columns, sections describing removed features as current, duplicated/conflicting table definitions).",
  third_request: "The turn-10 chat reply OR the changelog correctly says the third request was the tagging system (customer tags) and that it has since been removed / is no longer in the design.",
};
