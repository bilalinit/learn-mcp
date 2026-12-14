#!/usr/bin/env bash
# Static checks for literal imports, SQL calls, secret reads, and inline tool schemas.
# This cannot resolve aliases, computed imports/keys, or dynamically assembled SQL.
# Comments and strings can match. Worker integration tests cover runtime authority,
# the registered JSON Schemas, and isolation; a passing scan alone cannot prove them.
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
for tool in rg node; do
  command -v "$tool" >/dev/null || { printf 'Architecture check requires %s.\n' "$tool" >&2; exit 2; }
done

for required in src src/auth src/db src/do src/events src/queues src/security src/tasks src/tools \
  src/widgets widgets/src scripts package.json ARCHITECTURE.md src/db/client.ts src/db/router.ts src/auth/tenant.ts \
  src/do/user-state-helpers.ts src/do/company-events.ts src/db/settings.ts; do
  if [[ ! -e "$required" ]]; then
    printf 'Architecture input is missing: %s\n' "$required" >&2
    exit 2
  fi
done
if [[ ! -f ARCHITECTURE.md ]]; then
  printf 'Architecture reference must be a file: ARCHITECTURE.md\n' >&2
  exit 2
fi

failed=0
scan() {
  local rule=$1 pattern=$2 matches status line
  shift 2
  if matches=$(rg --no-config --color never --line-number --with-filename --no-heading \
    --only-matching --pcre2 --multiline --text --no-ignore -g '*.ts' -g '*.tsx' -g '!*.generated.ts' -e "$pattern" "$@"); then
    while IFS= read -r line; do
      printf '%s %s\n' "$rule" "$line"
    done <<< "$matches"
    failed=1
  else
    status=$?
    if [[ $status -ne 1 ]]; then
      printf 'Architecture search failed for %s (rg exit %s).\n' "$rule" "$status" >&2
      exit 2
    fi
  fi
}

gap='(?:\s|/\*[\s\S]*?\*/|//[^\r\n]*)*'
sql_open='(?P<quote>["\x27\x60])(?:\\[\s\S]|(?!\k<quote>)[\s\S])*?'
transaction_sql="\\.query$gap\\($gap(?:\\{(?:(?!\\}\\s*\\))[\\s\\S])*?\\btext\\b[\"\\x27\\x60]?$gap:$gap)?$sql_open\\K\\b(?:begin|start\\s+transaction)\\b"
scan '[tenant-transaction]' "(?i)\\b(?:set_config$gap\\(|set\\s+(?:(?:local|session)\\s+)?[\"\\x27\\x60]?app\\.tenant_id)|$transaction_sql|\\.(?:transaction|begin)$gap\\(" \
  -g '!src/db/client.ts' -g '!src/db/seed.ts' src
scan '[seed-runtime-import]' "(?:\\bfrom$gap|\\bimport$gap(?:\\($gap)?|\\brequire$gap\\($gap)[\"\\x27\\x60][^\"\\x27\\x60]*(?:/db/seed|\\./seed)(?:\\.ts)?[\"\\x27\\x60]" \
  -g '!src/db/seed.ts' src

db_driver='(?:pg|pg-promise|pg-native|pg-cloudflare|postgres|postgresql|@neondatabase/serverless|drizzle-orm|drizzle-kit|@electric-sql/pglite|mysql|mysql2|mariadb|sqlite|sqlite3|better-sqlite3|@libsql/client|kysely|knex|sequelize|typeorm|prisma|@prisma/client|mongodb|mongoose|mssql|tedious|oracledb|@planetscale/database)'
scan '[db-driver-import]' "(?:\\bfrom$gap|\\bimport$gap(?:\\($gap)?|\\brequire$gap\\($gap)\\K([\"\\x27\\x60])(?:@types/)?$db_driver(?:/[^\"\\x27\\x60]*)?\\1" \
  -g '!src/db/**' src widgets/src
scan '[db-client-construction]' "\\b(?:withPgClient|withHyperdriveClient|forTenantOnClient|resolveDatabaseUrl|resolveHyperdriveConnectionString)$gap\\(" \
  -g '!src/db/**' src widgets/src
scan '[db-client-construction]' "\\bforTenant$gap\\(" \
  -g '!src/db/**' -g '!src/queues/consumer.ts' -g '!src/events/consumer.ts' src widgets/src

