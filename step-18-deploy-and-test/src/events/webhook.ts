/**
 * Webhook delivery security for MCP Events (Step 18): SSRF validation and
 * Standard Webhooks HMAC signing.
 *
 * A webhook URL is subscriber-supplied input that this Worker will fetch, so
 * it is treated as hostile until proven otherwise, at subscribe time AND again
 * at every delivery (DNS answers can change between the two — rebinding):
 * - `https` only, no embedded credentials, no fragment;
 * - hostname must not be localhost, and every resolved address (A + AAAA via
 *   DNS-over-HTTPS, since Workers has no DNS resolver API) must be a public
 *   address — private, loopback, link-local (incl. cloud metadata
 *   169.254.169.254), reserved, benchmarking, documentation, and multicast
 *   ranges are rejected for IPv4 and IPv6, including IPv4-mapped IPv6;
 * - an unresolvable host fails closed, while a DoH outage raises the transient
 *   `WebhookDnsError` so delivery can retry instead of blacklisting the URL;
 * - deliveries use `redirect: "error"` — a redirect to an internal address is
 *   a delivery failure, never followed.
 *
 * Residual risk, documented honestly: the fetch itself re-resolves DNS, so a
 * hostile authoritative server could race answers between our DoH check and
 * the fetch (TOCTOU). Pinning the validated IP with a custom dialer is not
 * available in the Workers runtime; the check still stops static/private
 * targets, metadata endpoints, and rebinding with slow TTL games.
 */

export type DnsResolver = (hostname: string) => Promise<string[]>;

export type WebhookFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Permanent rejection: the URL is unsafe (private/local/reserved target). */
export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

/**
 * Transient failure: DNS-over-HTTPS could not answer (network/5xx).
 * Distinct from `WebhookUrlError` so delivery can retry instead of recording a
 * permanent failure for what may be a one-minute outage.
 */
export class WebhookDnsError extends Error {
  constructor(message = "DNS resolution is temporarily unavailable.") {
    super(message);
    this.name = "WebhookDnsError";
  }
}

/** The `whsec_` secret is not valid Standard Webhooks base64. */
export class WebhookSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookSecretError";
  }
}

/** Generic client-safe message: never echo resolved IPs or internal detail. */
export const WEBHOOK_URL_REJECTED_MESSAGE =
  "The webhook URL is not allowed: it must be a public https URL that resolves to public addresses.";

const PRIVATE_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8 "this host"
  [0x0a000000, 8], // 10.0.0.0/8 private
  [0x7f000000, 8], // 127.0.0.0/8 loopback
  [0x64400000, 10], // 100.64.0.0/10 carrier-grade NAT
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local (cloud metadata)
  [0xac100000, 12], // 172.16.0.0/12 private
  [0xc0000000, 24], // 192.0.0.0/24 IETF protocol assignments
  [0xc0000200, 24], // 192.0.2.0/24 TEST-NET-1 documentation
  [0xc0586300, 24], // 192.88.99.0/24 6to4 relay anycast
  [0xc0a80000, 16], // 192.168.0.0/16 private
  [0xc6120000, 15], // 198.18.0.0/15 benchmarking
  [0xc6336400, 24], // 198.51.100.0/24 TEST-NET-2 documentation
  [0xcb007100, 24], // 203.0.113.0/24 TEST-NET-3 documentation
  [0xe0000000, 4], // 224.0.0.0/4 multicast
  [0xf0000000, 4], // 240.0.0.0/4 reserved (incl. 255.255.255.255)
];

