Live server: https://learn-mcp-step-08.ahmedbilalyt20.workers.dev/mcp
Defence video: TODO (add link before submitting)

Done when: One deployed Step 8 server searches each company's policies and products by meaning inside Neon Postgres under forced row-level security, cites exact document and line numbers, abstains when nothing fits, passes the 12-question retrieval eval in CI and on the real model, and works in Claude and ChatGPT across two companies with different policy rules.

By the end I want to understand: Why questions and documents have to use the same embedding model, how forced row-level security keeps vector search inside one company, how a fixed question set catches search regressions, and when word search helps alongside search by meaning.

## Key Choices

- **Raised the policy threshold to 0.56 after running the real model:** A 0.35 cutoff worked on the fake test embedder, but on the real Workers AI model off-topic questions scored up to 0.508 while real answers scored 0.648 to 0.828. Raising it to 0.56 separated them cleanly, while product search stayed at 0.35.
- **Added word search only for products:** On three SKU code queries, meaning search alone only got 1 of 3 right, while combining it with word matching got all 3. Policy search stayed meaning-only since it did not need exact SKU lookups.
- **Added the vector index early, kept scans exact for small data:** At 11 rules per company, Postgres scans the small table in under a millisecond anyway, so we added the index for future scale while keeping per-company filtering accurate.
- **Kept CI tests offline:** Unit tests and GitHub Actions use a predictable test embedder so CI needs no network or Cloudflare login, while blocking that test mode from ever running against the live server.

## What Was Built and Verified

- Enabled pgvector in Neon and added policy document, policy passage, and product description embedding tables under the same forced row-level security used in earlier steps.
- Connected Cloudflare Workers AI (`bge-m3`, 1,024 dimensions) and built three tools: searching sales policies with citations or abstaining, finding products by meaning, and letting admins add or replace policy documents.
- Built the 12-question retrieval evaluation and wired it into GitHub Actions. Against the real model on Neon at threshold 0.56, it got 10/10 found in the top three, 2/2 abstentions, and 3/3 on product codes.
- Fixed all security and quality review notes, verified all 56 tests pass, and tested live in Claude (`bilal's Workspace`, 15% discount cap) and ChatGPT (`usman's Workspace`, 8% discount cap) with cited answers, abstentions, and the Cold-Chain Thermal Box lookup.

## Reflection

- **Learned:** A threshold tuned on a fake test embedder will not match a real AI model. Testing against the real `bge-m3` model showed why you always measure retrieval on real embeddings before shipping.
- **Hard:** When I first tested product search live in Claude, it came back empty even though the Cold-Chain Thermal Box was in the demo catalog. Checking the Step 8 database showed my new workspace had not been seeded there yet, and seeding it fixed the lookup right away.
- **Next on my own:** Explore Step 9 to see how MCP Apps add interactive UI widgets on top of these tool responses in Claude and ChatGPT.
