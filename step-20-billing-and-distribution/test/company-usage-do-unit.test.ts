/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { usageStub, operationFor } from "../src/do/company-usage-helpers";
import { UsageLedger, type Grant, type Kind } from "../src/do/company-usage";
import type { TenantContext } from "../src/auth/tenant";

const worker = env as unknown as Env;
function setup(plan: Grant["plan"] = "free") {
  const tenant: TenantContext = {
    orgId: crypto.randomUUID(),
    userId: "user_a",
    requestId: crypto.randomUUID(),
    role: "member",
    tier: "shared",
    dbBindingName: "HYPERDRIVE",
    companyName: "Example",
    userName: "Example",
  };
  const stub = usageStub(worker, tenant);
  const grant: Grant = {
    scope: stub.id.toString(),
    observed: Date.now(),
    plan,
    revision: 1,
    version: 1,
    phase: 0,
    validUntil: null,
  };
  const intent = (kind: Kind = "call") => operationFor(worker, tenant, "example", kind, { n: 1 });
  return { tenant, stub, grant, intent };
}

describe("SQLite CompanyUsage", () => {
  it.each([
    ["call", "calls", 97, 100],
    ["report", "reports", 22, 25],
    ["import", "imports", 17, 20],
  ] as const)("reserves exactly 3 of 20 concurrent %s requests", async (kind, dimension, used, limit) => {
    const { tenant, stub, grant, intent } = setup(kind === "call" ? "free" : "pro");
    for (let i = 0; i < used; i++) {
      const op = await intent(kind);
      expect((await stub.reserve(grant, op)).ok).toBe(true);
      await stub.commit(op);
    }
    expect((await stub.snapshot(grant)).remaining[dimension]).toBe(3);
    const ops = await Promise.all(Array.from({ length: 20 }, () => intent(kind)));
    const results = await Promise.all(ops.map((op) => stub.reserve(grant, op)));
    const wins = ops.filter((_, i) => results[i].ok);
    expect(wins).toHaveLength(3);
    expect(results.filter((r) => !r.ok && r.exhausted === dimension)).toHaveLength(17);
    const pending = await stub.snapshot(grant);
    expect(pending.outstanding.calls).toBe(3);
    expect(pending.outstanding[dimension]).toBe(3);
    expect(pending.remaining[dimension]).toBe(0);
    await Promise.all(wins.map((op) => stub.commit(op)));
    await evictDurableObject(stub);
    const reloaded = usageStub(worker, tenant);
    const final = await reloaded.snapshot(grant);
    expect(final.consumed.calls).toBe(used + 3);
    expect(final.consumed[dimension]).toBe(limit);
    expect(final.outstanding.calls).toBe(0);
    expect(final.remaining[dimension]).toBe(0);
    expect(await reloaded.reserve(grant, wins[0])).toEqual({ ok: true, state: "committed", replay: true });
  });

  it("binds identity to arguments, tool, company and member", async () => {
    const { tenant, stub, grant, intent } = setup();
    const a = await intent(),
      b = await intent();
    expect(a.nonce).not.toBe(b.nonce);
    const other = setup();
    const member = { ...tenant, userId: "user_b" };
    expect(usageStub(worker, member).id.toString()).toBe(grant.scope);
    expect(() => usageStub(worker, { ...tenant, orgId: "forged:id" })).toThrow();
    expect(() => usageStub({} as Env, tenant)).toThrow();
    for (const t of [member, other.tenant])
      await expect(operationFor(worker, t, "example", "call", { n: 1 }, a)).rejects.toThrow();
    await expect(operationFor(worker, tenant, "example", "call", { n: 2 }, a)).rejects.toThrow();
    await expect(operationFor(worker, tenant, "different", "call", { n: 1 }, a)).rejects.toThrow();
    const retry = await operationFor(worker, tenant, "example", "call", { n: 1 }, a);
    await stub.reserve(grant, a);
    expect(await stub.reserve(grant, retry)).toMatchObject({ replay: true });
    await expect(Promise.resolve(stub.reserve(grant, { ...a, digest: "a".repeat(64) }))).rejects.toThrow();
    await expect(Promise.resolve(other.stub.reserve(other.grant, a))).rejects.toThrow();
    await expect(Promise.resolve(other.stub.snapshot(grant))).rejects.toThrow();
    await stub.commit(a);
    await stub.commit(a);
    await expect(Promise.resolve(stub.release(a))).rejects.toThrow();
    await stub.reserve(grant, b);
    await stub.commit(b);
    expect((await usageStub(worker, member).snapshot(grant)).consumed.calls).toBe(2);
    expect((await other.stub.snapshot(other.grant)).consumed.calls).toBe(0);
  });

  it("releases an unstarted hold once and refuses partial import charging", async () => {
    const { stub, grant, intent } = setup();
    const op = await intent("import");
    await stub.reserve(grant, op);
    expect(await stub.reserve(grant, await intent("import"))).toEqual({ ok: false, exhausted: "imports" });
    expect((await stub.snapshot(grant)).remaining.calls).toBe(99);
    expect(await stub.release(op)).toBe("released");
    expect(await stub.release(op)).toBe("released");
    await expect(Promise.resolve(stub.commit(op))).rejects.toThrow();
    expect((await stub.snapshot(grant)).remaining.calls).toBe(100);
  });

  it("preserves Free history separately on upgrade and downgrade with stale update rejection", async () => {
    const { stub, grant, intent } = setup();
    const end = Date.now() + 86400000;
    const pro = { ...grant, plan: "pro" as const, revision: 2, validUntil: end, cycle: {key:end,end,start:grant.observed} };
    for (const g of [grant, pro, pro]) {
      const op = await intent("import");
      await stub.reserve(g, op);
      await stub.commit(op);
    }
    expect((await stub.snapshot(pro)).remaining.imports).toBe(18);
    const free = { ...grant, revision: 3, version: 2 };
    expect((await stub.snapshot(free)).remaining.imports).toBe(0);
    await expect(Promise.resolve(stub.snapshot(pro))).rejects.toThrow();
    await expect(Promise.resolve(stub.snapshot({ ...pro, revision: 4 }))).rejects.toThrow();
    await expect(Promise.resolve(stub.snapshot({ ...free, plan: "business" }))).rejects.toThrow();
    await expect(
      Promise.resolve(stub.snapshot({ ...free, validUntil: Date.now() - 1 })),
    ).rejects.toThrow();
  });

  it("dispatches once, retains ambiguous work and reconciles from evidence", async () => {
    const { stub, grant, intent } = setup();
    for (const evidence of ["accepted", "not_started"] as const) {
      const op = await intent();
      await stub.reserve(grant, op);
      expect(await stub.reconcile(op, "dispatch", grant)).toBe("dispatched");
      await expect(Promise.resolve(stub.reconcile(op, "dispatch", grant))).rejects.toThrow();
      await expect(Promise.resolve(stub.release(op))).rejects.toThrow();
      expect(await stub.reconcile(op, "unknown")).toBe("dispatched");
      await stub.reconcile(op, evidence);
      await stub.reconcile(op, evidence);
    }
    expect((await stub.snapshot(grant)).consumed.calls).toBe(1);
  });

  it("keeps the newer authority when a pending dispatch fails and never refunds uncertain work", async () => {
    const { stub, grant, intent } = setup("pro");
    const op = await intent();
    await stub.reserve(grant, op);
    const cancelled = { ...grant, plan: "free" as const, revision: 2, version: 2 };
    await expect(Promise.resolve(stub.reconcile(op, "dispatch", cancelled))).rejects.toThrow();
    await expect(Promise.resolve(stub.snapshot(grant))).rejects.toThrow();
    expect(await stub.reconcile(op, "unknown")).toBe("dispatched");
    expect((await stub.snapshot(cancelled)).outstanding.calls).toBe(1);
    await stub.reconcile(op, "not_started");
    expect((await stub.snapshot(cancelled)).outstanding.calls).toBe(0);
  });

  it("rejects same-revision escalation through a fake timer phase", async () => {
    const { stub, grant } = setup();
    await stub.snapshot(grant);
    await expect(
      Promise.resolve(stub.snapshot({ ...grant, phase: 1, plan: "business" })),
    ).rejects.toThrow();
  });

  it("applies a scheduled reduction and expiry at UTC boundaries with no revision rollback", async () => {
    const { stub, grant } = setup("business");
    await runInDurableObject(stub, (_instance, ctx) => {
      let now = Date.parse("2028-02-29T00:00:00Z");
      const ledger = new UsageLedger(ctx.storage, grant.scope, () => now);
      const paid = { ...grant, observed: now, validUntil: now + 1000 };
      expect(ledger.snapshot(paid).remaining.calls).toBe(10000);
      now += 1000;
      expect(() => ledger.snapshot(paid)).toThrow();
      const pro = { ...paid, plan: "pro" as const, observed: now, phase: 1, validUntil: now + 1000 };
      expect(ledger.snapshot(pro).remaining.calls).toBe(2000);
      now += 1000;
      expect(ledger.snapshot({ ...grant, observed: now, plan: "free", phase: 2 }).remaining.calls).toBe(
        100,
      );
      expect(() => ledger.snapshot({ ...pro, validUntil: now + 1000 })).toThrow();
    });
  });

  it("settles late dispatches in the old month, expires only unstarted leases and rejects aged replay", async () => {
    const { stub, grant, intent } = setup();
    const op = await intent("report"),
      idle = await intent();
    await runInDurableObject(stub, (_instance, ctx) => {
      let now = Date.parse("2028-12-31T23:59:00Z");
      const ledger = new UsageLedger(ctx.storage, grant.scope, () => now);
      const current = () => ({ ...grant, observed: now });
      op.issued = idle.issued = now;
      ledger.reserve(current(), op);
      ledger.reserve(current(), idle);
      ledger.settle(op, "dispatch", current());
      now += 600_000;
      expect(ledger.snapshot(current()).period).toBe("2029-01");
      expect(ledger.settle(idle, "unknown")).toBe("expired");
      expect(ledger.settle(op, "unknown")).toBe("dispatched");
      expect(ledger.settle(op, "accepted")).toBe("committed");
      expect(ledger.snapshot(current()).consumed.calls).toBe(0);
      expect(ctx.storage.sql.exec("SELECT period,calls,reports FROM totals").one()).toEqual({
        period: "2028-12",
        calls: 1,
        reports: 1,
      });
      now += 100 * 86400000;
      ledger.reserve(current(), { ...op, nonce: crypto.randomUUID(), issued: now });
      expect(() => ledger.reserve(current(), op)).toThrow();
    });
  });
});

