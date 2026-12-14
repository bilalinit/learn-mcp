import type { Client } from "pg";
import { z } from "zod";
import { validateTenantSegment } from "../auth/tenant.ts";
import {
  embed,
  type EmbedOptions,
  formatPgVectorLiteral,
} from "../ai/embed.ts";
import { ClientSafeDatabaseError } from "./client.ts";

export const POLICY_SIMILARITY_THRESHOLD = 0.56;
export const PRODUCT_SIMILARITY_THRESHOLD = 0.35;
export const MAX_POLICY_DOCUMENT_BYTES = 16_384;
export const MAX_POLICY_PASSAGES = 64;
export const MAX_PASSAGE_CHARS = 1_000;
export const DOCUMENT_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface ParsedPolicyPassage {
  line: number;
  content: string;
}

export const policyPassageMatchSchema = z.object({
  documentId: z.string(),
  documentTitle: z.string(),
  line: z.number().int().min(1),
  content: z.string(),
  similarity: z.number().min(-1).max(1),
});

export type PolicyPassageMatch = z.infer<typeof policyPassageMatchSchema>;

export interface PolicySearchResult {
  abstained: boolean;
  threshold: number;
  topSimilarity: number | null;
  passages: PolicyPassageMatch[];
  message: string;
}

export const productSemanticMatchSchema = z.object({
  productId: z.string(),
  sku: z.string(),
  name: z.string(),
  description: z.string(),
  catalogPrice: z.number().min(0),
  similarity: z.number().min(-1).max(1),
  lexicalScore: z.number().min(0).max(1),
  score: z.number().min(-1).max(1),
  matchType: z.enum(["semantic", "hybrid", "exact_sku"]),
});

export type ProductSemanticMatch = z.infer<typeof productSemanticMatchSchema>;

export interface ProductSearchResult {
  abstained: boolean;
  mode: "semantic" | "hybrid";
  threshold: number;
  topScore: number | null;
  products: ProductSemanticMatch[];
  message: string;
}

export interface UpsertPolicyDocumentResult {
  documentId: string;
  title: string;
  passageCount: number;
  updatedBy: string;
  updatedAt: string;
}

/**
 * Split a policy document into one passage per non-empty rule line, preserving
 * 1-based line numbers so every search match cites an exact document and line.
 */
export function splitPolicyDocumentIntoPassages(
  rawContent: string
): ParsedPolicyPassage[] {
  const normalized = rawContent.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    throw new ClientSafeDatabaseError("Policy document content cannot be empty.");
  }

  const byteLength = new TextEncoder().encode(normalized).byteLength;
  if (byteLength > MAX_POLICY_DOCUMENT_BYTES) {
    throw new ClientSafeDatabaseError(
      `Policy document is too large (${byteLength} bytes; maximum is ${MAX_POLICY_DOCUMENT_BYTES} bytes). Split large documents into focused topic files.`
    );
  }

  const lines = normalized.split("\n");
  const passages: ParsedPolicyPassage[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx]!.trim();
    if (trimmed.length === 0 || /^#{1,6}\s/.test(trimmed)) {
      continue;
    }
    if (trimmed.length > MAX_PASSAGE_CHARS) {
      throw new ClientSafeDatabaseError(
        `Rule on line ${idx + 1} is too long (${trimmed.length} chars; maximum is ${MAX_PASSAGE_CHARS}). Keep one concise rule per line.`
      );
    }
    passages.push({
      line: idx + 1,
      content: trimmed,
    });
  }

  if (passages.length === 0) {
    throw new ClientSafeDatabaseError(
      "Policy document must contain at least one rule line (headings alone cannot be indexed)."
    );
  }

  if (passages.length > MAX_POLICY_PASSAGES) {
    throw new ClientSafeDatabaseError(
      `Policy document has ${passages.length} rules; maximum is ${MAX_POLICY_PASSAGES} rules per document.`
    );
  }

  return passages;
}

export function validateDocumentId(rawDocumentId: string): string {
  const trimmed = rawDocumentId.trim().toLowerCase();
  if (!DOCUMENT_ID_REGEX.test(trimmed)) {
    throw new ClientSafeDatabaseError(
      'documentId must be 1-64 lowercase characters using letters, digits, ".", "_", or "-" (for example "discounts.md").'
    );
  }
  return trimmed;
}

/**
 * Replace a policy document and all of its rule passages + embeddings atomically
 * inside a single tenant-scoped Postgres transaction.
 */
