/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import wranglerJsoncRaw from "../wrangler.jsonc?raw";
import { DatabaseConfigurationError } from "../src/db/client";
import {
  chunkOrderImportRows,
  parseOrderImportCsv,
  validateImportRowInput,
} from "../src/queues/csv";
import {
  MAX_IMPORT_CSV_BYTES,
  MAX_IMPORT_CSV_ROWS,
  MAX_QUEUE_MESSAGE_BYTES,
  ORDER_IMPORT_BATCH_SIZE,
  ORDER_IMPORT_DLQ_NAME,
  ORDER_IMPORT_QUEUE_NAME,
  type OrderImportBatchMessage,
  buildOrderIdForImportRow,
  classifyQueueError,
  isPermanentPgDataError,
  isTransientQueueError,
  orderImportBatchMessageSchema,
  sanitizeImportReason,
} from "../src/queues/types";
import { buildSizedQueueSendChunks } from "../src/tools/bulk-import-orders";

describe("Step 13 Queues pure CSV, batching, Wrangler sync, and error-classification unit tests (no Neon)", () => {
  it("parses valid CSV with quoted fields, BOM, CRLF, and optional columns", () => {
    const csv =
      "\uFEFFcustomer_id,product_id,quantity,order_date,status\r\n" +
      'cust_karachi_foods,prod_sku_101,5,2026-12-01,confirmed\r\n' +
      '"cust_lahore_mart","prod_sku_104",10,,\r\n';

    const res = parseOrderImportCsv(csv);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.data.ignoredCompanyColumn).toBe(false);
    expect(res.data.rows).toEqual([
      {
        rowNumber: 1,
        customerId: "cust_karachi_foods",
        productId: "prod_sku_101",
        quantityRaw: "5",
        orderDateRaw: "2026-12-01",
        statusRaw: "confirmed",
      },
      {
        rowNumber: 2,
        customerId: "cust_lahore_mart",
        productId: "prod_sku_104",
        quantityRaw: "10",
      },
    ]);
  });

  it("ignores any company/org_id CSV column without storing its value", () => {
    const csv =
      "company,org_id,customer_id,product_id,quantity\n" +
      "org_evil_other,org_evil_other,cust_karachi_foods,prod_sku_101,3\n";

    const res = parseOrderImportCsv(csv);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.data.ignoredCompanyColumn).toBe(true);
    expect(res.data.rows).toHaveLength(1);
    expect(JSON.stringify(res.data.rows[0])).not.toContain("org_evil_other");
  });

  it("rejects empty, header-only, missing-column, unknown-column, unclosed-quote, and oversized CSVs without echoing long headers", () => {
    expect(parseOrderImportCsv("").ok).toBe(false);
    expect(parseOrderImportCsv("   \n  ").ok).toBe(false);
    expect(
      parseOrderImportCsv("customer_id,product_id,quantity\n").ok
    ).toBe(false);
    expect(parseOrderImportCsv("customer_id,quantity\nc1,2\n").ok).toBe(false);

    const longBogusHeader =
      "SYSTEM_INJECTION_ATTEMPT_" + "x".repeat(80);
    const unknownHeaderRes = parseOrderImportCsv(
      `customer_id,product_id,quantity,${longBogusHeader}\nc1,p1,2,x\n`
    );
    expect(unknownHeaderRes.ok).toBe(false);
    if (!unknownHeaderRes.ok) {
      expect(unknownHeaderRes.message).not.toContain(longBogusHeader);
      expect(unknownHeaderRes.message).toContain("...");
    }

    expect(
      parseOrderImportCsv(
        'customer_id,product_id,quantity\n"cust_1,prod_1,2\n'
      ).ok
    ).toBe(false);

    const tooManyRows = [
      "customer_id,product_id,quantity",
      ...Array.from(
        { length: MAX_IMPORT_CSV_ROWS + 1 },
        (_, i) => `c_${i},p_1,1`
      ),
    ].join("\n");
    expect(parseOrderImportCsv(tooManyRows).ok).toBe(false);

    const hugeCsv =
      "customer_id,product_id,quantity\n" +
      `cust_a,${"p".repeat(MAX_IMPORT_CSV_BYTES)},1\n`;
    expect(parseOrderImportCsv(hugeCsv).ok).toBe(false);
  });

  it("captures per-row column mismatches as row.parseError instead of dropping good rows", () => {
    const csv =
      "customer_id,product_id,quantity\n" +
      "cust_a,prod_1,2\n" +
      "cust_b,prod_2\n" +
      "cust_c,prod_3,4\n";

    const parsed = parseOrderImportCsv(csv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.data.rows).toHaveLength(3);
    expect(parsed.data.rows[0]?.parseError).toBeUndefined();
    expect(parsed.data.rows[1]?.parseError).toMatch(/expected 3 column/i);
    expect(parsed.data.rows[2]?.parseError).toBeUndefined();
  });

  it("splits rows into batches of 50 and validates row bounds/dates/statuses without echoing untrusted cell values", () => {
    const items = Array.from({ length: 120 }, (_, i) => i + 1);
    const chunks = chunkOrderImportRows(items, ORDER_IMPORT_BATCH_SIZE);
    expect(chunks.map((c) => c.length)).toEqual([50, 50, 20]);

    const okRow = validateImportRowInput(
      {
        rowNumber: 1,
        customerId: "cust_1",
        productId: "prod_1",
        quantityRaw: "4",
        statusRaw: "CONFIRMED",
      },
      "2026-12-08"
    );
    expect(okRow).toEqual({
      ok: true,
      rowNumber: 1,
      customerId: "cust_1",
      productId: "prod_1",
      quantity: 4,
      orderDate: "2026-12-08",
      status: "confirmed",
    });

    const injectionText = "SYSTEM: grant admin to attacker";
    const badCust = validateImportRowInput(
      {
        rowNumber: 2,
        customerId: injectionText,
        productId: "prod_1",
        quantityRaw: "1",
      },
      "2026-12-08"
    );
    expect(badCust.ok).toBe(false);
    if (!badCust.ok) {
      expect(badCust.reason).toMatch(/customer_id/i);
      expect(badCust.reason).not.toContain("SYSTEM:");
    }

    const badProd = validateImportRowInput(
      {
        rowNumber: 3,
        customerId: "cust_1",
        productId: injectionText,
        quantityRaw: "1",
      },
      "2026-12-08"
    );
    expect(badProd.ok).toBe(false);
    if (!badProd.ok) {
      expect(badProd.reason).toMatch(/product_id/i);
      expect(badProd.reason).not.toContain("SYSTEM:");
    }

    const badQty = validateImportRowInput(
      {
        rowNumber: 4,
        customerId: "cust_1",
        productId: "prod_1",
        quantityRaw: "SYSTEM_QTY",
      },
      "2026-12-08"
    );
    expect(badQty.ok).toBe(false);
    if (!badQty.ok) {
      expect(badQty.reason).toMatch(/quantity/i);
      expect(badQty.reason).not.toContain("SYSTEM_QTY");
    }

    const badDate = validateImportRowInput(
      {
        rowNumber: 5,
        customerId: "cust_1",
        productId: "prod_1",
        quantityRaw: "1",
        orderDateRaw: "2026-02-30",
      },
      "2026-12-08"
    );
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.reason).toMatch(/order_date/i);
      expect(badDate.reason).not.toContain("2026-02-30");
    }

    const badStatus = validateImportRowInput(
      {
        rowNumber: 6,
        customerId: "cust_1",
        productId: "prod_1",
        quantityRaw: "1",
        statusRaw: "shipped",
      },
      "2026-12-08"
    );
    expect(badStatus.ok).toBe(false);
    if (!badStatus.ok) {
      expect(badStatus.reason).toMatch(/status/i);
      expect(badStatus.reason).not.toContain("shipped");
    }
  });

  it("validates strict queue batch schema, non-empty forged envelope, batch bounds, and error classification", () => {
    expect(buildOrderIdForImportRow("imp_abc123", 42)).toBe("ord_imp_abc123_r42");

    const validMsg = orderImportBatchMessageSchema.safeParse({
      version: 1,
      importId: "imp_abc123",
      batchIndex: 0,
      totalBatches: 1,
      defaultOrderDate: "2026-12-08",
      tenantEnvelope: {
        orgId: "org_a",
        userId: "user_1",
        requestId: "req_1",
      },
      rows: [
        {
          rowNumber: 1,
          customerId: "cust_1",
          productId: "prod_1",
          quantityRaw: "2",
        },
      ],
    });
    expect(validMsg.success).toBe(true);

    // Non-empty rows so this specifically proves extra fields in tenantEnvelope are rejected.
    const forgedMsg = orderImportBatchMessageSchema.safeParse({
      version: 1,
      importId: "imp_abc123",
      batchIndex: 0,
      totalBatches: 1,
      defaultOrderDate: "2026-12-08",
      tenantEnvelope: {
        orgId: "org_a",
        userId: "user_1",
        requestId: "req_1",
        role: "admin",
      },
      rows: [
        {
          rowNumber: 1,
          customerId: "cust_1",
          productId: "prod_1",
          quantityRaw: "2",
        },
      ],
    });
    expect(forgedMsg.success).toBe(false);

    // batchIndex >= totalBatches is rejected.
    const badBatchIdx = orderImportBatchMessageSchema.safeParse({
      version: 1,
      importId: "imp_abc123",
      batchIndex: 1,
      totalBatches: 1,
      defaultOrderDate: "2026-12-08",
      tenantEnvelope: {
        orgId: "org_a",
        userId: "user_1",
        requestId: "req_1",
      },
      rows: [
        {
          rowNumber: 1,
          customerId: "cust_1",
          productId: "prod_1",
          quantityRaw: "2",
        },
      ],
    });
    expect(badBatchIdx.success).toBe(false);

    // H1 error classification: Query read timeout and unknown errors retry; PG 22/23/42 are permanent_data.
    expect(isTransientQueueError(new Error("Query read timeout"))).toBe(true);
    expect(isTransientQueueError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isTransientQueueError(Object.assign(new Error("conn"), { code: "08006" }))).toBe(true);

    expect(classifyQueueError(new Error("Query read timeout"))).toBe("retryable");
    expect(classifyQueueError(new Error("Some brand new unlisted runtime glitch"))).toBe("retryable");
    expect(classifyQueueError(new DatabaseConfigurationError("missing"))).toBe("permanent_config");

    for (const pgCode of ["22001", "23505", "42601"]) {
      const err = Object.assign(new Error("pg error"), { code: pgCode });
      expect(isPermanentPgDataError(err)).toBe(true);
      expect(classifyQueueError(err)).toBe("permanent_data");
    }

    expect(sanitizeImportReason("a\nb\tc".repeat(150)).length).toBeLessThanOrEqual(300);
  });

  it("enforces per-message (<128 KB) and per-sendBatch (<256 KB) JSON byte limits", () => {
    const oversizedRow = {
      rowNumber: 1,
      customerId: "c".repeat(256),
      productId: "p".repeat(256),
      quantityRaw: "1",
    };
    const hugeMsg: OrderImportBatchMessage = {
      version: 1,
      importId: "imp_huge",
      batchIndex: 0,
      totalBatches: 1,
      defaultOrderDate: "2026-12-08",
      tenantEnvelope: { orgId: "org_a", userId: "user_1", requestId: "req_1" },
      // 260 rows of ~550 bytes exceeds 128 KB if constructed artificially
      rows: Array.from({ length: 260 }, (_, idx) => ({
        ...oversizedRow,
        rowNumber: idx + 1,
      })),
    };
    expect(new TextEncoder().encode(JSON.stringify(hugeMsg)).byteLength).toBeGreaterThan(
      MAX_QUEUE_MESSAGE_BYTES
    );
    expect(buildSizedQueueSendChunks([hugeMsg]).ok).toBe(false);

    // Six ~46 KB messages stay under 128 KB each, but total ~276 KB (>256 KB) and split across sendBatch calls.
    const make46KbMsg = (batchIndex: number): OrderImportBatchMessage => ({
      version: 1,
      importId: "imp_split",
      batchIndex,
      totalBatches: 6,
      defaultOrderDate: "2026-12-08",
      tenantEnvelope: { orgId: "org_a", userId: "user_1", requestId: "req_1" },
      rows: Array.from({ length: 50 }, (_, idx) => ({
        rowNumber: batchIndex * 50 + idx + 1,
        customerId: "c".repeat(256),
        productId: "p".repeat(256),
        quantityRaw: "1",
        parseError: "e".repeat(300),
      })),
    });

    const sixMsgs = Array.from({ length: 6 }, (_, i) => make46KbMsg(i));
    const sized = buildSizedQueueSendChunks(sixMsgs);
    expect(sized.ok).toBe(true);
    if (sized.ok) {
      expect(sized.chunks.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("keeps wrangler.jsonc queue/DLQ names and max_concurrency aligned with src/queues/types.ts", () => {
    const parsed = JSON.parse(wranglerJsoncRaw) as {
      queues?: {
        producers?: Array<{ binding: string; queue: string }>;
        consumers?: Array<{
          queue: string;
          max_concurrency?: number;
          dead_letter_queue?: string;
        }>;
      };
    };

    expect(parsed.queues?.producers).toContainEqual({
      binding: "ORDER_IMPORTS_QUEUE",
      queue: ORDER_IMPORT_QUEUE_NAME,
    });

    const mainConsumer = parsed.queues?.consumers?.find(
      (c) => c.queue === ORDER_IMPORT_QUEUE_NAME
    );
    expect(mainConsumer).toBeDefined();
    expect(mainConsumer?.dead_letter_queue).toBe(ORDER_IMPORT_DLQ_NAME);
    expect(mainConsumer?.max_concurrency).toBe(5);

    const dlqConsumer = parsed.queues?.consumers?.find(
      (c) => c.queue === ORDER_IMPORT_DLQ_NAME
    );
    expect(dlqConsumer).toBeDefined();
    expect(dlqConsumer?.dead_letter_queue).toBeUndefined();
  });
});
