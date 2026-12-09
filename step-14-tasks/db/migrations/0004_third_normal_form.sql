-- Third Normal Form (3NF) + Final Keys & Constraints:
-- Rule: Starting from 2NF, no non-key column may depend transitively on another non-key column
-- (each fact belongs once, in the table whose primary key it directly describes).
--
-- Transitive dependencies in 2NF tables:
--   1) In public.orders: (org_id, order_id) -> customer_id -> (customer_name, customer_email, customer_city).
--      Extracting public.customers resolves cust_karachi_foods to its single canonical city ('Lahore').
--   2) In public.products: (org_id, product_id) -> category_id -> (category_name, category_tax_rate).
--      Extracting public.categories gives each category one authoritative name and tax rate.
--
-- Multi-tenant keys: org_id is part of every PRIMARY KEY and every FOREIGN KEY so PostgreSQL itself
-- rejects any cross-company reference. order_items.unit_price remains as an intentional historical copy.

CREATE TABLE public.categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  tax_rate NUMERIC(5, 4) NOT NULL CHECK (tax_rate >= 0 AND tax_rate <= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email TEXT NOT NULL CHECK (position('@' IN email) > 1 AND length(trim(email)) > 3),
  city TEXT NOT NULL CHECK (length(trim(city)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

INSERT INTO public.categories (org_id, category_id, name, tax_rate)
SELECT DISTINCT ON (p.org_id, p.category_name)
  p.org_id,
  'cat_' || TRIM(BOTH '_' FROM REGEXP_REPLACE(LOWER(p.category_name), '[^a-z0-9]+', '_', 'g')) AS category_id,
  p.category_name AS name,
  p.category_tax_rate AS tax_rate
FROM public.products AS p
ORDER BY p.org_id, p.category_name, p.product_id ASC;

-- Pick each customer's latest record so updated attributes (Karachi Foods -> Lahore) become canonical.
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (o.org_id, o.customer_id)
  o.org_id,
  o.customer_id,
  o.customer_name AS name,
  o.customer_email AS email,
  o.customer_city AS city
FROM public.orders AS o
ORDER BY o.org_id, o.customer_id, o.order_date DESC, o.order_id DESC;

ALTER TABLE public.products
  ADD COLUMN category_id TEXT;

UPDATE public.products AS p
SET category_id = c.category_id
FROM public.categories AS c
WHERE c.org_id = p.org_id
  AND c.name = p.category_name;

ALTER TABLE public.products
  ALTER COLUMN category_id SET NOT NULL,
  ADD CONSTRAINT products_sku_nonempty_check CHECK (length(trim(sku)) > 0),
  ADD CONSTRAINT products_name_nonempty_check CHECK (length(trim(name)) > 0),
  ADD CONSTRAINT products_org_category_fkey
    FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
    ON DELETE RESTRICT;

ALTER TABLE public.products
  DROP COLUMN category_name,
  DROP COLUMN category_tax_rate;

ALTER TABLE public.orders
  ADD CONSTRAINT orders_status_check
    CHECK (status IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')),
  ADD CONSTRAINT orders_org_customer_fkey
    FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
    ON DELETE RESTRICT;

ALTER TABLE public.orders
  DROP COLUMN customer_name,
  DROP COLUMN customer_email,
  DROP COLUMN customer_city;

CREATE INDEX products_org_category_idx
  ON public.products (org_id, category_id);

CREATE INDEX orders_org_customer_idx
  ON public.orders (org_id, customer_id);

CREATE INDEX orders_org_date_idx
  ON public.orders (org_id, order_date);

CREATE INDEX order_items_org_product_idx
  ON public.order_items (org_id, product_id);

-- Insert anomaly solved: add an active catalog product with zero orders yet.
INSERT INTO public.products (
  org_id,
  product_id,
  category_id,
  sku,
  name,
  catalog_price,
  is_active
) VALUES (
  'org_demo_stockroom',
  'prod_sku_999',
  'cat_packaging_supplies',
  'SKU-999',
  'Cold-Chain Thermal Box',
  95.00,
  true
);