it("retains transaction evidence across eviction and fences only unresolved duplicate writes", async () => {
  const { stub, grant, intent } = setup(),
    op = await intent(),
    retry = await intent();
  for (const item of [op, retry]) {
    await stub.reserve(grant, item);
    await stub.reconcile(item, "dispatch", grant);
  }
  expect(await stub.beginMutation(op, "create_order", "fingerprint")).toBe(true);
  await stub.evidence(op, "test", "1234", "ord_test");
  await evictDurableObject(stub);
  expect(await stub.pending()).toEqual([{ op, db: "test", xid: "1234" }]);
  expect(await stub.beginMutation(retry, "create_order", "fingerprint")).toBe(false);
  await stub.reconcile(retry, "not_started");
  await stub.reconcile(op, "accepted");
  await stub.commit(op);
  expect(await stub.pending()).toHaveLength(0);
  expect((await stub.snapshot(grant)).consumed.calls).toBe(1);
});

describe("verified paid periods", () => {
  it.each(["pro","business"] as const)("isolates %s from Free across concurrent clients", async plan => {
    const {stub,grant,intent} = setup();
    const free = await intent("import");
    await stub.reserve(grant,free);
    await stub.reconcile(free,"dispatch",grant);
    const end = grant.observed + 900000;
    const paid = {...grant,plan,revision:2,validUntil:end,cycle:{start:grant.observed,end,key:end}};
    const initial = await stub.snapshot(paid);
    expect(initial.remaining).toEqual(plan === "pro"
      ? {calls:2000,reports:25,imports:20} : {calls:10000,reports:100,imports:100});
    const ops = await Promise.all([intent("report"), intent("import")]);
    await Promise.all([stub.commit(free), ...ops.map(op=>stub.reserve(paid,op))]);
    await Promise.all(ops.map(op=>stub.commit(op)));
    expect((await stub.snapshot(paid)).consumed).toEqual({calls:2,reports:1,imports:1});
    const back = {...grant,revision:3,version:2};
    expect((await stub.snapshot(back)).consumed).toEqual({calls:1,reports:0,imports:1});
    const recovered = {...paid,revision:4,version:2};
    expect((await stub.snapshot(recovered)).consumed.calls).toBe(2);
    await expect(Promise.resolve(stub.reserve(paid,await intent()))).rejects.toThrow();
  });

  it("uses leap-day anchors, ignores month rollover and settles dispatched work in its original period", async()=>{
    const {stub,grant,intent} = setup();
    const op = await intent("report"), next = await intent("import");
    await runInDurableObject(stub,(_instance,ctx)=>{
      const start = Date.parse("2028-01-31T14:37:02Z"), end = Date.parse("2028-02-29T14:37:02Z");
      let now = start;
      const ledger = new UsageLedger(ctx.storage,grant.scope,()=>now);
      const paid = {...grant,plan:"pro" as const,observed:now,validUntil:end,cycle:{start,end,key:end}};
      op.issued = now;
      ledger.reserve(paid,op);
      ledger.settle(op,"dispatch",paid);
      now = end-1;
      expect(ledger.snapshot({...paid,observed:now})).toMatchObject({resetAt:end,outstanding:{reports:1}});
      now++;
      const renewal = Date.parse("2028-03-31T14:37:02Z");
      const current = {...paid,revision:2,observed:now,validUntil:renewal,cycle:{start:end,end:renewal,key:renewal}};
      expect(ledger.snapshot(current).remaining.reports).toBe(25);
      next.issued = now;
      ledger.reserve(current,next);
      ledger.settle(next,"commit");
      ledger.settle(op,"accepted");
      ledger.settle(op,"accepted");
      expect(ledger.snapshot({...current,revision:3})).toMatchObject({
        resetAt:renewal,consumed:{calls:1,reports:0,imports:1}});
      expect(ctx.storage.sql.exec("SELECT calls,reports FROM totals WHERE period=?","paid:"+end).one())
        .toEqual({calls:1,reports:1});
      expect(()=>ledger.snapshot({...paid,observed:now})).toThrow();
    });
  });

  it("splits legacy mixed usage once by recorded grant and retains a dispatched charge",async()=>{
    const {stub,grant,intent} = setup();
    const free = await intent("import"), paid = await intent("report"), held = await intent();
    await runInDurableObject(stub,(_instance,ctx)=>{
      const now=grant.observed, end=now+86400000;
      const ledger=new UsageLedger(ctx.storage,grant.scope,()=>now);
      const prior={...grant,revision:2,plan:"pro" as const,validUntil:end};
      const month = new Date(now).toISOString().slice(0,7);
      for (const op of [free,paid,held]) {
        const proof = op === free ? [1,1,0,"free",null] : [2,1,0,"pro",end];
        ctx.storage.sql.exec("INSERT INTO operations VALUES(?,?,?,?,?,?,?,?,?)",
          op.nonce,op.digest,op.issued,month,op.kind,op === held ? "dispatched" : "committed",
          now+300000,JSON.stringify(proof),null);
      }
      ctx.storage.sql.exec("INSERT INTO totals VALUES(?,2,1,1)",month);
      const migrated={...prior,cycle:{key:end,end}};
      expect(()=>ledger.snapshot({...prior,cycle:{key:end+1,end}})).toThrow();
      expect(ledger.snapshot(migrated)).toMatchObject({consumed:{calls:1,reports:1,imports:0},outstanding:{calls:1}});
      ledger.settle(held,"accepted");
      expect(ledger.snapshot(migrated).consumed.calls).toBe(2);
      expect(ctx.storage.sql.exec("SELECT count(*) n FROM original_periods").one().n).toBe(2);
      expect(ledger.snapshot({...grant,revision:3,version:2}).consumed).toEqual({calls:1,reports:0,imports:1});
    });
  });
});

