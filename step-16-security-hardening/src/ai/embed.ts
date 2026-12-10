export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;
export const EMBEDDING_DIMENSIONS = 1024 as const;

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

export interface EmbedEnvLike {
  AI?: Ai;
  USE_TEST_EMBEDDER?: string;
  BETTER_AUTH_URL?: string;
}

export interface EmbedOptions {
  ai?: Ai;
  useTestEmbedder?: boolean;
  apiToken?: string;
  accountId?: string;
  fetchImpl?: typeof fetch;
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

function isLocalOrTestOrigin(rawUrl: string | undefined): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

/**
 * Determine whether the deterministic test embedder is enabled for local/Vitest runs.
 * Fails closed with `EmbeddingError` if `USE_TEST_EMBEDDER` is enabled when `BETTER_AUTH_URL`
 * is missing, whitespace, or points to a non-local origin.
 */
export function isTestEmbedderEnabled(envObj?: EmbedEnvLike): boolean {
  const fromBinding = envObj?.USE_TEST_EMBEDDER?.trim().toLowerCase();
  const fromProcess =
    typeof process !== "undefined"
      ? process.env?.USE_TEST_EMBEDDER?.trim().toLowerCase()
      : undefined;
  const requested =
    (fromBinding && TRUE_VALUES.has(fromBinding)) ||
    (fromProcess && TRUE_VALUES.has(fromProcess));

  if (!requested) {
    return false;
  }

  if (!isLocalOrTestOrigin(envObj?.BETTER_AUTH_URL)) {
    throw new EmbeddingError(
      "USE_TEST_EMBEDDER requires an explicit local BETTER_AUTH_URL (localhost, 127.0.0.1, or ::1)."
    );
  }

  return true;
}

/**
 * Validate that the embedding output contains `expectedCount` vectors and that
 * every vector has exact length 1,024 with all finite numeric entries.
 */
export function validateEmbeddingVectors(
  rawVectors: unknown,
  expectedCount: number
): number[][] {
  if (!Array.isArray(rawVectors) || rawVectors.length !== expectedCount) {
    const actualCount = Array.isArray(rawVectors) ? rawVectors.length : typeof rawVectors;
    throw new EmbeddingError(
      `Expected ${expectedCount} embedding vector(s) from ${EMBEDDING_MODEL}, got ${actualCount}.`
    );
  }

  const validated: number[][] = [];
  for (let i = 0; i < rawVectors.length; i += 1) {
    const vec = rawVectors[i];
    if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
      const actualDim = Array.isArray(vec) ? vec.length : typeof vec;
      throw new EmbeddingError(
        `Embedding vector[${i}] has ${actualDim} dimensions; expected ${EMBEDDING_DIMENSIONS} for ${EMBEDDING_MODEL}.`
      );
    }
    const clean = new Array<number>(EMBEDDING_DIMENSIONS);
    for (let j = 0; j < EMBEDDING_DIMENSIONS; j += 1) {
      const val = vec[j];
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new EmbeddingError(
          `Embedding vector[${i}][${j}] is not a finite number.`
        );
      }
      clean[j] = val;
    }
    validated.push(clean);
  }

  return validated;
}

/**
 * Format a validated 1,024-dimension vector as a pgvector SQL literal (`[v1,v2,...]`).
 */
export function formatPgVectorLiteral(vector: readonly number[]): string {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(
      `Cannot format pgvector literal: expected ${EMBEDDING_DIMENSIONS} dimensions, got ${vector.length}.`
    );
  }
  for (let i = 0; i < vector.length; i += 1) {
    if (typeof vector[i] !== "number" || !Number.isFinite(vector[i])) {
      throw new EmbeddingError(
        `Cannot format pgvector literal: non-finite value at index ${i}.`
      );
    }
  }
  return `[${vector.map((n) => Number(n.toFixed(7))).join(",")}]`;
}

