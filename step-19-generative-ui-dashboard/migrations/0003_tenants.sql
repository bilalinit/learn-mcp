create table if not exists "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  "db_binding_name" text not null default 'HYPERDRIVE' check ("db_binding_name" in ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  "created_at" date not null,
  "updated_at" date not null
);

insert into "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
select o."id", 'shared', 'HYPERDRIVE', o."createdAt", o."createdAt"
from "organization" o
where not exists (
  select 1 from "tenants" t where t."org_id" = o."id"
);
