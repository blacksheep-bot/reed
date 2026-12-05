## Businesses and practitioners

```sql
CREATE TABLE businesses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        citext NOT NULL,
  timezone    text NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'America/New_York'
  email       citext,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz                     -- soft delete: NULL = live
);
CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name         text NOT NULL,
  email        citext,
  phone        text,
  role         text NOT NULL DEFAULT 'practitioner' CHECK (role IN ('owner','admin','practitioner')),
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (business_id, id)                   -- target for composite FKs
);
CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

CREATE TABLE practitioners_working_hours (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  practitioner_id    uuid NOT NULL,
  weekday   smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
  starts_at time NOT NULL,                   -- local to business timezone
  ends_at   time NOT NULL,
  deleted_at timestamptz,
  CHECK (ends_at > starts_at),
  FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
CREATE INDEX ON practitioners_working_hours (business_id, practitioner_id, weekday);
```
