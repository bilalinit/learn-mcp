import { it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { required, verifyNames } from "../scripts/check-billing-secrets";
const { jobs, defaults } = parse(readFileSync("../.github/workflows/step-20-ci.yml", "utf8"));
const verify = jobs["step-20-production-verify"],
  integration = jobs["step-20-integration"];
it("requires same-run integration before approval", () => {
  expect(defaults.run["working-directory"]).toBe("step-20-billing-and-distribution");
  expect(verify.needs).toEqual(["step-20-check", "step-20-integration"]);
  expect(verify.if).not.toMatch(/always|failure|cancelled/);
  expect(verify.steps[0]["working-directory"]).toBe(".");
  expect(verify.steps[0].run).toContain('"$RELEASE_SHA" != "$GITHUB_SHA"');
  expect(verify.steps[0].run).toContain("Staging release verified");
  expect(integration.if).toContain("inputs.run_integration || inputs.release_sha");
  expect(integration.steps[0].uses).toBe("actions/checkout@v4");
  expect(integration.steps[0].with?.ref).toBeUndefined();
  expect(jobs["step-20-production"].needs).toBe("step-20-production-verify");
  for (const mode of ["production", "staging"]) {
    const job = JSON.stringify(jobs["step-20-" + mode]);
    expect(job).toContain("STEP20_READY");
    expect(job).toContain("STEP20_USAGE_V2_READY");
    expect(job).toContain("$GITHUB_JOB:verified-v2");
    expect(job).toContain(
      "check-billing-secrets.ts learn-mcp-step-20" + (mode === "staging" ? "-staging" : ""),
    );
  }
});
it.each(["failure", "skipped", "cancelled", "missing", "otherSHA", "success"])(
  "simulates release with %s",
  (result) => {
    const eligibility =
      verify.needs.every(
        (dependency: string) =>
          dependency === "step-20-check" || result === "success" || result === "otherSHA",
      ) &&
      (result !== "otherSHA" || !verify.steps[0].run.includes("$GITHUB_SHA"));
    expect(eligibility).toBe(result === "success");
  },
);
it.each(required)("requires %s", (missing) => {
  expect(() => verifyNames(required.filter((n) => n !== missing))).toThrow();
  verifyNames(required);
});
