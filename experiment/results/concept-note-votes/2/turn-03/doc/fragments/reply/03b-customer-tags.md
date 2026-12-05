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

**customer_tags**

| Column | Type | Notes |
|---|---|---|
| customer_id | bigint | FK → customers, on delete cascade |
| tag_id | bigint | FK → tags, on delete cascade |
| created_at | timestamptz | default `now()` |
| created_by_staff_id | bigint | FK → staff, nullable |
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
  customer_id         bigint NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  tag_id              bigint NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  created_at          timestamptz NOT NULL DEFAULT now(),
  created_by_staff_id bigint REFERENCES staff(id),
  PRIMARY KEY (customer_id, tag_id)
);

-- find all customers with a given tag
CREATE INDEX ON customer_tags (tag_id, customer_id);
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

A customer and a tag must belong to the same business. Enforce it with a trigger on `customer_tags`, or add `business_id` to `customer_tags` with composite FKs to `(business_id, id)` on both `customers` and `tags`. The second option needs a `UNIQUE (business_id, id)` on `customers`.