export async function replacePolicyDocumentInTransaction(
  client: Client,
  params: {
    orgId: string;
    documentId: string;
    title: string;
    passages: readonly ParsedPolicyPassage[];
    vectors: readonly number[][];
    updatedBy: string;
  }
): Promise<UpsertPolicyDocumentResult> {
  const safeOrgId = validateTenantSegment("orgId", params.orgId);
  const safeDocId = validateDocumentId(params.documentId);
  const safeTitle = params.title.trim();
  if (safeTitle.length === 0) {
    throw new ClientSafeDatabaseError("Policy document title cannot be empty.");
  }
  if (params.passages.length !== params.vectors.length) {
    throw new ClientSafeDatabaseError(
      "Passage count does not match generated embedding vector count."
    );
  }

  const docRes = await client.query<{ updated_at: string }>(
    `INSERT INTO public.policy_documents (org_id, document_id, title, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id, document_id)
     DO UPDATE SET
       title = EXCLUDED.title,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()
     RETURNING updated_at::text AS updated_at`,
    [safeOrgId, safeDocId, safeTitle, params.updatedBy]
  );

  await client.query(
    `DELETE FROM public.policy_passages
     WHERE org_id = $1 AND document_id = $2`,
    [safeOrgId, safeDocId]
  );

  if (params.passages.length > 0) {
    await client.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
       SELECT $1, $2, t.line, t.content, t.embedding::vector(1024)
       FROM UNNEST($3::int[], $4::text[], $5::text[]) AS t(line, content, embedding)`,
      [
        safeOrgId,
        safeDocId,
        params.passages.map((p) => p.line),
        params.passages.map((p) => p.content),
        params.vectors.map((v) => formatPgVectorLiteral(v)),
      ]
    );
  }

  return {
    documentId: safeDocId,
    title: safeTitle,
    passageCount: params.passages.length,
    updatedBy: params.updatedBy,
    updatedAt: docRes.rows[0]?.updated_at ?? new Date().toISOString(),
  };
}

/**
 * Convenience helper for CLI scripts and tests that embeds a policy document
 * and replaces it inside `public.policy_documents` / `public.policy_passages`.
 */
export async function embedAndReplacePolicyDocument(
  client: Client,
  params: {
    orgId: string;
    documentId: string;
    title: string;
    content: string;
    updatedBy: string;
  },
  embedOptions: EmbedOptions
): Promise<UpsertPolicyDocumentResult> {
  const safeDocId = validateDocumentId(params.documentId);
  const passages = splitPolicyDocumentIntoPassages(params.content);
  const vectors = await embed(
    passages.map((p) => p.content),
    embedOptions
  );
  return replacePolicyDocumentInTransaction(client, {
    orgId: params.orgId,
    documentId: safeDocId,
    title: params.title,
    passages,
    vectors,
    updatedBy: params.updatedBy,
  });
}

/**
 * Search the signed-in company's sales policy passages by cosine similarity,
 * returning up to 3 passages or abstaining cleanly when nothing meets `threshold`.
 */
export async function searchSalesPolicyForTenant(
  client: Client,
  orgId: string,
  queryVector: readonly number[],
  options?: { threshold?: number; limit?: number }
): Promise<PolicySearchResult> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const threshold = options?.threshold ?? POLICY_SIMILARITY_THRESHOLD;
  const limit = Math.max(1, Math.min(options?.limit ?? 3, 10));
  const vectorLiteral = formatPgVectorLiteral(queryVector);

  // pgvector >= 0.8.0 supports strict_order iterative HNSW scans so per-tenant RLS filtering
  // never starves top-K results when a single tenant owns a small share of table rows.
  await client.query("SET LOCAL hnsw.iterative_scan = 'strict_order'");

  const res = await client.query<{
    document_id: string;
    document_title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT
       p.document_id,
       d.title AS document_title,
       p.line,
       p.content,
       (1 - (p.embedding <=> $2::vector(1024)))::double precision AS similarity
     FROM public.policy_passages AS p
     JOIN public.policy_documents AS d
       ON d.org_id = p.org_id
      AND d.document_id = p.document_id
     WHERE p.org_id = $1
     ORDER BY p.embedding <=> $2::vector(1024) ASC, p.document_id ASC, p.line ASC
     LIMIT $3`,
    [safeOrgId, vectorLiteral, limit]
  );

  const topSimilarity =
    res.rows.length > 0 ? Number(res.rows[0]!.similarity.toFixed(4)) : null;

  const passing = res.rows
    .map((row) => ({
      documentId: row.document_id,
      documentTitle: row.document_title,
      line: row.line,
      content: row.content,
      similarity: Number(row.similarity.toFixed(4)),
    }))
    .filter((row) => row.similarity >= threshold);

  if (passing.length === 0) {
    return {
      abstained: true,
      threshold,
      topSimilarity,
      passages: [],
      message:
        res.rows.length === 0
          ? "This company has no indexed sales policy documents yet. Tell the user plainly that no sales policies are loaded for this company."
          : `No sales policy passage met the similarity threshold (${threshold}). Tell the user plainly that the company's sales policies do not cover this question and advise checking with their manager.`,
    };
  }

  return {
    abstained: false,
    threshold,
    topSimilarity,
    passages: passing,
    message: `Found ${passing.length} matching policy passage(s). Cite the documentId and line number for every rule you reference.`,
  };
}