// Concept buckets (indices 0..255) allow the offline deterministic test embedder
// to match paraphrases across Stockroom policies and product descriptions without network access.
const TEST_CONCEPT_GROUPS: ReadonlyArray<readonly string[]> = [
  ["discount", "discounts", "rebate", "markdown", "promo", "promotional", "off"],
  ["new", "first", "introductory", "onboarding", "welcome", "opening"],
  ["customer", "customers", "client", "buyer", "account", "accounts"],
  ["bulk", "volume", "wholesale", "pallet", "carton", "large", "tier"],
  ["return", "returns", "returned", "refund", "refunds", "exchange", "rma", "send back"],
  ["opened", "open", "unsealed", "used", "partial"],
  ["item", "items", "goods", "merchandise"],
  ["damaged", "damage", "spoiled", "defective", "leak", "leaking", "broken"],
  ["restocking", "fee", "charge", "deduction", "penalty"],
  ["credit", "net", "invoice", "invoices", "terms", "payment", "due", "billing"],
  ["balance", "balances", "owed", "owing"],
  ["overdue", "late", "past", "delinquent", "hold", "freeze", "suspend"],
  ["deposit", "prepay", "prepayment", "advance", "cod", "cash"],
  ["approval", "approve", "manager", "director", "finance", "override", "exception"],
  ["cold", "vaccine", "vaccines", "chilled", "refrigerated", "thermal", "insulated", "biologic", "biologics", "pharma", "temperature", "cool"],
  ["rice", "basmati", "grain", "biryani", "pulao", "sack", "sacks"],
  ["flour", "wheat", "atta", "bakery", "bread", "dough", "milled"],
  ["sugar", "cane", "sweetener", "crystal", "sweet"],
  ["oil", "cooking", "vegetable", "frying", "canister", "liter"],
  ["ghee", "banaspati", "butterfat", "hydrogenated"],
  ["tea", "chai", "black", "leaf", "leaves", "canteen"],
  ["coffee", "instant", "espresso", "caffeine", "jar", "jars"],
  ["water", "mineral", "bottled", "drink", "hydration", "spring"],
  ["box", "boxes", "carton", "cartons", "corrugated", "cardboard", "packaging", "shipping"],
  ["tape", "sealing", "adhesive", "bopp", "roll", "rolls", "packing"],
  ["days", "day", "window", "period", "within", "deadline", "hours"],
  ["percent", "percentage", "rate", "cap", "maximum", "limit"],
  ["minimum", "order", "moq", "freight", "delivery", "dispatch"],
];

const CONCEPT_BUCKET_SPAN = 256;
const NGRAM_BUCKET_COUNT = EMBEDDING_DIMENSIONS - CONCEPT_BUCKET_SPAN;

function fnv1a32(input: string, seed = 2166136261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does",
  "for", "from", "give", "have", "how", "i", "if", "in", "is", "it", "may",
  "me", "my", "no", "not", "of", "on", "or", "our", "out", "rule", "rules",
  "sell", "should", "something", "that", "the", "their", "them", "they",
  "this", "to", "us", "we", "what", "when", "where", "which", "who", "with",
  "you", "your", "anything", "keeping",
]);

function tokenizeForTestEmbedder(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/%/g, " percent ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!normalized) {
    return [];
  }
  return normalized.split(/\s+/).filter((t) => t.length > 0 && !STOPWORDS.has(t));
}

/**
 * Deterministic, network-free 1,024-dimension test embedder for unit tests and CI.
 */
export function testEmbedText(text: string): number[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new EmbeddingError("Cannot embed empty text.");
  }

  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = tokenizeForTestEmbedder(trimmed);
  const tokenSet = new Set(tokens);

  // Populate semantic concept buckets (0..255) with strong weights.
  for (let c = 0; c < TEST_CONCEPT_GROUPS.length; c += 1) {
    const group = TEST_CONCEPT_GROUPS[c]!;
    let hits = 0;
    for (const kw of group) {
      if (kw.includes(" ")) {
        if (trimmed.toLowerCase().includes(kw)) {
          hits += 1;
        }
      } else if (tokenSet.has(kw)) {
        hits += 1;
      }
    }
    if (hits > 0) {
      const baseIdx = (c * 9) % CONCEPT_BUCKET_SPAN;
      const weight = 3.5;
      vec[baseIdx] += weight;
      vec[(baseIdx + 1) % CONCEPT_BUCKET_SPAN] += weight * 0.5;
    }
  }

  // Populate lexical token + trigram buckets (256..1023).
  const featureTokens = tokens.length > 0 ? tokens : [trimmed.toLowerCase()];
  for (const tok of featureTokens) {
    const tokHash = fnv1a32(`tok:${tok}`);
    const idx = CONCEPT_BUCKET_SPAN + (tokHash % NGRAM_BUCKET_COUNT);
    const sign = (tokHash & 1) === 0 ? 1 : -1;
    vec[idx] += sign * 0.7;

    if (tok.length >= 3) {
      for (let i = 0; i <= tok.length - 3; i += 1) {
        const tri = tok.slice(i, i + 3);
        const triHash = fnv1a32(`tri:${tri}`, 0x811c9dc5);
        const triIdx = CONCEPT_BUCKET_SPAN + (triHash % NGRAM_BUCKET_COUNT);
        const triSign = (triHash & 1) === 0 ? 1 : -1;
        vec[triIdx] += triSign * 0.25;
      }
    }
  }

  // L2-normalize so cosine distance (<=>) is well-defined and bounded.
  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    normSq += vec[i]! * vec[i]!;
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0 || !Number.isFinite(norm)) {
    vec[CONCEPT_BUCKET_SPAN] = 1;
    return vec;
  }
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    vec[i] = vec[i]! / norm;
  }
  return vec;
}