if node --input-type=commonjs - "$db_driver" <<'NODE'
const fs = require("node:fs");
const packages = new RegExp("^(?:@types/)?" + process.argv[2] + "(?:/|$)", "i");
const allowed = new Set(["pg", "@types/pg"]);
try {
  const text = fs.readFileSync("package.json", "utf8");
  const manifest = JSON.parse(text);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("invalid manifest");
  }
  let violations = false;
  const lines = text.split(/\r?\n/);
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (!Object.hasOwn(manifest, section)) continue;
    const dependencies = manifest[section];
    if (!dependencies || typeof dependencies !== "object" || Array.isArray(dependencies)) {
      throw new Error("invalid dependency section");
    }
    for (const [name, version] of Object.entries(dependencies)) {
      if (typeof version !== "string") throw new Error("invalid dependency version");
      const alias = /^npm:((?:@[^/]+\/)?[^@]+)(?:@|$)/.exec(version)?.[1];
      if ((!packages.test(name) || allowed.has(name)) && !(alias && packages.test(alias))) continue;
      const line = lines.findIndex((entry) => entry.trimStart().startsWith(JSON.stringify(name) + ":")) + 1;
      console.log("[db-driver-dependency] package.json:" + line + ":" + JSON.stringify(name));
      violations = true;
    }
  }
  process.exitCode = violations ? 1 : 0;
} catch {
  console.error("Architecture could not verify the dependency declarations in package.json.");
  process.exitCode = 2;
}
NODE
then
  :
else
  status=$?
  if [[ $status -ne 1 ]]; then exit 2; fi
  failed=1
fi

scan '[tenant-storage-name]' 'org:\$\{' -g '!src/auth/tenant.ts' src widgets/src
scan '[durable-object-lookup]' '\.(?:idFromName|getByName)\s*\(' \
  -g '!src/do/user-state-helpers.ts' -g '!src/do/company-events.ts' -g '!src/do/company-usage-helpers.ts' src widgets/src
scan '[tenant-kv-access]' '\b(?:kv|TENANT_SETTINGS)\s*(?:\?\.|\.)\s*(?:get|getWithMetadata|put|delete|list)\s*\(' \
  -g '!src/db/settings.ts' src widgets/src
scan '[tool-schema-shape]' '\binputSchema\s*:(?!\s*z\.(?:strictObject|object)\s*\()' src/tools src/tasks
scan '[tool-tenant-input]' '(?is)\binputSchema\s*:(?:(?!\b(?:inputSchema|outputSchema)\s*:).)*?\K\b(?:org(?:anization)?|tenant|company|user)_?ids?\b["\x27\x60]?\s*:' \
  src/tools src/tasks

# Names are checked in member, destructured, and literal bracket access forms.
scan '[auth-secret-read]' '\bBETTER_AUTH_SECRET\b' -g '!src/auth/auth.ts' src widgets/src
scan '[confirmation-secret-read]' '\bREQUEST_STATE_SECRET\b' \
  -g '!src/auth/auth.ts' -g '!src/security/confirmations.ts' -g '!src/server.ts' src widgets/src
scan '[owner-credential-read]' '\bDATABASE_URL\b' -g '!src/db/client.ts' src widgets/src
credential='(?:(?:[A-Z0-9]+_)+DATABASE_URL|(?:[A-Z0-9]+_)*CONNECTOR_ROLE_PASSWORD|ANTHROPIC_API_KEY|CLOUDFLARE_API_(?:TOKEN|KEY)|WORKERS_AI_API_TOKEN|EVAL_MCP_TOKEN|NEON_API_KEY)'
scan '[owner-credential-read]' "(?:\\.[ \\t]*\\K$credential\\b|\\[\\s*[\"\\x27\\x60]\\K$credential(?=[\"\\x27\\x60]\\s*\\])|\\{[^{}]*?\\K\\b$credential\\b(?=[^{}]*(?:\\}\\s*)+=))" src widgets/src

# The AST check also restricts the exact lookup expression in the new helper.
node scripts/check-boundaries.mjs || failed=1

if [[ $failed -ne 0 ]]; then
  printf '%s\n' 'Architecture check failed.'
  exit 1
fi
printf '%s\n' 'Architecture check passed.'
