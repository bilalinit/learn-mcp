// Offline operator tool. It never contacts a Worker or authorizes a grant.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { assessUsage } from "../src/do/usage-transition.ts";

const instant = z.int().positive();
const input = z.strictObject({
  observed: instant,
  revision: instant,
  previousPaidKey: instant.optional(),
  cycle: z.strictObject({ key: instant, start: instant.optional(), end: instant }).optional(),
});

function inspect(db: DatabaseSync, path: string) {
  const { observed, revision, cycle, previousPaidKey } = input.parse(
    JSON.parse(readFileSync(path, "utf8")),
  );
  if (cycle && (previousPaidKey || cycle.end <= observed || (cycle.start ?? 0) > observed))
    throw Error("Period");
  const read = (query: string, ...args: string[]) => db.prepare(query).all(...args);
  const table = (name: string) =>
    read("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).length > 0;
  const marker = table("cycle_transition") && read("SELECT id FROM cycle_transition WHERE id=1").length;
  if (table("usage_writer_v2") || marker) {
    if (!marker || !table("usage_writer_v2")) throw Error("Partial version");
    read("SELECT operation_digest,writer FROM operations LIMIT 1");
    read("SELECT writer FROM totals LIMIT 1");
    return {
      status: "forward_only",
      outstanding: read(
        "SELECT state,count(*) n FROM operations WHERE state IN ('held','dispatched') GROUP BY state",
      ),
    };
  }
  const authority = read("SELECT revision FROM authority WHERE id=1")[0];
  if (authority && Number(authority.revision) > revision) throw Error("Stale");
  const { moves, held, dispatched, before, months } = assessUsage(
    read,
    observed,
    cycle,
    previousPaidKey,
    revision,
  );
  const paid = { calls: 0, reports: 0, imports: 0 };
  for (const { units } of moves) {
    paid.calls += units.calls;
    paid.reports += units.reports;
    paid.imports += units.imports;
  }
  if (held || dispatched) process.exitCode = 2;
  return {
    status: held || dispatched ? "review_operations" : "compatible",
    months,
    before,
    paid,
    held,
    dispatched,
    paidPeriods: new Set(moves.map((m) => m.key)).size,
  };
}

let db: DatabaseSync | undefined;
try {
  if (process.argv.length !== 4) throw Error("Arguments");
  db = new DatabaseSync(process.argv[2], { readOnly: true });
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
  console.log(JSON.stringify(inspect(db, process.argv[3])));
} catch (error) {
  const reason =
    error instanceof Error &&
    [
      "Incomplete usage history",
      "Unverified overlapping period",
      "Invalid historical grant",
      "Partial version",
      "Period",
      "Stale",
    ].includes(error.message)
      ? error.message
      : "Invalid export or evidence";
  console.error(JSON.stringify({ status: "blocked", reason }));
  process.exitCode = 1;
} finally {
  db?.close();
}
