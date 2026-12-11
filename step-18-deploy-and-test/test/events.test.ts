/// <reference types="@cloudflare/vitest-plugin/types" />
import { type D1Migration, applyD1Migrations, env } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthEnv } from "../src/auth/auth";
import type { TenantContext } from "../src/auth/tenant";
import {
  forTenantOnClient,
  resolveDatabaseUrl,
  withHyperdriveClient,
  withPgClient,
} from "../src/db/client";
import {
  getOutboxEventBySeq,
  listRecentOutboxEvents,
  pollOutboxEvents,
  type OutboxEventRow,
} from "../src/db/events";
import {
  createOrderImportRecord,
  processOrderImportBatchInDb,
} from "../src/db/imports";
import { createOrderForTenant } from "../src/db/orders";
import { seedOrgFromDemo } from "../src/db/seed";
import { upsertCompanySettingsForTenant } from "../src/db/settings";
import {
  getTenantEventsStub,
  type TenantEvents,
} from "../src/do/company-events";
import { handleEventsQueueBatch } from "../src/events/consumer";
import { fanOutEvent } from "../src/events/delivery";
import { EVENTS_DLQ_NAME, EVENTS_QUEUE_NAME } from "../src/events/types";
import type { WebhookFetch } from "../src/events/webhook";

const ORG_EVENTS_A = "org_test_events_a";
const ORG_EVENTS_B = "org_test_events_b";

function tenantFor(orgId: string, userId: string): TenantContext {
  return {
    orgId,
    userId,
    role: "admin",
    tier: "shared",
    dbBindingName: "HYPERDRIVE",
    requestId: `req_${orgId}`,
    userName: "Events Tester",
    companyName: orgId,
  };
}

const TENANT_A = tenantFor(ORG_EVENTS_A, "user_events_a");
const TENANT_B = tenantFor(ORG_EVENTS_B, "user_events_b");

