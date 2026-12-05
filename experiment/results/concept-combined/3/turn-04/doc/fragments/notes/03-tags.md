# Tags assumptions
- Request: "Add a tagging system so customers can be tagged."
- Assumed: tags are per business (not global), many-to-many via customer_tag_assignments, free-form names (case-insensitive unique), optional color, flat (no hierarchy/categories).
- Assumed hard delete of tags/assignments (cascade); no soft delete since tags carry no money/history.
- Not decided: tagging other entities (appointments, staff), tag limits per customer, auto-tagging rules, whether staff roles restrict who can manage tags.
- Not run against a real Postgres; SQL is unverified.
