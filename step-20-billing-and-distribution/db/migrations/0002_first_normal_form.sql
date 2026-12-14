-- First Normal Form (1NF):
-- Rule: Every column holds one atomic value (no delimited lists or repeating groups),
-- and every row has a unique primary key.
--
-- Columns in staging.flat_sales that break 1NF:
--   product_codes, product_names, category_name, category_tax_rate,
--   catalog_prices, unit_prices, quantities
-- (Four rows pack multiple comma-separated items into single cells, and line_total
-- holds a combined sum across those items.)
--
-- staging.flat_sales is preserved unchanged for compare_designs comparisons.

CREATE TABLE staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_code TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5, 4) NOT NULL CHECK (category_tax_rate >= 0 AND category_tax_rate <= 1),
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, line_number)
);

INSERT INTO staging.sales_1nf (
  org_id,
  order_id,
  line_number,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city,
  product_code,
  product_name,
  category_name,
  category_tax_rate,
  catalog_price,
  unit_price,
  quantity
)
SELECT
  fs.org_id,
  fs.order_id,
  ROW_NUMBER() OVER (
    PARTITION BY fs.org_id, fs.order_id
    ORDER BY fs.row_id ASC, item.item_pos ASC
  )::integer AS line_number,
  fs.order_date,
  fs.order_status,
  fs.customer_id,
  fs.customer_name,
  fs.customer_email,
  fs.customer_city,
  TRIM(item.p_code) AS product_code,
  TRIM(item.p_name) AS product_name,
  TRIM(item.c_name) AS category_name,
  TRIM(item.c_tax)::numeric(5, 4) AS category_tax_rate,
  TRIM(item.cat_price)::numeric(10, 2) AS catalog_price,
  TRIM(item.u_price)::numeric(10, 2) AS unit_price,
  TRIM(item.qty)::integer AS quantity
FROM staging.flat_sales AS fs
CROSS JOIN LATERAL UNNEST(
  STRING_TO_ARRAY(fs.product_codes, ','),
  STRING_TO_ARRAY(fs.product_names, ','),
  STRING_TO_ARRAY(fs.category_name, ','),
  STRING_TO_ARRAY(fs.category_tax_rate, ','),
  STRING_TO_ARRAY(fs.catalog_prices, ','),
  STRING_TO_ARRAY(fs.unit_prices, ','),
  STRING_TO_ARRAY(fs.quantities, ',')
) WITH ORDINALITY AS item (
  p_code,
  p_name,
  c_name,
  c_tax,
  cat_price,
  u_price,
  qty,
  item_pos
);