it("refuses incomplete legacy attribution without changing the old totals or recording completion",async()=>{
  const {stub,grant}=setup();
  await runInDurableObject(stub,(_instance,ctx)=>{
    const now=grant.observed, end=now+86400000;
    const sql=ctx.storage.sql;
    const ledger=new UsageLedger(ctx.storage,grant.scope,()=>now);
    const period=new Date(now).toISOString().slice(0,7);
    sql.exec("INSERT INTO totals VALUES(?,16,2,1)",period);
    expect(()=>ledger.snapshot({...grant,plan:"pro",revision:2,validUntil:end,cycle:{key:end,end}}))
      .toThrow("Incomplete usage history");
    expect(sql.exec("SELECT * FROM totals").one()).toEqual({period,calls:16,reports:2,imports:1});
    expect(sql.exec("SELECT id FROM cycle_transition").toArray()).toHaveLength(0);
    expect(sql.exec("SELECT nonce FROM original_periods").toArray()).toHaveLength(0);
  });
});

describe("pre-cycle SQLite writer fixtures", () => {
  it.each(["renewed","lapsed","cancelled"] as const)("preserves paid history when %s", async status => {
    const {stub, grant, intent} = setup();
    const op = await intent("report");
    await runInDurableObject(stub, (_, ctx) => {
      const sql = ctx.storage.sql;
      const now = Date.UTC(2027, 1, 15), end = Date.UTC(2027, 1, 10);
      const ledger = new UsageLedger(ctx.storage,grant.scope,()=>now);
      const prior = status === "cancelled" ? now + 86400000 : end;
      const insert = (state:string, proof:string) => sql.exec(
        "INSERT INTO operations VALUES(?,?,?,?,?,?,?,?,?)",
        state === "dispatched" ? op.nonce : crypto.randomUUID(), op.digest, now-7*86400000,
        "2027-02","report",state,now-1,proof,null);
      insert("committed",JSON.stringify([2,1,0,"pro",prior]));
      insert("dispatched",JSON.stringify([2,1,0,"pro",prior]));
      insert("released",JSON.stringify([2,1,0,"pro",now+900000000]));
      sql.exec("INSERT INTO totals VALUES('2027-02',1,1,0)");
      const next = Date.UTC(2027,2,10);
      const current: Grant = {...grant,revision:3,observed:now,...(status==="renewed"
        ? {plan:"pro" as const,cycle:{key:next,start:end,end:next},validUntil:next}
        : {previousPaidKey:prior})};
      expect(ledger.snapshot(current).consumed.calls).toBe(0);
      expect(ledger.snapshot(current).consumed.reports).toBe(0);
      const job = ledger.pendingJobs()[0];
      expect(job.op.nonce).toBe(op.nonce);
      ledger.settle(job.op,"accepted");
      ledger.settle(job.op,"accepted");
      expect(sql.exec("SELECT reports FROM totals WHERE period=?","paid:"+prior).one().reports).toBe(2);
      expect(sql.exec("SELECT count(*) n FROM original_periods").one().n).toBe(2);
      expect(()=>insert("committed","[]")).toThrow();
      expect(()=>sql.exec("INSERT INTO totals VALUES('2027-03',1,0,0)")).toThrow();
    });
  });

  it.each(["[]",'[2,1,0,"pro",null]','[1,2,0,"free",null]','[2,1,0,"other",1]',"bad"])(
    "keeps both months intact on invalid proof %s",async proof=>{
      const {stub,grant}=setup();
      await runInDurableObject(stub,(_,ctx)=>{
        const sql=ctx.storage.sql, now=Date.UTC(2027,1,15);
        const ledger=new UsageLedger(ctx.storage,grant.scope,()=>now);
        for (const period of ["2027-01","2027-02"]) {
          sql.exec("INSERT INTO totals VALUES(?,1,0,0)",period);
          sql.exec("INSERT INTO operations VALUES(?,?,?,?,'call','committed',?,?,NULL)",
            crypto.randomUUID(),"a".repeat(64),Date.parse(period+"-02"),period,now,
            period==="2027-01" ? JSON.stringify([2,1,0,"pro",now-1]) : proof);
        }
        expect(()=>ledger.snapshot({...grant,revision:3,observed:now})).toThrow("attribution");
        expect(sql.exec("SELECT count(*) n FROM totals WHERE calls=1").one().n).toBe(2);
        expect(sql.exec("SELECT * FROM original_periods").toArray()).toEqual([]);
        expect(sql.exec("SELECT * FROM cycle_transition").toArray()).toEqual([]);
      });
    });

  it("recovers dispatched job evidence once across concurrent settlement",async()=>{
    const {stub,grant,intent}=setup();
    const op=await intent("import");
    await stub.reserve(grant,op);
    await stub.reconcile(op,"dispatch",grant);
    await stub.recordJob(op,"fixture","42","job",false);
    expect(await stub.pendingJobs()).toMatchObject([{op,db:"fixture",xid:"42",reference:"job"}]);
    await Promise.all([stub.reconcile(op,"accepted"),stub.reconcile(op,"accepted")]);
    expect(await stub.pendingJobs()).toEqual([]);
    expect((await stub.snapshot(grant)).consumed.imports).toBe(1);
  });
});

