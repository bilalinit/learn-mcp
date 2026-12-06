# Retrieval & pgvector Architecture Plan (Step 09 Baseline)

**Status:** Planned & Implemented  
**Product:** Stockroom Sales MCP Server (`learn-mcp-step-09`)  
**Scope:** Tenant-isolated semantic search over sales policies and product descriptions using `pgvector` on Neon and `@cf/baai/bge-m3` on Cloudflare Workers AI.

---

## 1. Why pgvector Inside Neon (Not a Separate Vector DB)

- **Single source of truth & single RLS boundary:** Passages, product descriptions, and their `vector(1024)` embeddings live in the same Neon Postgres tables (`public.policy_documents`, `public.policy_passages`, `public.products`) as orders and settings.
- **Zero extra tenancy surface:** Every search runs inside `forRoutedTenant()` → `forTenant()`, which opens a transaction as `stockroom_connector` (`NOBYPASSRLS`) and runs `SELECT set_config('app.tenant_id', $1, true)` before any `SELECT`, `INSERT`, `UPDATE`, or `DELETE`. Both the shared `neondb` database (`HYPERDRIVE`) and dedicated `neondb_enterprise` database (`HYPERDRIVE_ENTERPRISE`) enforce the exact same `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` policies (`USING` and `WITH CHECK` on `app.tenant_id`) and `REVOKE TRUNCATE`.

---

## 2. Schema & Passage Granularity

1. **One passage per rule:** Policy documents (`discounts.md`, `returns.md`, `credit-terms.md`) are written as numbered rules (one rule per line). Splitting on numbered rule lines gives each row a stable `line` number (`1, 2, 3, ...`) so every returned passage carries an exact citation: `(document_id, line)`.
2. **`public.policy_documents`**
   - Columns: `org_id TEXT NOT NULL`, `document_id TEXT NOT NULL`, `title TEXT NOT NULL`, `updated_by TEXT NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`.
   - Keys: `PRIMARY KEY (org_id, document_id)`.
3. **`public.policy_passages`**
   - Columns: `org_id TEXT NOT NULL`, `document_id TEXT NOT NULL`, `line INTEGER NOT NULL CHECK (line >= 1)`, `content TEXT NOT NULL`, `embedding vector(1024) NOT NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`.
   - Keys: `PRIMARY KEY (org_id, document_id, line)` and `FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE`.
4. **`public.products` extensions**
   - Adds `description TEXT NOT NULL DEFAULT ''` (one plain sentence per sample product, backfilled in `0008_pgvector_policies.sql`) and `description_embedding vector(1024)`.

---

## 3. Embeddings Model, Validation, and Test Embedder

- **Production model:** `@cf/baai/bge-m3` on Cloudflare Workers AI (`env.AI` in the Worker; Cloudflare REST API via `WORKERS_AI_API_TOKEN` in local CLI scripts).
- **Dimensions (`1,024`):** `embed()` validates that every returned vector is an array of exactly `1,024` finite numbers (`Number.isFinite`). Any mismatch throws loudly before touching Postgres.
- **Same-model rule:** Both stored passages/descriptions and incoming search questions MUST be embedded with the same model (`@cf/baai/bge-m3`). Two different models—even with identical `1,024` dimensions—assign unrelated coordinate axes, making cosine similarity meaningless.
- **Deterministic test embedder (`USE_TEST_EMBEDDER=1`):** Selected via environment variable and paired with `remoteBindings: false` in `vitest.config.ts` so `npm test` and CI `npm run eval:retrieval` run offline without Cloudflare credentials or network access. It produces L2-normalized `1,024`-dimension vectors combining semantic concept buckets (covering Stockroom policy and product concepts) with hashed character/word n-grams so semantically related phrasing ranks closely while off-topic questions stay below the abstention threshold.

---

## 4. Cosine Distance, Similarity Threshold, and Abstention

- **Metric:** pgvector cosine distance operator `<=>`. For unit-normalized vectors, `similarity = 1 - (embedding <=> query_vector)` (bounded in `[-1, 1]`, typically `[0, 1]`).
- **Top-K & Threshold:**
  - `search_sales_policy` retrieves the top 3 closest passages ordered by `embedding <=> $query ASC` (`LIMIT 3`) and filters by `POLICY_SIMILARITY_THRESHOLD = 0.56` (tuned against real `@cf/baai/bge-m3` via `evals/retrieval.json`, where answerable queries scored `0.648–0.828` and off-topic queries scored `0.431–0.508`; under the offline test embedder, answerable queries score `>= 0.580` and off-topic queries score `<= 0.065`).
  - If the best passage has `similarity < threshold` (or no passages exist for the company), the tool returns `abstained: true`, `passages: []`, and a message instructing the model to tell the user plainly that the company's policies do not cover the question—never returning the closest unrelated rule.
  - `find_products` searches `products.description_embedding` (plus optional lexical matching when product codes/SKUs are evaluated—see Section 6) scoped to `is_active = true` and the signed-in company, returning `abstained: true` when nothing meets `PRODUCT_SIMILARITY_THRESHOLD`.
  - `add_policy_document` (admin-only, live D1 role re-check) splits the submitted document into one passage per non-empty rule line, validates length/line caps, embeds all passages via `env.AI`, and replaces any previous version of that `document_id` inside one `forRoutedTenant()` transaction.

