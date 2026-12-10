/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import wranglerJsoncRaw from "../wrangler.jsonc?raw";
import {
  decodeEventCursor,
  encodeEventCursor,
  eventNameSchema,
  isThresholdCrossing,
  orderCreatedPayloadSchema,
  salesThresholdReachedPayloadSchema,
  thresholdMonthOf,
} from "../src/events/payloads";
import {
  EVENT_TYPE_DESCRIPTORS,
  deriveSubscriptionId,
  eventsPollParamsSchema,
  eventsSubscribeParamsSchema,
  eventsUnsubscribeParamsSchema,
} from "../src/events/protocol";
import { eventQueueMessageSchema } from "../src/events/types";
import {
  WebhookDnsError,
  WebhookSecretError,
  WebhookUrlError,
  decodeWebhookSecret,
  isPrivateOrReservedIp,
  parseIpv6,
  postSignedWebhook,
  signWebhookPayload,
  validateWebhookUrl,
  verifyWebhookEndpoint,
  type WebhookFetch,
} from "../src/events/webhook";

const PUBLIC_RESOLVER = async () => ["93.184.216.34"];
const SECRET = `whsec_${btoa("test-secret-for-signing-ok")}`;

describe("Step 16 Events payload schemas (pure, no Neon)", () => {
  it("accepts minimal order.created and sales.threshold_reached payloads", () => {
    expect(
      orderCreatedPayloadSchema.parse({
        orderId: "ord_1",
        customerId: "cust_1",
        customerName: "Karachi Foods",
        orderDate: "2026-12-01",
        status: "pending",
        orderTotal: 120.5,
        lineCount: 2,
      }).orderTotal
    ).toBe(120.5);
    expect(
      salesThresholdReachedPayloadSchema.parse({
        month: "2026-12",
        monthTotal: 1250,
        threshold: 1000,
        currency: "USD",
        orderId: "ord_1",
      }).month
    ).toBe("2026-12");
  });

  it("rejects PII-bearing extra fields (strict objects)", () => {
    const base = {
      orderId: "ord_1",
      customerId: "cust_1",
      customerName: "Karachi Foods",
      orderDate: "2026-12-01",
      status: "pending",
      orderTotal: 10,
      lineCount: 1,
    };
    expect(orderCreatedPayloadSchema.safeParse({ ...base, email: "a@b.example" }).success).toBe(false);
    expect(orderCreatedPayloadSchema.safeParse({ ...base, phone: "+92 300 0000000" }).success).toBe(false);
    expect(orderCreatedPayloadSchema.safeParse({ ...base, address: "1 Main St" }).success).toBe(false);
    expect(orderCreatedPayloadSchema.safeParse({ ...base, paymentNotes: "card" }).success).toBe(false);
    expect(orderCreatedPayloadSchema.safeParse({ ...base, orderTotal: -1 }).success).toBe(false);
  });

  it("round-trips cursors and rejects garbage", () => {
    expect(decodeEventCursor(encodeEventCursor(42))).toBe(42);
    expect(decodeEventCursor(encodeEventCursor(0))).toBe(0);
    expect(decodeEventCursor("not-a-cursor!!")).toBeNull();
    expect(decodeEventCursor("")).toBeNull();
    expect(decodeEventCursor(encodeEventCursor(-1) as unknown as string)).toBeNull();
  });

  it("decides threshold crossings and month buckets", () => {
    expect(isThresholdCrossing(0, 1000, 999)).toBe(false);
    expect(isThresholdCrossing(0, 1000, 1000)).toBe(true);
    expect(isThresholdCrossing(999, 1000, 1000)).toBe(true);
    expect(isThresholdCrossing(1000, 1000, 1500)).toBe(false);
    expect(isThresholdCrossing(0, 0, 500)).toBe(false);
    expect(thresholdMonthOf("2026-12-31")).toBe("2026-12");
  });
});

