// Wired to server configuration before any public listing.
export type Distribution = "private" | "chatgpt_public";

export function distribution(mode: unknown): Distribution {
  if (mode === "private" || mode === "chatgpt_public") return mode;
  throw Error("Invalid distribution");
}
export function serverMode(env: Env) {
  return distribution((env as Env & { BILLING_DISTRIBUTION?: string }).BILLING_DISTRIBUTION);
}
