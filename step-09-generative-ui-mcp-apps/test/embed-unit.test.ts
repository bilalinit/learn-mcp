import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveWorkersAiCliConfig } from "../scripts/env";
import {
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  embed,
  formatPgVectorLiteral,
  isTestEmbedderEnabled,
  testEmbedText,
  validateEmbeddingVectors,
} from "../src/ai/embed";
import { ClientSafeDatabaseError } from "../src/db/client";
import {
  splitPolicyDocumentIntoPassages,
  validateDocumentId,
} from "../src/db/retrieval";

describe("Pure embedder, policy splitter & production guard unit tests", () => {
  it("produces deterministic L2-normalized 1,024-dimension vectors and rejects empty text", async () => {
    const a1 = testEmbedText("Can I give a 15% discount to a new customer?");
    const a2 = testEmbedText("Can I give a 15% discount to a new customer?");
    expect(a1).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a1).toEqual(a2);
    expect(a1.every((n) => Number.isFinite(n))).toBe(true);

    const norm = Math.sqrt(a1.reduce((sum, x) => sum + x * x, 0));
    expect(norm).toBeCloseTo(1, 5);

    await expect(embed([""], { useTestEmbedder: true })).rejects.toThrow(
      EmbeddingError
    );
    await expect(embed([], { useTestEmbedder: true })).rejects.toThrow(
      EmbeddingError
    );
  });

  it("validates vector count, exact 1,024 dimensions, finite numbers, and pgvector formatting", async () => {
    expect(() => validateEmbeddingVectors([[1, 2, 3]], 1)).toThrow(
      EmbeddingError
    );
    expect(() => validateEmbeddingVectors([], 1)).toThrow(EmbeddingError);

    const badNaN = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    badNaN[42] = Number.NaN;
    expect(() => validateEmbeddingVectors([badNaN], 1)).toThrow(EmbeddingError);

    const badInf = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    badInf[0] = Number.POSITIVE_INFINITY;
    expect(() => validateEmbeddingVectors([badInf], 1)).toThrow(EmbeddingError);

    expect(() => formatPgVectorLiteral([0.1, 0.2])).toThrow(EmbeddingError);
    expect(() => formatPgVectorLiteral(badNaN)).toThrow(EmbeddingError);

    // Mock env.AI returning wrong dimension count (768 instead of 1024) fails loudly.
    const badAi = {
      run: async () => ({ data: [new Array<number>(768).fill(0.1)] }),
    } as unknown as Ai;
    await expect(
      embed(["hello policy"], { ai: badAi, useTestEmbedder: false })
    ).rejects.toThrow(/expected 1024/i);

    // Mock env.AI returning valid 1,024-dimension vector succeeds.
    const validVec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0.01);
    const goodAi = {
      run: async () => ({ data: [validVec] }),
    } as unknown as Ai;
    const out = await embed(["hello policy"], {
      ai: goodAi,
      useTestEmbedder: false,
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toHaveLength(EMBEDDING_DIMENSIONS);

    // Missing AI binding and test embedder disabled fails loudly.
    await expect(embed(["hello policy"], {})).rejects.toThrow(EmbeddingError);
  });

  it("fails closed on USE_TEST_EMBEDDER when BETTER_AUTH_URL is missing, empty, whitespace, or non-local", () => {
    const prev = process.env.USE_TEST_EMBEDDER;
    delete process.env.USE_TEST_EMBEDDER;
    try {
      expect(isTestEmbedderEnabled({})).toBe(false);
      expect(() => isTestEmbedderEnabled({ USE_TEST_EMBEDDER: "1" })).toThrow(
        EmbeddingError
      );
      expect(() =>
        isTestEmbedderEnabled({ USE_TEST_EMBEDDER: "1", BETTER_AUTH_URL: "" })
      ).toThrow(EmbeddingError);
      expect(() =>
        isTestEmbedderEnabled({
          USE_TEST_EMBEDDER: "1",
          BETTER_AUTH_URL: "   ",
        })
      ).toThrow(EmbeddingError);
      expect(() =>
        isTestEmbedderEnabled({
          USE_TEST_EMBEDDER: "1",
          BETTER_AUTH_URL: "https://learn-mcp-step-09.example.workers.dev",
        })
      ).toThrow(EmbeddingError);

      for (const localUrl of [
        "http://localhost",
        "http://localhost:8787",
        "http://127.0.0.1:8787",
        "http://[::1]:8787",
      ]) {
        expect(
          isTestEmbedderEnabled({
            USE_TEST_EMBEDDER: "1",
            BETTER_AUTH_URL: localUrl,
          })
        ).toBe(true);
      }
    } finally {
      if (prev === undefined) {
        delete process.env.USE_TEST_EMBEDDER;
      } else {
        process.env.USE_TEST_EMBEDDER = prev;
      }
    }
  });

  it("refuses --test-embedder / USE_TEST_EMBEDDER when CLI targets production step09", () => {
    const stepDir = path.resolve(import.meta.dirname, "..");
    expect(() =>
      resolveWorkersAiCliConfig(stepDir, {
        forceTestEmbedder: true,
        target: "step09",
      })
    ).toThrow(/step09/i);

    expect(
      resolveWorkersAiCliConfig(stepDir, {
        forceTestEmbedder: true,
        target: "test",
      })
    ).toEqual({ useTestEmbedder: true });
  });

  it("splits policy documents into 1-based rule passages and enforces size/ID bounds", () => {
    const passages = splitPolicyDocumentIntoPassages(
      "# Returns\n\n1. Unopened items within 30 days.\n2. Opened items within 14 days."
    );
    expect(passages).toEqual([
      { line: 3, content: "1. Unopened items within 30 days." },
      { line: 4, content: "2. Opened items within 14 days." },
    ]);

    expect(() => splitPolicyDocumentIntoPassages("# Heading only")).toThrow(
      ClientSafeDatabaseError
    );

    const sixtyFiveLines = Array.from(
      { length: 65 },
      (_, i) => `${i + 1}. Rule ${i + 1}.`
    ).join("\n");
    expect(() => splitPolicyDocumentIntoPassages(sixtyFiveLines)).toThrow(/64/);

    const huge = "1. Oversized rule line.\n".repeat(900);
    expect(() => splitPolicyDocumentIntoPassages(huge)).toThrow(/too large/i);

    expect(validateDocumentId(" Discounts.MD ")).toBe("discounts.md");
    expect(() => validateDocumentId("../etc/passwd")).toThrow(
      ClientSafeDatabaseError
    );
  });
});
