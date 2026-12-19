export class InputRangeError extends RangeError {}
/**
 * Pure integer arithmetic and Asia/Karachi calendar helpers for Stockroom Inventory.
 * All stock quantities are integer base units and all monetary values are integer paisa.
 */

export const MAX_SAFE_INTEGER_QTY = 1_000_000_000_000; // Well within IEEE-754 safe integer & BIGINT
export const DEFAULT_BUSINESS_TIMEZONE = "Asia/Karachi";

export function assertPositiveInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_SAFE_INTEGER_QTY) {
    throw new InputRangeError(`${label} must be a positive safe integer.`);
  }
  return value;
}

export function assertNonNegativeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_SAFE_INTEGER_QTY) {
    throw new InputRangeError(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

export function multiplyExactInt(a: number, b: number, label: string): number {
  assertNonNegativeInt(a, `${label} factor A`);
  assertNonNegativeInt(b, `${label} factor B`);
  const product = a * b;
  if (!Number.isSafeInteger(product) || product > Number.MAX_SAFE_INTEGER) {
    throw new InputRangeError(`${label} overflows safe integer arithmetic.`);
  }
  return product;
}

export function multiplySignedDeltaInt(signedUnitDelta: number, qty: number, label: string): number {
  if (!Number.isSafeInteger(signedUnitDelta) || Math.abs(signedUnitDelta) > MAX_SAFE_INTEGER_QTY) {
    throw new InputRangeError(`${label} unit delta must be a safe integer.`);
  }
  const absProduct = multiplyExactInt(Math.abs(signedUnitDelta), qty, label);
  return signedUnitDelta < 0 ? -absProduct : absProduct;
}

export function addExactInt(a: number, b: number, label: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new InputRangeError(`${label} overflows safe integer arithmetic.`);
  }
  return sum;
}

/**
 * Format an instant as `YYYY-MM-DD` in the company's business timezone (default Asia/Karachi).
 */
export function businessDateInTimezone(
  at: Date = new Date(),
  timeZone: string = DEFAULT_BUSINESS_TIMEZONE
): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

/**
 * Format an instant as `YYYY-MM` in the company's business timezone (default Asia/Karachi).
 */
export function periodMonthInTimezone(
  at: Date = new Date(),
  timeZone: string = DEFAULT_BUSINESS_TIMEZONE
): string {
  return businessDateInTimezone(at, timeZone).slice(0, 7);
}

/**
 * Validate `YYYY-MM-DD` calendar date string without timezone drift.
 */
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m! - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Stock is usable through its printed expiry date (`expiryDate >= currentBusinessDate`).
 */
export function isLotExpired(
  expiryDate: string | null,
  currentBusinessDate: string
): boolean {
  if (expiryDate === null) {
    return false;
  }
  return expiryDate < currentBusinessDate;
}
