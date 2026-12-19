-- Step 21: Separate business-role authorization from Better Auth organization roles.
-- Every member must have an explicit, consistent business_role in company_member_roles.
-- Missing or mismatched rows fail closed in lookupCompanyMemberStatus.

create table if not exists "company_member_roles" (
  "org_id" text not null references "organization" ("id") on delete cascade,
  "user_id" text not null references "user" ("id") on delete cascade,
  "business_role" text not null check (
    "business_role" in (
      'owner',
      'warehouse_supervisor',
      'warehouse_staff',
      'purchasing_officer',
      'administrator'
    )
  ),
  "updated_by" text not null,
  "created_at" text not null,
  "updated_at" text not null,
  primary key ("org_id", "user_id")
);

create index if not exists "company_member_roles_org_idx"
  on "company_member_roles" ("org_id", "business_role");

create table if not exists "invitation_business_roles" (
  "invitation_id" text not null primary key references "invitation" ("id") on delete cascade,
  "org_id" text not null references "organization" ("id") on delete cascade,
  "business_role" text not null check (
    "business_role" in (
      'warehouse_supervisor',
      'warehouse_staff',
      'purchasing_officer',
      'administrator'
    )
  ),
  "assigned_by" text not null,
  "created_at" text not null
);

create index if not exists "invitation_business_roles_org_idx"
  on "invitation_business_roles" ("org_id");
