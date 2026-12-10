import { Client, type ClientConfig } from "pg";
import {
  type TenantScope,
  validateTenantSegment,
} from "../auth/tenant.ts";
import { redactConnectionStrings } from "./redact.ts";

export { redactConnectionStrings };

export class DatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigurationError";
  }
}

export class ClientSafeDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientSafeDatabaseError";
  }
}

export interface PgClientOptions {
  connectionTimeoutMillis?: number;
  queryTimeoutMillis?: number;
  createClient?: (config: ClientConfig) => Client;
}

const DEFAULT_CONNECTION_TIMEOUT_MS = 25_000;
const DEFAULT_QUERY_TIMEOUT_MS = 25_000;
const TRANSIENT_CONNECT_ERROR_RE =
  /Connection terminated unexpectedly|ECONNRESET|timeout expired|forcibly closed|Network connection lost|TLS handshake failed|10054/i;

function parsePostgresUri(rawValue: string | undefined, label: string): URL {
  const raw = rawValue?.trim() ?? "";
  if (raw.length === 0) {
    throw new DatabaseConfigurationError(`Neon Postgres ${label} is not configured.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new DatabaseConfigurationError(
      `${label} must be a valid postgres:// or postgresql:// connection string.`
    );
  }

  if (
    (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
    parsed.hostname.length === 0
  ) {
    throw new DatabaseConfigurationError(
      `${label} must use postgres:// or postgresql:// with a valid host.`
    );
  }

  return parsed;
}

/**
 * Validate and return direct owner `DATABASE_URL` (strictly for CLI migration/seed
 * scripts via `.dev.vars.db` and `TEST_DATABASE_URL` owner checks in tests — never used
 * for Worker runtime traffic, which connects through `HYPERDRIVE`), enforcing encrypted
 * TLS (`sslmode=verify-full` or `require`).
 */
export function resolveDatabaseUrl(env: { DATABASE_URL?: string }): string {
  const parsed = parsePostgresUri(env.DATABASE_URL, "DATABASE_URL");
  const sslMode = parsed.searchParams.get("sslmode")?.trim().toLowerCase() ?? "";
  if (sslMode !== "verify-full" && sslMode !== "require") {
    throw new DatabaseConfigurationError(
      "DATABASE_URL must enforce encrypted TLS using ?sslmode=verify-full or ?sslmode=require."
    );
  }
  return env.DATABASE_URL!.trim();
}

/**
 * Validate and return Cloudflare Hyperdrive's local proxy `connectionString`
 * without requiring `?sslmode=...` on the internal Worker-to-Hyperdrive hop.
 */
export function resolveHyperdriveConnectionString(
  hyperdrive: Pick<Hyperdrive, "connectionString"> | undefined
): string {
  const parsed = parsePostgresUri(hyperdrive?.connectionString, "HYPERDRIVE");
  return parsed.toString();
}

/**
 * Open a single per-call `pg.Client` inside the current Worker request I/O context,
 * attach a mandatory `error` listener before connecting, and guarantee `client.end()`.
 */
export async function withPgClient<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>,
  options?: PgClientOptions
): Promise<T> {
  const config: ClientConfig = {
    connectionString,
    connectionTimeoutMillis:
      options?.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    query_timeout: options?.queryTimeoutMillis ?? DEFAULT_QUERY_TIMEOUT_MS,
  };

  const maxConnectAttempts = options?.createClient ? 1 : 3;
  let lastConnectError: unknown;

  for (let attempt = 1; attempt <= maxConnectAttempts; attempt += 1) {
    const client = options?.createClient
      ? options.createClient(config)
      : new Client(config);

    let closing = false;

    // Neon computes scale to zero and drop idle sockets; an unattached error listener
    // on EventEmitter would otherwise surface as an unhandled isolate crash.
    client.on("error", (err: Error) => {
      // pg-cloudflare emits "This socket has been closed." asynchronously during/after
      // client.end() teardown when the underlying cloudflare:sockets reader unwinds.
      if (closing && err.message === "This socket has been closed.") {
        return;
      }
      console.error(
        "Postgres client error:",
        redactConnectionStrings(err.message)
      );
    });

    let connected = false;
    try {
      await client.connect();
      connected = true;
    } catch (connectErr: unknown) {
      lastConnectError = connectErr;
      closing = true;
      await client.end().catch(() => {});
      const msg =
        connectErr instanceof Error ? connectErr.message : String(connectErr);
      if (
        attempt < maxConnectAttempts &&
        TRANSIENT_CONNECT_ERROR_RE.test(msg)
      ) {
        continue;
      }
      throw connectErr;
    }

    if (connected) {
      try {
        return await fn(client);
      } finally {
        closing = true;
        await client.end().catch((endErr: unknown) => {
          const msg =
            endErr instanceof Error ? endErr.message : String(endErr);
          console.error(
            "Postgres client close error:",
            redactConnectionStrings(msg)
          );
        });
      }
    }
  }

  throw lastConnectError;
}

/**
 * Open a per-call `pg.Client` strictly through Cloudflare Hyperdrive.
 */
export async function withHyperdriveClient<T>(
  hyperdrive: Pick<Hyperdrive, "connectionString"> | undefined,
  fn: (client: Client) => Promise<T>,
  options?: PgClientOptions
): Promise<T> {
  const connectionString = resolveHyperdriveConnectionString(hyperdrive);
  return withPgClient(connectionString, fn, options);
}

/**
 * Wrap queries on an open `pg.Client` inside one transaction with transaction-local
 * `set_config('app.tenant_id', $1, true)` so pooled connections never leak tenant state.
 */
export async function forTenantOnClient<T>(
  client: Client,
  tenantOrOrgId: Pick<TenantScope, "orgId"> | string,
  fn: (client: Client, safeOrgId: string) => Promise<T>
): Promise<T> {
  const rawOrgId =
    typeof tenantOrOrgId === "string" ? tenantOrOrgId : tenantOrOrgId.orgId;
  const safeOrgId = validateTenantSegment("orgId", rawOrgId);

  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [safeOrgId]);
    const result = await fn(client, safeOrgId);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * Single Worker entrypoint for tenant-scoped Postgres queries: connects via Hyperdrive
 * and binds `app.tenant_id` for the lifetime of one transaction strictly from the verified token.
 */
export async function forTenant<T>(
  hyperdrive: Pick<Hyperdrive, "connectionString"> | undefined,
  tenant: Pick<TenantScope, "orgId"> | string,
  fn: (client: Client, safeOrgId: string) => Promise<T>,
  options?: PgClientOptions
): Promise<T> {
  return withHyperdriveClient(
    hyperdrive,
    (client) => forTenantOnClient(client, tenant, fn),
    options
  );
}
