import type { DatabaseClient } from "./client.ts";
export async function transactionEvidence(client: DatabaseClient) {
  const row = (await client.query("SELECT pg_current_xact_id()::text AS xid,current_database() AS db"))
    .rows[0];
  return { db: String(row.db), xid: String(row.xid) };
}
export async function transactionOutcome(
  client: DatabaseClient,
  db: string,
  xid: string,
): Promise<"accepted" | "not_started" | "unknown"> {
  const row = (
    await client.query("SELECT pg_xact_status($1::xid8) AS outcome WHERE current_database()=$2", [xid, db])
  ).rows[0];
  return row?.outcome === "committed"
    ? "accepted"
    : row?.outcome === "aborted"
      ? "not_started"
      : "unknown";
}
