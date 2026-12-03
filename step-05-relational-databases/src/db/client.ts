import { Client, type ClientConfig } from "pg";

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

const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_QUERY_TIMEOUT_MS = 10_000;

/**
 * Validate and return `DATABASE_URL` from Worker bindings without ever echoing
 * credentials or connection strings in thrown errors.
 */
export function resolveDatabaseUrl(env: { DATABASE_URL?: string }): string {
  const raw = env.DATABASE_URL?.trim() ?? "";
  if (raw.length === 0) {
    throw new DatabaseConfigurationError(
      "Neon Postgres DATABASE_URL is not configured."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new DatabaseConfigurationError(
      "DATABASE_URL must be a valid postgres:// or postgresql:// connection string."
    );
  }

  if (
    (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
    parsed.hostname.length === 0
  ) {
    throw new DatabaseConfigurationError(
      "DATABASE_URL must use postgres:// or postgresql:// with a valid host."
    );
  }

  const sslMode = parsed.searchParams.get("sslmode")?.trim().toLowerCase() ?? "";
  if (sslMode !== "verify-full" && sslMode !== "require") {
    throw new DatabaseConfigurationError(
      "DATABASE_URL must enforce encrypted TLS using ?sslmode=verify-full or ?sslmode=require."
    );
  }

  return raw;
}

/**
 * Strip any accidental connection URI credentials before logging Postgres errors.
 */
export function redactConnectionStrings(text: string): string {
  return text.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgresql://[REDACTED]");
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

  try {
    await client.connect();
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
