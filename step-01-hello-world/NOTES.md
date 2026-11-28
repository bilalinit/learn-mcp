# Step 01: Hello World — Notes

- **Live MCP URL:** `https://learn-mcp-step-01.ahmedbilalyt20.workers.dev/mcp`
- **Done when:** `learn-mcp-step-01` passes typecheck and the 20-concurrent-request stateless test, is deployed at `/mcp` on Cloudflare Workers, and both `greet` and `get_time` work in Claude and ChatGPT.

## What I Built

A small remote MCP server running on Cloudflare Workers (Free plan) at `/mcp` using TypeScript, Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`), and MCP SDK v2 (`@modelcontextprotocol/server`).

- **`greet`**: Takes a required `name` (1 to 100 characters) and returns a friendly greeting for Stockroom as both plain text and structured data.
- **`get_time`**: Takes an optional IANA time zone name (such as `Asia/Karachi` or `UTC`, defaulting to `UTC`) and returns the current date and time, or a helpful `isError: true` recovery message if the time zone is invalid.
- **Stateless design**: `createMcpHandler` is created once at module level, and its `createServer()` factory builds a fresh `McpServer` for every single request so concurrent requests never share or leak state.

## Key Files

- `src/index.ts` — Stateless `/mcp` handler, `createServer()` factory, and `greet` + `get_time` tools.
- `wrangler.jsonc` — Worker configuration (`learn-mcp-step-01`, `compatibility_date: 2026-11-28`, automatic Node.js compatibility).
- `tsconfig.json` — Strict TypeScript 7 type-checking config (`noEmit`, bundler module resolution).
- `package.json` — Pinned dependencies and scripts (`dev`, `test`, `typecheck`, `deploy`).
- `vitest.config.ts` & `test/index.test.ts` — Automated Cloudflare Workers test suite, including 20 concurrent `greet` calls.
- `.dev.vars.example` — Placeholder for future local secrets (Step 01 uses no secrets).

## How to Run, Test, and Deploy

Run these commands inside `step-01-hello-world/`:

1. **Install packages:**
   ```bash
   npm install
   ```
2. **Check TypeScript types:**
   ```bash
   npm run typecheck
   ```
3. **Run automated tests (including the 20-concurrent-request test):**
   ```bash
   npm test
   ```
4. **Run locally and inspect with MCP Inspector:**
   - Start the local Worker: `npm run dev` (serves `http://localhost:8787/mcp`)
   - In a second terminal: `npx @modelcontextprotocol/inspector` (connect with **Streamable HTTP** to `http://localhost:8787/mcp`)
5. **Deploy to Cloudflare Workers:**
   - Sign in once if needed: `npx wrangler login`
   - Deploy: `npm run deploy`

## Verification & Client Testing

- [x] `npm run typecheck` and `npm test` (5/5 tests) pass
- [x] Tested locally in MCP Inspector (`greet` and `get_time`)
- [x] Deployed to Cloudflare Workers and verified live `/mcp` responses
- [x] Connected and tested in Claude (`claude.png` saved)
- [x] Connected and tested in ChatGPT (`chatgpt.png` saved)

## What This Step Taught Me

- Creating the `McpServer` inside a per-request factory (`createServer()`) keeps requests isolated when many calls arrive at once, while `createMcpHandler` stays once at module level.
- Testing in three layers—automated Workers tests (`npm test`), local MCP Inspector, and live apps (Claude and ChatGPT)—caught differences early (for example, switching to `@cloudflare/vitest-plugin` for today's compatibility date and setting `Host` in local simulated requests).
