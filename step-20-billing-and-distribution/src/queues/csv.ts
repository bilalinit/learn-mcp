import { parseIsoDateString } from "../db/format";
import {
  CREATABLE_ORDER_STATUSES,
  type CreatableOrderStatus,
} from "../db/orders";
import {
  MAX_IMPORT_CSV_BYTES,
  MAX_IMPORT_CSV_ROWS,
  ORDER_IMPORT_BATCH_SIZE,
  type OrderImportCsvRow,
  sanitizeImportReason,
} from "./types";

const ENTITY_ID_REGEX = /^[A-Za-z0-9._-]+$/;
const MAX_ENTITY_ID_LENGTH = 128;
const MAX_QUANTITY = 10_000;
const MAX_HEADER_LABEL_LENGTH = 32;

type CanonicalColumn =
  | "customer_id"
  | "product_id"
  | "quantity"
  | "order_date"
  | "status"
  | "__ignored_tenant__";

const HEADER_ALIASES: Record<string, CanonicalColumn> = {
  customer_id: "customer_id",
  customerid: "customer_id",
  product_id: "product_id",
  productid: "product_id",
  quantity: "quantity",
  order_date: "order_date",
  orderdate: "order_date",
  status: "status",
  // Accepted only to ignore safely: company identity comes strictly from the verified token/envelope.
  company: "__ignored_tenant__",
  org_id: "__ignored_tenant__",
  orgid: "__ignored_tenant__",
};

export interface ParsedOrderImportCsv {
  rows: OrderImportCsvRow[];
  ignoredCompanyColumn: boolean;
}

export type ParseCsvOutcome =
  | { ok: true; data: ParsedOrderImportCsv }
  | { ok: false; message: string };

function sanitizeHeaderLabel(rawHeader: string): string {
  const clean = rawHeader.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (clean.length <= MAX_HEADER_LABEL_LENGTH) {
    return clean || "(empty)";
  }
  return `${clean.slice(0, MAX_HEADER_LABEL_LENGTH)}...`;
}

/**
 * Parse RFC-4180 CSV text into rows of raw fields, rejecting unclosed quotes.
 */
function parseCsvRecords(input: string):
  | { ok: true; records: string[][] }
  | { ok: false; message: string } {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length > 0) {
        return {
          ok: false,
          message:
            'Malformed CSV: unexpected quote inside an unquoted field. Quote the entire field and escape inner quotes as "".',
        };
      }
      inQuotes = true;
      continue;
    }

    if (ch === ",") {
      row.push(field);
      field = "";
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      field = "";
      if (!(row.length === 1 && row[0]!.trim() === "")) {
        records.push(row);
      }
      row = [];
      continue;
    }

    field += ch;
  }

  if (inQuotes) {
    return {
      ok: false,
      message: "Malformed CSV: unclosed double quote before end of input.",
    };
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (!(row.length === 1 && row[0]!.trim() === "")) {
      records.push(row);
    }
  }

  return { ok: true, records };
}

/**
 * Parse and validate an order-import CSV string, enforcing size/row caps and
 * required headers while preserving per-row data errors for background reporting.
 */
export function parseOrderImportCsv(csvText: string): ParseCsvOutcome {
  if (typeof csvText !== "string" || csvText.trim().length === 0) {
    return {
      ok: false,
      message:
        "CSV input is empty. Provide a header row (customer_id,product_id,quantity,order_date,status) and at least 1 order row.",
    };
  }

  const byteLength = new TextEncoder().encode(csvText).byteLength;
  if (byteLength > MAX_IMPORT_CSV_BYTES) {
    return {
      ok: false,
      message: `CSV payload is too large (${byteLength} bytes; maximum ${MAX_IMPORT_CSV_BYTES} bytes). Split the CSV into smaller batches before importing.`,
    };
  }

  const cleaned = csvText.replace(/^\uFEFF/, "");
  const parsed = parseCsvRecords(cleaned);
  if (!parsed.ok) {
    return parsed;
  }

  if (parsed.records.length === 0) {
    return {
      ok: false,
      message:
        "CSV input has no header or rows. Expected header: customer_id,product_id,quantity[,order_date,status].",
    };
  }

  const rawHeaders = parsed.records[0]!;
  const mappedHeaders: CanonicalColumn[] = [];
  const seenColumns = new Set<CanonicalColumn>();
  let ignoredCompanyColumn = false;

  for (const rawHeader of rawHeaders) {
    const normalized = rawHeader.trim().toLowerCase();
    const canonical = HEADER_ALIASES[normalized];
    if (!canonical) {
      return {
        ok: false,
        message: `Unknown CSV header column "${sanitizeHeaderLabel(rawHeader)}". Allowed columns: customer_id, product_id, quantity, order_date (optional), status (optional).`,
      };
    }
    if (canonical === "__ignored_tenant__") {
      ignoredCompanyColumn = true;
      mappedHeaders.push(canonical);
      continue;
    }
    if (seenColumns.has(canonical)) {
      return {
        ok: false,
        message: `Duplicate CSV header column "${canonical}". Each column may appear only once.`,
      };
    }
    seenColumns.add(canonical);
    mappedHeaders.push(canonical);
  }

  const requiredColumns: CanonicalColumn[] = [
    "customer_id",
    "product_id",
    "quantity",
  ];
  const missingColumns = requiredColumns.filter((col) => !seenColumns.has(col));
  if (missingColumns.length > 0) {
    return {
      ok: false,
      message: `CSV header is missing required column(s): ${missingColumns.join(", ")}. Expected: customer_id,product_id,quantity[,order_date,status].`,
    };
  }

  const dataRecords = parsed.records.slice(1);
  if (dataRecords.length === 0) {
    return {
      ok: false,
      message:
        "CSV contains a header row but 0 data rows. Provide at least 1 order row to import.",
    };
  }
  if (dataRecords.length > MAX_IMPORT_CSV_ROWS) {
    return {
      ok: false,
      message: `CSV has ${dataRecords.length} data rows, exceeding the maximum of ${MAX_IMPORT_CSV_ROWS} rows per import call.`,
    };
  }

  const idxCustomer = mappedHeaders.indexOf("customer_id");
  const idxProduct = mappedHeaders.indexOf("product_id");
  const idxQuantity = mappedHeaders.indexOf("quantity");
  const idxOrderDate = mappedHeaders.indexOf("order_date");
  const idxStatus = mappedHeaders.indexOf("status");

  const rows: OrderImportCsvRow[] = dataRecords.map((fields, index) => {
    const rowNumber = index + 1;
    if (fields.length !== mappedHeaders.length) {
      return {
        rowNumber,
        customerId: "",
        productId: "",
        quantityRaw: "",
        parseError: sanitizeImportReason(
          `Expected ${mappedHeaders.length} column(s) but found ${fields.length}.`
        ),
      };
    }

    const customerId = (fields[idxCustomer] ?? "").trim();
    const productId = (fields[idxProduct] ?? "").trim();
    const quantityRaw = (fields[idxQuantity] ?? "").trim();
    const orderDateRaw =
      idxOrderDate >= 0 ? (fields[idxOrderDate] ?? "").trim() : "";
    const statusRaw = idxStatus >= 0 ? (fields[idxStatus] ?? "").trim() : "";

    return {
      rowNumber,
      customerId: customerId.slice(0, 256),
      productId: productId.slice(0, 256),
      quantityRaw: quantityRaw.slice(0, 64),
      ...(orderDateRaw.length > 0
        ? { orderDateRaw: orderDateRaw.slice(0, 64) }
        : {}),
      ...(statusRaw.length > 0 ? { statusRaw: statusRaw.slice(0, 64) } : {}),
    };
  });

  return {
    ok: true,
    data: {
      rows,
      ignoredCompanyColumn,
    },
  };
}