describe("Step 16 Events protocol params and descriptors (pure)", () => {
  it("validates poll/subscribe/unsubscribe params and rejects bad secrets", () => {
    expect(
      eventsPollParamsSchema.safeParse({
        name: "order.created",
        cursor: null,
        maxEvents: 10,
      }).success
    ).toBe(true);
    // The wire schema accepts any name; the handler answers -32023 for an
    // unknown one (covered over HTTP in index.test.ts).
    expect(eventsPollParamsSchema.safeParse({ name: "nope" }).success).toBe(
      true
    );
    expect(eventNameSchema.safeParse("nope").success).toBe(false);
    expect(
      eventsSubscribeParamsSchema.safeParse({
        name: "order.created",
        delivery: { mode: "webhook", url: "https://hooks.example.com/x", secret: SECRET },
        ttlMs: null,
      }).success
    ).toBe(true);
    expect(
      eventsSubscribeParamsSchema.safeParse({
        name: "order.created",
        delivery: { mode: "webhook", url: "https://hooks.example.com/x", secret: "abc" },
      }).success
    ).toBe(false);
    expect(
      eventsUnsubscribeParamsSchema.safeParse({
        name: "order.created",
        delivery: { url: "https://hooks.example.com/x" },
      }).success
    ).toBe(true);
  });

  it("advertises poll+webhook only, and validates the queue envelope strictly", () => {
    for (const descriptor of EVENT_TYPE_DESCRIPTORS) {
      expect(descriptor.delivery).toEqual(["poll", "webhook"]);
      expect(descriptor.payloadSchema).toBeTypeOf("object");
    }
    expect(
      eventQueueMessageSchema.safeParse({
        version: 1,
        eventSeq: 7,
        tenantEnvelope: { orgId: "org_a", userId: "user_1", requestId: "req_1" },
      }).success
    ).toBe(true);
    expect(
      eventQueueMessageSchema.safeParse({
        version: 1,
        eventSeq: 7,
        orgId: "org_evil",
        tenantEnvelope: { orgId: "org_a", userId: "user_1", requestId: "req_1" },
      }).success
    ).toBe(false);
  });

  it("derives stable per-principal subscription ids", async () => {
    const a = await deriveSubscriptionId({
      orgId: "org_a",
      userId: "user_1",
      name: "order.created",
      url: "https://hooks.example.com/x",
    });
    const b = await deriveSubscriptionId({
      orgId: "org_a",
      userId: "user_1",
      name: "order.created",
      url: "https://hooks.example.com/x",
    });
    const c = await deriveSubscriptionId({
      orgId: "org_a",
      userId: "user_2",
      name: "order.created",
      url: "https://hooks.example.com/x",
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^sub_[0-9a-f]{32}$/);
  });
});

describe("Step 16 webhook SSRF validation (pure, injected resolver)", () => {
  it("classifies private/reserved IPv4 and IPv6, including mapped forms", () => {
    const blocked = [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.1",
      "192.168.1.1",
      "169.254.169.254",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "198.18.0.1",
      "203.0.113.9",
      "192.0.2.4",
      "::1",
      "::",
      "fe80::1",
      "fd00::1",
      "ff02::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:0a00:0001",
      "100.64.0.1",
      "192.88.99.1",
      "::192.0.2.1",
      "64:ff9b::1",
      "2001:2::1",
      "2002::1",
    ];
    for (const ip of blocked) {
      expect(isPrivateOrReservedIp(ip), ip).toBe(true);
    }
    expect(parseIpv6("2001:db8::1::2")).toBeNull();
    const allowed = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111"];
    for (const ip of allowed) {
      expect(isPrivateOrReservedIp(ip), ip).toBe(false);
    }
  });

  it("rejects http, credentials, fragments, localhost, and private IP literals", async () => {
    const noDns = async (): Promise<string[]> => {
      throw new Error("DNS must not be consulted for literal hosts");
    };
    await expect(validateWebhookUrl("http://hooks.example.com/x", PUBLIC_RESOLVER)).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(validateWebhookUrl("https://user:pass@hooks.example.com/x", PUBLIC_RESOLVER)).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(validateWebhookUrl("https://hooks.example.com/x#frag", PUBLIC_RESOLVER)).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(validateWebhookUrl("https://localhost/x", PUBLIC_RESOLVER)).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(validateWebhookUrl("https://127.0.0.1/x", noDns)).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(validateWebhookUrl("https://[::1]/x", noDns)).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(validateWebhookUrl("https://[::ffff:7f00:1]/x", noDns)).rejects.toBeInstanceOf(WebhookUrlError);
  });

  it("fails closed on private DNS answers, empty answers, and resolver failure", async () => {
    await expect(
      validateWebhookUrl("https://hooks.example.com/x", async () => ["93.184.216.34", "10.1.2.3"])
    ).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(
      validateWebhookUrl("https://hooks.example.com/x", async () => [])
    ).rejects.toBeInstanceOf(WebhookUrlError);
    await expect(
      validateWebhookUrl("https://hooks.example.com/x", async () => {
        throw new WebhookDnsError();
      })
    ).rejects.toBeInstanceOf(WebhookDnsError);
    const ok = await validateWebhookUrl("https://hooks.example.com/x", PUBLIC_RESOLVER);
    expect(ok.hostname).toBe("hooks.example.com");
  });
});

describe("Step 16 webhook signing and posting (pure, injected fetch)", () => {
  it("signs with the Standard Webhooks v1 HMAC formula", async () => {
    const body = JSON.stringify({ eventId: "evt_1" });
    const signature = await signWebhookPayload(SECRET, "evt_1", 1_700_000_000, body);
    const keyBytes = Uint8Array.from(atob(SECRET.slice("whsec_".length)), (c) =>
      c.charCodeAt(0)
    );
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes as BufferSource,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`evt_1.1700000000.${body}`)
    );
    const expected = `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
    expect(signature).toBe(expected);
  });

  it("posts signed deliveries with redirect:error and maps failures to categories", async () => {
    let seenInit: RequestInit | undefined;
    let seenUrl = "";
    const okFetch: WebhookFetch = async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return new Response("ok", { status: 200 });
    };
    const ok = await postSignedWebhook({
      url: "https://hooks.example.com/events",
      secret: SECRET,
      subscriptionId: "sub_x",
      webhookId: "evt_1",
      body: "{}",
      resolveDns: PUBLIC_RESOLVER,
      fetchFn: okFetch,
      nowMs: 1_700_000_000_000,
    });
    expect(ok.ok).toBe(true);
    expect(seenUrl).toBe("https://hooks.example.com/events");
    expect(seenInit?.redirect).toBe("error");
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers["webhook-id"]).toBe("evt_1");
    expect(headers["webhook-timestamp"]).toBe("1700000000");
    expect(headers["webhook-signature"]).toMatch(/^v1,/);
    expect(headers["x-mcp-subscription-id"]).toBe("sub_x");

    const serverError = await postSignedWebhook({
      url: "https://hooks.example.com/events",
      secret: SECRET,
      subscriptionId: "sub_x",
      webhookId: "evt_1",
      body: "{}",
      resolveDns: PUBLIC_RESOLVER,
      fetchFn: async () => new Response("no", { status: 503 }),
    });
    expect(serverError).toMatchObject({ ok: false, errorCategory: "http_5xx" });

    const refused = await postSignedWebhook({
      url: "https://hooks.example.com/events",
      secret: SECRET,
      subscriptionId: "sub_x",
      webhookId: "evt_1",
      body: "{}",
      resolveDns: PUBLIC_RESOLVER,
      fetchFn: async () => {
        throw new Error("connect ECONNREFUSED 93.184.216.34:443");
      },
    });
    expect(refused.errorCategory).toBe("connection_refused");

    await expect(
      postSignedWebhook({
        url: "https://hooks.example.com/events",
        secret: SECRET,
        subscriptionId: "sub_x",
        webhookId: "evt_1",
        body: "{}",
        resolveDns: async () => ["169.254.169.254"],
        fetchFn: okFetch,
      })
    ).rejects.toBeInstanceOf(WebhookUrlError);
  });

  it("completes the verification challenge echo and rejects wrong echoes", async () => {
    const echoFetch: WebhookFetch = async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { challenge: string };
      return Response.json({ challenge: body.challenge });
    };
    await expect(
      verifyWebhookEndpoint({
        url: "https://hooks.example.com/events",
        secret: SECRET,
        subscriptionId: "sub_x",
        resolveDns: PUBLIC_RESOLVER,
        fetchFn: echoFetch,
        challenge: "nonce123",
      })
    ).resolves.toEqual({ ok: true });

    const wrongFetch: WebhookFetch = async () =>
      Response.json({ challenge: "someone-else" });
    await expect(
      verifyWebhookEndpoint({
        url: "https://hooks.example.com/events",
        secret: SECRET,
        subscriptionId: "sub_x",
        resolveDns: PUBLIC_RESOLVER,
        fetchFn: wrongFetch,
        challenge: "nonce123",
      })
    ).resolves.toEqual({ ok: false, reason: "challenge_failed" });
  });

  it("bounds the verification response body and names verification deliveries msg_verify_*", async () => {
    let seenWebhookId = "";
    const hugeFetch: WebhookFetch = async (_url, init) => {
      seenWebhookId =
        (init.headers as Record<string, string>)["webhook-id"] ?? "";
      return new Response("x".repeat(8_192), { status: 200 });
    };
    const result = await verifyWebhookEndpoint({
      url: "https://hooks.example.com/events",
      secret: SECRET,
      subscriptionId: "sub_x",
      resolveDns: PUBLIC_RESOLVER,
      fetchFn: hugeFetch,
      challenge: "nonce123",
    });
    expect(result).toEqual({ ok: false, reason: "challenge_failed" });
    expect(seenWebhookId).toMatch(/^msg_verify_[0-9a-f-]{36}$/);
  });

  it("decodes only valid whsec_ base64 keys of 24-64 bytes", () => {
    expect(decodeWebhookSecret(SECRET).length).toBeGreaterThanOrEqual(24);
    expect(() => decodeWebhookSecret("whsec_abc")).toThrow(WebhookSecretError);
    expect(() => decodeWebhookSecret(`whsec_${"!".repeat(32)}`)).toThrow(
      WebhookSecretError
    );
    expect(() =>
      decodeWebhookSecret(`whsec_${btoa("too-short")}`)
    ).toThrow(WebhookSecretError);
  });
});

describe("Step 16 wrangler sync (pure)", () => {
  const wrangler = JSON.parse(wranglerJsoncRaw) as {
    name: string;
    account_id: string;
    durable_objects: { bindings: Array<{ name: string; class_name: string }> };
    queues: {
      producers: Array<{ binding: string; queue: string }>;
      consumers: Array<{ queue: string; dead_letter_queue?: string }>;
    };
    migrations: Array<{ tag: string; new_sqlite_classes: string[] }>;
  };

  it("pins step-16 resources and binds TenantEvents + EVENTS_QUEUE", () => {
    expect(wrangler.name).toBe("learn-mcp-step-16");
    // No hard-coded account: forks deploy to their own Cloudflare account.
    expect(wrangler.account_id).toMatch(/^[0-9a-f]{32}$/);
    expect(wrangler.durable_objects.bindings).toContainEqual({
      name: "TENANT_EVENTS",
      class_name: "TenantEvents",
    });
    expect(wrangler.queues.producers).toContainEqual({
      binding: "EVENTS_QUEUE",
      queue: "learn-mcp-step-16-events",
    });
    expect(wrangler.queues.consumers).toContainEqual(
      expect.objectContaining({
        queue: "learn-mcp-step-16-events",
        dead_letter_queue: "learn-mcp-step-16-events-dlq",
      })
    );
    expect(wrangler.migrations).toContainEqual(
      expect.objectContaining({ tag: "v2", new_sqlite_classes: ["TenantEvents"] })
    );
  });
});
