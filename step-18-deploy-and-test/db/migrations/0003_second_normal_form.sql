-- Second Normal Form (2NF):
-- Rule: Starting from 1NF, every non-key column in a table with a composite primary key
-- must depend on the WHOLE primary key, not only part of it.
--
-- Partial dependencies in staging.sales_1nf (PK = (org_id, order_id, line_number)):
--   1) order_date, order_status, customer_id, customer_name, customer_email, customer_city
--      depend only on (org_id, order_id), not on line_number -> moved to public.orders.
--   2) product_name, catalog_price, category_name, category_tax_rate
--      depend only on (org_id, product_id), not on (order_id, line_number) -> moved to public.products.
--   3) quantity and unit_price depend on the full key (org_id, order_id, line_number) -> stay in public.order_items.
--
-- Intentional copy on purpose:
--   order_items.unit_price stays on each order line (even though catalog_price lives on products)
--   because products.catalog_price holds the current catalog price (e.g. 45.00 for SKU-102),
--   while order_items.unit_price preserves the historical price paid at sale time (42.00 on early
--   SKU-102 orders vs 45.00 from June onward).

CREATE TABLE public.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE public.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5, 4) NOT NULL CHECK (category_tax_rate >= 0 AND category_tax_rate <= 1),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku)
);

CREATE TABLE public.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON DELETE RESTRICT
);

INSERT INTO public.orders (
  org_id,
  order_id,
  order_date,
  status,
  customer_id,
  customer_name,
  customer_email,
  customer_city
)
SELECT DISTINCT ON (s.org_id, s.order_id)
  s.org_id,
  s.order_id,
  s.order_date,
  s.order_status,
  s.customer_id,
  s.customer_name,
  s.customer_email,
  s.customer_city
FROM staging.sales_1nf AS s
ORDER BY s.org_id, s.order_id, s.line_number ASC;

INSERT INTO public.products (
  org_id,
  product_id,
  sku,
  name,
  catalog_price,
  category_name,
  category_tax_rate
)
SELECT DISTINCT ON (s.org_id, s.product_code)
  s.org_id,
  'prod_' || REPLACE(LOWER(s.product_code), '-', '_') AS product_id,
  s.product_code AS sku,
  s.product_name AS name,
  s.catalog_price,
  s.category_name,
  s.category_tax_rate
FROM staging.sales_1nf AS s
ORDER BY s.org_id, s.product_code, s.order_date DESC, s.line_number DESC;

INSERT INTO public.order_items (
  org_id,
  order_id,
  line_number,
  product_id,
  quantity,
  unit_price
)
SELECT
  s.org_id,
  s.order_id,
  s.line_number,
  'prod_' || REPLACE(LOWER(s.product_code), '-', '_') AS product_id,
  s.quantity,
  s.unit_price
FROM staging.sales_1nf AS s;
