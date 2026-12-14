import { billingFailure } from "../billing/diagnostic";
import { adapter, ResourceMismatch, verifyStripeSignature, type Settings } from "./stripe";
import { RoutePending, publishRoute, resolveBillingRoute } from "../db/billing-routing";
import { lookupTenantRoutingInDb } from "../auth/auth";
import type { AuthEnv } from "../auth/auth";
import { reconcileSubscription } from "./reconcile";
import { z } from "zod";
const eventSchema = z.object({
  id: z.string().regex(/^evt_\w+$/),
  type: z.string(),
  created: z.int(),
  livemode: z.boolean(),
  data: z.object({
    object: z.object({
      id: z.string(),
      livemode: z.boolean().optional(),
      subscription: z.string().nullable().optional(),
      parent: z
        .object({ subscription_details: z.object({ subscription: z.string() }).nullable().optional() })
        .nullable()
        .optional(),
    }),
  }),
});
export async function webhook(request: Request, env: AuthEnv & Settings) {
  if (new URL(request.url).pathname !== "/webhooks/stripe") return;
  const reply = (status: number) => new Response(null, { status });
  if (request.method !== "POST") return reply(405);
  if (Number(request.headers.get("content-length")) > 524288) return reply(413);
  const reader = request.body?.getReader();
  if (!reader) return reply(400);
  const bytes = new Uint8Array(524288);
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length > bytes.length - size) {
        void reader.cancel().catch(() => {});
        return reply(413);
      }
      bytes.set(value, size);
      size += value.length;
    }
  } catch {
    return reply(400);
  } finally {
    reader.releaseLock();
  }
  const raw = await new Blob([bytes.subarray(0, size)]).arrayBuffer();
  if (raw.byteLength > 524288) return reply(413);
  if (!(await verifyStripeSignature(raw, request.headers.get("stripe-signature") ?? "", env)))
    return reply(400);
  let event;
  try {
    event = eventSchema.parse(JSON.parse(new TextDecoder().decode(raw)));
  } catch {
    return reply(400);
  }
  if (event.livemode !== false || event.data.object.livemode === true) return reply(400);
  const obj = event.data.object;
  const session = ["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(
    event.type,
  );
  const invoice = ["invoice.paid", "invoice.payment_succeeded", "invoice.payment_failed"].includes(
    event.type,
  );
  if (
    !session &&
    !invoice &&
    !["customer.subscription.updated", "customer.subscription.deleted"].includes(event.type)
  )
    return reply(204);
  const ref = invoice ? (obj.parent?.subscription_details?.subscription ?? obj.subscription) : obj.id;
  if (invoice && !ref && !obj.parent?.subscription_details) return reply(204);
  if (!ref || !(session ? /^cs_test_\w+$/ : /^sub_\w+$/).test(ref)) return reply(400);
  try {
    const api = adapter(env);
    let orgId;
    try {
      orgId = await resolveBillingRoute(env, api.stage, ref);
    } catch (error) {
      if (error instanceof RoutePending && (await api.unrelated(ref, session))) return reply(204);
      throw error;
    }
    const route = await lookupTenantRoutingInDb(env.DB, orgId);
    if (!route) return reply(503);
    const sub = await reconcileSubscription(
      env,
      { orgId, ...route },
      { id: event.id, created: event.created, ref },
      api,
    );
    if (session && sub) await publishRoute(env, api.stage, sub, orgId);
    return reply(204);
  } catch (error) {
    billingFailure(error);
    return reply(error instanceof ResourceMismatch ? 400 : 503);
  }
}
