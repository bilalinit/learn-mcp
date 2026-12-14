import { pathToFileURL } from "node:url";
export const required = [
  "STRIPE_TEST_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "BILLING_ROUTE_SECRET",
  "BILLING_LEDGER_SECRET",
];
export function verifyNames(names: string[]) {
  if (!required.every((name) => names.includes(name))) throw Error("Required billing secrets missing");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const worker = process.argv[2];
  const { CLOUDFLARE_ACCOUNT_ID: id, CLOUDFLARE_API_TOKEN: key } = process.env;
  if (
    !key ||
    !id ||
    !/^[0-9a-f]{32}$/.test(id) ||
    !["learn-mcp-step-20", "learn-mcp-step-20-staging"].includes(worker)
  )
    throw Error("Invalid release configuration");
  const response = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" + id + "/workers/scripts/" + worker + "/secrets",
    { headers: { Authorization: "Bearer " + key }, redirect: "error" },
  );
  if (!response.ok) throw Error("Secret inventory unavailable");
  const inventory = (await response.json()) as {
    success: boolean;
    result: { name: string; type: string }[];
  };
  if (!inventory.success) throw Error("Secret inventory unavailable");
  verifyNames(inventory.result.filter((item) => item.type === "secret_text").map((item) => item.name));
}
