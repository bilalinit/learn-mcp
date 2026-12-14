-- Step 08: Add HNSW cosine-distance indexes for policy_passages and products.
-- At small table sizes Postgres may still prefer a fast exact scan; HNSW enables
-- sub-linear approximate nearest-neighbour lookup once tables grow to tens of thousands of rows.

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw_idx
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw_idx
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);