it("purges old replay receipts while retaining totals and unresolved work",async()=>{
  const {stub,grant,intent}=setup();
  const settled=await intent(),pending=await intent("import"),next=await intent();
  await runInDurableObject(stub,(_,ctx)=>{
    let now=grant.observed;
    const ledger=new UsageLedger(ctx.storage,grant.scope,()=>now);
    const period=ledger.snapshot(grant).period;
    ledger.reserve(grant,settled);
    ledger.settle(settled,"commit");
    ledger.reserve(grant,pending);
    ledger.settle(pending,"dispatch",grant);
    now+=94*86400000;
    const current={...grant,observed:now};
    ledger.reserve(current,{...next,issued:now});
    expect(ctx.storage.sql.exec("SELECT nonce FROM operations WHERE nonce=?",settled.nonce).toArray()).toEqual([]);
    expect(()=>ledger.reserve(current,settled)).toThrow("Expired operation");
    expect(ledger.pendingJobs()[0].op).toEqual(pending);
    ledger.settle(pending,"accepted");
    expect(ctx.storage.sql.exec("SELECT calls,imports FROM totals WHERE period=?",period).one())
      .toEqual({calls:2,imports:1});
    expect(ledger.snapshot(current).consumed.calls).toBe(0);
  });
});

it("blocks incompatible development markers without admitting work",async()=>{
  const {stub,grant}=setup();
  await runInDurableObject(stub,(_,ctx)=>{
    const ledger=new UsageLedger(ctx.storage,grant.scope,()=>grant.observed);
    ctx.storage.sql.exec("INSERT INTO cycle_transition VALUES(1,?,NULL)",grant.observed);
    expect(()=>ledger.snapshot(grant)).toThrow("Inconsistent usage attribution marker");
    expect(ctx.storage.sql.exec("SELECT * FROM operations").toArray()).toEqual([]);
  });
});

it("checks clock tolerances inclusively and refuses expiry at the exact boundary",async()=>{
  const {stub,grant}=setup();
  await runInDurableObject(stub,(_,ctx)=>{
    const now=grant.observed;
    const ledger=new UsageLedger(ctx.storage,grant.scope,()=>now);
    expect(ledger.snapshot({...grant,observed:now-60000}).remaining.calls).toBe(100);
    expect(ledger.snapshot({...grant,observed:now+5000}).remaining.calls).toBe(100);
    expect(()=>ledger.snapshot({...grant,observed:now-60001})).toThrow("expired");
    expect(()=>ledger.snapshot({...grant,observed:now+5001})).toThrow("expired");
    expect(()=>ledger.snapshot({...grant,revision:2,plan:"pro",validUntil:now,
      cycle:{key:now,end:now}})).toThrow("expired");
    expect(ledger.snapshot(grant).remaining.calls).toBe(100);
  });
});
