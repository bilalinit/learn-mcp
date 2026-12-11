import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PURE_UNIT_TEST_FILES } from "../test/pure-unit-files.ts";

const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const run = spawnSync(process.execPath, [vitest, "run", ...PURE_UNIT_TEST_FILES], { stdio: "inherit" });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
