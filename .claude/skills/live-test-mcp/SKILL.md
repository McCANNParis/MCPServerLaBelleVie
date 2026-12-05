---
name: live-test-mcp
description: Build, start and live-test this MCP server end to end as a real MCP client (list tools, call each one). Use when asked to run, smoke-test or live-test the server, or to check a change against the real La Belle Vie API.
---

# Live-test the MCP server

## 1. Build and start

```bash
node -v                      # needs 24+; on cloud sandboxes: export PATH=/opt/node24/bin:$PATH
npm ci && npm run build
[ -f .lbv-dev-store.json ] && mv .lbv-dev-store.json .lbv-dev-store.json.bak   # keep your own local connections aside
export LBV_API_TOKEN=$(openssl rand -hex 32)   # throwaway token for this run only
# Empty KV variables keep the server off any shared store, even if .env.local sets them
# (Next.js never overrides a variable already in the environment).
KV_REST_API_URL= KV_REST_API_TOKEN= UPSTASH_REDIS_REST_URL= UPSTASH_REDIS_REST_TOKEN= \
  LBV_CRED_KEY=$(openssl rand -hex 32) npx next start -H 127.0.0.1 -p 3000 &
# The config details need the bearer token; without it /api/health only says "ok".
curl -s -H "Authorization: Bearer $LBV_API_TOKEN" localhost:3000/api/health   # must say sessionStore "memory" (meaning: not KV); stop if it says "kv"
```

Bind to `127.0.0.1` so nothing else on the network can reach the server with that token.

Never live-test against a shared KV store: every static-token caller shares one identity, so a
`connect_account` here would replace the connection other deployments use.

Without KV, both `next start` and `next dev` keep connections in `.lbv-dev-store.json` in the working
directory. It is a file, not memory: it survives restarts and holds the credentials, encrypted with
`LBV_CRED_KEY`, and the session cookie jar, which is stored as is. The server does not generate the key; a
later run with another key still reports the account as connected but cannot decrypt it, so account tools ask
to reconnect. When you are done, delete the test store and put yours back:
`rm -f .lbv-dev-store.json; [ -f .lbv-dev-store.json.bak ] && mv .lbv-dev-store.json.bak .lbv-dev-store.json`.

## 2. Drive it with the SDK client

Node resolves `@modelcontextprotocol/client` from the script's own folder, so put the script inside the repo,
in the git-ignored `.lbv-live/` folder (e.g. `.lbv-live/livetest.mts`), and run `npx tsx .lbv-live/livetest.mts`:

```ts
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
const t = new StreamableHTTPClientTransport(new URL('http://localhost:3000/mcp'),
  { requestInit: { headers: { Authorization: `Bearer ${process.env.LBV_API_TOKEN}` } } });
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
- `npm run test:integration` runs the same checks without MCP. It reads only the shell environment (not
  `.env.local`): `set -a; . ./.env.local; set +a; LBV_LIVE=1 npm run test:integration`. Without
  `LBV_EMAIL`/`LBV_PASSWORD` the account cases are skipped. The GitHub *Integration (live)* workflow runs them on demand; without the repo secrets it
  runs the guest cases only.

## 4. Report

List what worked, what failed (with the error text, trimmed), what was not tested and why, and the negotiated
protocol version and server version.
