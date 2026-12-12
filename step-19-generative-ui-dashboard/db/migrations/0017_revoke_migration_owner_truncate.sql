-- RLS does not cover TRUNCATE. Earlier migrations revoke it from the
-- conventional neondb_owner role, but an isolated database can be migrated
-- and owned by a different role. Revoke it from that migration role too.
REVOKE TRUNCATE ON
  public.categories,
  public.company_playbooks,
  public.company_settings,
  public.customers,
  public.policy_documents,
  public.policy_passages,
  public.products,
  public.orders,
  public.order_import_rows,
  public.order_imports,
  public.order_items,
  public.sales_reports,
  public.event_outbox,
  staging.flat_sales,
  staging.sales_1nf
FROM CURRENT_USER;
