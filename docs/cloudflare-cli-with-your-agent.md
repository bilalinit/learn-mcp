# Let Claude Run the Cloudflare CLI

In this bootcamp you don't type Cloudflare commands. Claude does. You ask for what you want in a step's thread, read the command Claude proposes, approve it, and ask Claude to explain what happened. That is how an FDE works with a coding agent, and it is how you learn the commands: by asking about each one, not by memorizing it.

The Cloudflare CLI is `cf` 1.0, Cloudflare's recommended command-line tool since 8 December 2026 ([announcement](https://developers.cloudflare.com/changelog/post/2026-12-08-general-availability/)). Each step installs it as a development package, so Claude runs it as `npx cf ...` from the step folder, or through the step's npm scripts (`npm run dev`, `npm run deploy`). A few jobs still use Wrangler, Cloudflare's older tool, such as exporting a D1 database. The same rule applies to those.

## Installing it

You don't install `cf` on your computer yourself. Cloudflare lets a project list it as a development package, and projects created with `cf init` already do ([get started](https://developers.cloudflare.com/cf/get-started/)). So each step has `cf` in its `package.json`, and `npm install` brings it, together with Wrangler, which `cf` builds with. That way every learner, and every step, uses the version the lockfile pins. `cf` needs the current Node.js LTS (this bootcamp uses Node 24); Cloudflare doesn't support Bun for it. Check it with:

```text
Run npx cf --version in this step's folder and tell me which version is installed and where it came from (this step's package.json, or somewhere else). If it isn't installed, tell me why before you install anything.
```

Cloudflare also offers a global install (`npm install --global cf`). Don't use it here: a global copy can differ from the step's pinned version.

## The rule

- **Claude runs every `cf` and `wrangler` command.** You approve each one that isn't routine, after reading it.
- **You type a command yourself only when Claude must not see what goes into it.** In this bootcamp that is one case: a secret value. When a step needs a deployed secret, Claude writes the command for you, such as `npx cf workers secrets update BETTER_AUTH_SECRET`, and you run it in your own terminal and paste the value at its hidden prompt. A key never goes into a prompt, a chat or a file Claude reads.
- **Some steps are yours by hand.** Making your Cloudflare account, approving `cf`'s sign-in in your browser, and deleting a database in the Cloudflare dashboard. Claude can't click in a browser, and a deleted database can't be restored.

## Set it up in your agent

You can work in Claude (the default for this bootcamp), and also in Codex or OpenCode if you follow [The Quratulain Zero-Cost AI Workflow](quratulain-zero-cost-ai-workflow.md). The idea is the same in all three: routine commands run, risky ones ask you first, and setting a secret by hand is refused.

