import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

export const CIMD_FETCH_TIMEOUT_MS = 5_000;
export const MAX_CIMD_RESPONSE_BYTES = 65_536;

const DISALLOWED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".arpa"];

function parseIpv4Octets(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) {
      return null;
    }
    octets.push(num);
  }
  return octets;
}

function isPrivateOrSpecialIpv4(octets: number[]): boolean {
  const [a = 0, b = 0, c = 0] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // Private 172.16.0.0/12
  if (a === 192 && b === 168) return true; // Private 192.168.0.0/16
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function parseIpv6Groups(inner: string): number[] | null {
  let work = inner.toLowerCase();
  if (work.includes("%")) {
    return null;
  }

  // Handle embedded dotted-quad IPv4 suffix in the last 32 bits (e.g. ::ffff:127.0.0.1).
  const lastColon = work.lastIndexOf(":");
  if (lastColon !== -1 && work.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIpv4Octets(work.slice(lastColon + 1));
    if (!ipv4) {
      return null;
    }
    const hi = ((ipv4[0]! << 8) | ipv4[1]!).toString(16);
    const lo = ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = work.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSegment = (segment: string): number[] | null => {
    if (segment === "") {
      return [];
    }
    const items = segment.split(":");
    const groups: number[] = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) {
        return null;
      }
      groups.push(Number.parseInt(item, 16));
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(work);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSegment(doubleColonParts[0]!);
  const right = parseSegment(doubleColonParts[1]!);
  if (!left || !right) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isDisallowedIpv6Literal(hostname: string): boolean {
  if (!hostname.startsWith("[") || !hostname.endsWith("]")) {
    return false;
  }
  const inner = hostname.slice(1, -1);
  const groups = parseIpv6Groups(inner);
  if (!groups) {
    return true;
  }

  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  // ::/128 (unspecified) and ::1/128 (loopback)
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    (g7 === 0 || g7 === 1)
  ) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped) and ::/96 (deprecated IPv4-compatible)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    const octets = [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
    return isPrivateOrSpecialIpv4(octets);
  }
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 1)) {
    const octets = [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
    return g2 === 1 || isPrivateOrSpecialIpv4(octets);
  }
  // 100::/64 (Discard-Only), 2001::/32 (Teredo), 2001:2::/48 (Benchmarking), 2001:db8::/32 (Docs)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  if (g0 === 0x2001 && (g1 === 0 || g1 === 0x0db8 || (g1 === 0x0002 && g2 === 0))) return true;
  // fc00::/7 (Unique Local Addresses)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local) and fec0::/10 (Deprecated site-local)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((g0 & 0xff00) === 0xff00) return true;

  return false;
}

function isDisallowedCimdHostname(hostname: string, allowTestOrigin: boolean): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, "");
  if (lower.length === 0 || lower === "localhost") {
    return true;
  }
  if (!allowTestOrigin && (lower === "test" || lower.endsWith(".test"))) {
    return true;
  }
  if (DISALLOWED_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
    return true;
  }
  const ipv4 = parseIpv4Octets(lower);
  if (ipv4) {
    return isPrivateOrSpecialIpv4(ipv4);
  }
  if (isDisallowedIpv6Literal(lower)) {
    return true;
  }
  return false;
}

function isJsonMediaType(contentType: string | null): boolean {
  if (!contentType) {
    return false;
  }
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    mediaType === "application/json" ||
    (mediaType.startsWith("application/") && mediaType.endsWith("+json"))
  );
}

async function readBodyWithByteLimit(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  const declaredLengthHeader = response.headers.get("content-length");
  if (declaredLengthHeader !== null) {
    const declaredLength = Number(declaredLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new TypeError(`CIMD metadata response exceeds ${maxBytes} byte limit`);
    }
  }

  if (!response.body) {
    return new Uint8Array(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("CIMD response exceeded size limit").catch(() => {});
        throw new TypeError(`CIMD metadata response exceeds ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function makeAbortError(cause: unknown): Error {
  return Object.assign(new Error("CIMD metadata fetch aborted or timed out", { cause }), {
    name: "AbortError",
    code: "ERR_CIMD_REQUEST_ABORTED",
  });
}

/**
 * Workers-safe CIMD metadata fetch transport:
 * - Enforces HTTPS-only, GET/HEAD-only, no URL credentials/fragments, and public hostnames
 * - Refuses HTTP redirects (`redirect: "manual"` and explicit 3xx redirect rejection, while allowing 304 Not Modified)
 * - Enforces a 5-second timeout (`AbortSignal.timeout(5000)`)
 * - Validates JSON media type and caps response bodies at 64 KB before parsing
 */
export function createWorkersCimdFetch(
  customFetch?: typeof fetch
): ClientMetadataResourceFetch {
  const transportFetch = customFetch ?? globalThis.fetch.bind(globalThis);
  const allowTestOrigin = customFetch !== undefined;

  return async (input, init) => {
    const webRequest = new Request(input, init);
    const url = new URL(webRequest.url);

    if (url.protocol !== "https:") {
      throw new TypeError("CIMD transport requires an HTTPS URL");
    }
    if (url.username || url.password || url.hash) {
      throw new TypeError("CIMD URL must not contain credentials or fragments");
    }
    if (webRequest.method !== "GET" && webRequest.method !== "HEAD") {
      throw new TypeError("CIMD transport supports only GET and HEAD");
    }
    if (isDisallowedCimdHostname(url.hostname, allowTestOrigin)) {
      throw new TypeError("CIMD hostname must be a public routable host");
    }

    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    callerSignal?.throwIfAborted();

    const timeoutSignal = AbortSignal.timeout(CIMD_FETCH_TIMEOUT_MS);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;

    let response: Response;
    try {
      response = await transportFetch(url.toString(), {
        method: webRequest.method,
        headers: webRequest.headers,
        redirect: "manual",
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw makeAbortError(error);
      }
      throw error;
    }

    if (
      response.redirected ||
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400 && response.status !== 304)
    ) {
      await response.body?.cancel().catch(() => {});
      throw new TypeError(
        `CIMD metadata fetch refused HTTP redirect (status ${response.status})`
      );
    }

    if (webRequest.method === "HEAD" || response.status === 204 || response.status === 304) {
      await response.body?.cancel().catch(() => {});
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    if (response.status === 200 && !isJsonMediaType(response.headers.get("content-type"))) {
      await response.body?.cancel().catch(() => {});
      throw new TypeError("CIMD metadata response must have a JSON Content-Type");
    }

    const bodyBytes = await readBodyWithByteLimit(response, MAX_CIMD_RESPONSE_BYTES);
    // Copy into an ArrayBuffer-backed view for strict DOM BodyInit compatibility.
    const bodyBuffer = new Uint8Array(bodyBytes).buffer;
    return new Response(bodyBuffer, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
