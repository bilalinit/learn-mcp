import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import {
  type Skill,
  type SkillReadResult,
  type SkillSource,
  SkillsExtension,
  skillEntry,
} from "@modelcontextprotocol/server/ext/skills";
import { lookupCompanyMemberContext } from "../auth/auth";
import type { TenantContext } from "../auth/tenant";
import { assertTokenScopes } from "../security/scopes";
import {
  type CompanyPlaybookValue,
  getCompanyPlaybookForTenant,
} from "../db/playbooks";
import { logTenantError } from "../db/redact";
import { forRoutedTenant, type TenantDatabaseBindings } from "../db/router";
import {
  COMPANY_PLAYBOOK_NAME,
  COMPANY_PLAYBOOK_URI,
  MONTHLY_SALES_REVIEW_NAME,
  MONTHLY_SALES_REVIEW_SKILL_MD,
  MONTHLY_SALES_REVIEW_URI,
  renderCompanyPlaybookSkillMd,
} from "./v1";

function canonicalSkillUri(rawUri: string): string | undefined {
  try {
    return new URL(rawUri).href;
  } catch {
    return undefined;
  }
}

async function loadTenantPlaybook(
  bindings: TenantDatabaseBindings,
  tenant: TenantContext
): Promise<CompanyPlaybookValue> {
  try {
    return await forRoutedTenant(bindings, tenant, (client) =>
      getCompanyPlaybookForTenant(client, tenant)
    );
  } catch (error) {
    logTenantError(
      "Failed to load company playbook for Skills over MCP:",
      {
        orgId: tenant.orgId,
        userId: tenant.userId,
        requestId: tenant.requestId,
        tier: tenant.tier,
      },
      error
    );
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Temporary database error while loading company playbook."
    );
  }
}

async function buildSharedMonthlyReviewSkill(): Promise<Skill> {
  return skillEntry(MONTHLY_SALES_REVIEW_NAME, {
    "SKILL.md": MONTHLY_SALES_REVIEW_SKILL_MD,
  });
}

async function buildCompanyPlaybookSkill(
  tenant: TenantContext,
  playbook: CompanyPlaybookValue
): Promise<{ skill: Skill; markdown: string }> {
  const markdown = renderCompanyPlaybookSkillMd(tenant, playbook);
  const skill = await skillEntry(COMPANY_PLAYBOOK_NAME, {
    "SKILL.md": markdown,
  });
  return { skill, markdown };
}

/**
 * Create a tenant-scoped `SkillSource` serving the shared `monthly-sales-review`
 * skill and the caller's own `company-playbook` skill from Neon.
 *
 * M2/L1: when `options` are supplied (the production registration path in
 * `registerSkillsExtension`), every method first enforces the `tools:read`
 * token scope and re-resolves live D1 membership like every other handler.
 * Direct construction without options (unit tests) skips both — see
 * `security/scopes.ts` on absent auth context.
 */
export function createTenantSkillSource(
  bindings: TenantDatabaseBindings,
  tenant: TenantContext,
  options?: { db?: D1Database; scopes?: readonly string[] }
): SkillSource {
  async function assertSkillsAccess(
    ctx: { http?: { authInfo?: { scopes?: readonly string[] } } } | undefined
  ): Promise<void> {
    assertTokenScopes(
      ctx?.http?.authInfo?.scopes ?? options?.scopes,
      ["tools:read"],
      "skills/list|get|read"
    );
    if (!options?.db) {
      return;
    }
    let live: TenantContext | null;
    try {
      live = await lookupCompanyMemberContext(
        options.db,
        tenant.userId,
        tenant.orgId,
        tenant.requestId
      );
    } catch (error) {
      logTenantError(
        "Failed to verify membership for a skills request:",
        tenant,
        error
      );
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        "Temporary database error while verifying company membership."
      );
    }
    if (!live) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "You are not an active member of this company."
      );
    }
  }

  return {
    async list(params, ctx): Promise<{ skills: Skill[] }> {
      await assertSkillsAccess(ctx);
      if (params.cursor !== undefined) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor");
      }
      const monthlyReview = await buildSharedMonthlyReviewSkill();
      try {
        const playbook = await loadTenantPlaybook(bindings, tenant);
        const { skill: companyPlaybook } = await buildCompanyPlaybookSkill(
          tenant,
          playbook
        );
        return {
          skills: [companyPlaybook, monthlyReview],
        };
      } catch {
        // Fall back to serving the shared skill if Neon is temporarily unavailable.
        return {
          skills: [monthlyReview],
        };
      }
    },

    async get(uri: string, ctx): Promise<Skill | undefined> {
      await assertSkillsAccess(ctx);
      const canonical = canonicalSkillUri(uri);
      if (canonical === MONTHLY_SALES_REVIEW_URI) {
        return buildSharedMonthlyReviewSkill();
      }
      if (canonical === COMPANY_PLAYBOOK_URI) {
        const playbook = await loadTenantPlaybook(bindings, tenant);
        const { skill } = await buildCompanyPlaybookSkill(tenant, playbook);
        return skill;
      }
      return undefined;
    },

    async read(uri: string, ctx): Promise<SkillReadResult | undefined> {
      await assertSkillsAccess(ctx);
      const canonical = canonicalSkillUri(uri);
      if (canonical === MONTHLY_SALES_REVIEW_URI) {
        return {
          text: MONTHLY_SALES_REVIEW_SKILL_MD,
          mimeType: "text/markdown",
        };
      }
      if (canonical === COMPANY_PLAYBOOK_URI) {
        const playbook = await loadTenantPlaybook(bindings, tenant);
        return {
          text: renderCompanyPlaybookSkillMd(tenant, playbook),
          mimeType: "text/markdown",
        };
      }
      return undefined;
    },
  };
}

/**
 * Attach the MCP Skills extension (`io.modelcontextprotocol/skills`) to a
 * per-request `McpServer`, enforcing `cacheScope: "private"` (`ttlMs: 0`) so
 * per-company skill lists, metadata, and files are never cached publicly.
 */
export function registerSkillsExtension(
  server: McpServer,
  db: D1Database,
  bindings: TenantDatabaseBindings,
  tenant: TenantContext,
  scopes?: readonly string[]
): void {
  const source = createTenantSkillSource(bindings, tenant, { db, scopes });
  const extension = new SkillsExtension({
    source,
    cacheHint: {
      ttlMs: 0,
      cacheScope: "private",
    },
    strict: true,
  });
  extension.attach(server);
}