function parseIpv4(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

export function isPrivateOrReservedIpv4(address: string): boolean {
  const value = parseIpv4(address);
  if (value === null) return true; // unparseable fails closed
  for (const [network, prefix] of PRIVATE_IPV4_RANGES) {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((value & mask) === (network & mask)) return true;
  }
  return false;
}

/** Parse an IPv6 address into eight 16-bit groups, or null when invalid. */
export function parseIpv6(address: string): number[] | null {
  const lower = address.trim().toLowerCase();
  if (lower.length === 0) return null;
  // Embedded IPv4 tail (::ffff:127.0.0.1) -> convert to two hex groups.
  let groupsPart = lower;
  if (lower.includes(".")) {
    const lastColon = lower.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = parseIpv4(lower.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    groupsPart = `${lower.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const compressed = groupsPart.split("::");
  // At most one "::" is legal; a second one makes the address ambiguous.
  if (compressed.length > 2) return null;
  const [leftRaw, rightRaw] = compressed;
  if (rightRaw === undefined && groupsPart.split(":").length !== 8) return null;
  const left = leftRaw ? leftRaw.split(":") : [];
  const right = rightRaw ? rightRaw.split(":") : [];
  if (left.length + right.length > 8) return null;
  if (rightRaw === undefined && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  const parts = [
    ...left,
    ...Array.from({ length: rightRaw === undefined ? 0 : missing }, () => "0"),
    ...right,
  ];
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

export function isPrivateOrReservedIpv6(address: string): boolean {
  const groups = parseIpv6(address);
  if (!groups) return true; // unparseable fails closed
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number, number, number, number, number, number, number, number,
  ];
  // IPv4-mapped ::ffff:a.b.c.d (and compatible ::a.b.c.d synthetic forms):
  // judge the embedded IPv4 instead.
  const mapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
  if (mapped) {
    const v4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
    return isPrivateOrReservedIpv4(v4);
  }
  if (groups.every((g) => g === 0)) return true; // :: unspecified
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
    return true; // ::1 loopback
  }
  // ::/96 (IPv4-compatible and other low addresses) after the mapped case.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  if (g0 === 0x2001 && g1 === 0x0002) return true; // 2001:2::/48 benchmarking
  if (g0 === 0x0064 && g1 === 0xff9b) return true; // 64:ff9b::/96 NAT64
  if (g0 === 0x2002) return true; // 2002::/16 6to4
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard-only
  return false;
}

export function isPrivateOrReservedIp(address: string): boolean {
  return address.includes(":")
    ? isPrivateOrReservedIpv6(address)
    : isPrivateOrReservedIpv4(address);
}

interface DohAnswer {
  type?: unknown;
  data?: unknown;
}

const DOH_TYPE_CODES = { A: 1, AAAA: 28 } as const;

async function dohQuery(
  hostname: string,
  type: "A" | "AAAA",
  fetchFn: WebhookFetch
): Promise<string[]> {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      headers: { accept: "application/dns-json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new WebhookDnsError();
  }
  // A resolver 5xx/timeout is transient; an authoritative NXDOMAIN comes back
  // as 200 with no Answer section and stays a permanent rejection.
  if (!response.ok) {
    throw new WebhookDnsError(`DNS-over-HTTPS answered ${response.status}.`);
  }
  let body: { Answer?: DohAnswer[] };
  try {
    body = (await response.json()) as { Answer?: DohAnswer[] };
  } catch {
    throw new WebhookDnsError("DNS-over-HTTPS returned a malformed answer.");
  }
  if (!Array.isArray(body.Answer)) return [];
  const addresses: string[] = [];
  for (const answer of body.Answer) {
    // Only A/AAAA answers are addresses; CNAME targets in the same answer
    // section are hostnames and must never be judged as IPs.
    if (answer?.type === DOH_TYPE_CODES[type] && typeof answer.data === "string") {
      addresses.push(answer.data);
    }
  }
  return addresses;
}

/** Default resolver: DNS-over-HTTPS A+AAAA. Throws on transport failure. */
export const dohResolver: DnsResolver = async (hostname) => {
  const fetchFn: WebhookFetch = (url, init) => fetch(url, init);
  const [a, aaaa] = await Promise.all([
    dohQuery(hostname, "A", fetchFn),
    dohQuery(hostname, "AAAA", fetchFn),
  ]);
  return [...a, ...aaaa];
};

/**
 * Validate a subscriber webhook URL. Returns the parsed URL on success and
 * throws WebhookUrlError (safe generic message) on any rejection. Both static
 * shape and live DNS answers are checked; unresolvable hosts are rejected.
 */
export async function validateWebhookUrl(
  rawUrl: string,
  resolveDns: DnsResolver = dohResolver
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new WebhookUrlError(WEBHOOK_URL_REJECTED_MESSAGE);
  }
  if (url.protocol !== "https:") {
    throw new WebhookUrlError(WEBHOOK_URL_REJECTED_MESSAGE);
  }
  if (url.username.length > 0 || url.password.length > 0 || url.hash.length > 0) {
    throw new WebhookUrlError(WEBHOOK_URL_REJECTED_MESSAGE);
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    hostname.length === 0 ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost")
  ) {
    throw new WebhookUrlError(WEBHOOK_URL_REJECTED_MESSAGE);
  }

  // IP-literal hosts (URL parsing normalizes exotic IPv4 forms to dotted
  // quads and brackets IPv6) are judged directly, without DNS.
  const literal = hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
  if (parseIpv4(literal) !== null || parseIpv6(literal) !== null) {
    if (isPrivateOrReservedIp(literal)) {
      throw new WebhookUrlError(WEBHOOK_URL_REJECTED_MESSAGE);
    }
    return url;
  }

  let addresses: string[];
  try {
    addresses = await resolveDns(hostname);
  } catch (error) {
    // DoH outage is transient (retry later); anything else still fails closed.
    if (error instanceof WebhookDnsError) throw error;
    throw new WebhookDnsError();
  }
  if (
    addresses.length === 0 ||
    addresses.some((address) => isPrivateOrReservedIp(address))
  ) {
    throw new WebhookUrlError(WEBHOOK_URL_REJECTED_MESSAGE);
  }
  return url;
}

/**
 * Decode a Standard Webhooks secret: base64 after the `whsec_` prefix.
 * The decoded key must be 24–64 bytes (Standard Webhooks' HMAC key range);
 * anything else is rejected instead of being signed with a guess.
 */
export function decodeWebhookSecret(secret: string): Uint8Array {
  if (!secret.startsWith("whsec_")) {
    throw new WebhookSecretError("Webhook secret must start with whsec_.");
  }
  const body = secret.slice("whsec_".length);
  if (body.length === 0 || !/^[A-Za-z0-9+/=_-]+$/.test(body)) {
    throw new WebhookSecretError("Webhook secret is not valid base64.");
  }
  const normalized = body.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new WebhookSecretError("Webhook secret is not valid base64.");
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if (bytes.length < 24 || bytes.length > 64) {
    throw new WebhookSecretError(
      "Webhook secret must decode to between 24 and 64 bytes."
    );
  }
  return bytes;
}

export function isValidWebhookSecret(secret: string): boolean {
  try {
    decodeWebhookSecret(secret);
    return true;
  } catch {
    return false;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Standard Webhooks signature:
 * `v1,<base64 HMAC-SHA256(secret, "<webhook-id>.<webhook-timestamp>.<body>")>`
 */
export async function signWebhookPayload(
  secret: string,
  webhookId: string,
  timestampSeconds: number,
  body: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    decodeWebhookSecret(secret) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signed = `${webhookId}.${timestampSeconds}.${body}`;
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signed)
  );
  return `v1,${bytesToBase64(new Uint8Array(signature))}`;
}

/** Constant-time-ish equality for short tokens (challenge nonces). */
export function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export type WebhookDeliveryErrorCategory =
  | "connection_refused"
  | "timeout"
  | "tls_error"
  | "http_4xx"
  | "http_5xx"
  | "dns_error"
  | "challenge_failed";

export interface WebhookPostResult {
  ok: boolean;
  status: number | null;
  errorCategory: WebhookDeliveryErrorCategory | null;
}

const WEBHOOK_TIMEOUT_MS = 10_000;

function categorizeFetchError(error: unknown): WebhookDeliveryErrorCategory {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  if (/timeout|timed out|abort/i.test(message)) return "timeout";
  if (/certificate|tls|ssl|handshake/i.test(message)) return "tls_error";
  return "connection_refused";
}

/**
 * POST one signed webhook body. The URL is re-validated (SSRF) immediately
 * before fetching, redirects are errors, and a bounded timeout applies.
 * Non-2xx and transport failures come back as categories, never thrown.
 * Throws `WebhookUrlError` for a permanently unsafe URL and `WebhookDnsError`
 * when DNS is temporarily unavailable (the caller decides whether to retry).
 */
export async function postSignedWebhook(input: {
  url: string;
  secret: string;
  subscriptionId: string;
  webhookId: string;
  body: string;
  resolveDns?: DnsResolver;
  fetchFn?: WebhookFetch;
  nowMs?: number;
}): Promise<WebhookPostResult> {
  const url = await validateWebhookUrl(input.url, input.resolveDns ?? dohResolver);
  const fetchFn = input.fetchFn ?? ((u: string, init: RequestInit) => fetch(u, init));
  const timestampSeconds = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const signature = await signWebhookPayload(
    input.secret,
    input.webhookId,
    timestampSeconds,
    input.body
  );
  try {
    const response = await fetchFn(url.toString(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": input.webhookId,
        "webhook-timestamp": String(timestampSeconds),
        "webhook-signature": signature,
        "x-mcp-subscription-id": input.subscriptionId,
      },
      body: input.body,
      redirect: "error",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    // Drain only a bounded slice so a hostile endpoint cannot stream an
    // unbounded body into Worker memory; content is otherwise ignored.
    try {
      const reader = response.body?.getReader();
      if (reader) {
        let drained = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          drained += value?.byteLength ?? 0;
          if (drained > 65_536) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      }
    } catch {
      // Body handling never changes the delivery verdict.
    }
    if (response.ok) {
      return { ok: true, status: response.status, errorCategory: null };
    }
    return {
      ok: false,
      status: response.status,
      errorCategory: response.status >= 500 ? "http_5xx" : "http_4xx",
    };
  } catch (error) {
    return {
      ok: false,
      status: null,
      errorCategory: categorizeFetchError(error),
    };
  }
}

export type WebhookVerificationReason =
  | "challenge_failed"
  | "http_error"
  | "url_rejected"
  | "dns_error"
  | "invalid_secret";

export type WebhookVerificationResult =
  | { ok: true }
  | { ok: false; reason: WebhookVerificationReason };

/**
 * Ext-events activation check: POST `{type:"verification",challenge}` and
 * require the endpoint to echo the nonce as `{"challenge":"<nonce>"}` in a
 * 2xx JSON body. The reason distinguishes a bad endpoint (challenge_failed)
 * from a transient DoH outage (dns_error) so the caller can decide to retry.
 */
export async function verifyWebhookEndpoint(input: {
  url: string;
  secret: string;
  subscriptionId: string;
  resolveDns?: DnsResolver;
  fetchFn?: WebhookFetch;
  challenge?: string;
}): Promise<WebhookVerificationResult> {
  const challenge =
    input.challenge ?? crypto.randomUUID().replace(/-/g, "");
  return verifyChallengeEcho(input, challenge);
}

/** Read at most `limit` bytes, cancelling the rest so memory stays bounded. */
async function readBoundedText(
  response: Response,
  limit: number
): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function verifyChallengeEcho(
  input: {
    url: string;
    secret: string;
    subscriptionId: string;
    resolveDns?: DnsResolver;
    fetchFn?: WebhookFetch;
  },
  challenge: string
): Promise<WebhookVerificationResult> {
  let url: URL;
  try {
    url = await validateWebhookUrl(input.url, input.resolveDns ?? dohResolver);
  } catch (error) {
    if (error instanceof WebhookDnsError) return { ok: false, reason: "dns_error" };
    return { ok: false, reason: "url_rejected" };
  }
  try {
    const fetchFn = input.fetchFn ?? ((u: string, i: RequestInit) => fetch(u, i));
    const timestampSeconds = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ type: "verification", challenge });
    const webhookId = `msg_verify_${crypto.randomUUID()}`;
    const signature = await signWebhookPayload(
      input.secret,
      webhookId,
      timestampSeconds,
      body
    );
    const response = await fetchFn(url.toString(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestampSeconds),
        "webhook-signature": signature,
        "x-mcp-subscription-id": input.subscriptionId,
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, reason: "http_error" };
    const text = await readBoundedText(response, 4_096);
    if (text === null) return { ok: false, reason: "challenge_failed" };
    let parsed: { challenge?: unknown };
    try {
      parsed = JSON.parse(text) as { challenge?: unknown };
    } catch {
      return { ok: false, reason: "challenge_failed" };
    }
    return typeof parsed.challenge === "string" &&
      timingSafeEqualString(parsed.challenge, challenge)
      ? { ok: true }
      : { ok: false, reason: "challenge_failed" };
  } catch (error) {
    if (error instanceof WebhookSecretError) {
      return { ok: false, reason: "invalid_secret" };
    }
    return { ok: false, reason: "http_error" };
  }
}
