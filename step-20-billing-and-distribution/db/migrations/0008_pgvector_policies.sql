-- Step 08: Enable pgvector, add tenant-scoped policy_documents and policy_passages,
-- extend products with plain-sentence descriptions and description_embedding vector(1024),
-- and enforce FORCE ROW LEVEL SECURITY + TRUNCATE revocation across all tenant databases.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL CHECK (length(trim(document_id)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line >= 1),
  content TEXT NOT NULL CHECK (length(trim(content)) > 0),
  embedding vector(1024) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Backfill one plain sentence per sample product for org_demo_stockroom under FORCE RLS.
DO $$
BEGIN
  PERFORM set_config('app.tenant_id', 'org_demo_stockroom', true);

  UPDATE public.products
  SET description = CASE sku
    WHEN 'SKU-101' THEN 'Aged long-grain aromatic basmati rice packed in 25 kg wholesale sacks for restaurants and grocers.'
    WHEN 'SKU-102' THEN 'Stone-milled whole wheat atta flour in 50 kg commercial bakery and retail bags.'
    WHEN 'SKU-103' THEN 'Fine crystal refined white cane sugar in moisture-sealed 50 kg bulk bags.'
    WHEN 'SKU-104' THEN 'Cholesterol-free refined vegetable cooking oil in heavy-duty 16-liter tin canisters.'
    WHEN 'SKU-105' THEN 'Rich hydrogenated banaspati cooking ghee in 16 kg foodservice and bakery tins.'
    WHEN 'SKU-106' THEN 'Strong CTC Kenyan-blend black tea leaves in 10 kg bulk cartons for chai shops and canteens.'
    WHEN 'SKU-107' THEN 'Freeze-dried spray-granulated instant coffee jars packed as a 24-jar wholesale case.'
    WHEN 'SKU-108' THEN 'Purified bottled spring mineral water sold in shrink-wrapped cases of twenty-four 500 ml bottles.'
    WHEN 'SKU-109' THEN 'Double-wall corrugated cardboard shipping cartons sold in bundles of 50 flat-packed boxes.'
    WHEN 'SKU-110' THEN 'High-tack clear acrylic BOPP carton sealing tape sold in 36-roll warehouse cases.'
    WHEN 'SKU-999' THEN 'Insulated cold-chain thermal box engineered for keeping vaccines, biologics, and temperature-sensitive pharmaceuticals chilled during transit.'
    ELSE description
  END
  WHERE org_id = 'org_demo_stockroom';

  PERFORM set_config('app.tenant_id', '', true);
END
$$;

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.policy_documents;
CREATE POLICY tenant_isolation_policy ON public.policy_documents
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.policy_passages;
CREATE POLICY tenant_isolation_policy ON public.policy_passages
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.policy_documents,
     public.policy_passages
  TO stockroom_connector;

REVOKE TRUNCATE ON
  public.policy_documents,
  public.policy_passages
FROM PUBLIC, stockroom_connector, neondb_owner;
