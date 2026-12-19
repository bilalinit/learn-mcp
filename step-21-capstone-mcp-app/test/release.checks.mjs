import {test} from "node:test";
import assert from "node:assert/strict";
import {gate} from "../scripts/release-gate.mjs";
import {authorize} from "../scripts/release-check.mjs";

function fixture() {
  const repo="example/warehouse", path=".github/workflows/step-21-ci.yml", sha="a".repeat(40);
  const env={MODE:"production",SHA:sha,RUN:"23",GH_TOKEN:"synthetic",
    GITHUB_EVENT_NAME:"workflow_dispatch",GITHUB_REF:"refs/heads/main",GITHUB_RUN_ID:"24",
    GITHUB_RUN_ATTEMPT:"1",GITHUB_REPOSITORY:repo,GITHUB_SHA:sha,GITHUB_WORKFLOW_SHA:sha,
    GITHUB_WORKFLOW_REF:repo+"/"+path+"@refs/heads/main",CLOUDFLARE_ACCOUNT_ID:"a8998e63c401b05224220e400983cd59",
    CLOUDFLARE_API_TOKEN:"synthetic",PREFLIGHT_SHA:sha};
  const stage={id:23,repository:{full_name:repo},head_repository:{full_name:repo},path,
    head_branch:"main",head_sha:sha,workflow_id:123,run_attempt:1,event:"workflow_dispatch",
    status:"completed",conclusion:"success"};
  const current={...structuredClone(stage),id:24,status:"in_progress",conclusion:null};
  const jobs=["gate","quality","integration","publish-staging"].map(name=>({
    name,run_id:23,run_attempt:1,head_sha:sha,status:"completed",conclusion:"success",
    steps:["Check staging preflight","Publish staging","Verify deployed bindings",
      "Public OAuth and unauthenticated MCP smoke"].map(name=>({name,conclusion:"success"}))
  }));
  const evidence={jobs,total_count:4};
  const read=async url=>{
    const suffix=url.split("/actions/runs/")[1];
    const data={"23":stage,"24":current,"23/attempts/1/jobs?per_page=100":evidence}[suffix];
    assert(data);
    return {ok:true,json:async()=>data};
  };
  return {env,stage,current,jobs,evidence,read};
}
for (const mode of ["test","staging","production"]) test("valid "+mode,async()=>{
  const {env,read}=fixture();
  env.MODE=mode;
  if(mode!=="production") env.RUN="";
  await gate(env,read);
  if(mode!=="test") authorize(env);
});
const invalid={
  "wrong SHA":f=>f.env.SHA="b".repeat(40),
  "short SHA":f=>f.env.SHA="abc",
  "different workflow revision":f=>f.env.GITHUB_WORKFLOW_SHA="c".repeat(40),
  "wrong repository":f=>f.stage.repository.full_name="other/project",
  "fork":f=>f.stage.head_repository.full_name="other/project",
  "wrong workflow":f=>f.stage.workflow_id++,
  "wrong workflow path":f=>f.stage.path="other.yml",
  "wrong branch":f=>f.stage.head_branch="other",
  "untrusted ref":f=>f.env.GITHUB_REF="refs/tags/main",
  "untrusted event":f=>f.env.GITHUB_EVENT_NAME="pull_request",
  "automatic staging evidence":f=>f.stage.event="push",
  "wrong stage SHA":f=>f.stage.head_sha="d".repeat(40),
  "failed staging":f=>f.stage.conclusion="failure",
  "cancelled staging":f=>f.stage.conclusion="cancelled",
  "no publication":f=>f.jobs.pop(),
  "wrong environment":f=>f.jobs[3].name="publish-production",
  "unknown target":f=>f.env.MODE="preview",
  "failed integration":f=>f.jobs[2].conclusion="failure",
  "missing binding check":f=>f.jobs[3].steps.splice(2,1),
  "skipped smoke":f=>f.jobs[3].steps[3].conclusion="skipped",
  "failed deployment":f=>f.jobs[3].steps[1].conclusion="failure",
  "ambiguous jobs":f=>f.jobs[1].name="gate",
  "partial response":f=>f.evidence.total_count++,
  "old job attempt":f=>f.jobs[1].run_attempt=2,
  "stage rerun":f=>f.stage.run_attempt++,
  "current rerun":f=>f.env.GITHUB_RUN_ATTEMPT="2",
  "missing run":f=>f.env.RUN="",
  "self evidence":f=>f.env.RUN="24",
  "wrong job run":f=>f.jobs[0].run_id++,
  "missing preflight":f=>delete f.env.PREFLIGHT_SHA,
  "incorrect preflight":f=>f.env.PREFLIGHT_SHA="e".repeat(40),
  "missing account":f=>delete f.env.CLOUDFLARE_ACCOUNT_ID,
  "missing token":f=>delete f.env.CLOUDFLARE_API_TOKEN,
};
for(const [label,change] of Object.entries(invalid)) test("reject "+label,async()=>{
  const f=fixture();
  change(f);
  await assert.rejects(async()=>{await gate(f.env,f.read); authorize(f.env);});
});