| | Claude (project threads, the Code tab, the `claude` CLI) | Codex | OpenCode |
| --- | --- | --- | --- |
| How it asks | Claude asks before any command that isn't read-only, unless a rule allows it. Use *Plan* mode to see the plan first | Keep *Ask for approval*. A deploy needs the network, which Codex's workspace sandbox doesn't give, so Codex asks first | Use the *plan* agent first, then *build*. A command that no rule matches asks |
| Where the rules live | `.claude/settings.json` in your fork, or `.claude/settings.local.json` for rules only you use | `.codex/rules/default.rules` in your fork (read only once you trust the project), or `~/.codex/rules/default.rules`. Restart Codex after a change | `opencode.jsonc` at your fork's root |
| Let `cf dev` run | `"allow": ["Bash(npm run dev*)", "Bash(npx cf dev*)"]` | `prefix_rule(pattern = ["npx", "cf", "dev"], decision = "allow")` | `{ "action": "shell", "resource": "npx cf dev*", "effect": "allow" }` |
| Ask before a deploy | `"ask": ["Bash(npm run deploy*)", "Bash(npx cf deploy*)"]` | `prefix_rule(pattern = ["npx", "cf", "deploy"], decision = "prompt")`, plus one for the script names, such as `prefix_rule(pattern = ["npm", "run", ["deploy", "deploy:staging"]], decision = "prompt")` | `{ "action": "shell", "resource": "npx cf deploy*", "effect": "ask" }` |
| Ask before a remote database change | `"ask": ["Bash(npx cf d1 migrations apply*)"]` | `prefix_rule(pattern = ["npx", "cf", "d1", "migrations", "apply"], decision = "prompt")` | `{ "action": "shell", "resource": "npx cf d1 migrations apply*", "effect": "ask" }` |
| Never set a secret | `"deny": ["Bash(npx cf workers secrets update*)", "Bash(npx wrangler secret put*)"]` | `decision = "forbidden"` for `["npx", "cf", "workers", "secrets", "update"]` and `["npx", "wrangler", "secret", "put"]` | `"effect": "deny"` for `npx cf workers secrets update*` and `npx wrangler secret put*` |
| When two rules match | Deny first, then ask, then allow ([permissions](https://code.claude.com/docs/en/permissions)) | The strictest wins: forbidden, then prompt, then allow ([rules](https://learn.chatgpt.com/docs/agent-configuration/rules)) | The last rule that matches wins ([permissions](https://opencode.ai/docs/permissions/)) |

In OpenCode, never start a session with `--auto`: it approves every command that no rule denies, so an ask rule no longer stops anything (book [field guide F5](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f5-opencode-version-2)). Name both tools in every rule: a rule for `npx cf deploy` doesn't stop `npx wrangler deploy`. A rule covers the commands an agent usually writes; it isn't a lock, so you still read each command before you approve it. Codex's rules were checked with Codex CLI 0.175.0 on 10 December 2026: `codex execpolicy check` gave `prompt` for `npx cf deploy` and `npm run deploy:staging`, `forbidden` for `npx cf workers secrets update` and `npx wrangler secret put`, and `allow` for `npx cf dev`. Check your own rules the same way, with the prompt below, because an agent's rule format can change between versions.

You don't write these files by hand either. Ask:

```text
Set up command rules for this fork in [Claude / Codex / OpenCode], following docs/cloudflare-cli-with-your-agent.md: let npm run dev, npm test and npx cf dev run; ask before any deploy, rollback, delete or remote D1 migration, with cf or wrangler; deny setting secrets with cf or wrangler, and git push. Show me the file before you save it, then prove the rules work without changing anything at Cloudflare: run npx cf build, then try npx cf deploy --prebuilt --dry-run, which should ask me first, and npx cf workers secrets update TEST_ONLY, which should be refused. In Codex, check both with codex execpolicy check instead of running them.
```

## Prompts that teach you `cf`

Use these in any step, in any of the three agents. Send the first one at the start of every thread that will use `cf`.

Before each command:

```text
Before you run any cf or wrangler command in this thread, tell me in two or three sentences what it does, whether it acts on my computer or on Cloudflare, and which Worker, database or mode it targets. Then wait for my approval.
```

After a command:

```text
Explain the output of the command you just ran, line by line, in plain words. Which lines show it worked, and what would I see if it had failed?
```

Before a deploy:

```text
Do a dry run of this step's deploy (npx cf build, then npx cf deploy --prebuilt --dry-run). Don't deploy. Tell me the Worker's name, its bindings, its compatibility date and how big the upload is, and check that the name is this step's learn-mcp-step-NN.
```

Checking the account:

```text
Run npx cf auth whoami and tell me which Cloudflare account and email address cf will use. If it isn't signed in, run npx cf auth login and tell me what to approve in my browser.
```

Local or remote (from step 4, when D1 arrives):

```text
Before you run any cf d1 command, tell me whether it reaches the local database on my computer or the remote one at Cloudflare. cf d1 commands are remote unless they say --local, which is the opposite of Wrangler.
```

Asking for a secret command:

```text
This step needs a deployed secret. Don't run anything. Write the exact command I should run in my own terminal, from which folder, and what its prompt will ask me. I'll paste the value there myself.
```

Comparing with older guides:

```text
For the cf command you just ran, show me the Wrangler command that did the same job, and explain what changed between the two. Run neither.
```

At the end of a step:

```text
Ask me three short questions about the cf commands we used in this step. Then tell me which of my answers were wrong, and why.
```

Write what you learned in the step's `NOTES.md`, in your own words: which commands Claude ran, what each did, and one you'd now recognise in someone else's terminal.

---

[← Back to the README](../README.md)
