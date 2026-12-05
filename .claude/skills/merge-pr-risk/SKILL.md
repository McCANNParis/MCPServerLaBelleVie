---
name: merge-pr-risk
description: Assess how risky it is to merge a pull request in this repo (minimal, low, medium, high) before merging or promoting dev to main. Use when asked "is this safe to merge", for a merge-risk review, or before landing any PR.
---

# Merge PR risk

Give one risk rating for a PR and the evidence behind it. Read the diff yourself; a bot's
summary (CodeRabbit's "Merge Risk", Socket's scores) is an input, not the verdict.

## 1. Collect the facts

```bash
R=McCANNParis/MCPServerLaBelleVie; N=<pr number>
gh api repos/$R/pulls/$N --jq '{base: .base.ref, head: .head.ref, author: .user.login, mergeable, mergeable_state, additions, deletions}'
gh api --paginate "repos/$R/pulls/$N/files?per_page=100" --jq '.[] | "\(.status) \(.filename) +\(.additions) -\(.deletions)"'
gh api --paginate "repos/$R/commits/$(gh api repos/$R/pulls/$N --jq .head.sha)/check-runs?per_page=100" --jq '.check_runs[] | "\(.name): \(.conclusion // .status)"'
# Review threads with their resolution state and full first comment, every page
# (a PR can have more than 100 threads):
cursor=null
while :; do
  page=$(gh api graphql -F owner=McCANNParis -F name=MCPServerLaBelleVie -F n=$N -F cursor="$cursor" -f query='
    query($owner:String!,$name:String!,$n:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$n){
      reviewThreads(first:100, after:$cursor){pageInfo{hasNextPage endCursor}
        nodes{isResolved path line comments(first:1){nodes{author{login} body}}}}}}}')
  jq -r '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved|not) | "\(.path):\(.line) \(.comments.nodes[0].author.login)\n\(.comments.nodes[0].body)\n"' <<<"$page"
  [ "$(jq -r '.data.repository.pullRequest.reviewThreads.pageInfo.hasNextPage' <<<"$page")" = true ] || break
  cursor=$(jq -r '.data.repository.pullRequest.reviewThreads.pageInfo.endCursor' <<<"$page")
done
```

Read each unresolved thread in full: severity labels (critical, major, security) can sit anywhere in the body.

Required check: `Lint · Typecheck · Test · Build`. Also look at `Socket Security: *` and `CodeRabbit`.
Check whether another open PR touches the same files (overlap means a conflict for whoever lands second).

## 2. Score each changed area

| Area | Files | Base risk | Why |
|---|---|---|---|
| Payment guardrail | anything adding a tool or client method that places/pays an order | **Block** | The repo never automates payment. A PR that adds one must not merge. |
| Auth and secrets | `src/auth.ts`, `src/identity.ts`, `src/crypto.ts`, `src/connections.ts`, `app/connect/**`, `app/.well-known/**` | High | OAuth allowlist, bearer token, AES-encrypted LBV credentials. |
| Upstream client | `src/lbv/**` | Medium | Private, undocumented La Belle Vie API; unit tests use fixtures, so only live tests prove it. |
| Tool contract | `src/tools.ts`, `app/mcp/route.ts` | Medium | What every MCP client sees; the contract test must change with it. |
| Session store | `src/session.ts`, `src/runtime.ts`, `src/links.ts` | Medium | KV state shared by serverless instances; races and TTLs. |
| CI and automation | `.github/**`, `.coderabbit.yaml` | Medium | Can merge or release without a person; check triggers, permissions and guards. |
| Dependencies | `package.json`, `package-lock.json` | Low for patch/minor, High for major | Read release notes for MCP SDK, `mcp-handler`, `next`, `zod`. |
| Docs, tests only | `README.md`, `tests/**`, `.claude/skills/**` | Minimal | — |

## 3. Adjust

Raise one level for: no test covering a behaviour change, a failing or missing required check, a merge
conflict, an open review thread marked critical/major or security, more than ~400 changed lines outside tests,
or a PR to `main` that carries feature work not yet on `dev`.
Lower one level when the change is fully covered by new tests and the PR is a mechanical rename or bump.

## 4. Report

```
Merge risk: <Minimal | Low | Medium | High | Block> — PR #N <title>
- Checks: CI <state>, Socket <state>, CodeRabbit <state>; mergeable: <yes/no>
- Riskiest change: <file> — <one sentence on what could break>
- Not verified: <e.g. live API calls, Vercel preview>
- Recommendation: <merge | merge after X | do not merge because Y>
```

Never approve or merge on the strength of this rating alone: merging needs the person's ask.
