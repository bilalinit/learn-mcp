import { z } from "zod";
import type { Grant } from "./company-usage.ts";

const positive = z.int().positive();
const fence = z.tuple([
  positive,
  positive,
  z.int().min(0).max(2),
  z.enum(["free", "pro", "business"]),
  positive.nullable(),
]);
type Counts = { calls: number; reports: number; imports: number };
type Read = (query: string, ...args: string[]) => Record<string, unknown>[];
const dimensions = ["calls", "reports", "imports"] as const;
const zero = (): Counts => ({ calls: 0, reports: 0, imports: 0 });

export function assessUsage(
  read: Read,
  now: number,
  cycle?: Grant["cycle"],
  previousPaidKey?: number,
  maxRevision = Number.MAX_SAFE_INTEGER,
) {
  const current = new Date(now);
  const cutoff = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - 2, 1))
    .toISOString()
    .slice(0, 7);
  const months = read(
    `SELECT period FROM totals WHERE period>=?
    UNION SELECT period FROM operations WHERE period>=? OR state IN ('held','dispatched')`,
    cutoff,
    cutoff,
  );
  const moves: { period: string; proof: string; key: string; units: Counts }[] = [];
  let held = 0,
    dispatched = 0;
  const before = zero();
  for (const month of months) {
    const period = z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[012])$/)
      .parse(month.period);
    const recorded =
      read("SELECT calls,reports,imports FROM totals WHERE period=?", period)[0] ?? zero();
    const counted = zero();
    const groups = read(
      `SELECT fence,state,kind,count(*) n,max(issued) last_issue FROM operations
      WHERE period=? GROUP BY fence,state,kind`,
      period,
    );
    for (const group of groups) {
      const n = positive.parse(group.n);
      const state = z
        .enum(["held", "dispatched", "committed", "released", "expired"])
        .parse(group.state);
      if (state === "released" || state === "expired") continue;
      if (state === "held") held += n;
      if (state === "dispatched") dispatched += n;
      const kind = z.enum(["call", "report", "import"]).parse(group.kind);
      const proof = String(group.fence);
      const [revision, version, phase, plan, end] = fence.parse(JSON.parse(proof));
      if (
        revision > maxRevision ||
        version > revision ||
        (plan === "free" && (phase === 1) !== (end !== null)) ||
        (plan !== "free" && (!end || phase === 2 || positive.parse(group.last_issue) >= end))
      )
        throw Error("Invalid historical grant");
      const units = zero();
      if (state === "committed") {
        units.calls = n;
        if (kind === "report") units.reports = n;
        if (kind === "import") units.imports = n;
        for (const d of dimensions) counted[d] += units[d];
      }
      if (plan === "free") continue;
      // Only the signed grant can open an active budget. Earlier keys are
      // historical destinations, never a source of new authority.
      const same = cycle && end === cycle.key;
      if (
        !same &&
        (cycle ? cycle.start === undefined || end! > cycle.start : end !== previousPaidKey && end! > now)
      )
        throw Error("Unverified overlapping period");
      const key = "paid:" + (same ? cycle.key : end);
      moves.push({ period, proof, key, units });
    }
    for (const d of dimensions) {
      if (recorded[d] !== counted[d]) throw Error("Incomplete usage history");
      before[d] += counted[d];
    }
  }
  return { moves, held, dispatched, before, months: months.length };
}

export function migrateUsage(sql: SqlStorage, grant: Grant, now: number) {
  const read: Read = (query, ...args) => sql.exec(query, ...args).toArray();
  const sum = () =>
    sql
      .exec<Counts>("SELECT sum(calls) calls,sum(reports) reports,sum(imports) imports FROM totals")
      .one();
  const original = sum();
  let plan;
  try {
    plan = assessUsage(read, now, grant.cycle, grant.previousPaidKey, grant.revision);
  } catch (error) {
    if (error instanceof Error && error.message === "Incomplete usage history") throw error;
    throw Error("Legacy usage requires reviewed attribution");
  }
  const moved = new Set<string>();
  for (const { period, proof, key, units } of plan.moves) {
    const id = period + "/" + proof;
    if (!moved.has(id)) {
      const where = "period=? AND fence=? AND state IN ('held','dispatched','committed')";
      sql.exec(
        "INSERT INTO original_periods SELECT nonce,period,fence,kind,state FROM operations WHERE " +
          where,
        period,
        proof,
      );
      sql.exec("UPDATE operations SET period=? WHERE " + where, key, period, proof);
      moved.add(id);
    }
    if (!units.calls) continue;
    const args = dimensions.map((d) => units[d]);
    sql.exec(
      "UPDATE totals SET calls=calls-?,reports=reports-?,imports=imports-? WHERE period=?",
      ...args,
      period,
    );
    sql.exec(
      `INSERT INTO totals(period,calls,reports,imports) VALUES(?,?,?,?)
      ON CONFLICT(period) DO UPDATE SET calls=calls+excluded.calls,
      reports=reports+excluded.reports,imports=imports+excluded.imports`,
      key,
      ...args,
    );
  }
  const after = sum();
  if (dimensions.some((d) => original[d] !== after[d])) throw Error("Usage conservation failure");
  sql.exec(
    "INSERT INTO cycle_transition VALUES(1,?,?)",
    now,
    grant.cycle ? "paid:" + grant.cycle.key : null,
  );
}
