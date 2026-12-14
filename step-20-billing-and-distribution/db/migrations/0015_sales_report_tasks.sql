-- Step 14: MCP Tasks support for durable sales report runs.
-- One row per Workflow run already maps each MCP task handle (taskId = run_id)
-- to its company, so no separate task table is needed. This migration adds the
-- report window, the pending elicitation state, and a cancelled outcome.
-- Forced row-level security and least-privilege grants match 0001-0014.

ALTER TABLE public.sales_reports
  ADD COLUMN IF NOT EXISTS window_start DATE,
  ADD COLUMN IF NOT EXISTS window_end DATE,
  ADD COLUMN IF NOT EXISTS input_request_json JSONB,
  ADD COLUMN IF NOT EXISTS input_request_key TEXT,
  ADD COLUMN IF NOT EXISTS input_response_json JSONB,
  ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

-- Backfill existing year reports: [Jan 1, next Jan 1) matches salesReportWindow().
UPDATE public.sales_reports
SET window_start = make_date(report_year, 1, 1),
    window_end = make_date(report_year + 1, 1, 1)
WHERE window_start IS NULL OR window_end IS NULL;

ALTER TABLE public.sales_reports
  ALTER COLUMN window_start SET NOT NULL,
  ALTER COLUMN window_end SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'sales_reports_window_check'
      AND conrelid = 'public.sales_reports'::regclass
  ) THEN
    ALTER TABLE public.sales_reports
      ADD CONSTRAINT sales_reports_window_check
      CHECK (window_end > window_start);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'sales_reports_input_request_check'
      AND conrelid = 'public.sales_reports'::regclass
  ) THEN
    ALTER TABLE public.sales_reports
      ADD CONSTRAINT sales_reports_input_request_check
      CHECK (
        (input_request_json IS NULL AND input_request_key IS NULL)
        OR (
          jsonb_typeof(input_request_json) = 'object'
          AND input_request_key IS NOT NULL
          AND length(trim(input_request_key)) > 0
        )
      );
  END IF;
END
$$;

-- Add the task-level `cancelled` outcome (a cancelled task can never publish).
ALTER TABLE public.sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_status_check;
ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check CHECK (status IN (
    'queued',
    'running',
    'waiting_for_approval',
    'published',
    'refused',
    'failed',
    'timed_out',
    'cancelled'
  ));

ALTER TABLE public.sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_cancel_reason_check;
ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_cancel_reason_check CHECK (
    status <> 'cancelled'
    OR (cancel_reason IS NOT NULL AND length(trim(cancel_reason)) > 0)
  );

-- Only the mutable task columns may be updated by the runtime connector.
GRANT UPDATE (
  input_request_json,
  input_request_key,
  input_response_json,
  cancel_reason,
  window_start,
  window_end
) ON public.sales_reports TO stockroom_connector;
