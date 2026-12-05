---
name: live-test-mcp
description: Build, start and live-test this MCP server end to end as a real MCP client (list tools, call each one). Use when asked to run, smoke-test or live-test the server, or to check a change against the real La Belle Vie API.
---

# Live-test the MCP server

## 1. Build and start

```bash
node -v                      # needs 24+; on cloud sandboxes: export PATH=/opt/node24/bin:$PATH
npm ci && npm run build
LBV_API_TOKEN=live-test-token LBV_CRED_KEY=$(openssl rand -hex 32) npx next start -p 3000 &
curl -s localhost:3000/api/health      # apiToken/credKey true; sessionStore "memory" without KV
```

`next start` without KV uses an in-memory store (fine for one process). `npm run dev` uses
`.lbv-dev-store.json` instead.

## 2. Drive it with the SDK client

Write the script outside the repo's source folders (e.g. `/tmp/livetest.mts`, run with `npx tsx` from the repo root
so `@modelcontextprotocol/client` resolves):

```ts
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
const t = new StreamableHTTPClientTransport(new URL('http://localhost:3000/mcp'),
  { requestInit: { headers: { Authorization: 'Bearer live-test-token' } } });
const c = new Client({ name: 'live-test', version: '0.0.1' });
await c.connect(t);
console.log(c.getServerVersion(), c.getServerCapabilities());
for (const tool of (await c.listTools()).tools) console.log(tool.name, tool.annotations);
console.log(await c.callTool({ name: 'search_products', arguments: { query: 'banane bio', perPage: 3 } }));
await c.close();
```

Cover: `search_products`, `browse_categories`, `check_postal_coverage`/`get_delivery_slots` (75011), a cart
add → view → remove round-trip that restores the basket, `connection_status`, `connect_account` (open the link
it returns), and an invalid input (empty `query`) to see validation. Account tools need a connected account
through the `/connect/<code>` page. Never call anything that pays: no such tool exists, keep it that way.

## 3. Known environment limits

- Cloud sandboxes: `www.labellevie.com/api/*` answers **429** to datacenter IPs and `search.deleev.com` may be
  blocked by the sandbox network policy. Do not try to work around either. Run the upstream calls from the
  maintainer's machine or against their Vercel deployment instead, and say what you could not test.
- `npm run test:integration` (`LBV_LIVE=1`, optional `LBV_EMAIL`/`LBV_PASSWORD` in `.env.local`) runs the same
  checks without MCP. The GitHub *Integration (live)* workflow runs them on demand; without the repo secrets it
  runs the guest cases only.

## 4. Report

List what worked, what failed (with the error text, trimmed), what was not tested and why, and the negotiated
protocol version and server version.
