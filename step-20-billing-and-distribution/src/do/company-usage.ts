import { migrateUsage } from "./usage-transition.ts";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { plans, planCodes } from "../db/billing-plans.ts";
import type { Entitlement } from "../db/subscriptions.ts";

const dimensions = ["calls", "reports", "imports"] as const;
type Units = Record<(typeof dimensions)[number], number>;
const costs = {
  call: { calls: 1, reports: 0, imports: 0 },
  report: { calls: 1, reports: 1, imports: 0 },
  import: { calls: 1, reports: 0, imports: 1 },
} as const;
export type Kind = keyof typeof costs;
const operation = z.strictObject({
  nonce: z.uuidv4(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  scope: z.string(),
  issued: z.int().nonnegative(),
  kind: z.enum(["call", "report", "import"]),
});
export type Operation = z.infer<typeof operation>;
export type Grant = Entitlement & { scope: string; observed: number };
const authority = z.strictObject({
  previousPaidKey: z.int().positive().optional(),
  cycle: z.strictObject({
    key: z.int().positive(),
    start: z.int().nonnegative().optional(),
    end: z.int().positive(),
    cancels: z.boolean().optional(),
  }).optional(),
  scope: z.string(),
  observed: z.int().nonnegative(),
  plan: z.enum(planCodes),
  revision: z.int().positive(),
  version: z.int().positive(),
  phase: z.int().min(0).max(2),
  validUntil: z.int().positive().nullable(),
});
const day = 86_400_000;
const lease = 300_000;
const retention = 93 * day;
type State = "held" | "dispatched" | "committed" | "released" | "expired";
type Entry = {
  digest: string;
  issued: number;
  period: string;
  kind: Kind;
  state: State;
  deadline: number;
  fence: string;
};
export type Decision =
  | { ok: true; state: State; replay: true }
  | { ok: true; state: "held"; replay: false; period: string }
  | { ok: false; exhausted: keyof Units | "capacity" };
export type Evidence = "abandoned" | "dispatch" | "unknown" | "accepted" | "not_started";
type Transition = Evidence | "commit" | "release";

export function month(now: number) {
  const date = new Date(now);
  return {
    period: date.toISOString().slice(0, 7),
    resetAt: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
  };
}

// The clock is an internal dependency of the ledger, never an RPC parameter.
export class UsageLedger {
  private storage: DurableObjectStorage;
  private sql: SqlStorage;
  private scope: string;
  private clock: () => number;

  constructor(storage: DurableObjectStorage, scope: string, clock = () => Date.now()) {
    this.storage = storage;
    this.sql = storage.sql;
    this.scope = scope;
    this.clock = clock;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS cycle_transition (
        id INTEGER PRIMARY KEY CHECK(id=1), at_ms INTEGER, paid_key TEXT);
      CREATE TABLE IF NOT EXISTS original_periods (
        nonce TEXT PRIMARY KEY, period TEXT, fence TEXT, kind TEXT, state TEXT);
      CREATE TABLE IF NOT EXISTS authority (
        id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER, version INTEGER, phase INTEGER, fence TEXT);
      CREATE TABLE IF NOT EXISTS totals (
        period TEXT PRIMARY KEY, calls INTEGER CHECK(calls>=0),
        reports INTEGER CHECK(reports>=0), imports INTEGER CHECK(imports>=0));
      CREATE TABLE IF NOT EXISTS operations (
        nonce TEXT PRIMARY KEY, digest TEXT NOT NULL, issued INTEGER NOT NULL, period TEXT NOT NULL,
        kind TEXT NOT NULL, state TEXT NOT NULL, deadline INTEGER NOT NULL, fence TEXT NOT NULL,
        purge INTEGER);
      CREATE TABLE IF NOT EXISTS delivery_incidents (
        requester TEXT, job TEXT, batch INTEGER, observed INTEGER, PRIMARY KEY(requester,job,batch));
      CREATE INDEX IF NOT EXISTS incident_age ON delivery_incidents(observed);
      CREATE TABLE IF NOT EXISTS mutations (
        nonce TEXT PRIMARY KEY REFERENCES operations(nonce) ON DELETE CASCADE,
        tool TEXT NOT NULL, fingerprint TEXT UNIQUE, db TEXT, xid TEXT, reference TEXT);
      CREATE INDEX IF NOT EXISTS recoverable ON mutations(xid) WHERE xid IS NOT NULL;
      CREATE INDEX IF NOT EXISTS active ON operations(state,period,deadline);
      CREATE INDEX IF NOT EXISTS cleanup ON operations(purge) WHERE purge IS NOT NULL;
    `);
  }

  private digestColumn() {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE name='usage_writer_v2'").toArray().length
      ? "operation_digest" : "digest";
  }

  private verify(g: Grant, now: number) {
    authority.parse(g);
    if (
      (g.cycle && (g.plan === "free" || g.validUntil === null || g.validUntil > g.cycle.end ||
        (g.cycle.start !== undefined && (g.cycle.start > g.observed || g.cycle.start >= g.cycle.end)))) ||
      g.scope !== this.scope ||
      g.version > g.revision ||
      now - g.observed > 60_000 ||
      g.observed > now + 5000 ||
      (g.validUntil !== null && now >= g.validUntil)
    )
      throw Error("Invalid or expired entitlement");
    const old = this.sql
      .exec<{ revision: number; version: number; phase: number; fence: string }>(
        "SELECT * FROM authority WHERE id=1",
      )
      .toArray()[0];
    const fields = [g.revision, g.version, g.phase, g.plan, g.validUntil];
    // Keep old dispatch fences usable for the original signed end. An overlapping
    // replacement can have a different allowance key from its access expiry.
    if (g.cycle && g.cycle.key !== g.validUntil) fields.push(g.cycle.key);
    const fence = JSON.stringify(fields);
    // A timed change within one revision may only reduce access.
    if (g.phase === 2 && g.plan !== "free") throw Error("Invalid expiry");
    if (old && g.revision === old.revision && g.phase > old.phase) {
      const [, , , priorPlan, until] = JSON.parse(old.fence) as [
        number,
        number,
        number,
        Grant["plan"],
        number | null,
      ];
      if (
        until === null ||
        now < until ||
        g.version !== old.version ||
        plans[g.plan].cents > plans[priorPlan].cents
      )
        throw Error("Invalid scheduled change");
    }
    if (
      old &&
      (g.revision < old.revision ||
        g.version < old.version ||
        (g.revision === old.revision &&
          (g.phase < old.phase || (g.phase === old.phase && old.fence !== fence))))
    )
      throw Error("Stale entitlement");
    const migrated = this.digestColumn() === "operation_digest";
    const marked = this.sql.exec("SELECT id FROM cycle_transition").toArray().length === 1;
    if (marked !== migrated) throw Error("Inconsistent usage attribution marker");
    if (!migrated) {
      migrateUsage(this.sql, g, now);
      // Legacy settlement reads digest by name. Legacy inserts use positional values.
      this.sql.exec(`ALTER TABLE operations RENAME COLUMN digest TO operation_digest;
        ALTER TABLE operations ADD COLUMN writer INTEGER DEFAULT 2;
        ALTER TABLE totals ADD COLUMN writer INTEGER DEFAULT 2;
        CREATE TABLE usage_writer_v2 (id INTEGER PRIMARY KEY);`);
    }
    if (old?.fence !== fence)
      this.sql.exec(
        "INSERT OR REPLACE INTO authority VALUES(1,?,?,?,?)",
        g.revision,
        g.version,
        g.phase,
        fence,
      );
    return fence;
  }

  private read(g: Grant, now: number) {
    const { period, resetAt } = g.cycle
      ? { period: "paid:" + g.cycle.key, resetAt: g.validUntil! }
      : month(now);
    const consumed = this.sql
      .exec<Units>("SELECT calls,reports,imports FROM totals WHERE period=?", period)
      .toArray()[0] ?? { calls: 0, reports: 0, imports: 0 };
    const outstanding = this.sql
      .exec<Units>(
        `SELECT count(*) calls,coalesce(sum(kind='report'),0) reports,
      coalesce(sum(kind='import'),0) imports FROM operations WHERE period=? AND
      (state='dispatched' OR (state='held' AND deadline>?))`,
        period,
        now,
      )
      .one();
    const remaining = { ...consumed };
    for (const d of dimensions)
      remaining[d] = Math.max(0, plans[g.plan][d] - consumed[d] - outstanding[d]);
    return { period, resetAt, consumed, outstanding, remaining };
  }

  snapshot(g: Grant) {
    return this.storage.transactionSync(() => {
      const now = this.clock();
      this.verify(g, now);
      return this.read(g, now);
    });
  }

  private find(op: Operation, now: number): Entry | undefined {
    operation.parse(op);
    if (op.scope !== this.scope) throw Error("Invalid usage scope");
    const row = this.sql.exec<Entry>("SELECT *, " + this.digestColumn() + " AS digest FROM operations WHERE nonce=?", op.nonce).toArray()[0];
    if (row && (op.digest !== row.digest || op.issued !== row.issued || op.kind !== row.kind))
      throw Error("Operation identity mismatch");
    if (row?.state === "held" && now >= row.deadline) row.state = "expired";
    return row;
  }

  reserve(g: Grant, op: Operation): Decision {
    const now = this.clock();
    const fence = this.storage.transactionSync(() => this.verify(g, now));
    return this.storage.transactionSync<Decision>(() => {
      const prior = this.find(op, now);
      if (prior) return { ok: true, replay: true, state: prior.state };
      // Forgotten receipts cannot become new work. New intents have a short admission window.
      if (op.issued > now + 5000 || now - op.issued >= lease) throw Error("Expired operation");
      const { period, remaining } = this.read(g, now);
      for (const d of dimensions) if (costs[op.kind][d] > remaining[d]) return { ok: false, exhausted: d };
      this.sql.exec(
        "DELETE FROM operations WHERE nonce IN (SELECT nonce FROM operations WHERE purge<=? LIMIT 64)",
        now,
      );
      // Retain aggregate evidence independently of the replay receipt horizon.
      // Fail closed if unresolved dispatches or repeated abandoned requests accumulate.
      if (this.sql.exec<{ n: number }>("SELECT count(*) n FROM operations").one().n >= 50000)
        return { ok: false, exhausted: "capacity" };
      this.sql.exec(
        "INSERT INTO operations(nonce,operation_digest,issued,period,kind,state,deadline,fence,purge) VALUES(?,?,?,?,?,'held',?,?,?)",
        op.nonce,
        op.digest,
        op.issued,
        period,
        op.kind,
        now + lease,
        fence,
        now + retention,
      );
      return { ok: true, replay: false, state: "held", period };
    });
  }

  flagDelivery(requester: string, job: string, batch: number) {
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM delivery_incidents WHERE observed<?", this.clock() - retention);
      if (this.sql.exec<{ n: number }>("SELECT count(*) n FROM delivery_incidents").one().n >= 10000)
        throw Error("Delivery incident capacity reached");
      this.sql.exec(
        "INSERT OR REPLACE INTO delivery_incidents VALUES(?,?,?,?)",
        requester,
        job,
        batch,
        this.clock(),
      );
    });
  }
  deliveryFailed(requester: string, job: string) {
    return (
      this.sql
        .exec("SELECT 1 FROM delivery_incidents WHERE requester=? AND job=? LIMIT 1", requester, job)
        .toArray().length > 0
    );
  }
  beginMutation(op: Operation, tool: string, fingerprint: string) {
    return this.storage.transactionSync(() => {
      if (this.find(op, this.clock())?.state !== "dispatched") throw Error("Not dispatched");
      return (
        this.sql
          .exec(
            "INSERT OR IGNORE INTO mutations(nonce,tool,fingerprint) VALUES(?,?,?) RETURNING nonce",
            op.nonce,
            tool,
            fingerprint,
          )
          .toArray().length === 1
      );
    });
  }
  evidence(op: Operation, db: string, xid: string, reference: string) {
    if (
      this.find(op, this.clock())?.state !== "dispatched" ||
      !/^\d+$/.test(xid) ||
      reference.length > 256 ||
      this.sql
        .exec(
          "UPDATE mutations SET db=?,xid=?,reference=? WHERE nonce=? AND xid IS NULL RETURNING nonce",
          db,
          xid,
          reference,
          op.nonce,
        )
        .toArray().length !== 1
    )
      throw Error("Invalid transaction receipt");
  }
  completeExternal(op: Operation, reference: string) {
    if (!/^[0-9a-f]{64}$/.test(reference)) throw Error("Invalid evidence");
    const row = this.find(op, this.clock());
    if (row?.state === "committed") return;
    if (
      row?.state !== "dispatched" ||
      !this.sql
        .exec(
          "UPDATE mutations SET reference=? WHERE nonce=? AND tool IN ('invite_member','remove_member') AND (reference IS NULL OR reference=?) RETURNING nonce",
          reference,
          op.nonce,
          reference,
        )
        .toArray().length
    )
      throw Error("Missing external receipt");
    this.settle(op, "accepted");
  }
  recordJob(op: Operation, db: string, xid: string, id: string, provisional: boolean) {
    this.storage.transactionSync(() => {
      if (op.kind === "call" || !id || (provisional && op.kind !== "report"))
        throw Error("Invalid job evidence");
      this.sql.exec("INSERT INTO mutations(nonce,tool) VALUES(?,?)", op.nonce,
        provisional ? "provisional" : op.kind);
      this.evidence(op, db, xid, id);
    });
  }

  pendingJobs() {
    return this.sql.exec<{nonce:string;digest:string;issued:number;kind:Kind;
      db:string|null;xid:string|null;reference:string|null;tool:string|null}>(
      `SELECT nonce,${this.digestColumn()} AS digest,issued,kind,db,xid,reference,tool FROM operations
       LEFT JOIN mutations USING(nonce) WHERE state='dispatched' AND kind IN ('report','import')
       ORDER BY issued LIMIT 32`).toArray().map(({db,xid,reference,tool,...op}) =>
        ({db,xid,reference,tool,op:{...op,scope:this.scope}}));
  }

  pending() {
    return this.sql
      .exec<{ nonce: string; digest: string; issued: number; db: string; xid: string }>(
        "SELECT nonce," + this.digestColumn() + " AS digest,issued,db,xid FROM mutations JOIN operations USING(nonce) WHERE kind='call' AND xid IS NOT NULL AND state='dispatched' LIMIT 32",
      )
      .toArray()
      .map(({ db, xid, ...op }) => ({ db, xid, op: { ...op, kind: "call" as const, scope: this.scope } }));
  }
  settle(op: Operation, action: Transition, grant?: Grant): State {
    // Persist a newer authority even if it invalidates this hold. No awaits between transactions.
    const now = this.clock();
    const current =
      action === "dispatch" && grant
        ? this.storage.transactionSync(() => this.verify(grant, now))
        : undefined;
    return this.storage.transactionSync<State>(() => {
      const row = this.find(op, now);
      if (!row) throw Error("Unknown operation");
      if (action === "unknown") {
        if (row.state !== "held") return row.state;
        // Quarantine uncertainty, even if the dispatch acknowledgment was lost.
        this.sql.exec("UPDATE operations SET state='dispatched',purge=NULL WHERE nonce=?", op.nonce);
        return "dispatched";
      }
      if (action === "dispatch") {
        if (row.state !== "held" || current !== row.fence)
          throw Error("Dispatch requires a current unstarted hold");
        this.sql.exec("UPDATE operations SET state='dispatched',purge=NULL WHERE nonce=?", op.nonce);
        return "dispatched";
      }
      if (action === "abandoned") {
        if (row.state === "committed") return row.state;
        action = "not_started";
      }
      if (!["release", "not_started", "commit", "accepted"].includes(action))
        throw Error("Unknown settlement");
      const charge = action === "commit" || action === "accepted";
      const next = charge ? "committed" : "released";
      if (row.state === next) return next;
      if (row.state === "expired" && !charge) return "expired";
      if (row.state !== "held" && row.state !== "dispatched") throw Error("Conflicting settlement");
      if (row.state === "dispatched" && action === "release")
        throw Error("Dispatch requires durable evidence");
      if (charge) {
        const cost = costs[row.kind];
        this.sql.exec(
          `INSERT INTO totals(period,calls,reports,imports) VALUES(?,?,?,?) ON CONFLICT(period) DO UPDATE SET
          calls=calls+excluded.calls,reports=reports+excluded.reports,imports=imports+excluded.imports`,
          row.period,
          cost.calls,
          cost.reports,
          cost.imports,
        );
      }
      this.sql.exec("UPDATE mutations SET fingerprint=NULL,xid=NULL WHERE nonce=?", op.nonce);
      this.sql.exec(
        "UPDATE operations SET state=?,purge=? WHERE nonce=?",
        next,
        now + retention,
        op.nonce,
      );
      return next;
    });
  }
}

export class CompanyUsage extends DurableObject {
  #ledger: UsageLedger;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#ledger = new UsageLedger(ctx.storage, ctx.id.toString());
  }
  async flagDelivery(requester: string, job: string, batch: number) {
    this.#ledger.flagDelivery(requester, job, batch);
  }
  async deliveryFailed(requester: string, job: string) {
    return this.#ledger.deliveryFailed(requester, job);
  }
  async beginMutation(op: Operation, tool: string, fingerprint: string) {
    return this.#ledger.beginMutation(op, tool, fingerprint);
  }
  async evidence(op: Operation, db: string, xid: string, reference: string) {
    this.#ledger.evidence(op, db, xid, reference);
  }
  async completeExternal(op: Operation, reference: string) {
    this.#ledger.completeExternal(op, reference);
  }
  async recordJob(op: Operation, db: string, xid: string, id: string, provisional: boolean) {
    this.#ledger.recordJob(op,db,xid,id,provisional);
  }
  async pendingJobs() {
    return this.#ledger.pendingJobs();
  }
  async pending() {
    return this.#ledger.pending();
  }
  async snapshot(grant: Grant) {
    return this.#ledger.snapshot(grant);
  }
  async reserve(grant: Grant, op: Operation) {
    return this.#ledger.reserve(grant, op);
  }
  async commit(op: Operation) {
    return this.#ledger.settle(op, "commit");
  }
  async release(op: Operation) {
    return this.#ledger.settle(op, "release");
  }
  // Only trusted internal orchestration may attest an outcome from a durable receipt.
  async reconcile(op: Operation, evidence: Evidence, grant?: Grant) {
    return this.#ledger.settle(op, evidence, grant);
  }
}
