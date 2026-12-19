import { type TenantContext } from "../auth/tenant";
import { appendBusinessAuditLog, type DbClient as Client } from "../db/governance";
import { toFiniteInt } from "../db/format";
import { isValidIsoDate, multiplyExactInt } from "../domain/money-and-time";
import { DomainValidationError, requireCapability } from "./authz";

export const MAX_OPENING_IMPORT_ROWS = 100;
export const MAX_OPENING_IMPORT_BYTES = 64 * 1024;

export const EXPECTED_OPENING_CSV_HEADERS = [
  "sku",
  "pack_name",
  "quantity",
  "supplier_name",
  "supplier_batch_no",
  "expiry_date",
  "storage_area",
  "reason",
] as const;

export interface ParsedOpeningRow {
  rowNumber: number;
  sku: string;
  packName: string;
  quantity: number;
  supplierName: string;
  supplierBatchNo: string;
  expiryDate: string | null;
  storageArea: string;
  reason: string;
  rowIdentity: string;
}

export interface OpeningImportRowResult {
  rowNumber: number;
  sku: string;
  rowIdentity: string;
  businessIdentity?: string;
  appliedBaseQty?: number;
  status: "applied" | "duplicate_skipped" | "conflict" | "failed";
  errorReason?: string;
}

export interface OpeningImportSummary {
  batchId: string;
  totalRows: number;
  succeededRows: number;
  duplicateSkippedRows: number;
  conflictRows: number;
  failedRows: number;
  sqlStatementCount: number;
  validationMs: number;
  durationMs: number;
  rows: OpeningImportRowResult[];
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function openingRecords(text: string) {
  const records: { rowNumber: number; cols: string[] }[] = [];
  let line = 1, start = 1, cell = "";
  let cols: string[] = [];
  let quoted = false, closed = false;
  // A broken quote makes subsequent boundaries unsafe. Parse before any writes.
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i] ?? "\n";
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') { quoted = false; closed = true; }
      else {
        if (ch === "\n") line++;
        cell += ch;
      }
    } else if (ch === "," || ch === "\n" || ch === "\r") {
      cols.push(cell.trim());
      cell = "";
      closed = false;
      if (ch !== ",") {
        if (cols.length > 1 || cols[0]) records.push({ rowNumber: start, cols });
        if (ch === "\r" && text[i + 1] === "\n") i++;
        cols = [];
        start = ++line;
      }
    } else if (ch === '"' && !cell && !closed) quoted = true;
    else if (ch === '"' || (closed && !/\s/.test(ch))) {
      throw new DomainValidationError("Malformed CSV quotation at row " + start);
    } else cell += ch;
  }
  if (quoted) throw new DomainValidationError("Unterminated quoted field at row " + start);
  return records;
}

