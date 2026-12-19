-- Step 21 Phase B: Enforce at most one pending invitation per (organizationId, LOWER(email)).
-- Tested locally in Miniflare during Stage 2A; remote D1 application is deferred to release.
CREATE UNIQUE INDEX IF NOT EXISTS "invitation_one_pending_per_org_email_idx"
  ON "invitation" ("organizationId", LOWER("email"))
  WHERE "status" = 'pending';
