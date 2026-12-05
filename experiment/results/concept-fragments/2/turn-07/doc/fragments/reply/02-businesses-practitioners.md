## Businesses and practitioners

```sql
CREATE TABLE businesses (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name        text        NOT NULL,
    slug        citext      NOT NULL,
    timezone    text        NOT NULL DEFAULT 'UTC',   -- IANA name, e.g. 'Europe/Berlin'
    email       citext,
    phone       text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    deleted_at  timestamptz
);
CREATE UNIQUE INDEX businesses_slug_live ON businesses (slug) WHERE deleted_at IS NULL;

CREATE TABLE practitioners (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid        NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name         text        NOT NULL,
    email        citext      NOT NULL,
    phone        text,
    role         text        NOT NULL DEFAULT 'provider'
                 CHECK (role IN ('owner','admin','provider')),
    is_bookable  boolean     NOT NULL DEFAULT true,   -- shows up in the booking flow
    active       boolean     NOT NULL DEFAULT true,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    deleted_at   timestamptz,
    UNIQUE (business_id, id)                          -- target for composite FKs
);
CREATE UNIQUE INDEX practitioners_email_live ON practitioners (business_id, email) WHERE deleted_at IS NULL;

CREATE TABLE practitioner_working_hours (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid     NOT NULL,
    practitioner_id     uuid     NOT NULL,
    weekday      smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),  -- 0 = Sunday
    start_time   time     NOT NULL,
    end_time     time     NOT NULL,
    deleted_at   timestamptz,
    CHECK (end_time > start_time),
    FOREIGN KEY (business_id, practitioner_id) REFERENCES practitioners(business_id, id) ON DELETE CASCADE
);
CREATE INDEX ON practitioner_working_hours (business_id, practitioner_id, weekday);
```
