-- Step 10 (L2 hardening): Playbooks are single-row-per-tenant config;
-- least privilege requires SELECT, INSERT, UPDATE only (no DELETE) for stockroom_connector.

REVOKE DELETE ON public.company_playbooks
  FROM stockroom_connector;
