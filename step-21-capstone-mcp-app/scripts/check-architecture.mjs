import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { check, sources } from "./check-boundaries.mjs";

const stepDir = path.resolve(import.meta.dirname, "..");

function walkTsFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".cloudflare") {
        continue;
      }
      walkTsFiles(full, out);
    } else if (/\.(?:ts|tsx|mts|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const failures = [];

const sourceFiles = [
  ...walkTsFiles(path.join(stepDir, "src")),
  ...walkTsFiles(path.join(stepDir, "widgets")),
  ...walkTsFiles(path.join(stepDir, "scripts")),
];

for (const absPath of sourceFiles) {
  const rel = path.relative(stepDir, absPath).replace(/\\/g, "/");
  const text = readFileSync(absPath, "utf8");

  if (/\.\.\/step-|\bstep-(?:0\d|1\d|20|22|23|24)-/i.test(text) && rel !== "scripts/check-architecture.mjs") {
    failures.push(`[cross-step-import] ${rel} references another step folder.`);
  }
  if (/from\s+["']@modelcontextprotocol\/sdk\b|\bMcpAgent\b/.test(text) && rel !== "scripts/check-architecture.mjs") {
    failures.push(`[legacy-mcp-sdk] ${rel} references @modelcontextprotocol/sdk (v1) or deprecated McpAgent.`);
  }
  if (/window\.openai/.test(text) && rel !== "scripts/build-widgets.ts" && rel !== "scripts/check-architecture.mjs") {
    failures.push(`[client-specific-api] ${rel} references window.openai.`);
  }
  if (
    rel.startsWith("src/") &&
    /\bprocess\.env\b/.test(text)
  ) {
    failures.push(`[process-env-in-worker] ${rel} reads process.env directly inside src/.`);
  }
  if (
    rel.startsWith("src/") &&
    /\b(?:STRIPE_|BILLING_DISTRIBUTION|HYPERDRIVE_ENTERPRISE|ORDER_IMPORTS_QUEUE|SALES_REPORT_WORKFLOW|GenerateSalesReportWorkflow|registerBilledTool|forRoutedTenant|CompanyUsage|normalizeCompanyRole|COMPANY_ROLES)\b/.test(text)
  ) {
    failures.push(`[obsolete-step20-symbol] ${rel} references removed Step 20 billing/sales/role symbol.`);
  }
}

// Run AST boundary checks across src/, widgets/, migrations/, and cloudflare.config.ts
const boundaryFiles = sources(stepDir);
const boundaryFailures = check(boundaryFiles);
for (const err of boundaryFailures) {
  failures.push(err);
}

if (failures.length > 0) {
  console.error(`Step 21 architecture check failed (${failures.length} issue(s)):`);
  for (const f of failures) {
    console.error(`  - ${f}`);
  }
  process.exit(1);
}

console.log(`Step 21 architecture checks passed (${sourceFiles.length} files scanned, ${boundaryFiles.size} boundary targets).`);
