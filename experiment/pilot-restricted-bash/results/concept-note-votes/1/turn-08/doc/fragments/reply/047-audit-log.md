## audit log

One append-only table, filled by a row-level trigger on every table above, so nothing the app does can skip it.

**audit_log**

| Column | Type | Notes |
|---|---|---|
| id | bigint | PK, generated always as identity |
| occurred_at | timestamptz | not null default now() |
| business_id | uuid | not null; for `businesses` rows it is the row's own id. No FK, so entries outlive purged tenants |
| table_name | text | not null |
| row_pk | jsonb | not null, e.g. `{"id": "..."}` |
| action | text | check in (`insert`,`update`,`soft_delete`,`restore`,`hard_delete`) |
| changed_columns | text[] | for updates, which columns changed |
| old_data | jsonb | row before, null on insert |
| new_data | jsonb | row after, null on hard delete |
| actor_type | text | check in (`practitioner`,`customer`,`system`,`webhook`) |
| actor_id | uuid | nullable, the practitioner or customer |
| request_id | text | ties together all changes from one request |

The app sets context at the start of each transaction: `select set_config('app.actor_type', 'practitioner', true), set_config('app.actor_id', $1, true), set_config('app.request_id', $2, true);`. Unset means `system`.

```sql
create function audit_trigger() returns trigger language plpgsql as $$
declare
  v_old jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_new jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_row jsonb := coalesce(v_new, v_old);
  v_action text;
  v_changed text[];
begin
  if tg_op = 'INSERT' then v_action := 'insert';
  elsif tg_op = 'DELETE' then v_action := 'hard_delete';
  elsif old.deleted_at is null and new.deleted_at is not null then v_action := 'soft_delete';
  elsif old.deleted_at is not null and new.deleted_at is null then v_action := 'restore';
  else v_action := 'update';
  end if;

  if tg_op = 'UPDATE' then
    select array_agg(n.key) into v_changed
    from jsonb_each(v_new) n
    where v_old -> n.key is distinct from n.value and n.key <> 'updated_at';
    if v_changed is null then return null; end if;  -- no-op update
  end if;

  insert into audit_log (business_id, table_name, row_pk, action, changed_columns,
                         old_data, new_data, actor_type, actor_id, request_id)
  values (
    coalesce((v_row ->> 'business_id')::uuid, (v_row ->> 'id')::uuid),
    tg_table_name,
    (select jsonb_object_agg(k, v_row -> k) from unnest(tg_argv) k),  -- pk columns
    v_action, v_changed, v_old, v_new,
    coalesce(nullif(current_setting('app.actor_type', true), ''), 'system'),
    nullif(current_setting('app.actor_id', true), '')::uuid,
    nullif(current_setting('app.request_id', true), '')
  );
  return null;
end $$;

create trigger customers_audit after insert or update or delete on customers
  for each row execute function audit_trigger('id');
-- repeat for every table (join tables use their surrogate id, see soft deletes)

-- append-only
revoke update, delete, truncate on audit_log from app_role;
create index audit_log_row_idx on audit_log (business_id, table_name, occurred_at desc);
create index audit_log_actor_idx on audit_log (business_id, actor_id, occurred_at desc);
```

Notes:

- **PII:** `old_data`/`new_data` copy customer name, email and phone, which conflicts with erasure. Either drop those keys in the trigger for `customers` (log only `changed_columns`), or have the anonymisation routine also scrub that customer's audit rows. Decide before launch.
- **Volume:** partition `audit_log` by month on `occurred_at` and detach old partitions to cold storage. `payments` and `appointments` give the most rows.
- **Scope:** `audit_log` itself is not audited. Changes made through direct DB access bypass the app context (actor shows as `system`) but are still logged by the trigger.
- **History lookup:** "who cancelled this appointment" is `select * from audit_log where table_name = 'appointments' and row_pk = '{"id": "<id>"}' order by id`.
