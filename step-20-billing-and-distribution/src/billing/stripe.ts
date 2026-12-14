import { z } from "zod";
export type Paid = "pro" | "business";
export type Settings = {
  STRIPE_TEST_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  WORKER_NAME?: string;
  BETTER_AUTH_URL?: string;
  BILLING_LEDGER_SECRET?: string;
};
const catalogue = {
  staging: {
    pro: ["prod_VnZxNAstIdsNmk", "price_1UlynHHYIPz91wnajBeJrxXs"],
    business: ["prod_VnZxAdt9z6hh7g", "price_1UlynJHYIPz91wnaDZQMpVXl"],
  },
  production: {
    pro: ["prod_VnZxvF0D48sGmQ", "price_1UlynLHYIPz91wnaVdVDmDaU"],
    business: ["prod_VnZx9cB4iQRmXH", "price_1UlynNHYIPz91wnaeLnrRvie"],
  },
} as const;
export const checkoutOrigin = "https://checkout.stripe.com";
export class ResourceMismatch extends Error {}
export function environment(env: Settings) {
  if (env.WORKER_NAME === "learn-mcp-step-20-staging") return "staging";
  if (env.WORKER_NAME === "learn-mcp-step-20") return "production";
  throw Error("Unconfigured sandbox");
}
export function adapter(env: Settings, http: typeof fetch = fetch) {
  const stage = environment(env),
    key = env.STRIPE_TEST_KEY ?? "";
  if (!/^[rs]k_test_[a-zA-Z0-9]+$/.test(key)) throw Error("Sandbox only");
  async function api(path: string, data?: URLSearchParams, op?: string) {
    const response = await http("https://api.stripe.com/v1/" + path, {
      method: data ? "POST" : "GET",
      body: data,
      // Workers returns redirects to us in manual mode. The !response.ok guard rejects them.
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: "Bearer " + key,
        "Stripe-Version": "2025-06-30.basil",
        ...(op ? { "Idempotency-Key": stage + "-" + op } : {}),
      },
    }).catch(() => { throw Error("Provider unavailable"); });
    if (response.status >= 400 && response.status < 500 && response.status !== 429)
      throw Error("Provider rejected");
    if (!response.ok) throw Error("Provider unavailable");
    return response.json().catch(() => { throw Error("Provider unavailable"); });
  }
  const id = z.string().regex(/^[a-zA-Z0-9_]+$/);
  const session = z.object({
    id: id.regex(/^cs_test_/),
    livemode: z.literal(false),
    mode: z.literal("subscription"),
    url: z.string().nullable(),
    expires_at: z.number(),
    status: z.string(),
    subscription: id.nullable(),
    customer: id.nullable(),
    payment_status: z.string(),
  });
  return {
    stage,
    async unrelated(ref: string, session: boolean) {
      const obj = z
        .object({
          id,
          livemode: z.literal(false),
          items: z.unknown().optional(),
          line_items: z.unknown().optional(),
        })
        .parse(
          await api(
            (session ? "checkout/sessions/" : "subscriptions/") +
              id.parse(ref) +
              (session ? "?expand[]=line_items" : ""),
          ),
        );
      const list = z
        .object({
          has_more: z.literal(false),
          data: z.array(z.object({ price: z.object({ id, product: id }) })).min(1),
        })
        .parse(session ? obj.line_items : obj.items);
      return (
        obj.id === ref &&
        list.data.every(({ price }) =>
          Object.values(catalogue[stage]).every(([p, i]) => price.product !== p && price.id !== i),
        )
      );
    },
    async checkout(plan: Paid, op: string, existing?: string) {
      const url = new URL(env.BETTER_AUTH_URL!);
      if (url.protocol !== "https:") throw Error("Invalid redirect");
      const result = session.parse(
        existing
          ? await api("checkout/sessions/" + id.parse(existing))
          : await api(
              "checkout/sessions",
              new URLSearchParams({
                mode: "subscription",
                "line_items[0][price]": catalogue[stage][plan][1],
                "line_items[0][quantity]": "1",
                success_url: url.origin + "/billing/success",
                cancel_url: url.origin + "/billing/cancel",
              }),
              op,
            ),
      );
      if (existing && existing !== result.id) throw Error("Session mismatch");
      if (result.url && new URL(result.url).origin !== checkoutOrigin) throw Error("Invalid handoff");
      return result;
    },
    async subscription(ref: string, customer: string, plan: Paid) {
      const s = z
        .object({
          id,
          livemode: z.literal(false),
          customer: id,
          status: z.string(),
          cancel_at: z.number().nullable(),
          cancel_at_period_end: z.boolean(),
          latest_invoice: z
            .object({
              status: z.string(),
              amount_paid: z.number(),
              parent: z.object({ subscription_details: z.object({ subscription: id }) }).optional(),
              lines: z
                .object({
                  data: z.array(
                    z.object({
                      period: z.object({ start: z.int(), end: z.int() }),
                      pricing: z.object({ price_details: z.object({ price: id }) }),
                    }),
                  ),
                })
                .optional(),
              currency: z.literal("usd"),
              customer: id,
              livemode: z.literal(false),
            })
            .nullable(),
          items: z.object({
            data: z
              .array(
                z.object({
                  quantity: z.literal(1),
                  current_period_start: z.int().optional(),
                  current_period_end: z.number(),
                  price: z.object({
                    id,
                    product: id,
                    currency: z.literal("usd"),
                    livemode: z.literal(false),
                    unit_amount: z.number(),
                    recurring: z.object({ interval: z.literal("month"), interval_count: z.literal(1) }),
                  }),
                }),
              )
              .length(1),
          }),
        })
        .parse(await api("subscriptions/" + id.parse(ref) + "?expand[]=latest_invoice"));
      const item = s.items.data[0],
        price = item.price,
        [product, expected] = catalogue[stage][plan],
        amount = plan === "pro" ? 1900 : 4900;
      if (
        s.id !== ref ||
        s.customer !== customer ||
        price.product !== product ||
        price.id !== expected ||
        price.unit_amount !== amount
      )
        throw new ResourceMismatch("Resource mismatch");
      const invoice = s.latest_invoice;
      const start = item.current_period_start;
      const covered =
        start !== undefined &&
        start < item.current_period_end &&
        invoice?.parent?.subscription_details.subscription === ref &&
        invoice.lines?.data.some(
          (line) =>
            line.pricing.price_details.price === expected &&
            line.period.start === start &&
            line.period.end === item.current_period_end,
        );
      if (s.status === "active" && invoice?.status === "paid" && !covered)
        throw Error("Unverified invoice coverage");
      return {
        start,
        pending:
          s.status === "active" &&
          invoice?.customer === customer &&
          ["draft", "open"].includes(invoice.status),
        paid:
          s.status === "active" &&
          invoice?.customer === customer &&
          invoice.status === "paid" &&
          invoice.amount_paid >= amount,
        deleted: s.status === "canceled" || s.status === "incomplete_expired",
        end: item.current_period_end,
        cancel: s.cancel_at ?? (s.cancel_at_period_end ? item.current_period_end : null),
      };
    },
  };
}
export async function verifyStripeSignature(
  raw: ArrayBuffer,
  header: string,
  env: Settings,
  now = Date.now(),
) {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  const fields = header.split(","),
    t = fields.find((f) => f.startsWith("t="))?.slice(2);
  if (!secret?.startsWith("whsec_") || !t || !/^\d+$/.test(t) || Math.abs(now / 1000 - Number(t)) > 300)
    return false;
  const encoder = new TextEncoder(),
    prefix = encoder.encode(t + "."),
    body = new Uint8Array(prefix.length + raw.byteLength);
  body.set(prefix);
  body.set(new Uint8Array(raw), prefix.length);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  for (const f of fields)
    if (
      /^v1=[a-f0-9]{64}$/.test(f) &&
      (await crypto.subtle.verify(
        "HMAC",
        key,
        Uint8Array.from(f.slice(3).match(/../g)!, (x) => parseInt(x, 16)),
        body,
      ))
    )
      return true;
  return false;
}
