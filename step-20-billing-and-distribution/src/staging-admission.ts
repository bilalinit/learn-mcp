// Set only by the staging build. Never accept a client-selected release phase.
export async function permitsCutoverRequest(request: Request, phase?: string) {
  if (phase === undefined || phase === "open") return true;
  if (phase !== "verify" || request.method !== "POST") return false;
  try {
    const rpc = await request.clone().json<{method?: string; params?: {name?: string}}>();
    if (Array.isArray(rpc)) return false;
    return ["initialize", "notifications/initialized", "ping", "tools/list",
      "resources/list", "resources/read", "resources/templates/list"].includes(rpc.method ?? "") ||
      (rpc.method === "tools/call" && rpc.params?.name === "get_my_plan");
  } catch {
    return false;
  }
}
