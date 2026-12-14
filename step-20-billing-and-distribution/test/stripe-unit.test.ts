import { it, expect, vi } from "vitest";
import { adapter, ResourceMismatch, verifyStripeSignature, environment } from "../src/billing/stripe";
import { webhook } from "../src/billing/webhook";
import { locator } from "../src/db/billing-routing";
import { distribution } from "../src/billing/distribution";
import { registerBillingTools } from "../src/tools/billing";
import { bindBilling } from "../src/billing/register";
import { attest, verifiedState } from "../src/db/billing-checkout";
import { lookupCompanyMemberContext, lookupTenantRoutingInDb } from "../src/auth/auth";
const env = {
  WORKER_NAME: "learn-mcp-step-20-staging",
  STRIPE_TEST_KEY: "rk_test_" + crypto.randomUUID().replaceAll("-", ""),
  STRIPE_WEBHOOK_SECRET: "whsec_" + crypto.randomUUID(),
  BETTER_AUTH_URL: "https://example.test",
};
const enc = new TextEncoder();
async function signed(body: string, t = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(env.STRIPE_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return (
    "t=" +
    t +
    ",v1=" +
    Buffer.from(await crypto.subtle.sign("HMAC", key, enc.encode(t + "." + body))).toString("hex")
  );
}
it("checks raw bytes, timestamp, missing signatures and multiple signatures", async () => {
  const h = await signed("abc");
  expect(await verifyStripeSignature(enc.encode("abc").buffer, h, env)).toBe(true);
  expect(await verifyStripeSignature(enc.encode("abc").buffer, h + ",v1=" + "0".repeat(64), env)).toBe(
    true,
  );
  for (const bad of ["", await signed("abcd"), await signed("abc", 1)])
    expect(await verifyStripeSignature(enc.encode("abc").buffer, bad, env)).toBe(false);
});
it.each([
  [true, 400],
  [false, 204],
] as const)("checks mode before ignoring unsupported events %s", async (livemode, status) => {
  const body = JSON.stringify({
    id: "evt_test",
    created: 12,
    type: "unrelated",
    livemode,
    data: { object: { id: "x" } },
  });
  const response = await webhook(
    new Request("https://example.test/webhooks/stripe", {
      method: "POST",
      body,
      headers: { "stripe-signature": await signed(body) },
    }),
    env as never,
  );
  expect(response?.status).toBe(status);
});
it("isolates encrypted routes and rejects reserved interactive identity", async () => {
  const secret = crypto.randomUUID(),
    a = await locator(secret, "staging", "cs_test_A"),
    sealed = await a.seal("tenantA");
  expect(await a.open(sealed)).toBe("tenantA");
  for (const other of [
    await locator(crypto.randomUUID(), "staging", "cs_test_A"),
    await locator(secret, "production", "cs_test_A"),
    await locator(secret, "staging", "cs_test_B"),
  ]) {
    expect(other.hash).not.toBe(a.hash);
    await expect(other.open(sealed)).rejects.toThrow();
  }
  await expect(a.seal("__billing_route_v1__")).rejects.toThrow();
  expect(await lookupCompanyMemberContext({} as D1Database, "user", "__billing_route_v1__")).toBeNull();
  expect(await lookupTenantRoutingInDb({} as D1Database, "__billing_route_v1__")).toBeNull();
});
it("rejects forged entitlement proof and cross-company replay", async () => {
  const key = crypto.randomUUID(),
    document = "{}",
    proof = await attest(key, ["a", "staging", "op", "evt", "2", document]);
  const row = { environment: "staging", operation: "op", event_id: "evt", revision: "2", document, proof };
  expect(await verifiedState(row, "a", "staging", key)).toEqual({});
  await expect(verifiedState(row, "b", "staging", key)).rejects.toThrow();
  await expect(verifiedState({ ...row, document: "null" }, "a", "staging", key)).rejects.toThrow();
});
it("refuses live credentials and unknown environments", () => {
  expect(() => adapter({ ...env, STRIPE_TEST_KEY: "sk_live_invalid" })).toThrow();
  expect(() => environment({})).toThrow();
  expect(() => distribution("other")).toThrow();
});
it("retries the same operation with the same price and idempotency key", async () => {
  const calls: RequestInit[] = [];
  const api = adapter(env, async (_, init) => {
    calls.push(init!);
    return Response.json({
      id: "cs_test_mock",
      livemode: false,
      mode: "subscription",
      url: null,
      status: "complete",
      expires_at: 1,
      subscription: "sub_A",
      customer: "cus_A",
      payment_status: "paid",
    });
  });
  await api.checkout("pro", "same");
  await api.checkout("pro", "same");
  const { billingPage } = await import("../src/billing/pages");
  for (const name of ["success", "cancel"]) {
    const target = new URLSearchParams(String(calls[0].body)).get(name + "_url")!;
    expect(target).toBe("https://example.test/billing/" + name);
    const response = billingPage(new Request(target), true)!;
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("get_my_plan");
    expect(billingPage(new Request(target), false)).toBeUndefined();
  }
  expect(calls[0].headers).toEqual(calls[1].headers);
  expect(String(calls[0].body)).toContain("price_1UlynHHYIPz91wnajBeJrxXs");
});
it("rejects substituted prices, unknown products, mismatched customers and unpaid invoices", async () => {
  const price = {
    id: "price_1UlynHHYIPz91wnajBeJrxXs",
    product: "prod_VnZxNAstIdsNmk",
    currency: "usd",
    livemode: false,
    unit_amount: 1900,
    recurring: { interval: "month", interval_count: 1 },
  };
  const data = {
    id: "sub_X",
    customer: "cus_A",
    status: "active",
    livemode: false,
    cancel_at: null,
    cancel_at_period_end: false,
    latest_invoice: {
      livemode: false,
      status: "open",
      amount_paid: 0,
      currency: "usd",
      customer: "cus_A",
    },
    items: { data: [{ quantity: 1, current_period_end: 1, price }] },
  };
  const api = adapter(env, async () => Response.json(data));
  const run = () => api.subscription("sub_X", "cus_A", "pro");
  expect((await run()).paid).toBe(false);
  expect((await run()).pending).toBe(true);
  data.latest_invoice.status = "draft";
  expect((await run()).pending).toBe(true);
  data.status = "past_due";
  expect((await run()).pending).toBe(false);
  data.status = "active";
  data.latest_invoice.status = "paid";
  data.latest_invoice.amount_paid = 1900;
  await expect(run()).rejects.toThrow("coverage");
  Object.assign(data.items.data[0], { current_period_start: 0 });
  Object.assign(data.latest_invoice, {
    parent: { subscription_details: { subscription: "sub_X" } },
    lines: { data: [{ period: { start: 0, end: 1 }, pricing: { price_details: { price: price.id } } }] },
  });
  expect((await run()).paid).toBe(true);
  await expect(api.subscription("sub_X", "cus_B", "pro")).rejects.toThrow();
  await expect(
    adapter({ ...env, WORKER_NAME: "learn-mcp-step-20" }, async () => Response.json(data)).subscription(
      "sub_X",
      "cus_A",
      "pro",
    ),
  ).rejects.toThrow();
  price.product = "other";
  await expect(run()).rejects.toThrow();
});
it.each(["private", "chatgpt_public"] as const)("controls discovery from server mode %s", (mode) => {
  const tools = new Map<string, unknown>();
  const server = {
    registerTool: (name: string, c: unknown) => {
      tools.set(name, c);
      return { update: vi.fn() };
    },
  } as never;
  const context = { distribution: mode } as never;
  bindBilling(server, context);
  registerBillingTools(server, context);
  expect(tools.has("upgrade_plan")).toBe(mode === "private");
  if (mode !== "private")
    expect(JSON.stringify(tools.get("get_my_plan"))).not.toMatch(
      /checkout|stripe|monthlyUSD|upgrade_plan|resourceUri/i,
    );
});
it("binds signed delivery to the stored company even with conflicting metadata", async () => {
  const route = await import("../src/db/billing-routing");
  const auth = await import("../src/auth/auth");
  const reconciliation = await import("../src/billing/reconcile");
  const resolve = vi.spyOn(route, "resolveBillingRoute").mockResolvedValue("company_A");
  vi.spyOn(auth, "lookupTenantRoutingInDb").mockResolvedValue({
    tier: "enterprise",
    dbBindingName: "HYPERDRIVE_ENTERPRISE",
  });
  const apply = vi.spyOn(reconciliation, "reconcileSubscription").mockResolvedValue(undefined);
  const body = JSON.stringify({
    id: "evt_a",
    created: 22,
    type: "checkout.session.completed",
    livemode: false,
    data: { object: { id: "cs_test_A", metadata: { orgId: "company_B" } } },
  });
  const send = async () =>
    webhook(
      new Request("https://example.test/webhooks/stripe", {
        method: "POST",
        body,
        headers: { "stripe-signature": await signed(body) },
      }),
      env as never,
    );
  try {
    expect((await send())?.status).toBe(204);
    expect(apply.mock.calls[0][1]).toEqual({
      orgId: "company_A",
      tier: "enterprise",
      dbBindingName: "HYPERDRIVE_ENTERPRISE",
    });
    resolve.mockRejectedValue(Error("missing"));
    expect((await send())?.status).toBe(503);
    expect(apply).toHaveBeenCalledTimes(1);
    resolve.mockResolvedValue("company_A");
    apply.mockRejectedValueOnce(new ResourceMismatch("Resource mismatch"));
    expect((await send())?.status).toBe(400);
  } finally {
    vi.restoreAllMocks();
  }
});

it("recovers a lost session response without opening a second subscription", async () => {
  const { checkout } = await import("../src/billing/checkout");
  const auth = await import("../src/auth/auth"),
    router = await import("../src/db/router");
  const db = await import("../src/db/billing-checkout"),
    subs = await import("../src/db/subscriptions");
  const routing = await import("../src/db/billing-routing"),
    provider = await import("../src/billing/stripe");
  const actor = { orgId: "tenant", userId: "u", role: "admin", dbBindingName: "HYPERDRIVE" } as const;
  const config = {
    ...env,
    BILLING_LEDGER_SECRET: crypto.randomUUID(),
    BILLING_ROUTE_SECRET: crypto.randomUUID(),
  } as never;
  const membership = vi.spyOn(auth, "lookupCompanyMemberContext").mockResolvedValue(actor as never);
  vi.spyOn(router, "forRoutedTenant").mockImplementation(async (_b, _t, fn) => fn({} as never, "tenant"));
  vi.spyOn(subs, "lockCompany").mockResolvedValue(undefined);
  vi.spyOn(subs, "readSubscription").mockResolvedValue({
    entitlement: { plan: "free" },
    state: { plan_code: "free" },
  } as never);
  vi.spyOn(db, "findSession")
    .mockResolvedValueOnce(undefined)
    .mockResolvedValue({ operation: "same", intended: "pro", created_at: new Date() });
  const begin = vi.spyOn(db, "beginSession").mockResolvedValue("same" as never);
  const save = vi.spyOn(db, "saveSession").mockResolvedValue(undefined);
  const publish = vi.spyOn(routing, "publishRoute").mockResolvedValue("tenant");
  const request = vi.fn().mockRejectedValueOnce(Error("lost")).mockResolvedValue({
    status: "open",
    id: "cs_test_demo",
    url: "https://example.test",
    expires_at: 123,
  });
  vi.spyOn(provider, "adapter").mockReturnValue({ stage: "staging", checkout: request } as never);
  try {
    await expect(checkout(config, actor as never, "pro")).rejects.toThrow("lost");
    expect(publish).not.toHaveBeenCalled();
    await expect(checkout(config, actor as never, "business")).rejects.toThrow("Pending checkout");
    expect((await checkout(config, actor as never, "pro")).operation).toBe("same");
    expect(begin).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.map((c) => c[1])).toEqual(["same", "same"]);
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(publish.mock.invocationCallOrder[0]);
    membership
      .mockResolvedValueOnce(actor as never)
      .mockResolvedValueOnce({ ...actor, role: "member" } as never);
    await expect(checkout(config, actor as never, "pro")).rejects.toThrow("Forbidden");
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
  }
});
it.each([true, false])("supports widget and chat handoff with URL elicitation %s", async (supported) => {
  const service = await import("../src/billing/checkout"),
    subs = await import("../src/db/subscriptions"),
    errors = await import("../src/tools/errors");
  vi.spyOn(service, "checkout").mockResolvedValue({ url: "https://example.test", operation: "op" });
  vi.spyOn(subs, "getSubscription").mockResolvedValue({} as never);
  vi.spyOn(errors, "enforceWriteRateLimit").mockResolvedValue({ ok: true });
  const actor = { orgId: "a", userId: "u", role: "admin" };
  const context = {
    tenant: actor,
    live: async () => actor,
    distribution: "private",
    scopes: ["tools:write", "tools:admin"],
    env: {},
  } as never;
  const handlers = new Map<string, (a: unknown, c: unknown) => Promise<unknown>>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: never) => {
      handlers.set(name, handler);
      return { update: vi.fn() };
    },
  } as never;
  try {
    bindBilling(server, context);
    registerBillingTools(server, context);
    const result = await handlers.get("upgrade_plan")!(
      { plan: "pro" },
      {
        mcpReq: {
          envelope: supported
            ? { "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {} } } }
            : {},
        },
      },
    );
    expect(result).toMatchObject(
      supported
        ? { inputRequests: { checkout: { params: { mode: "url", url: "https://example.test" } } } }
        : { structuredContent: { url: "https://example.test" } },
    );
  } finally {
    vi.restoreAllMocks();
  }
});