export async function parseOpeningInventoryCsv(csvText: string): Promise<{
  fileSha256: string;
  validRows: ParsedOpeningRow[];
  invalidRows: OpeningImportRowResult[];
  totalRows: number;
}> {
  const byteLength = Buffer.byteLength(csvText, "utf8");
  if (byteLength === 0) {
    throw new DomainValidationError("CSV file is empty.");
  }
  if (byteLength > MAX_OPENING_IMPORT_BYTES) {
    throw new DomainValidationError(
      `CSV file (${byteLength} bytes) exceeds 64 KiB limit (${MAX_OPENING_IMPORT_BYTES} bytes).`
    );
  }

  const rawLines = openingRecords(csvText);
  if (rawLines.length < 2) {
    throw new DomainValidationError("CSV must contain a header row and at least one data row.");
  }

  const headers = rawLines[0]!.cols.map((h) => h.toLowerCase());
  if (
    headers.length !== EXPECTED_OPENING_CSV_HEADERS.length ||
    EXPECTED_OPENING_CSV_HEADERS.some((expected, i) => headers[i] !== expected)
  ) {
    throw new DomainValidationError(
      `Invalid CSV header. Expected: ${EXPECTED_OPENING_CSV_HEADERS.join(",")}`
    );
  }

  const dataLines = rawLines.slice(1);
  if (dataLines.length > MAX_OPENING_IMPORT_ROWS) {
    throw new DomainValidationError(
      `CSV has ${dataLines.length} data rows, exceeding provisional limit of ${MAX_OPENING_IMPORT_ROWS} rows.`
    );
  }

  const fileSha256 = await sha256Hex(csvText);
  const validRows: ParsedOpeningRow[] = [];
  const invalidRows: OpeningImportRowResult[] = [];

  for (let i = 0; i < dataLines.length; i += 1) {
    const { rowNumber, cols } = dataLines[i]!;
    const sku = cols[0] ?? "";
    const packName = cols[1] ?? "";
    const qtyRaw = cols[2] ?? "";
    const supplierName = cols[3] ?? "";
    const supplierBatchNo = cols[4] ?? "";
    const expiryRaw = cols[5] ?? "";
    const storageArea = cols[6] ?? "";
    const reason = cols[7] ?? "";

    const qtyParsed = Number(qtyRaw);
    const normalizedQty =
      /^\d+$/.test(qtyRaw) && Number.isSafeInteger(qtyParsed) && qtyParsed > 0
        ? String(qtyParsed)
        : qtyRaw.trim();

    const rowIdentity = await sha256Hex(
      JSON.stringify([
        sku.trim().toUpperCase(),
        packName.trim().toLowerCase(),
        normalizedQty,
        supplierName.trim().toLowerCase(),
        supplierBatchNo.trim(),
        expiryRaw.trim(),
        storageArea.trim().toLowerCase(),
      ])
    );

    if (cols.length !== EXPECTED_OPENING_CSV_HEADERS.length) {
      invalidRows.push({
        rowNumber,
        sku,
        rowIdentity,
        status: "failed",
        errorReason: `Expected ${EXPECTED_OPENING_CSV_HEADERS.length} columns, got ${cols.length}.`,
      });
      continue;
    }

    if (!sku || !packName || !reason) {
      invalidRows.push({
        rowNumber,
        sku,
        rowIdentity,
        status: "failed",
        errorReason: "sku, pack_name, and reason are required.",
      });
      continue;
    }

    const qty = Number(qtyRaw);
    if (!/^\d+$/.test(qtyRaw) || !Number.isSafeInteger(qty) || qty <= 0) {
      invalidRows.push({
        rowNumber,
        sku,
        rowIdentity,
        status: "failed",
        errorReason: `Invalid positive integer quantity "${qtyRaw}".`,
      });
      continue;
    }

    if (expiryRaw !== "" && !isValidIsoDate(expiryRaw)) {
      invalidRows.push({
        rowNumber,
        sku,
        rowIdentity,
        status: "failed",
        errorReason: `Invalid expiry_date "${expiryRaw}" (expected YYYY-MM-DD).`,
      });
      continue;
    }

    validRows.push({
      rowNumber,
      sku,
      packName,
      quantity: qty,
      supplierName,
      supplierBatchNo,
      expiryDate: expiryRaw === "" ? null : expiryRaw,
      storageArea,
      reason,
      rowIdentity,
    });
  }

  return {
    fileSha256,
    validRows,
    invalidRows,
    totalRows: dataLines.length,
  };
}

/**
 * Import opening inventory CSV rows inside the caller's tenant transaction.
 * Pre-loads company catalog, packs, suppliers, storage areas, and previously
 * applied row identities in bulk so valid rows succeed without per-row N+1
 * round-trips and failed rows never roll back valid rows.
 */