function extractVectorsFromAiResponse(raw: unknown): unknown {
  if (raw && typeof raw === "object") {
    if ("data" in raw && Array.isArray((raw as { data?: unknown }).data)) {
      return (raw as { data: unknown }).data;
    }
    if (
      "response" in raw &&
      Array.isArray((raw as { response?: unknown }).response)
    ) {
      return (raw as { response: unknown }).response;
    }
  }
  return raw;
}

async function embedViaCloudflareRest(
  texts: string[],
  apiToken: string,
  accountId: string,
  fetchImpl: typeof fetch
): Promise<number[][]> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: texts }),
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    throw new EmbeddingError(
      `Workers AI REST embedding failed with HTTP ${response.status}: ${bodyText.slice(0, 200)}`
    );
  }

  const payload = (await response.json()) as {
    success?: boolean;
    result?: unknown;
    errors?: Array<{ message?: string }>;
  };

  if (payload.success === false) {
    const msg = payload.errors?.map((e) => e.message).filter(Boolean).join("; ");
    throw new EmbeddingError(`Workers AI REST error: ${msg || "unknown error"}`);
  }

  return validateEmbeddingVectors(
    extractVectorsFromAiResponse(payload.result),
    texts.length
  );
}

/**
 * Embed one or more texts using `@cf/baai/bge-m3` (1,024 dimensions), or the
 * deterministic test embedder when `USE_TEST_EMBEDDER` is enabled.
 */
export async function embed(
  texts: readonly string[],
  options: EmbedOptions = {}
): Promise<number[][]> {
  if (texts.length === 0) {
    throw new EmbeddingError("embed() requires at least one non-empty text.");
  }

  const normalized = texts.map((t, idx) => {
    const trimmed = t.trim();
    if (trimmed.length === 0) {
      throw new EmbeddingError(`Text at index ${idx} is empty.`);
    }
    return trimmed;
  });

  const useTest = Boolean(options.useTestEmbedder);
  if (useTest) {
    return validateEmbeddingVectors(
      normalized.map((text) => testEmbedText(text)),
      normalized.length
    );
  }

  if (options.ai) {
    const raw = await options.ai.run(EMBEDDING_MODEL, {
      text: normalized,
    });
    return validateEmbeddingVectors(
      extractVectorsFromAiResponse(raw),
      normalized.length
    );
  }

  const token = options.apiToken?.trim();
  const accountId = options.accountId?.trim();
  if (token && accountId) {
    return embedViaCloudflareRest(
      normalized,
      token,
      accountId,
      options.fetchImpl ?? fetch
    );
  }

  throw new EmbeddingError(
    "Workers AI binding (env.AI) is missing and no WORKERS_AI_API_TOKEN + CLOUDFLARE_ACCOUNT_ID or USE_TEST_EMBEDDER=1 was provided."
  );
}

export async function embedOne(
  text: string,
  options: EmbedOptions = {}
): Promise<number[]> {
  const [vector] = await embed([text], options);
  if (!vector) {
    throw new EmbeddingError("embedOne() did not receive an embedding vector.");
  }
  return vector;
}
