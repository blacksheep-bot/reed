## Customer tags

Tags are defined per business, then attached to customers through a join table.

**tags**

| Column | Type | Notes |
|---|---|---|
| id | bigint generated always as identity | PK |
| business_id | bigint | FK → businesses, not null |
| name | citext | not null, unique per business |
| color | text | optional, e.g. `#ff8800` |
| created_at | timestamptz | default `now()` |
| | | UNIQUE (business_id, id) |

**customer_tags**

| Column | Type | Notes |
|---|---|---|
| business_id | bigint | FK → businesses, not null |
| customer_id | bigint | FK (business_id, customer_id) → customers (business_id, id), on delete cascade |
| tag_id | bigint | FK (business_id, tag_id) → tags (business_id, id), on delete cascade |
| created_at | timestamptz | default `now()` |
| created_by_practitioner_id | bigint | FK (business_id, created_by_practitioner_id) → practitioners (business_id, id), nullable |
| | | PK (customer_id, tag_id) |

```sql
CREATE TABLE tags (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id bigint NOT NULL REFERENCES businesses(id),
  name        citext NOT NULL,
  color       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, name),
  UNIQUE (business_id, id)
);

CREATE TABLE customer_tags (
  business_id         bigint NOT NULL REFERENCES businesses(id),
  customer_id         bigint NOT NULL,
  tag_id              bigint NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  created_by_practitioner_id bigint,
  PRIMARY KEY (customer_id, tag_id),
  FOREIGN KEY (business_id, customer_id) REFERENCES customers (business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, tag_id)      REFERENCES tags (business_id, id)      ON DELETE CASCADE,
  FOREIGN KEY (business_id, created_by_practitioner_id) REFERENCES practitioners (business_id, id)
);

-- find all customers with a given tag
CREATE INDEX ON customer_tags (business_id, tag_id, customer_id);
```

Find customers who have both `vip` and `allergy`:

```sql
SELECT c.*
FROM customers c
JOIN customer_tags ct ON ct.customer_id = c.id
JOIN tags t ON t.id = ct.tag_id
WHERE c.business_id = $1 AND t.name IN ('vip', 'allergy')
GROUP BY c.id
HAVING count(*) = 2;
```

A customer and a tag are guaranteed to belong to the same business by the composite FKs above, so no trigger is needed.
