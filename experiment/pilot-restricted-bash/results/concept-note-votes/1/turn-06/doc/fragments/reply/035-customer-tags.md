## customer tags

Tags are defined per business and attached to customers through a join table, so a business can rename or recolour a tag in one place.

**tags**

| Column | Type | Notes |
|---|---|---|
| id | uuid | PK |
| business_id | uuid | FK businesses, not null |
| name | citext | not null, case-insensitive, unique per business |
| color | text | optional, e.g. `#ff8800` |
| description | text | |
| deleted_at | timestamptz | soft delete |

**customer_tags**

| Column | Type | Notes |
|---|---|---|
| customer_id | uuid | FK customers, not null |
| tag_id | uuid | FK tags, not null |
| business_id | uuid | not null, denormalised for tenant safety |
| tagged_by | uuid | FK practitioners, nullable |
| created_at | timestamptz | not null default now() |

PK is (`customer_id`, `tag_id`).

```sql
alter table tags add constraint tags_name_uq unique (business_id, name);
alter table tags add constraint tags_id_business_uq unique (id, business_id);

-- customers needs unique (id, business_id) as well (see appointments)
alter table customer_tags
  add foreign key (customer_id, business_id) references customers (id, business_id),
  add foreign key (tag_id, business_id) references tags (id, business_id);

-- "all customers with tag X"
create index customer_tags_tag_idx on customer_tags (tag_id, customer_id);
```

Composite FKs mean a customer can't be given another business's tag. Deleting a tag is a soft delete, and the app hides soft-deleted tags. Removing a tag from a customer soft-deletes the `customer_tags` row, and its PK becomes a surrogate `id` (see soft deletes). Hard-deleting a tag (purge) cascades to its `customer_tags` rows.
