-- Stage 0 (Unnormalized): flat sales spreadsheet imported into staging.flat_sales.
-- Every row mixes order, customer, product, and category facts and packs several
-- multi-product orders into comma-delimited cells, causing 1NF/2NF/3NF anomalies.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id SERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_codes TEXT NOT NULL,
  product_names TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate TEXT NOT NULL,
  catalog_prices TEXT NOT NULL,
  unit_prices TEXT NOT NULL,
  quantities TEXT NOT NULL,
  line_total NUMERIC(10, 2) NOT NULL
);

CREATE INDEX staging_flat_sales_org_order_idx
  ON staging.flat_sales (org_id, order_id);

INSERT INTO staging.flat_sales (
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city,
  product_codes,
  product_names,
  category_name,
  category_tax_rate,
  catalog_prices,
  unit_prices,
  quantities,
  line_total
) VALUES
  -- 2025-12
  ('org_demo_stockroom', 'ord_2025_001', '2025-12-05', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'SKU-101', 'Basmati Rice 25kg', 'Dry Staples', '0.0500', '38.00', '38.00', '10', 380.00),
  ('org_demo_stockroom', 'ord_2025_002', '2025-12-12', 'delivered', 'cust_lahore_mart', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'SKU-102', 'Whole Wheat Flour 50kg', 'Dry Staples', '0.0500', '42.00', '42.00', '8', 336.00),
  ('org_demo_stockroom', 'ord_2025_003', '2025-12-22', 'delivered', 'cust_islamabad_fresh', 'Islamabad Fresh', 'procurement@isbfresh.example', 'Islamabad', 'SKU-104', 'Cooking Oil 16L', 'Cooking Oils', '0.0800', '29.50', '29.50', '12', 354.00),

  -- 2026-01 (includes 1NF multi-product cell #1: ord_2026_005)
  ('org_demo_stockroom', 'ord_2026_004', '2026-01-07', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'SKU-103', 'Refined Sugar 50kg', 'Dry Staples', '0.0500', '48.00', '48.00', '5', 240.00),
  ('org_demo_stockroom', 'ord_2026_005', '2026-01-18', 'delivered', 'cust_lahore_mart', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'SKU-101, SKU-104', 'Basmati Rice 25kg, Cooking Oil 16L', 'Dry Staples, Cooking Oils', '0.0500, 0.0800', '38.00, 29.50', '38.00, 29.50', '5, 4', 308.00),
  ('org_demo_stockroom', 'ord_2026_006', '2026-01-25', 'delivered', 'cust_multan_wholesale', 'Multan Wholesale', 'desk@multanwholesale.example', 'Multan', 'SKU-105', 'Banaspati Ghee 16kg', 'Cooking Oils', '0.0800', '34.00', '34.00', '6', 204.00),
  ('org_demo_stockroom', 'ord_2026_007', '2026-01-29', 'delivered', 'cust_peshawar_supply', 'Peshawar Supply', 'accounts@peshawarsupply.example', 'Peshawar', 'SKU-106', 'Black Tea Leaf 10kg', 'Beverages', '0.1200', '52.00', '52.00', '4', 208.00),

  -- 2026-02 (includes two-line order ord_2026_008)
  ('org_demo_stockroom', 'ord_2026_008', '2026-02-04', 'delivered', 'cust_islamabad_fresh', 'Islamabad Fresh', 'procurement@isbfresh.example', 'Islamabad', 'SKU-107', 'Instant Coffee Case', 'Beverages', '0.1200', '64.00', '64.00', '3', 192.00),
  ('org_demo_stockroom', 'ord_2026_008', '2026-02-04', 'delivered', 'cust_islamabad_fresh', 'Islamabad Fresh', 'procurement@isbfresh.example', 'Islamabad', 'SKU-108', 'Mineral Water 24-Pack', 'Beverages', '0.1200', '8.50', '8.50', '25', 212.50),
  ('org_demo_stockroom', 'ord_2026_009', '2026-02-19', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'SKU-102', 'Whole Wheat Flour 50kg', 'Dry Staples', '0.0500', '42.00', '42.00', '10', 420.00),

  -- 2026-03 (includes drifted category_name 'Pantry' on ord_2026_012)
  ('org_demo_stockroom', 'ord_2026_010', '2026-03-03', 'delivered', 'cust_multan_wholesale', 'Multan Wholesale', 'desk@multanwholesale.example', 'Multan', 'SKU-101', 'Basmati Rice 25kg', 'Dry Staples', '0.0500', '38.00', '38.00', '12', 456.00),
  ('org_demo_stockroom', 'ord_2026_011', '2026-03-14', 'delivered', 'cust_peshawar_supply', 'Peshawar Supply', 'accounts@peshawarsupply.example', 'Peshawar', 'SKU-109', 'Corrugated Cartons (50)', 'Packaging Supplies', '0.1500', '22.00', '22.00', '10', 220.00),
  ('org_demo_stockroom', 'ord_2026_012', '2026-03-26', 'cancelled', 'cust_lahore_mart', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'SKU-103', 'Refined Sugar 50kg', 'Pantry', '0.0500', '48.00', '48.00', '4', 192.00),

  -- 2026-04 (includes 1NF multi-product cell #2: ord_2026_014; one-time customer Faisalabad Cash & Carry)
  ('org_demo_stockroom', 'ord_2026_013', '2026-04-02', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'SKU-104', 'Cooking Oil 16L', 'Cooking Oils', '0.0800', '29.50', '29.50', '8', 236.00),
  ('org_demo_stockroom', 'ord_2026_014', '2026-04-09', 'delivered', 'cust_islamabad_fresh', 'Islamabad Fresh', 'procurement@isbfresh.example', 'Islamabad', 'SKU-106, SKU-108', 'Black Tea Leaf 10kg, Mineral Water 24-Pack', 'Beverages, Beverages', '0.1200, 0.1200', '52.00, 8.50', '52.00, 8.50', '3, 20', 326.00),
  ('org_demo_stockroom', 'ord_2026_015', '2026-04-21', 'delivered', 'cust_faisalabad_cash', 'Faisalabad Cash & Carry', 'supply@faisalabadcc.example', 'Faisalabad', 'SKU-102', 'Whole Wheat Flour 50kg', 'Dry Staples', '0.0500', '42.00', '42.00', '5', 210.00),

  -- 2026-05
  ('org_demo_stockroom', 'ord_2026_016', '2026-05-05', 'delivered', 'cust_multan_wholesale', 'Multan Wholesale', 'desk@multanwholesale.example', 'Multan', 'SKU-105', 'Banaspati Ghee 16kg', 'Cooking Oils', '0.0800', '34.00', '34.00', '7', 238.00),
  ('org_demo_stockroom', 'ord_2026_017', '2026-05-16', 'delivered', 'cust_peshawar_supply', 'Peshawar Supply', 'accounts@peshawarsupply.example', 'Peshawar', 'SKU-110', 'Packing Tape Roll (36)', 'Packaging Supplies', '0.1500', '19.00', '19.00', '8', 152.00),
  ('org_demo_stockroom', 'ord_2026_018', '2026-05-27', 'delivered', 'cust_lahore_mart', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'SKU-101', 'Basmati Rice 25kg', 'Dry Staples', '0.0500', '38.00', '38.00', '9', 342.00),

  -- 2026-06 (Karachi Foods city updated to 'Lahore' on new rows only; SKU-102 price rises 42.00 -> 45.00)
  ('org_demo_stockroom', 'ord_2026_019', '2026-06-03', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'orders@karachifoods.example', 'Lahore', 'SKU-102', 'Whole Wheat Flour 50kg', 'Dry Staples', '0.0500', '45.00', '45.00', '10', 450.00),
  ('org_demo_stockroom', 'ord_2026_019', '2026-06-03', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'orders@karachifoods.example', 'Lahore', 'SKU-104', 'Cooking Oil 16L', 'Cooking Oils', '0.0800', '29.50', '29.50', '6', 177.00),
  ('org_demo_stockroom', 'ord_2026_020', '2026-06-14', 'delivered', 'cust_islamabad_fresh', 'Islamabad Fresh', 'procurement@isbfresh.example', 'Islamabad', 'SKU-103', 'Refined Sugar 50kg', 'Dry Staples', '0.0500', '48.00', '48.00', '7', 336.00),
  ('org_demo_stockroom', 'ord_2026_021', '2026-06-25', 'delivered', 'cust_multan_wholesale', 'Multan Wholesale', 'desk@multanwholesale.example', 'Multan', 'SKU-107', 'Instant Coffee Case', 'Beverages', '0.1200', '64.00', '64.00', '4', 256.00),

  -- 2026-07 (includes 1NF multi-product cell #3: ord_2026_023)
  ('org_demo_stockroom', 'ord_2026_022', '2026-07-08', 'delivered', 'cust_peshawar_supply', 'Peshawar Supply', 'accounts@peshawarsupply.example', 'Peshawar', 'SKU-101', 'Basmati Rice 25kg', 'Dry Staples', '0.0500', '38.00', '38.00', '11', 418.00),
  ('org_demo_stockroom', 'ord_2026_023', '2026-07-14', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'orders@karachifoods.example', 'Lahore', 'SKU-102, SKU-109', 'Whole Wheat Flour 50kg, Corrugated Cartons (50)', 'Dry Staples, Packaging Supplies', '0.0500, 0.1500', '45.00, 22.00', '45.00, 22.00', '6, 5', 380.00),
  ('org_demo_stockroom', 'ord_2026_024', '2026-07-28', 'delivered', 'cust_lahore_mart', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'SKU-106', 'Black Tea Leaf 10kg', 'Beverages', '0.1200', '52.00', '52.00', '5', 260.00),

  -- 2026-08
  ('org_demo_stockroom', 'ord_2026_025', '2026-08-06', 'delivered', 'cust_islamabad_fresh', 'Islamabad Fresh', 'procurement@isbfresh.example', 'Islamabad', 'SKU-105', 'Banaspati Ghee 16kg', 'Cooking Oils', '0.0800', '34.00', '34.00', '9', 306.00),
  ('org_demo_stockroom', 'ord_2026_026', '2026-08-18', 'delivered', 'cust_multan_wholesale', 'Multan Wholesale', 'desk@multanwholesale.example', 'Multan', 'SKU-102', 'Whole Wheat Flour 50kg', 'Dry Staples', '0.0500', '45.00', '45.00', '8', 360.00),
  ('org_demo_stockroom', 'ord_2026_027', '2026-08-29', 'delivered', 'cust_lahore_mart', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'SKU-108', 'Mineral Water 24-Pack', 'Beverages', '0.1200', '8.50', '8.50', '30', 255.00),

  -- 2026-09 (includes two-line order ord_2026_029)
  ('org_demo_stockroom', 'ord_2026_028', '2026-09-04', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'orders@karachifoods.example', 'Lahore', 'SKU-101', 'Basmati Rice 25kg', 'Dry Staples', '0.0500', '38.00', '38.00', '14', 532.00),
  ('org_demo_stockroom', 'ord_2026_029', '2026-09-15', 'delivered', 'cust_peshawar_supply', 'Peshawar Supply', 'accounts@peshawarsupply.example', 'Peshawar', 'SKU-104', 'Cooking Oil 16L', 'Cooking Oils', '0.0800', '29.50', '29.50', '10', 295.00),
  ('org_demo_stockroom', 'ord_2026_029', '2026-09-15', 'delivered', 'cust_peshawar_supply', 'Peshawar Supply', 'accounts@peshawarsupply.example', 'Peshawar', 'SKU-110', 'Packing Tape Roll (36)', 'Packaging Supplies', '0.1500', '19.00', '19.00', '4', 76.00),
  ('org_demo_stockroom', 'ord_2026_030', '2026-09-24', 'delivered', 'cust_islamabad_fresh', 'Islamabad Fresh', 'procurement@isbfresh.example', 'Islamabad', 'SKU-107', 'Instant Coffee Case', 'Beverages', '0.1200', '64.00', '64.00', '5', 320.00),

  -- 2026-10 (includes 1NF multi-product cell #4: ord_2026_031; single-occurrence delete anomaly: ord_2026_034)
  ('org_demo_stockroom', 'ord_2026_031', '2026-10-06', 'shipped', 'cust_multan_wholesale', 'Multan Wholesale', 'desk@multanwholesale.example', 'Multan', 'SKU-105, SKU-110', 'Banaspati Ghee 16kg, Packing Tape Roll (36)', 'Cooking Oils, Packaging Supplies', '0.0800, 0.1500', '34.00, 19.00', '34.00, 19.00', '4, 6', 250.00),
  ('org_demo_stockroom', 'ord_2026_032', '2026-10-14', 'shipped', 'cust_lahore_mart', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'SKU-102', 'Whole Wheat Flour 50kg', 'Dry Staples', '0.0500', '45.00', '45.00', '12', 540.00),
  ('org_demo_stockroom', 'ord_2026_033', '2026-10-21', 'confirmed', 'cust_karachi_foods', 'Karachi Foods', 'orders@karachifoods.example', 'Lahore', 'SKU-103', 'Refined Sugar 50kg', 'Dry Staples', '0.0500', '48.00', '48.00', '6', 288.00),
  ('org_demo_stockroom', 'ord_2026_034', '2026-10-28', 'cancelled', 'cust_quetta_grocers', 'Quetta Grocers', 'owner@quettagrocers.example', 'Quetta', 'SKU-112', 'Saffron Tin 1kg', 'Gourmet Spices', '0.1000', '180.00', '180.00', '2', 360.00),

  -- 2026-11
  ('org_demo_stockroom', 'ord_2026_035', '2026-11-05', 'confirmed', 'cust_islamabad_fresh', 'Islamabad Fresh', 'procurement@isbfresh.example', 'Islamabad', 'SKU-109', 'Corrugated Cartons (50)', 'Packaging Supplies', '0.1500', '22.00', '22.00', '12', 264.00),
  ('org_demo_stockroom', 'ord_2026_036', '2026-11-16', 'pending', 'cust_peshawar_supply', 'Peshawar Supply', 'accounts@peshawarsupply.example', 'Peshawar', 'SKU-106', 'Black Tea Leaf 10kg', 'Beverages', '0.1200', '52.00', '52.00', '6', 312.00),
  ('org_demo_stockroom', 'ord_2026_037', '2026-11-24', 'pending', 'cust_karachi_foods', 'Karachi Foods', 'orders@karachifoods.example', 'Lahore', 'SKU-101', 'Basmati Rice 25kg', 'Dry Staples', '0.0500', '38.00', '38.00', '15', 570.00);
