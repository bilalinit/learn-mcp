import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

export async function gate(e, fetcher = fetch) {
  const { SHA, RUN, MODE, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id } = e;
  const file = ".github/workflows/step-21-ci.yml";
  assert.equal(e.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(e.GITHUB_REF, "refs/heads/main");
  assert.equal(e.GITHUB_RUN_ATTEMPT, "1", "Use a fresh dispatch");
  assert.match(SHA, /^[a-f0-9]{40}$/);
  assert.equal(SHA, e.GITHUB_SHA);
  assert.equal(SHA, e.GITHUB_WORKFLOW_SHA);
  assert.equal(e.GITHUB_WORKFLOW_REF, repo + "/" + file + "@refs/heads/main");
  assert(["test","staging","production"].includes(MODE));
  if (MODE !== "production") return assert(!RUN);
  assert.match(RUN, /^[1-9][0-9]*$/);
  assert.notEqual(RUN, id);
  assert(e.GH_TOKEN);
  async function read(suffix) {
    const res = await fetcher("https://api.github.com/repos/"+repo+"/actions/runs/"+suffix, {
      headers: {Authorization: "Bearer "+e.GH_TOKEN}, redirect:"error", signal:AbortSignal.timeout(20000)
    });
    assert(res.ok);
    return res.json();
  }
  const current = await read(id);
  const stage = await read(RUN);
  assert(current.workflow_id && current.workflow_id === stage.workflow_id);
  for (const [run, expected] of [[current,id],[stage,RUN]]) {
    assert.equal(String(run.id),expected);
    assert.equal(run.repository.full_name,repo);
    assert.equal(run.head_repository.full_name,repo);
    assert.equal(run.path,file);
    assert.equal(run.head_branch,"main");
    assert.equal(run.head_sha,SHA);
    assert.equal(run.event,"workflow_dispatch");
    assert.equal(run.run_attempt,1);
  }
  assert.equal(stage.status,"completed");
  assert.equal(stage.conclusion,"success");
  const {jobs,total_count} = await read(RUN+"/attempts/1/jobs?per_page=100");
  assert.equal(total_count,jobs.length);
  assert.equal(total_count,4);
  for (const name of ["gate","quality","integration","publish-staging"]) {
    const matches = jobs.filter(j=>j.name===name);
    assert.equal(matches.length,1);
    const [job] = matches;
    assert.equal(String(job.run_id),RUN);
    assert.equal(job.run_attempt,1);
    assert.equal(job.head_sha,SHA);
    assert.equal(job.status,"completed");
    assert.equal(job.conclusion,"success");
    if (name==="publish-staging") {
      for (const step of ["Check staging preflight","Publish staging","Verify deployed bindings","Public OAuth and unauthenticated MCP smoke"]) {
        const rows=job.steps.filter(s=>s.name===step);
        assert.equal(rows.length,1);
        assert.equal(rows[0].conclusion,"success");
      }
    }
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await gate(process.env);

