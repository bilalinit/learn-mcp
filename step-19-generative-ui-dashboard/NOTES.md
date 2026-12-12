Live server: https://learn-mcp-step-19.bilalsaeedwork4.workers.dev/mcp
Staging server: https://learn-mcp-step-19-staging.bilalsaeedwork4.workers.dev/mcp

Done when: I can ask a sales question in Claude or ChatGPT and get a useful chart, table or report for my company. I can also change the filters and check the numbers against the orders.

By the end I want to understand: How does the model choose what to show, and which decisions should stay on the server?

## Key Choices

- I started with the Step 18 server and kept staging and production separate. I used a fresh Cloudflare account so each environment could have its own two Hyperdrives, one for shared companies and one for enterprise companies.
- I mapped ten common sales questions to reusable React components. The `monthly-sales-review` skill helps the model choose the tools and views. The server checks which company I belong to and whether I can make a change.
- I used the same production workspace in both clients so I could compare the answers against the same demo orders.

## What Was Built and Verified

I asked both clients for sales from April through June 2026. The dashboard showed **$3,278.50 across 22 orders and 102 units**. When I asked for the first five pending orders in May, I got an orders table with a **$276 subtotal** and a Next Page button.

| Client | Quarterly sales | Pending orders |
| --- | --- | --- |
| Claude | [Sales chart](claude.png) | [Orders table](claude-3.png) |
| ChatGPT | [Sales chart](chatgpt.png) | [Orders table](chatgpt-2.png) |

I also created a draft in ChatGPT and saw the same two units in Claude. Both clients showed the same May report after approval, with **$1,091 across 10 orders**.

The full test run passed 280 tests across 36 files on the isolated test branch. I tried 19 of the [20 prompts](evals/prompts.json) in both clients. I skipped the live member check this time because I didn't have a second verified member in the workspace. The [evaluation notes](evals/results.md) explain what I could verify and what I couldn't.

## Where Generative UI Helped

For a quarterly review, I could see the trend and then switch from revenue to units. From July through September, August had the lowest revenue but the most units sold. Opening the orders table helped me spot a single order for 30 units that brought in only $255.

I'd prefer a fixed screen for admins reviewing and approving a report. I want the dates, totals and approval button in the same place every time. Claude also gave me the correct quarterly figures in a text table on my first try. I had to ask specifically for the interactive chart.

## How to Run

- **Live:** Add the production URL above as a custom MCP connector in Claude or ChatGPT. Sign in and ask “Which company am I connected to?” A new workspace starts empty, so the sample numbers above only apply to my demo workspace.
- **Try it:** Ask “Show me an interactive monthly sales chart for April through June 2026.” Then ask “Show only the first five pending orders from May 1 to May 31, 2026.”
- **Locally:** In `step-19-generative-ui-dashboard/`, run `npm ci`. Copy `.dev.vars.example` to `.dev.vars` and `.env.example` to `.env`. Fill in the local secrets and PostgreSQL connections as described in the examples. With both local databases set up, run `npm run dev` and connect to `http://localhost:8787/mcp`.
- **Checks:** Run `npm run typecheck`, `npm run check:architecture` and `npm run evals`. The last command checks the prompt list and results format. The live checks happen in Claude and ChatGPT.

## Reflection

- **What I learned:** I learned to check the numbers and the widget separately. Claude got the sales figures right on the first try but gave me a plain table.
- **What was hard and how I got past it:** My first dashboard was empty. I checked which workspace I was signed into, had the demo data loaded there and checked that the nine orders added up to $3,202.
- **What I will learn next on my own:** I want to learn how to set a usage limit for each company and tell the user when they reach it.