export async function importOpeningInventoryCsv(
  client: Client,
  tenant: TenantContext,
  csvText: string
): Promise<OpeningImportSummary> {
  requireCapability(tenant, "imports:opening_inventory", "import opening inventory CSV");

  const startedAt = Date.now();
  const parsed = await parseOpeningInventoryCsv(csvText);
  const validationMs = Date.now() - startedAt;
  const batchId = `imp_${crypto.randomUUID()}`;
  let sqlStatementCount = 0;

  // Serialize concurrent opening imports per company so duplicate rows across
  // simultaneous uploads cannot double-insert lots before opening_import_rows commits.
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext('opening_import'))`, [
    tenant.orgId,
  ]);
  sqlStatementCount += 1;

  // Sequential bulk pre-loads (never concurrent client.query() on one pg.Client)
  const prodRes = await client.query<{ id: string; sku: string; is_active: boolean }>(
    `SELECT id, sku, is_active FROM public.products WHERE org_id = $1`,
    [tenant.orgId]
  );
  sqlStatementCount += 1;

  const packRes = await client.query<{
    id: string;
    product_id: string;
    pack_name: string;
    base_unit_multiplier: string | number;
    is_active: boolean;
  }>(
    `SELECT id, product_id, pack_name, base_unit_multiplier, is_active
     FROM public.product_packs WHERE org_id = $1`,
    [tenant.orgId]
  );
  sqlStatementCount += 1;

  const supRes = await client.query<{ id: string; name: string }>(
    `SELECT id, name FROM public.suppliers WHERE org_id = $1`,
    [tenant.orgId]
  );
  sqlStatementCount += 1;

  const areaRes = await client.query<{ id: string; name: string }>(
    `SELECT id, name FROM public.storage_areas WHERE org_id = $1`,
    [tenant.orgId]
  );
  sqlStatementCount += 1;

  const appliedRes = await client.query<{
    row_identity: string;
    business_identity: string | null;
    applied_base_qty: string | number | null;
  }>(
    `SELECT row_identity, business_identity, applied_base_qty FROM public.opening_import_rows
     WHERE org_id = $1 AND status = 'applied'`,
    [tenant.orgId]
  );
  sqlStatementCount += 1;

  const productBySku = new Map(
    prodRes.rows.filter((p) => p.is_active).map((p) => [p.sku.toUpperCase(), p.id])
  );
  const packByProdAndName = new Map(
    packRes.rows
      .filter((pk) => pk.is_active)
      .map((pk) => [
        `${pk.product_id}\0${pk.pack_name.toLowerCase()}`,
        {
          id: pk.id,
          name: pk.pack_name,
          multiplier: toFiniteInt(pk.base_unit_multiplier, "base_unit_multiplier"),
        },
      ])
  );
  const supplierByName = new Map(
    supRes.rows.map((s) => [s.name.toLowerCase(), s.id])
  );
  const areaByName = new Map(
    areaRes.rows.map((a) => [a.name.toLowerCase(), a.id])
  );
  const appliedByBiz = new Map<string, number>();
  for (const r of appliedRes.rows) {
    if (r.business_identity && r.applied_base_qty !== null) {
      appliedByBiz.set(r.business_identity, toFiniteInt(r.applied_base_qty, "applied_base_qty"));
    }
  }
  const seenValidBizInFile = new Map<string, number>();

  const rowResults: OpeningImportRowResult[] = [...parsed.invalidRows];
  let succeededRows = 0;
  let duplicateSkippedRows = parsed.invalidRows.filter(
    (r) => r.status === "duplicate_skipped"
  ).length;
  let conflictRows = 0;
  let failedRows = parsed.invalidRows.filter((r) => r.status === "failed").length;

  const readyToInsert: Array<{
    row: ParsedOpeningRow;
    productId: string;
    packId: string;
    packName: string;
    multiplier: number;
    baseQty: number;
    businessIdentity: string;
    supplierId: string | null;
    areaId: string | null;
  }> = [];

  for (const row of parsed.validRows) {

    const productId = productBySku.get(row.sku.toUpperCase());
    if (!productId) {
      failedRows += 1;
      rowResults.push({
        rowNumber: row.rowNumber,
        sku: row.sku,
        rowIdentity: row.rowIdentity,
        status: "failed",
        errorReason: `Unknown or inactive SKU "${row.sku}".`,
      });
      continue;
    }

    const pack = packByProdAndName.get(`${productId}\0${row.packName.toLowerCase()}`);
    if (!pack) {
      failedRows += 1;
      rowResults.push({
        rowNumber: row.rowNumber,
        sku: row.sku,
        rowIdentity: row.rowIdentity,
        status: "failed",
        errorReason: `Unknown or inactive pack "${row.packName}" for SKU "${row.sku}".`,
      });
      continue;
    }

    let supplierId: string | null = null;
    if (row.supplierName) {
      supplierId = supplierByName.get(row.supplierName.toLowerCase()) ?? null;
      if (!supplierId) {
        failedRows += 1;
        rowResults.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          rowIdentity: row.rowIdentity,
          status: "failed",
          errorReason: `Unknown supplier "${row.supplierName}".`,
        });
        continue;
      }
    }

    let areaId: string | null = null;
    if (row.storageArea) {
      areaId = areaByName.get(row.storageArea.toLowerCase()) ?? null;
      if (!areaId) {
        failedRows += 1;
        rowResults.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          rowIdentity: row.rowIdentity,
          status: "failed",
          errorReason: `Unknown storage area "${row.storageArea}".`,
        });
        continue;
      }
    }

    const baseQty = multiplyExactInt(row.quantity, pack.multiplier, "opening import base qty");
    // Quantity-independent and pack-independent business identity over canonical lot attributes
    const businessIdentity = await sha256Hex(
      JSON.stringify([
        productId,
        supplierId ?? "",
        row.supplierBatchNo.trim(),
        row.expiryDate ?? "",
        areaId ?? "",
      ])
    );

    const priorBaseQty = appliedByBiz.get(businessIdentity);
    if (priorBaseQty !== undefined) {
      if (priorBaseQty === baseQty) {
        duplicateSkippedRows += 1;
        rowResults.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          rowIdentity: row.rowIdentity,
          businessIdentity,
          status: "duplicate_skipped",
          errorReason: "Row matches already-applied opening inventory record; skipped.",
        });
      } else {
        conflictRows += 1;
        rowResults.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          rowIdentity: row.rowIdentity,
          businessIdentity,
          status: "conflict",
          errorReason:
            `Opening inventory conflict: this product/supplier/batch/expiry/area was already applied with ` +
            `${priorBaseQty} base unit(s), but this upload specifies ${baseQty} base unit(s). ` +
            `Use request_stock_adjustment (with owner approval) to correct existing opening stock.`,
        });
      }
      continue;
    }

    const inFileBaseQty = seenValidBizInFile.get(businessIdentity);
    if (inFileBaseQty !== undefined) {
      if (inFileBaseQty === baseQty) {
        duplicateSkippedRows += 1;
        rowResults.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          rowIdentity: row.rowIdentity,
          businessIdentity,
          status: "duplicate_skipped",
          errorReason: "Duplicate opening inventory record within the same CSV upload.",
        });
      } else {
        conflictRows += 1;
        rowResults.push({
          rowNumber: row.rowNumber,
          sku: row.sku,
          rowIdentity: row.rowIdentity,
          businessIdentity,
          status: "conflict",
          errorReason:
            `Conflicting duplicate opening inventory record within the same CSV upload ` +
            `(earlier row specified ${inFileBaseQty} base unit(s), this row specifies ${baseQty}).`,
        });
      }
      continue;
    }
    seenValidBizInFile.set(businessIdentity, baseQty);

    readyToInsert.push({
      row,
      productId,
      packId: pack.id,
      packName: pack.name,
      multiplier: pack.multiplier,
      baseQty,
      businessIdentity,
      supplierId,
      areaId,
    });
  }

  // Record batch header first
  await client.query(
    `INSERT INTO public.opening_import_batches (
       org_id, id, file_sha256, total_rows, succeeded_rows, failed_rows, actor_user_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      tenant.orgId,
      batchId,
      parsed.fileSha256,
      parsed.totalRows,
      readyToInsert.length,
      failedRows,
      tenant.userId,
    ]
  );
  sqlStatementCount += 1;

  // Bulk insert lots and movements for validated rows using SAVEPOINT per row only if needed,
  // or bulk unnest since all FK/pack/qty invariants were pre-validated above.
  if (readyToInsert.length > 0) {
    const lotIds = readyToInsert.map(() => `lot_${crypto.randomUUID()}`);
    const movIds = readyToInsert.map(() => `mov_${crypto.randomUUID()}`);

    await client.query(
      `INSERT INTO public.inventory_lots (
         org_id, id, product_id, supplier_id, storage_area_id,
         supplier_batch_no, expiry_date, physical_base_qty, quarantined_base_qty
       )
       SELECT $1, u.lot_id, u.product_id, u.supplier_id, u.area_id,
              u.batch_no, u.expiry_date, u.base_qty, 0
       FROM UNNEST(
         $2::text[], $3::text[], $4::text[], $5::text[],
         $6::text[], $7::date[], $8::bigint[]
       ) AS u(lot_id, product_id, supplier_id, area_id, batch_no, expiry_date, base_qty)`,
      [
        tenant.orgId,
        lotIds,
        readyToInsert.map((x) => x.productId),
        readyToInsert.map((x) => x.supplierId),
        readyToInsert.map((x) => x.areaId),
        readyToInsert.map((x) => x.row.supplierBatchNo),
        readyToInsert.map((x) => x.row.expiryDate),
        readyToInsert.map((x) => x.baseQty),
      ]
    );
    sqlStatementCount += 1;

    await client.query(
      `INSERT INTO public.stock_movements (
         org_id, id, product_id, lot_id, pack_id, movement_type, base_qty_delta,
         entered_qty, pack_name_snapshot, pack_multiplier_snapshot,
         reference_type, reference_id, reason, actor_user_id, operation_id
       )
       SELECT $1, u.mov_id, u.product_id, u.lot_id, u.pack_id, 'opening_import', u.base_qty,
              u.entered_qty, u.pack_name, u.multiplier,
              'opening_import', $2, u.reason, $3, $2
       FROM UNNEST(
         $4::text[], $5::text[], $6::text[], $7::text[], $8::bigint[],
         $9::bigint[], $10::text[], $11::bigint[], $12::text[]
       ) AS u(mov_id, product_id, lot_id, pack_id, base_qty, entered_qty, pack_name, multiplier, reason)`,
      [
        tenant.orgId,
        batchId,
        tenant.userId,
        movIds,
        readyToInsert.map((x) => x.productId),
        lotIds,
        readyToInsert.map((x) => x.packId),
        readyToInsert.map((x) => x.baseQty),
        readyToInsert.map((x) => x.row.quantity),
        readyToInsert.map((x) => x.packName),
        readyToInsert.map((x) => x.multiplier),
        readyToInsert.map((x) => x.row.reason),
      ]
    );
    sqlStatementCount += 1;

    for (const item of readyToInsert) {
      succeededRows += 1;
      rowResults.push({
        rowNumber: item.row.rowNumber,
        sku: item.row.sku,
        rowIdentity: item.row.rowIdentity,
        businessIdentity: item.businessIdentity,
        appliedBaseQty: item.baseQty,
        status: "applied",
      });
    }
  }

  // Persist all row outcomes in bulk
  rowResults.sort((a, b) => a.rowNumber - b.rowNumber);
  if (rowResults.length > 0) {
    await client.query(
      `INSERT INTO public.opening_import_rows (
         org_id, batch_id, row_identity, business_identity, applied_base_qty, row_number, sku, status, error_reason
       )
       SELECT $1, $2, u.row_identity, u.business_identity, u.applied_base_qty, u.row_number, u.sku, u.status, u.error_reason
       FROM UNNEST($3::text[], $4::text[], $5::bigint[], $6::int[], $7::text[], $8::text[], $9::text[])
         AS u(row_identity, business_identity, applied_base_qty, row_number, sku, status, error_reason)`,
      [
        tenant.orgId,
        batchId,
        rowResults.map((r) => r.rowIdentity),
        rowResults.map((r) => r.businessIdentity ?? null),
        rowResults.map((r) => r.appliedBaseQty ?? null),
        rowResults.map((r) => r.rowNumber),
        rowResults.map((r) => r.sku),
        rowResults.map((r) => r.status),
        rowResults.map((r) => r.errorReason ?? null),
      ]
    );
    sqlStatementCount += 1;
  }

  await appendBusinessAuditLog(client, tenant, {
    action: "opening_inventory_imported",
    entityType: "opening_import_batch",
    entityId: batchId,
    after: { totalRows: parsed.totalRows, succeededRows, duplicateSkippedRows, conflictRows, failedRows },
  });
  sqlStatementCount += 1;

  return {
    batchId,
    totalRows: parsed.totalRows,
    succeededRows,
    duplicateSkippedRows,
    conflictRows,
    failedRows,
    sqlStatementCount,
    validationMs,
    durationMs: Date.now() - startedAt,
    rows: rowResults,
  };
}