it.each([undefined, "1", "999999"])("bounds streamed bodies with length %s", async (length) => {
  const cancel = vi.fn();
  const body = new ReadableStream({
    pull(c) {
      c.enqueue(new Uint8Array(64000));
    },
    cancel,
  });
  const request = new Request("https://example.test/webhooks/stripe", {
    method: "POST",
    body,
    duplex: "half",
    headers: length ? { "content-length": length } : {},
  } as RequestInit);
  expect((await webhook(request, env as never))?.status).toBe(413);
  if (length !== "999999") expect(cancel).toHaveBeenCalled();
});
it.each(["learn-mcp-step-20", "learn-mcp-step-20-staging"])(
  "routes sandbox events safely in %s",
  async (WORKER_NAME) => {
    const routes = await import("../src/db/billing-routing");
    const send = async (type: string, object: object) => {
      const body = JSON.stringify({ id: "evt_ok", type, created: 1, livemode: false, data: { object } });
      return (
        await webhook(
          new Request("https://example.test/webhooks/stripe", {
            method: "POST",
            body,
            headers: { "stripe-signature": await signed(body) },
          }),
          { ...env, WORKER_NAME } as never,
        )
      )?.status;
    };
    const resolve = vi.spyOn(routes, "resolveBillingRoute").mockRejectedValue(new routes.RoutePending());
    const sub = "sub_1";
    let price = "unrelated";
    vi.stubGlobal("fetch", async () =>
      Response.json({
        id: sub,
        livemode: false,
        items: { has_more: false, data: [{ price: { id: price, product: "other" } }] },
      }),
    );
    try {
      expect(await send("invoice.paid", { id: "in_A" })).toBe(204);
      expect(resolve).not.toHaveBeenCalled();
      expect(await send("customer.subscription.updated", { id: sub })).toBe(204);
      // A signed event from the other sandbox endpoint is safe to acknowledge.
      price = WORKER_NAME.endsWith("staging")
        ? "price_1UlynLHYIPz91wnaVdVDmDaU"
        : "price_1UlynHHYIPz91wnajBeJrxXs";
      expect(
        await send("invoice.paid", {
          id: "in_peer",
          parent: { subscription_details: { subscription: sub } },
        }),
      ).toBe(204);
      price = WORKER_NAME.endsWith("staging")
        ? "price_1UlynHHYIPz91wnajBeJrxXs"
        : "price_1UlynLHYIPz91wnaVdVDmDaU";
      expect(await send("customer.subscription.updated", { id: sub })).toBe(503);
      resolve.mockRejectedValue(Error("offline"));
      expect(await send("customer.subscription.updated", { id: sub })).toBe(503);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  },
);
it("runs the billing component handoff against host results", async () => {
  const { handoff } = await import("../widgets/src/billing/handoff");
  const origin = "https://checkout.stripe.com",
    result = { structuredContent: { url: origin + "/c/pay" } };
  const openLink = vi.fn().mockResolvedValueOnce({ isError: true }).mockResolvedValueOnce({});
  const host = { openLink, getHostCapabilities: () => ({ openLinks: {} }) };
  expect(await handoff(host, result, origin)).toMatch(/declined/);
  expect(await handoff(host, result, origin)).toMatch(/Refresh/);
  expect(
    await handoff(host, { inputRequests: { checkout: { params: { mode: "url" } } } }, origin),
  ).toMatch(/prompt/);
  expect(await handoff(host, { structuredContent: { url: origin + ".evil.test" } }, origin)).toMatch(
    /Unexpected/,
  );
  expect(await handoff({ ...host, getHostCapabilities: () => undefined }, result, origin)).toMatch(
    /unavailable/,
  );
  expect(openLink).toHaveBeenCalledTimes(2);
});

it("preserves continuous late renewal, rejects gaps and recognizes historical subscriptions", async () => {
  const { reconcileSubscription } = await import("../src/billing/reconcile");
  const db = await import("../src/db/billing-checkout"),
    router = await import("../src/db/router"),
    subs = await import("../src/db/subscriptions");
  const state = {
    plan_code: "pro",
    revision: 9,
    entitlement_version: 3,
    paid_through: 100000,
    change_at: null,
    status: "active",
  };
  const document = {
    operation: "op",
    session: "cs_test_x",
    subscription: "sub_x",
    customer: "cus_x",
    watermark: 1,
  };
  vi.spyOn(router, "forRoutedTenant").mockImplementation(async (_e, _t, work) =>
    work({} as never, "tenant"),
  );
  vi.spyOn(subs, "lockCompany").mockResolvedValue();
  vi.spyOn(subs, "readSubscription").mockResolvedValue({ state, document, observed: 110000 } as never);
  vi.spyOn(db, "findSession").mockResolvedValue({
    operation: "op",
    intended: "pro",
    created_at: new Date(1),
  });
  vi.spyOn(db, "seen").mockResolvedValue(false);
  const save = vi.spyOn(db, "saveEvent").mockResolvedValue();
  const historical = vi.spyOn(db, "historicalSubscription").mockResolvedValue(true);
  const sub = { paid: true, start: 100, end: 200, cancel: null, deleted: false };
  const run = (ref = "sub_x") =>
    reconcileSubscription(
      { BILLING_LEDGER_SECRET: crypto.randomUUID() } as never,
      {} as never,
      { id: "evt_X", created: 2, ref },
      {
        stage: "staging",
        checkout: async () => ({
          ...document,
          id: document.session,
          status: "complete",
          payment_status: "paid",
        }),
        subscription: async () => sub,
      } as never,
    );
  try {
    await run();
    expect(JSON.parse(save.mock.calls[0][6])).toMatchObject({
      entitlement_version:3, periodStart:100000, quotaKey:200000, quotaEnd:200000,
    });
    sub.start = 101;
    await run();
    expect(JSON.parse(save.mock.calls[1][6]).entitlement_version).toBe(4);
    await run("sub_prior");
    expect(save).toHaveBeenCalledTimes(2);
    Object.assign(state, { plan_code: "business" });
    sub.start = 100;
    await run();
    expect(JSON.parse(save.mock.calls[2][6]).entitlement_version).toBe(4);
    Object.assign(state, { plan_code: "pro", change_at: 105000, status: "scheduled" });
    await run();
    expect(JSON.parse(save.mock.calls[3][6]).entitlement_version).toBe(4);
    historical.mockResolvedValue(false);
    await expect(run("sub_unknown")).rejects.toThrow("Awaiting");
  } finally {
    vi.restoreAllMocks();
  }
});
// Invoke the rendered React button with a controlled host and capture its status updates.
it("drives the actual billing button through host handoff, decline and authentication failure", async () => {
  const message = vi.fn();
  const origin = "https://checkout.stripe.com";
  const app = {
    getHostCapabilities: () => ({ openLinks: {} }),
    openLink: vi.fn().mockResolvedValue({ isError: true }),
    callServerTool: vi
      .fn()
      .mockResolvedValueOnce({ structuredContent: { url: origin + "/c/pay" } })
      .mockResolvedValueOnce({ inputRequests: { checkout: { params: { mode: "url" } } } })
      .mockResolvedValueOnce({ isError: true }),
  };
  vi.doMock("react", async () => ({
    ...(await vi.importActual<typeof import("react")>("react")),
    useState: (initial: unknown) => [initial, initial === "" ? message : vi.fn()],
    useEffect: () => {},
  }));
  let connected = true;
  vi.doMock("../widgets/src/shared/useMcpWidget", () => ({
    useMcpWidget: () => ({
      app,
      isConnected: connected,
      supportsServerTools: true,
      data: { company: "Demo", checkoutOrigin: origin, meters: [], reset: "2026-12-01", options: ["pro"] },
    }),
  }));
  try {
    const componentPath = "../widgets/src/billing/BillingApp.tsx";
    const { BillingApp } = await import(componentPath);
    const tree = BillingApp();
    const controls = tree.props.children.find((child: { type?: string }) => child?.type === "div");
    const button = controls.props.children.find((child: { key: string }) => child.key === "pro");
    expect(button.props.disabled).toBe(false);
    await button.props.onClick();
    expect(app.callServerTool).toHaveBeenCalledWith({ name: "upgrade_plan", arguments: { plan: "pro" } });
    expect(message).toHaveBeenLastCalledWith(expect.stringMatching(/declined/));
    await button.props.onClick();
    expect(message).toHaveBeenLastCalledWith(expect.stringMatching(/prompt/));
    await button.props.onClick();
    expect(message).toHaveBeenLastCalledWith(expect.stringMatching(/unavailable/));
    expect(app.openLink).toHaveBeenCalledTimes(1);
    connected = false;
    const offline = BillingApp();
    expect(offline.props.children.at(-1).props.children).toContain("ask in chat");
  } finally {
    vi.doUnmock("react");
    vi.doUnmock("../widgets/src/shared/useMcpWidget");
  }
});

it("keeps a single signed quota through retries, recovery, cancellation and overlapping replacement",async()=>{
  const {reconcileSubscription} = await import("../src/billing/reconcile");
  const db = await import("../src/db/billing-checkout");
  const router = await import("../src/db/router");
  const subs = await import("../src/db/subscriptions");
  const key = crypto.randomUUID();
  const org = "fixture";
  const state = {revision:1,entitlement_version:1,plan_code:"free",paid_through:null,change_at:null};
  let observed=100000, operation=crypto.randomUUID(),ref="cs_test_first";
  let document: Record<string,unknown> | undefined;
  const sub={start:100,end:200,paid:true,deleted:false,cancel:null as number|null};
  const seen=new Set<string>();
  vi.spyOn(router,"forRoutedTenant").mockImplementation(async(_env,_tenant,work)=>work({} as never,org));
  vi.spyOn(subs,"lockCompany").mockResolvedValue();
  vi.spyOn(subs,"readSubscription").mockImplementation(async()=>({state,document,observed}) as never);
  vi.spyOn(db,"findSession").mockImplementation(async()=>({operation,intended:"pro",created_at:new Date(observed)}));
  vi.spyOn(db,"seen").mockImplementation(async(_c,_org,_stage,id)=>seen.has(id));
  vi.spyOn(db,"saveEvent").mockImplementation(async(_c,_org,stage,op,id,revision,json,proof)=>{
    expect(proof).toEqual(await attest(key,[org,stage,op,id,revision,json]));
    document=JSON.parse(json);
    seen.add(id);
    Object.assign(state,document,{paid_through:sub.paid?sub.end*1000:null,change_at:null});
  });
  const run=async(created:number,id="evt_"+created)=>{
    await reconcileSubscription({BILLING_LEDGER_SECRET:key} as never,{} as never,{ref,created,id},{
      stage:"staging",checkout:async()=>({id:ref,status:"complete",payment_status:"paid",
        subscription:"sub_"+ref,customer:"cus_test"}),subscription:async()=>sub,
    } as never);
    return document?.quotaKey;
  };
  try {
    const routes = await import("../src/db/billing-routing");
    const auth = await import("../src/auth/auth");
    const stripe = await import("../src/billing/stripe");
    vi.spyOn(routes,"resolveBillingRoute").mockResolvedValue(org);
    vi.spyOn(routes,"publishRoute").mockResolvedValue(org);
    vi.spyOn(auth,"lookupTenantRoutingInDb").mockResolvedValue({tier:"shared",dbBindingName:"HYPERDRIVE"});
    const readProvider = vi.fn(async()=>sub);
    vi.spyOn(stripe,"adapter").mockReturnValue({
      stage:"staging",checkout:async()=>({id:ref,status:"complete",payment_status:"paid",
        subscription:"sub_"+ref,customer:"cus_test"}), subscription:readProvider,
    } as never);
    const body=JSON.stringify({id:"evt_1",created:1,type:"checkout.session.completed",
      livemode:false,data:{object:{id:ref}}});
    const signature=await signed(body);
    for (let i=0;i<2;i++) {
      const response=await webhook(new Request("https://example.test/webhooks/stripe",{
        method:"POST",body,headers:{"stripe-signature":signature},
      }),{...env,BILLING_LEDGER_SECRET:key} as never);
      expect(response?.status).toBe(204);
      expect(document?.quotaKey).toBe(200000);
    }
    expect(readProvider).toHaveBeenCalledTimes(1);
    expect(await run(1)).toBe(200000);
    expect(seen.size).toBe(1);
    observed=200000;
    Object.assign(sub,{start:200,end:300});
    expect(await run(3)).toBe(300000);
    expect(await run(3,"evt_duplicate_renewal")).toBe(300000);
    expect(await run(2)).toBe(300000);
    expect(seen.has("evt_2")).toBe(false);
    sub.paid=false;
    expect(await run(4)).toBe(300000);
    sub.paid=true;
    expect(await run(5)).toBe(300000);
    sub.cancel=260;
    expect(await run(6)).toBe(300000);
    expect(document?.status).toBe("scheduled");
    Object.assign(state,{change_at:260000});
    Object.assign(sub,{cancel:null,pending:true,paid:false});
    expect(await run(6,"evt_withdraw")).toBe(300000);
    expect(document).toMatchObject({status:"active",change_at:null,next_plan:null,paid_through:new Date(300000).toISOString()});
    Object.assign(sub,{pending:false,paid:true});
    sub.deleted=true;
    expect(await run(7)).toBe(300000);
    observed=260000;
    operation=crypto.randomUUID();
    ref="cs_test_second";
    Object.assign(sub,{start:260,end:360,deleted:false,cancel:null});
    expect(await run(8)).toBe(300000);
    expect(document?.quotaEnd).toBe(360000);
    observed=360000;
    Object.assign(sub,{start:360,end:460});
    expect(await run(9)).toBe(460000);
    Object.assign(state,{paid_through:null,plan_code:"free"});
    delete document!.quotaKey;
    await expect(run(10)).rejects.toThrow("Missing historical coverage");
  } finally { vi.restoreAllMocks(); }
});