/**
 * Search active products for the signed-in company by meaning (and optionally
 * hybrid lexical/SKU matching).
 */
export async function findProductsForTenant(
  client: Client,
  orgId: string,
  query: string,
  queryVector: readonly number[],
  options?: {
    mode?: "semantic" | "hybrid";
    threshold?: number;
    limit?: number;
  }
): Promise<ProductSearchResult> {
  const safeOrgId = validateTenantSegment("orgId", orgId);
  const trimmedQuery = query.trim();
  const mode = options?.mode ?? "hybrid";
  const isHybrid = mode === "hybrid";
  const threshold = options?.threshold ?? PRODUCT_SIMILARITY_THRESHOLD;
  const limit = Math.max(1, Math.min(options?.limit ?? 5, 10));
  const vectorLiteral = formatPgVectorLiteral(queryVector);

  await client.query("SET LOCAL hnsw.iterative_scan = 'strict_order'");

  // Unified query path for both semantic-only and hybrid (semantic + FTS/exact-SKU) modes.
  // Rows with NULL description_embedding are only eligible on exact SKU match because
  // `0.28 * lexical_score` alone (max 0.28) cannot reach PRODUCT_SIMILARITY_THRESHOLD (0.35).
  const res = await client.query<{
    product_id: string;
    sku: string;
    name: string;
    description: string;
    catalog_price: string;
    similarity: number;
    lexical_score: number;
    exact_sku: boolean;
    combined_score: number;
  }>(
    `WITH scored AS (
       SELECT
         product_id,
         sku,
         name,
         description,
         catalog_price::text AS catalog_price,
         CASE
           WHEN description_embedding IS NOT NULL
             THEN (1 - (description_embedding <=> $2::vector(1024)))::double precision
           ELSE 0.0
         END AS similarity,
         (
           $5::boolean AND (
             LOWER(sku) = LOWER($3)
             OR LOWER(sku) = ANY(regexp_split_to_array(LOWER($3), '[^a-z0-9-]+'))
           )
         ) AS exact_sku,
         CASE
           WHEN $5::boolean THEN LEAST(
             1.0,
             ts_rank_cd(
               to_tsvector('english', sku || ' ' || name || ' ' || description),
               plainto_tsquery('english', $3)
             )::double precision * 2.5
           )
           ELSE 0.0
         END AS lexical_score
       FROM public.products
       WHERE org_id = $1
         AND is_active = true
         AND (
           description_embedding IS NOT NULL
           OR (
             $5::boolean AND (
               LOWER(sku) = LOWER($3)
               OR LOWER(sku) = ANY(regexp_split_to_array(LOWER($3), '[^a-z0-9-]+'))
             )
           )
         )
     )
     SELECT
       product_id,
       sku,
       name,
       description,
       catalog_price,
       similarity,
       lexical_score,
       exact_sku,
       CASE
         WHEN NOT $5::boolean THEN similarity
         WHEN exact_sku THEN GREATEST(similarity, 0.98)
         ELSE (0.72 * GREATEST(0.0, similarity) + 0.28 * lexical_score)
       END AS combined_score
     FROM scored
     ORDER BY combined_score DESC, similarity DESC, product_id ASC
     LIMIT $4`,
    [safeOrgId, vectorLiteral, trimmedQuery, limit, isHybrid]
  );

  const topScore =
    res.rows.length > 0 ? Number(res.rows[0]!.combined_score.toFixed(4)) : null;
  const passing: ProductSemanticMatch[] = res.rows
    .map((row) => ({
      productId: row.product_id,
      sku: row.sku,
      name: row.name,
      description: row.description,
      catalogPrice: Number(row.catalog_price),
      similarity: Number(row.similarity.toFixed(4)),
      lexicalScore: Number(row.lexical_score.toFixed(4)),
      score: Number(row.combined_score.toFixed(4)),
      matchType: !isHybrid
        ? ("semantic" as const)
        : row.exact_sku
          ? ("exact_sku" as const)
          : row.lexical_score > 0
            ? ("hybrid" as const)
            : ("semantic" as const),
    }))
    .filter((row) => row.score >= threshold);

  if (passing.length === 0) {
    return {
      abstained: true,
      mode,
      threshold,
      topScore,
      products: [],
      message:
        "No active catalog products matched this query closely enough. Tell the user no matching product was found.",
    };
  }

  return {
    abstained: false,
    mode,
    threshold,
    topScore,
    products: passing,
    message: `Found ${passing.length} matching product(s). Cite the SKU and product name when answering.`,
  };
}
