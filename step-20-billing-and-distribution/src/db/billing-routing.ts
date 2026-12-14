import { forRoutedTenant, type TenantDatabaseBindings } from "./router.ts";
const service = { orgId: "__billing_route_v1__", tier: "shared", dbBindingName: "HYPERDRIVE" } as const;
const bytes = (s: string) => new TextEncoder().encode(s);
export async function locator(secret: string, environment: string, id: string) {
  if (secret.length < 32 || !/^cs_test_[a-zA-Z0-9]+$|^sub_[a-zA-Z0-9]+$/.test(id))
    throw Error("Invalid locator");
  const base = await crypto.subtle.importKey("raw", bytes(secret), "HKDF", false, ["deriveBits"]);
  const derive = (label: string) =>
    crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: bytes(environment), info: bytes(label + ":" + id) },
      base,
      256,
    );
  const key = await crypto.subtle.importKey("raw", await derive("seal"), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  const hash = btoa(String.fromCharCode(...new Uint8Array(await derive("index"))));
  const additionalData = bytes(hash);
  return {
    hash,
    async seal(org: string) {
      if (!org || org === service.orgId) throw Error("Invalid destination");
      const iv = crypto.getRandomValues(new Uint8Array(12));
      return btoa(
        String.fromCharCode(
          ...iv,
          ...new Uint8Array(
            await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, bytes(org)),
          ),
        ),
      );
    },
    async open(value: string) {
      const data = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
      const org = new TextDecoder().decode(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: data.slice(0, 12), additionalData },
          key,
          data.slice(12),
        ),
      );
      if (!org || org === service.orgId) throw Error("Invalid destination");
      return org;
    },
  };
}
type Bindings = TenantDatabaseBindings & { BILLING_ROUTE_SECRET?: string };
export class RoutePending extends Error {}
async function route(env: Bindings, stage: string, id: string, org?: string) {
  const l = await locator(env.BILLING_ROUTE_SECRET ?? "", stage, id);
  return forRoutedTenant(env, service, async (c) => {
    if (org)
      await c.query(
        "INSERT INTO public.billing_routes(org_id,locator,sealed) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [service.orgId, l.hash, await l.seal(org)],
      );
    const rows = (
      await c.query("SELECT sealed FROM public.billing_routes WHERE org_id=$1 AND locator=$2", [
        service.orgId,
        l.hash,
      ])
    ).rows;
    if (rows.length !== 1) throw new RoutePending("Route pending");
    const resolved = await l.open(rows[0].sealed);
    if (org && resolved !== org) throw Error("Route conflict");
    return resolved;
  });
}
export const publishRoute = (env: Bindings, stage: string, id: string, org: string) =>
  route(env, stage, id, org);
export const resolveBillingRoute = (env: Bindings, stage: string, id: string) => route(env, stage, id);

export function routeReady(env: Bindings) {
  return (env.BILLING_ROUTE_SECRET?.length ?? 0) >= 32;
}
