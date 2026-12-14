-- Step 15: MCP Events transactional outbox.
-- One row per business event (order.created / sales.threshold_reached), written
-- in the SAME transaction as the change that caused it, so a rolled-back order
-- never emits and a committed order never loses its event. The queue is only a
-- delivery hint; this table is the durable log that events/poll and the
-- list_recent_events fallback tool read.
-- Forced row-level security and least-privilege grants match 0001-0015.

CREATE TABLE IF NOT EXISTS public.event_outbox (
  seq BIGSERIAL,
  event_id UUID NOT NULL DEFAULT gen_random_uuid(),
  org_id TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'order.created',
    'sales.threshold_reached'
  )),
  -- order_id for order.created; YYYY-MM for sales.threshold_reached.
  subject_id TEXT NOT NULL CHECK (length(trim(subject_id)) > 0),
  threshold_month TEXT,
  threshold_amount NUMERIC(14, 2),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (seq),
  CONSTRAINT event_outbox_event_id_unique UNIQUE (event_id),
  CONSTRAINT event_outbox_threshold_columns_check CHECK (
    (event_type = 'sales.threshold_reached'
      AND threshold_month ~ '^[0-9]{4}-[0-9]{2}$'
      AND threshold_amount IS NOT NULL)
    OR
    (event_type = 'order.created'
      AND threshold_month IS NULL
      AND threshold_amount IS NULL)
  )
);

-- Exactly one order.created per (company, order): idempotent submit retries and
-- duplicate import rows can never emit twice for the same order.
CREATE UNIQUE INDEX IF NOT EXISTS event_outbox_order_created_uidx
  ON public.event_outbox (org_id, subject_id)
  WHERE event_type = 'order.created';

-- Exactly one sales.threshold_reached per (company, month, threshold amount):
-- this partial unique index is the once-per-month guard. It arbitrates races
-- between concurrent create_order transactions better than any Durable Object
-- counter could, and a lowered threshold re-fires under its new amount key.
CREATE UNIQUE INDEX IF NOT EXISTS event_outbox_threshold_uidx
  ON public.event_outbox (org_id, threshold_month, threshold_amount)
  WHERE event_type = 'sales.threshold_reached';

CREATE INDEX IF NOT EXISTS event_outbox_org_seq_idx
  ON public.event_outbox (org_id, seq DESC);

CREATE INDEX IF NOT EXISTS event_outbox_org_unpublished_idx
  ON public.event_outbox (org_id, seq)
  WHERE published_at IS NULL;

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON public.event_outbox;
CREATE POLICY tenant_isolation_policy ON public.event_outbox
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT ON public.event_outbox TO stockroom_connector;
-- BIGSERIAL inserts also need the backing sequence, or INSERT fails 42501.
GRANT USAGE, SELECT ON SEQUENCE public.event_outbox_seq_seq TO stockroom_connector;
-- Only the publisher may mark delivery; every other column stays immutable.
GRANT UPDATE (published_at) ON public.event_outbox TO stockroom_connector;

REVOKE TRUNCATE ON public.event_outbox
  FROM PUBLIC, stockroom_connector, neondb_owner;
