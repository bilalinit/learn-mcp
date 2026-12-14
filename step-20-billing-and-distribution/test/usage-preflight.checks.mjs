import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("offline preflight is read-only and fails closed on incomplete or overlapping coverage", () => {
  const dir = mkdtempSync(join(tmpdir(), "step20-usage-"));
  const file = join(dir, "fixture.sqlite");
  const evidence = join(dir, "cycle.json");
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE authority (id INTEGER,revision INTEGER);
    CREATE TABLE totals(period TEXT,calls INTEGER,reports INTEGER,imports INTEGER);
    CREATE TABLE operations(period TEXT,fence TEXT,issued INTEGER,state TEXT,kind TEXT);
    INSERT INTO totals VALUES ('2027-01',1,0,0);
    INSERT INTO operations VALUES ('2027-01','[2,1,0,"pro",1800000000000]',1799900000000,'committed','call');
  `);
  const check = (start, expected) => {
    writeFileSync(
      evidence,
      JSON.stringify({
        revision: 3,
        observed: 1800010000000,
        cycle: { start, key: 1801000000000, end: 1801000000000 },
      }),
    );
    const before = readFileSync(file);
    const run = spawnSync(process.execPath, ["scripts/usage-preflight.ts", file, evidence], {
      encoding: "utf8",
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    assert.equal(run.status, expected);
    assert.deepEqual(readFileSync(file), before);
    return JSON.parse(run.stdout || run.stderr);
  };
  try {
    assert.equal(check(1800000000000, 0).paid.calls, 1);
    assert.equal(check(1799999999999, 1).reason, "Unverified overlapping period");
    db.exec(
      "INSERT INTO operations VALUES ('2027-01','[2,1,0,\"pro\",1800000000000]',1799900000000,'dispatched','report')",
    );
    assert.equal(check(1800000000000, 2).dispatched, 1);
    db.exec("UPDATE totals SET calls=3");
    assert.equal(check(1800000000000, 1).reason, "Incomplete usage history");
  } finally {
    db.close();
  }
});