---

## 5. Two-Company Policy Fixtures & Retrieval Eval (`evals/retrieval.json`)

- **Two distinct companies** with diverging rules so cross-company retrieval differences are testable:
  - Company A (`org_demo_stockroom`, shared tier): discount cap **15%** for new customers (`discounts.md` line 1), **14-day** opened-item return window (`returns.md` line 2), **Net 15** credit terms (`credit-terms.md` line 1).
  - Company B (`org_eval_beta`, enterprise/dedicated tier): lower discount cap **8%** for new customers (`discounts.md` line 1), **30-day** opened-item return window (`returns.md` line 2), **Net 30** credit terms (`credit-terms.md` line 1).
- **`evals/retrieval.json`:** 12 questions (6 per company: 5 answerable questions with expected `documentId` and `line`, and 1 off-topic question expecting `abstain`).
- **`npm run eval:retrieval`:** Reports `found-in-top-3` rate and `correct abstention` rate, failing with exit code 1 on any regression below 100% (`10/10` answerable in top 3 and `2/2` abstentions). Wired into GitHub Actions CI with `USE_TEST_EMBEDDER=1`.

---

## 6. Product-Code Hybrid Search Experiment

- Pure dense embeddings often under-rank exact alphanumeric codes such as `SKU-104`, `SKU-109`, and `SKU-999`.
- Measuring the 3 product-code queries in `evals/retrieval.json` (`"SKU-104"`, `"Need pricing and details for SKU-109"`, `"Check cold box availability for SKU-999"`):
  - **Semantic-only:** `1/3` top-1 (`SKU-104` and `SKU-109` returned `none` above threshold because descriptions describe the item rather than repeating the SKU).
  - **Hybrid (`exact_sku` / PostgreSQL `ts_rank_cd` + cosine similarity):** `3/3` top-1.
- Therefore hybrid search earned its place and is kept in `find_products`.

---

## 7. HNSW Index, `EXPLAIN`, and Cost Estimate

- **Migration `0009_pgvector_hnsw.sql`:** Adds `CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw_idx ON public.policy_passages USING hnsw (embedding vector_cosine_ops)` and `CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw_idx ON public.products USING hnsw (description_embedding vector_cosine_ops)`.
- **Per-tenant HNSW iterative scan (`pgvector 0.8.7`):** Both `searchSalesPolicyForTenant` and `findProductsForTenant` execute `SET LOCAL hnsw.iterative_scan = 'strict_order'` inside the tenant transaction so filtered top-K HNSW scans continue iterating through the graph instead of starving when a single company owns only a small fraction of rows.
- **Observed `EXPLAIN (ANALYZE, BUFFERS)` on `public.policy_passages` (11 rows for `org_demo_stockroom`):**
  - *Before HNSW (`0008` only):* `Bitmap Heap Scan on policy_passages` using `policy_passages_pkey` (`org_id = 'org_demo_stockroom'`) + `Sort Method: top-N heapsort` (`Execution Time: 0.182 ms`, `shared hit=80`).
  - *After HNSW (`0009`):* Default planner chose `Seq Scan on policy_passages` + `Sort Method: top-N heapsort` (`Execution Time: 0.198 ms`, `shared hit=79`). Even with `enable_seqscan = off; enable_bitmapscan = off`, Postgres chose `Index Scan using policy_passages_pkey` (`Execution Time: 0.154 ms`) rather than `policy_passages_embedding_hnsw_idx` because the per-tenant `org_id` filter reduces the candidate set to 11 rows.
- **When HNSW starts to matter:** For small tables (< ~5,000 passages per tenant/table), Postgres rightly prefers an exact sequential or `org_id` B-tree scan because reading a few pages takes sub-millisecond time and gives 100% exact recall. HNSW becomes essential once tables grow to tens of thousands of passages per tenant (or hundreds of thousands across the table), trading a small amount of recall (`hnsw.ef_search`) for sub-linear approximate nearest-neighbour lookup.
- **Storage & Workers AI cost per 1,000 passages:**
  - **Storage:** Each `vector(1024)` uses `4 * 1024 + 8 = 4,104` bytes (~4 KB) of vector payload; with text (~150–250 B), tuple/MVCC header, and HNSW index (~1.5x–2x vector size), 1,000 passages use roughly **10–14 MB** total in Neon (well inside Neon's 0.5 GB free tier).
  - **Workers AI (`@cf/baai/bge-m3`):** Workers AI includes **10,000 Neurons/day free**; `@cf/baai/bge-m3` is priced at **$0.012 per 1M input tokens** (1,000 short passages at ~35 tokens each = ~35,000 tokens ≈ **\$0.00042**, fitting well inside the daily free allowance).