async function cleanupOrgs(dbUrl: string): Promise<void> {
  await withPgClient(dbUrl, async (client) => {
    for (const orgId of [ORG_EVENTS_A, ORG_EVENTS_B]) {
      await forTenantOnClient(client, orgId, async () => {
        await client.query("DELETE FROM public.event_outbox WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.order_import_rows WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.order_imports WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM public.company_settings WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
      });
    }
  });
}

describe("Step 18 Events outbox (transactional, threshold-once, tenant-isolated)", () => {
  const testEnv = env as unknown as {
    TEST_DATABASE_URL?: string;
    HYPERDRIVE?: Hyperdrive;
  };
  let ownerDbUrl = "";

  beforeAll(async () => {
    ownerDbUrl = resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL });
    await cleanupOrgs(ownerDbUrl);
    await withPgClient(ownerDbUrl, async (client) => {
      await seedOrgFromDemo(client, ORG_EVENTS_A);
      await seedOrgFromDemo(client, ORG_EVENTS_B);
    });
  });

  afterAll(async () => {
    if (ownerDbUrl) {
      await cleanupOrgs(ownerDbUrl);
    }
  });

  it("writes order.created in the same transaction as create_order and never duplicates on idempotent retry", async () => {
    await withPgClient(ownerDbUrl, async (client) => {
      const orderId = "ord_events_idem_1";
      const first = await forTenantOnClient(client, ORG_EVENTS_A, (c) =>
        createOrderForTenant(c, TENANT_A, {
          customerId: "cust_karachi_foods",
          orderDate: "2030-01-05",
          status: "pending",
          items: [{ productId: "prod_sku_101", quantity: 1 }],
          idempotencyOrderId: orderId,
        })
      );
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error("unreachable");
      expect(first.eventSeqs?.length).toBeGreaterThanOrEqual(1);

      const retry = await forTenantOnClient(client, ORG_EVENTS_A, (c) =>
        createOrderForTenant(c, TENANT_A, {
          customerId: "cust_karachi_foods",
          orderDate: "2030-01-05",
          status: "pending",
          items: [{ productId: "prod_sku_101", quantity: 1 }],
          idempotencyOrderId: orderId,
        })
      );
      expect(retry.ok).toBe(true);
      if (!retry.ok) throw new Error("unreachable");
      expect(retry.data.alreadyExisted).toBe(true);
      expect(retry.eventSeqs).toBeUndefined();

      const rows = await forTenantOnClient(client, ORG_EVENTS_A, async (c) => {
        const res = await c.query<{
          event_type: string;
          payload: Record<string, unknown>;
        }>(
          `SELECT event_type, payload
           FROM public.event_outbox
           WHERE org_id = $1 AND subject_id = $2 AND event_type = 'order.created'`,
          [ORG_EVENTS_A, orderId]
        );
        return res.rows;
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.payload).toMatchObject({
        orderId,
        customerId: "cust_karachi_foods",
        status: "pending",
      });
      // Payload minimization: no contact or payment fields ever ride along.
      expect(Object.keys(rows[0]?.payload ?? {}).sort()).toEqual([
        "customerId",
        "customerName",
        "lineCount",
        "orderDate",
        "orderId",
        "orderTotal",
        "status",
      ]);
    });
  });

  it("emits nothing when the surrounding transaction rolls back", async () => {
    await withPgClient(ownerDbUrl, async (client) => {
      const orderId = "ord_events_rollback_1";
      await expect(
        forTenantOnClient(client, ORG_EVENTS_A, async (c) => {
          const outcome = await createOrderForTenant(c, TENANT_A, {
            customerId: "cust_karachi_foods",
            orderDate: "2030-02-05",
            status: "pending",
            items: [{ productId: "prod_sku_101", quantity: 1 }],
            idempotencyOrderId: orderId,
          });
          expect(outcome.ok).toBe(true);
          throw new Error("force rollback");
        })
      ).rejects.toThrow("force rollback");

      const counts = await forTenantOnClient(client, ORG_EVENTS_A, async (c) => {
        const outbox = await c.query<{ n: string }>(
          "SELECT COUNT(*)::text AS n FROM public.event_outbox WHERE org_id = $1 AND subject_id = $2",
          [ORG_EVENTS_A, orderId]
        );
        const orders = await c.query<{ n: string }>(
          "SELECT COUNT(*)::text AS n FROM public.orders WHERE org_id = $1 AND order_id = $2",
          [ORG_EVENTS_A, orderId]
        );
        return { outbox: outbox.rows[0]?.n, orders: orders.rows[0]?.n };
      });
      expect(counts.outbox).toBe("0");
      expect(counts.orders).toBe("0");
    });
  });

  it("fires sales.threshold_reached exactly once per month and threshold", async () => {
    await withPgClient(ownerDbUrl, async (client) => {
      await forTenantOnClient(client, ORG_EVENTS_A, async (c) => {
        await upsertCompanySettingsForTenant(c, TENANT_A, { salesThreshold: 1 });
      });

      const create = (orderId: string, orderDate: string) =>
        forTenantOnClient(client, ORG_EVENTS_A, (c) =>
          createOrderForTenant(c, TENANT_A, {
            customerId: "cust_karachi_foods",
            orderDate,
            status: "confirmed",
            items: [{ productId: "prod_sku_101", quantity: 1 }],
            idempotencyOrderId: orderId,
          })
        );

      const first = await create("ord_events_thr_1", "2030-03-05");
      const second = await create("ord_events_thr_2", "2030-03-06");
      const third = await create("ord_events_thr_3", "2030-03-07");
      expect(first.ok && second.ok && third.ok).toBe(true);

      const thresholdRows = await forTenantOnClient(client, ORG_EVENTS_A, async (c) => {
        const res = await c.query<{
          subject_id: string;
          payload: Record<string, unknown>;
        }>(
          `SELECT subject_id, payload
           FROM public.event_outbox
           WHERE org_id = $1 AND event_type = 'sales.threshold_reached' AND subject_id = '2030-03'`,
          [ORG_EVENTS_A]
        );
        return res.rows;
      });
      expect(thresholdRows).toHaveLength(1);
      expect(thresholdRows[0]?.payload).toMatchObject({
        month: "2030-03",
        threshold: 1,
        orderId: "ord_events_thr_1",
      });

      // A new month crosses again under its own month key.
      const april = await create("ord_events_thr_4", "2030-04-05");
      expect(april.ok).toBe(true);
      const aprilRows = await forTenantOnClient(client, ORG_EVENTS_A, async (c) => {
        const res = await c.query<{ n: string }>(
          `SELECT COUNT(*)::text AS n FROM public.event_outbox
           WHERE org_id = $1 AND event_type = 'sales.threshold_reached' AND subject_id = '2030-04'`,
          [ORG_EVENTS_A]
        );
        return res.rows[0]?.n;
      });
      expect(aprilRows).toBe("1");
    });
  });

  it("polls in order and never leaks another company's events", async () => {
    await withPgClient(ownerDbUrl, async (client) => {
      const pageA = await forTenantOnClient(client, ORG_EVENTS_A, (c) =>
        pollOutboxEvents(c, ORG_EVENTS_A, {
          name: "order.created",
          afterSeq: 0,
          limit: 100,
        })
      );
      expect(pageA.length).toBeGreaterThanOrEqual(4);
      const seqs = pageA.map((r) => r.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

      const afterFirst = await forTenantOnClient(client, ORG_EVENTS_A, (c) =>
        pollOutboxEvents(c, ORG_EVENTS_A, {
          name: "order.created",
          afterSeq: seqs[0]!,
          limit: 100,
        })
      );
      expect(afterFirst.every((r) => r.seq > seqs[0]!)).toBe(true);

      // Company B sees none of A's events through any read path.
      const recentB = await forTenantOnClient(client, ORG_EVENTS_B, (c) =>
        listRecentOutboxEvents(c, ORG_EVENTS_B, { limit: 100 })
      );
      const aEventIds = new Set(pageA.map((r) => r.eventId));
      expect(recentB.some((r) => aEventIds.has(r.eventId))).toBe(false);

      const crossRead = await forTenantOnClient(client, ORG_EVENTS_B, (c) =>
        getOutboxEventBySeq(c, ORG_EVENTS_B, seqs[0]!)
      );
      expect(crossRead).toBeNull();
    });
  });

  it("hides the outbox from the connector when no tenant is set (FORCE RLS)", async () => {
    const hyperdrive = testEnv.HYPERDRIVE;
    if (!hyperdrive) {
      throw new Error("HYPERDRIVE test binding missing");
    }
    await withHyperdriveClient(hyperdrive, async (client) => {
      const res = await client.query<{ n: string }>(
        "SELECT COUNT(*)::text AS n FROM public.event_outbox"
      );
      expect(res.rows[0]?.n).toBe("0");
    });
  });
});

const FANOUT_USERS = [
  [ORG_EVENTS_A, "user_events_a", "admin"],
  [ORG_EVENTS_A, "user_events_bad_role", "superuser"],
  [ORG_EVENTS_B, "user_events_b", "admin"],
] as const;
const FANOUT_STRANGER = "user_events_stranger";
const WHSEC = `whsec_${btoa("0123456789abcdef01234567")}`;
const PUBLIC_RESOLVER = async () => ["93.184.216.34"];

function eventsNamespace(): DurableObjectNamespace<TenantEvents> {
  return (env as unknown as { TENANT_EVENTS: DurableObjectNamespace<TenantEvents> })
    .TENANT_EVENTS;
}

async function seedFanOutAuthRows(db: D1Database): Promise<void> {
  const now = new Date().toISOString();
  for (const [orgId, name] of [
    [ORG_EVENTS_A, "Events A"],
    [ORG_EVENTS_B, "Events B"],
  ] as const) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
      )
      .bind(orgId, name, orgId, now)
      .run();
    await db
      .prepare(
        `INSERT OR IGNORE INTO tenants (org_id, tier, db_binding_name, created_at, updated_at)
         VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`
      )
      .bind(orgId, now, now)
      .run();
  }
  for (const [orgId, userId, role] of FANOUT_USERS) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
         VALUES (?, ?, ?, 1, ?, ?)`
      )
      .bind(userId, userId, `${userId}@example.com`, now, now)
      .run();
    await db
      .prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(`mem_${orgId}_${userId}`, orgId, userId, role, now)
      .run();
  }
}

async function cleanupFanOutAuthRows(db: D1Database): Promise<void> {
  const ids = [...FANOUT_USERS.map((u) => u[1]), FANOUT_STRANGER];
  await db
    .prepare(`DELETE FROM member WHERE userId IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .run();
  await db
    .prepare(`DELETE FROM user WHERE id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .run();
  await db
    .prepare(`DELETE FROM organization WHERE id IN (?, ?)`)
    .bind(ORG_EVENTS_A, ORG_EVENTS_B)
    .run();
}

let subscriptionCounter = 0;
async function addSubscription(input: {
  orgId: string;
  userId: string;
  name: "order.created" | "sales.threshold_reached";
  url: string;
  refreshBefore?: string | null;
}): Promise<string> {
  subscriptionCounter += 1;
  const subscriptionId = `sub_fanout_${subscriptionCounter}`;
  const stored = await getTenantEventsStub(eventsNamespace(), {
    orgId: input.orgId,
  }).upsertSubscription({
    subscriptionId,
    userId: input.userId,
    name: input.name,
    url: input.url,
    secret: WHSEC,
    refreshBefore: input.refreshBefore ?? null,
  });
  expect(stored.ok).toBe(true);
  return subscriptionId;
}

async function createOrderEvent(
  client: import("pg").Client,
  orderId: string
): Promise<{ seq: number; row: OutboxEventRow }> {
  const created = await forTenantOnClient(client, ORG_EVENTS_A, (c) =>
    createOrderForTenant(c, TENANT_A, {
      customerId: "cust_karachi_foods",
      orderDate: "2031-01-05",
      status: "pending",
      items: [{ productId: "prod_sku_101", quantity: 1 }],
      idempotencyOrderId: orderId,
    })
  );
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("unreachable");
  const seq = created.eventSeqs?.[0];
  expect(seq).toBeDefined();
  const row = await forTenantOnClient(client, ORG_EVENTS_A, (c) =>
    getOutboxEventBySeq(c, ORG_EVENTS_A, seq!)
  );
  expect(row).not.toBeNull();
  return { seq: seq!, row: row! };
}

function fakeWebhookFetch(): {
  calls: Array<{ url: string; headers: Record<string, string> }>;
  fetchFn: WebhookFetch;
} {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  return {
    calls,
    fetchFn: async (url, init) => {
      calls.push({
        url,
        headers: (init.headers ?? {}) as Record<string, string>,
      });
      return new Response("ok", { status: 200 });
    },
  };
}

function messageBatch(input: {
  queue: string;
  body: unknown;
  ack?: ReturnType<typeof vi.fn>;
  retry?: ReturnType<typeof vi.fn>;
}): MessageBatch<unknown> {
  return {
    queue: input.queue,
    messages: [
      {
        id: "msg_test_1",
        timestamp: new Date(),
        body: input.body,
        attempts: 1,
        ack: input.ack ?? vi.fn(),
        retry: input.retry ?? vi.fn(),
      },
    ],
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch<unknown>;
}

describe("Step 18 webhook fan-out, queue consumer and import emission", () => {
  const testEnv = env as unknown as {
    TEST_DATABASE_URL?: string;
    TEST_MIGRATIONS: D1Migration[];
    DB: D1Database;
  };
  let ownerDbUrl = "";
  let authRowsSeeded = false;

  beforeAll(async () => {
    ownerDbUrl = resolveDatabaseUrl({ DATABASE_URL: testEnv.TEST_DATABASE_URL });
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await seedFanOutAuthRows(testEnv.DB);
    authRowsSeeded = true;
    // The earlier describe's afterAll removed its demo rows; reseed so orders,
    // products and customers exist for the fan-out and import cases.
    await withPgClient(ownerDbUrl, async (client) => {
      await seedOrgFromDemo(client, ORG_EVENTS_A);
      await seedOrgFromDemo(client, ORG_EVENTS_B);
    });
  });

  afterAll(async () => {
    if (authRowsSeeded) {
      await cleanupFanOutAuthRows(testEnv.DB);
    }
  });

  beforeEach(async () => {
    for (const orgId of [ORG_EVENTS_A, ORG_EVENTS_B]) {
      const stub = getTenantEventsStub(eventsNamespace(), { orgId });
      for (const userId of [
        ...FANOUT_USERS.map((u) => u[1]),
        FANOUT_STRANGER,
      ]) {
        await stub.pruneSubscriptionsForUser(userId);
      }
    }
  });

  it("fans out once per subscription and ignores a duplicate queue delivery", async () => {
    const fake = fakeWebhookFetch();
    await withPgClient(ownerDbUrl, async (client) => {
      const { row } = await createOrderEvent(client, "ord_fanout_dedup");
      const subscriptionId = await addSubscription({
        orgId: ORG_EVENTS_A,
        userId: "user_events_a",
        name: "order.created",
        url: "https://hooks.example.com/a",
      });
      const deps = {
        db: testEnv.DB,
        tenantEventsNamespace: eventsNamespace(),
        resolveDns: PUBLIC_RESOLVER,
        fetchFn: fake.fetchFn,
      };
      const first = await fanOutEvent(deps, {
        orgId: ORG_EVENTS_A,
        requestId: "req_fanout_dedup",
        row,
      });
      expect(first).toMatchObject({ delivered: 1, alreadyDelivered: 0 });
      expect(fake.calls).toHaveLength(1);
      // A per-delivery id, not the eventId, per Standard Webhooks.
      expect(fake.calls[0]?.headers["webhook-id"]).not.toBe(row.eventId);

      const second = await fanOutEvent(deps, {
        orgId: ORG_EVENTS_A,
        requestId: "req_fanout_dedup",
        row,
      });
      expect(second).toMatchObject({ delivered: 0, alreadyDelivered: 1 });
      expect(fake.calls).toHaveLength(1);
      expect(
        await getTenantEventsStub(eventsNamespace(), {
          orgId: ORG_EVENTS_A,
        }).hasDelivery(row.eventId, subscriptionId)
      ).toBe(true);
    });
  });

  it("never delivers company A's event to company B's subscriber", async () => {
    const fake = fakeWebhookFetch();
    await withPgClient(ownerDbUrl, async (client) => {
      const { row } = await createOrderEvent(client, "ord_fanout_cross");
      await addSubscription({
        orgId: ORG_EVENTS_B,
        userId: "user_events_b",
        name: "order.created",
        url: "https://hooks.example.com/company-b",
      });
      const outcome = await fanOutEvent(
        {
          db: testEnv.DB,
          tenantEventsNamespace: eventsNamespace(),
          resolveDns: PUBLIC_RESOLVER,
          fetchFn: fake.fetchFn,
        },
        { orgId: ORG_EVENTS_A, requestId: "req_fanout_cross", row }
      );
      expect(outcome.delivered).toBe(0);
      expect(fake.calls).toHaveLength(0);
      const bStub = getTenantEventsStub(eventsNamespace(), {
        orgId: ORG_EVENTS_B,
      });
      const bSubs = await bStub.listSubscriptionsForName("order.created");
      expect(bSubs).toHaveLength(1);
      // Company B's ledger never records A's event.
      expect(await bStub.hasDelivery(row.eventId, bSubs[0]!.subscriptionId)).toBe(
        false
      );
    });
  });

  it("prunes an expired subscription instead of delivering", async () => {
    const fake = fakeWebhookFetch();
    await withPgClient(ownerDbUrl, async (client) => {
      const { row } = await createOrderEvent(client, "ord_fanout_expired");
      await addSubscription({
        orgId: ORG_EVENTS_A,
        userId: "user_events_a",
        name: "order.created",
        url: "https://hooks.example.com/expired",
        refreshBefore: new Date(Date.now() - 1_000).toISOString(),
      });
      const outcome = await fanOutEvent(
        {
          db: testEnv.DB,
          tenantEventsNamespace: eventsNamespace(),
          resolveDns: PUBLIC_RESOLVER,
          fetchFn: fake.fetchFn,
        },
        { orgId: ORG_EVENTS_A, requestId: "req_fanout_expired", row }
      );
      expect(outcome.delivered).toBe(0);
      expect(fake.calls).toHaveLength(0);
      expect(
        await getTenantEventsStub(eventsNamespace(), {
          orgId: ORG_EVENTS_A,
        }).listSubscriptionsForName("order.created")
      ).toEqual([]);
    });
  });

  it("prunes a removed member and keeps delivering to valid members", async () => {
    const fake = fakeWebhookFetch();
    await withPgClient(ownerDbUrl, async (client) => {
      const { row } = await createOrderEvent(client, "ord_fanout_removed");
      await addSubscription({
        orgId: ORG_EVENTS_A,
        userId: "user_events_a",
        name: "order.created",
        url: "https://hooks.example.com/member",
      });
      await addSubscription({
        orgId: ORG_EVENTS_A,
        userId: FANOUT_STRANGER,
        name: "order.created",
        url: "https://hooks.example.com/gone",
      });
      const outcome = await fanOutEvent(
        {
          db: testEnv.DB,
          tenantEventsNamespace: eventsNamespace(),
          resolveDns: PUBLIC_RESOLVER,
          fetchFn: fake.fetchFn,
        },
        { orgId: ORG_EVENTS_A, requestId: "req_fanout_removed", row }
      );
      expect(outcome).toMatchObject({ delivered: 1, prunedSubscriptions: 1 });
      expect(fake.calls.map((c) => c.url)).toEqual([
        "https://hooks.example.com/member",
      ]);
    });
  });

  it("records one invalid member row without blocking other subscribers", async () => {
    const fake = fakeWebhookFetch();
    await withPgClient(ownerDbUrl, async (client) => {
      const { row } = await createOrderEvent(client, "ord_fanout_bad_member");
      await addSubscription({
        orgId: ORG_EVENTS_A,
        userId: "user_events_a",
        name: "order.created",
        url: "https://hooks.example.com/good",
      });
      await addSubscription({
        orgId: ORG_EVENTS_A,
        userId: "user_events_bad_role",
        name: "order.created",
        url: "https://hooks.example.com/bad-role",
      });
      const outcome = await fanOutEvent(
        {
          db: testEnv.DB,
          tenantEventsNamespace: eventsNamespace(),
          resolveDns: PUBLIC_RESOLVER,
          fetchFn: fake.fetchFn,
        },
        { orgId: ORG_EVENTS_A, requestId: "req_fanout_bad_member", row }
      );
      expect(outcome).toMatchObject({ delivered: 1, failed: 1 });
      expect(fake.calls.map((c) => c.url)).toEqual([
        "https://hooks.example.com/good",
      ]);
    });
  });

  it("retries a transient webhook failure before recording success", async () => {
    let attempts = 0;
    const fetchFn: WebhookFetch = async () => {
      attempts += 1;
      return attempts === 1
        ? new Response("boom", { status: 503 })
        : new Response("ok", { status: 200 });
    };
    await withPgClient(ownerDbUrl, async (client) => {
      const { row } = await createOrderEvent(client, "ord_fanout_retry");
      await addSubscription({
        orgId: ORG_EVENTS_A,
        userId: "user_events_a",
        name: "order.created",
        url: "https://hooks.example.com/retry",
      });
      const outcome = await fanOutEvent(
        {
          db: testEnv.DB,
          tenantEventsNamespace: eventsNamespace(),
          resolveDns: PUBLIC_RESOLVER,
          fetchFn,
        },
        { orgId: ORG_EVENTS_A, requestId: "req_fanout_retry", row }
      );
      expect(outcome.delivered).toBe(1);
      expect(attempts).toBe(2);
    });
  });

  it("handles a queue message end to end and marks the event published", async () => {
    const fake = fakeWebhookFetch();
    await withPgClient(ownerDbUrl, async (client) => {
      const { seq, row } = await createOrderEvent(client, "ord_fanout_queue");
      await addSubscription({
        orgId: ORG_EVENTS_A,
        userId: "user_events_a",
        name: "order.created",
        url: "https://hooks.example.com/queue",
      });
      const ack = vi.fn();
      const retry = vi.fn();
      await handleEventsQueueBatch(
        messageBatch({
          queue: EVENTS_QUEUE_NAME,
          body: {
            version: 1,
            eventSeq: seq,
            tenantEnvelope: {
              orgId: ORG_EVENTS_A,
              userId: "user_events_a",
              requestId: "req_fanout_queue",
            },
          },
          ack,
          retry,
        }),
        env as unknown as AuthEnv,
        { resolveDns: PUBLIC_RESOLVER, fetchFn: fake.fetchFn }
      );
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
      expect(fake.calls).toHaveLength(1);
      const published = await forTenantOnClient(client, ORG_EVENTS_A, async (c) => {
        const res = await c.query<{ published_at: Date | null }>(
          `SELECT published_at FROM public.event_outbox WHERE org_id = $1 AND seq = $2`,
          [ORG_EVENTS_A, seq]
        );
        return res.rows[0]?.published_at ?? null;
      });
      expect(published).not.toBeNull();
      expect(row.eventId).toBeTruthy();
    });
  });

  it("handles a dead-lettered message by marking it published and acking", async () => {
    await withPgClient(ownerDbUrl, async (client) => {
      const { seq } = await createOrderEvent(client, "ord_fanout_dlq");
      const ack = vi.fn();
      const retry = vi.fn();
      await handleEventsQueueBatch(
        messageBatch({
          queue: EVENTS_DLQ_NAME,
          body: {
            version: 1,
            eventSeq: seq,
            tenantEnvelope: {
              orgId: ORG_EVENTS_A,
              userId: "user_events_a",
              requestId: "req_fanout_dlq",
            },
          },
          ack,
          retry,
        }),
        env as unknown as AuthEnv
      );
      expect(ack).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
      const published = await forTenantOnClient(client, ORG_EVENTS_A, async (c) => {
        const res = await c.query<{ published_at: Date | null }>(
          `SELECT published_at FROM public.event_outbox WHERE org_id = $1 AND seq = $2`,
          [ORG_EVENTS_A, seq]
        );
        return res.rows[0]?.published_at ?? null;
      });
      expect(published).not.toBeNull();
    });
  });

  it("emits order.created from the bulk-import path", async () => {
    await withPgClient(ownerDbUrl, async (client) => {
      const importId = "imp_events_1";
      await forTenantOnClient(client, ORG_EVENTS_A, (c) =>
        createOrderImportRecord(c, TENANT_A, {
          importId,
          totalRows: 1,
          defaultOrderDate: "2030-06-01",
        })
      );
      const outcome = await forTenantOnClient(client, ORG_EVENTS_A, (c) =>
        processOrderImportBatchInDb(c, {
          orgId: ORG_EVENTS_A,
          userId: TENANT_A.userId,
          importId,
          rows: [
            {
              rowNumber: 1,
              customerId: "cust_karachi_foods",
              productId: "prod_sku_101",
              quantityRaw: "2",
              orderDateRaw: "2030-06-05",
              statusRaw: "confirmed",
            },
          ],
          defaultOrderDate: "2030-06-01",
        })
      );
      expect(outcome.kind).toBe("processed");
      if (outcome.kind !== "processed") throw new Error("unreachable");
      expect(outcome.eventSeqs.length).toBeGreaterThanOrEqual(1);
      const row = await forTenantOnClient(client, ORG_EVENTS_A, (c) =>
        getOutboxEventBySeq(c, ORG_EVENTS_A, outcome.eventSeqs[0]!)
      );
      expect(row?.eventType).toBe("order.created");
    });
  });
});
