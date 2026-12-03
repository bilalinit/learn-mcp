Live URL: https://learn-mcp-step-05.ahmedbilalyt20.workers.dev/mcp

Done when: Stockroom's sales data lives in normalized Neon Postgres tables, the three new read-only sales tools (plus who_am_i and list_company_members) answer questions only for the signed-in company in Claude and ChatGPT, and all tests pass against a real Postgres database.

By the end I want to understand: what 1NF, 2NF, and 3NF are in a real database, which bugs each rule prevents, and when it makes sense to keep a copy like unit_price on order_items on purpose.

---

## What I Built

Stockroom outgrew simple notes, so I moved business data into Neon Postgres while keeping sign-in and company accounts in Cloudflare D1. I replaced the old KV notes tools with three read-only sales tools (schema inspection, ten preset business questions, and a comparison against the old spreadsheet) while keeping the identity tools from Step 4.

## From a Messy Spreadsheet to 3NF

We started by loading a year of sample sales into one flat spreadsheet table. Every row repeated customer and product details, and some rows even packed two products into a single cell. That setup broke in three ways:

- **Update problem:** Karachi Foods had its city changed on newer orders, so half the sheet said Karachi and half said Lahore.
- **Insert problem:** You could not add a brand-new product to the catalog until someone bought it.
- **Delete problem:** Deleting the only order for a specialty product wiped out that customer and product completely.

Here is how each normal form fixed it one step at a time:

1. **1NF (one value per cell):** Split the rows that packed multiple products into one cell so each row represents a single item line.
2. **2NF (depend on the whole key):** Separated order details, products, and individual order line items into their own tables so product names or order dates do not repeat across every line.
3. **3NF (no facts hanging off non-keys):** Pulled customer details out of orders and category details out of products into `customers` and `categories`, giving Karachi Foods one single city (Lahore) and letting new products like `SKU-999` exist with zero orders.

**One copy kept on purpose:** We kept `unit_price` on each order line instead of relying only on `catalog_price` in `products`. When flour went from $42 to $45, keeping `unit_price` protected old invoices from changing when the catalog price went up.

## ER Diagram

```mermaid
erDiagram
  CATEGORIES ||--o{ PRODUCTS : has
  CUSTOMERS ||--o{ ORDERS : places
  ORDERS ||--|{ ORDER_ITEMS : contains
  PRODUCTS ||--o{ ORDER_ITEMS : includes

  CATEGORIES {
    text org_id PK
    text category_id PK
    text name
    numeric tax_rate
  }
  CUSTOMERS {
    text org_id PK
    text customer_id PK
    text name
    text email
    text city
  }
  PRODUCTS {
    text org_id PK
    text product_id PK
    text category_id FK
    text sku
    text name
    numeric catalog_price
    boolean is_active
  }
  ORDERS {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
    text status
  }
  ORDER_ITEMS {
    text org_id PK
    text order_id PK,FK
    integer line_number PK
    text product_id FK
    integer quantity
    numeric unit_price
  }
```

## Key Choices

- **Separate Neon `test` branch instead of local Docker:** Since I do not have Docker installed locally, I chose a dedicated `test` branch on Neon so automated tests still run against real Postgres rather than local containers or mocks.
- **Keeping `who_am_i` and `list_company_members`:** Step 5 only required retiring the old KV notes tools, so I chose to keep both company identity tools active to make verifying my active company and seeding data much smoother.
- **Showing newest months first and tightening tool inputs after review:** An independent review caught that `monthly_revenue` cut off recent months when capped at 10 rows and silently ignored unrecognized keys, so I changed it to show the latest months with full-period totals and reject unexpected arguments cleanly.

## Key Takeaways

- Seeing update, insert, and delete failures happen on a flat table makes normalization click much faster than memorizing textbook rules.
- Breaking 3NF on purpose for historical prices (`unit_price`) is important whenever real receipts need to stay frozen after prices change.
- Tested live in both Claude and ChatGPT (`claude.png`, `claude-2.png`, `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`), where both clients gave matching totals and caught the Karachi/Lahore conflict.

## Reflection

- **Learned:** Why sign-in stays in D1 (SQLite) while business sales data belongs in Neon Postgres, along with 1NF, 2NF, 3NF, and keeping historical prices frozen on order items.
- **Hard:** Explaining the data normalization forms in my own words was hard at first, especially telling 2NF apart from 3NF and seeing how composite foreign keys separate companies. To get past it, I watched a YouTube video on normalization and used LLMs to walk through each step until it made sense.
- **Next on my own:** Look up what 4NF and 5NF do beyond 3NF, and read about Cloudflare Hyperdrive and Postgres Row-Level Security in the Neon and Cloudflare docs before Step 06.