/**
 * Split rows into fixed-size batches (default 50) for queue dispatch.
 */
export function chunkOrderImportRows<T>(
  rows: readonly T[],
  batchSize = ORDER_IMPORT_BATCH_SIZE
): T[][] {
  if (batchSize < 1 || !Number.isInteger(batchSize)) {
    throw new RangeError("batchSize must be a positive integer.");
  }
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    chunks.push(rows.slice(i, i + batchSize));
  }
  return chunks;
}

export type ValidatedImportRow =
  | {
      ok: true;
      rowNumber: number;
      customerId: string;
      productId: string;
      quantity: number;
      orderDate: string;
      status: CreatableOrderStatus;
    }
  | {
      ok: false;
      rowNumber: number;
      reason: string;
    };

/**
 * Validate a single parsed CSV row's syntax and bounds before database insertion.
 * Never echoes raw untrusted cell text in format-validation error messages.
 */
export function validateImportRowInput(
  row: OrderImportCsvRow,
  defaultOrderDate: string
): ValidatedImportRow {
  if (row.parseError) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason: sanitizeImportReason(row.parseError),
    };
  }

  const customerId = row.customerId.trim();
  if (
    customerId.length === 0 ||
    customerId.length > MAX_ENTITY_ID_LENGTH ||
    !ENTITY_ID_REGEX.test(customerId)
  ) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason: `Invalid customer_id: expected 1 to ${MAX_ENTITY_ID_LENGTH} characters matching [A-Za-z0-9._-].`,
    };
  }

  const productId = row.productId.trim();
  if (
    productId.length === 0 ||
    productId.length > MAX_ENTITY_ID_LENGTH ||
    !ENTITY_ID_REGEX.test(productId)
  ) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason: `Invalid product_id: expected 1 to ${MAX_ENTITY_ID_LENGTH} characters matching [A-Za-z0-9._-].`,
    };
  }

  const qtyRaw = row.quantityRaw.trim();
  if (!/^\d+$/.test(qtyRaw)) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason: `Invalid quantity: expected an integer between 1 and ${MAX_QUANTITY}.`,
    };
  }
  const quantity = Number(qtyRaw);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    return {
      ok: false,
      rowNumber: row.rowNumber,
      reason: `Invalid quantity: value is out of range (must be between 1 and ${MAX_QUANTITY}).`,
    };
  }

  let orderDate = defaultOrderDate;
  if (row.orderDateRaw !== undefined && row.orderDateRaw.trim().length > 0) {
    const parsedDate = parseIsoDateString(row.orderDateRaw.trim());
    if (!parsedDate) {
      return {
        ok: false,
        rowNumber: row.rowNumber,
        reason: "Invalid order_date: expected a valid YYYY-MM-DD calendar date.",
      };
    }
    orderDate = parsedDate;
  }

  let status: CreatableOrderStatus = "pending";
  if (row.statusRaw !== undefined && row.statusRaw.trim().length > 0) {
    const normalizedStatus = row.statusRaw.trim().toLowerCase();
    if (
      !CREATABLE_ORDER_STATUSES.includes(
        normalizedStatus as CreatableOrderStatus
      )
    ) {
      return {
        ok: false,
        rowNumber: row.rowNumber,
        reason: 'Invalid status: expected "pending" or "confirmed".',
      };
    }
    status = normalizedStatus as CreatableOrderStatus;
  }

  return {
    ok: true,
    rowNumber: row.rowNumber,
    customerId,
    productId,
    quantity,
    orderDate,
    status,
  };
}
