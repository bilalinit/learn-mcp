import type { DatabaseClient } from "./client.ts";
type C = DatabaseClient;
export async function latest(c: C, org: string) {
  return (
    await c.query("SELECT * FROM public.billing_events WHERE org_id=$1 ORDER BY revision DESC LIMIT 1", [
      org,
    ])
  ).rows[0];
}
export async function findSession(c: C, org: string, stage: string, id?: string) {
  return (
    await c.query(
      "SELECT * FROM public.billing_checkout_sessions WHERE org_id=$1 AND environment=$2 AND ($3::text IS NULL OR session_id=$3) ORDER BY created_at DESC LIMIT 1",
      [org, stage, id ?? null],
    )
  ).rows[0];
}
export async function beginSession(c: C, org: string, stage: string, plan: string) {
  const operation = crypto.randomUUID();
  await c.query(
    "INSERT INTO public.billing_checkout_sessions(org_id,environment,operation,intended) VALUES($1,$2,$3,$4)",
    [org, stage, operation, plan],
  );
  return operation;
}
export async function saveSession(c: C, org: string, stage: string, op: string, id: string, end: number) {
  const r = await c.query(
    "UPDATE public.billing_checkout_sessions SET session_id=$4,expires_at=to_timestamp($5) WHERE org_id=$1 AND environment=$2 AND operation=$3 AND (session_id IS NULL OR session_id=$4)",
    [org, stage, op, id, end],
  );
  if (r.rowCount !== 1) throw Error("Session conflict");
}
export async function seen(c: C, org: string, stage: string, id: string) {
  return !!(
    await c.query(
      "SELECT 1 FROM public.billing_events WHERE org_id=$1 AND environment=$2 AND event_id=$3",
      [org, stage, id],
    )
  ).rowCount;
}
export async function saveEvent(
  c: C,
  org: string,
  stage: string,
  op: string,
  id: string,
  revision: number,
  document: string,
  proof: string,
) {
  await c.query(
    "INSERT INTO public.billing_events(org_id,environment,operation,event_id,revision,document,proof) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [org, stage, op, id, revision, document, proof],
  );
}
export async function attest(secret: string, parts: unknown[]) {
  if (secret.length < 32) throw Error("Missing ledger key");
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    bytes.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return btoa(
    String.fromCharCode(
      ...new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes.encode(JSON.stringify(parts)))),
    ),
  );
}
export async function verifiedState(row: Record<string, string>, org: string, stage: string, key: string) {
  if (
    row.environment !== stage ||
    row.proof !==
      (await attest(key, [org, stage, row.operation, row.event_id, row.revision, row.document]))
  )
    throw Error("Invalid entitlement evidence");
  return JSON.parse(row.document);
}

export async function historicalSubscription(c: C, org: string, stage: string, ref: string, key: string) {
  const row = (
    await c.query(
      "SELECT * FROM public.billing_events WHERE org_id=$1 AND environment=$2 AND document::jsonb->>'subscription'=$3 ORDER BY revision DESC LIMIT 1",
      [org, stage, ref],
    )
  ).rows[0];
  return !!row && (await verifiedState(row, org, stage, key)).subscription === ref;
}
