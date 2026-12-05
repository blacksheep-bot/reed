# Tags assumptions
- Request: "Add a tagging system so customers can be tagged."
- Assumed: tags are per business (not global), many-to-many via customer_tag_assignments, free-form names (case-insensitive unique), optional color, flat (no hierarchy/categories).
- Originally assumed hard delete of tags/assignments (cascade). Superseded: user asked for soft deletes on everything, so tags and assignments now have deleted_at and no cascade (see 05-soft-delete-audit.md).
- Not decided: tagging other entities (appointments, practitioners), tag limits per customer, auto-tagging rules, whether practitioner roles restrict who can manage tags.
- Not run against a real Postgres; SQL is unverified.
