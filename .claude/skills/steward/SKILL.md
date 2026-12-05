---
name: steward
description: Conventions for driving a pull request in this repo to mergeable (branch flow, required checks, CodeRabbit, Dependabot, promotion to main). Use when opening, fixing or watching a PR here.
---

# Steward a PR in MCPServerLaBelleVie

## Branch flow

- Feature branch → PR into `dev` → `dev` is promoted to `main` (the published template and Vercel production branch).
- Never push to `dev` or `main` directly; rulesets block force-pushes and require the CI check.
- `main` requires a PR and that the branch is up to date with `main`, so `dev` must contain `main`.
  The *Promote dev to main* workflow keeps it that way by fast-forwarding `dev` after each promotion.

## Checks

- Required: `Lint · Typecheck · Test · Build` (`.github/workflows/ci.yml`, Node 24). Locally, run
  `npm run lint && npm run typecheck && npm test && npm run build:cli && npm run build` (on a machine with Node 22 default,
  use Node 24 first).
- Socket Security runs on every PR; a failed alert blocks promotion to `main`.
- CodeRabbit reviews PRs from people into `dev` and `main`. It skips `dependabot[bot]` and
  `github-actions[bot]`; comment `@coderabbitai review` to force one.
- Live tests (`integration.yml`) are manual only and never gate a merge.

## Review comments

- Do small asks, answer on the thread, resolve what you fixed.
- Verify a bot finding against the code before acting. A finding tagged security stays open until the
  maintainer decides. Trivial/nit findings never start a push on their own.
- The contract test (`tests/contract/tools.test.ts`) pins the tool list, input schemas and annotations:
  update it in the same PR as any tool change.

## Dependabot

- Every Dependabot PR is retargeted to `dev` (security updates open against `main` by default) and
  auto-merged there (squash) once CI is green and it has no conflicts. Majors stay open for a person.
- PRs from people into `dev` auto-merge too (`auto-merge.yml`) once CI is green with no conflicts, so fix
  review findings before CI goes green, or label the PR `no-auto-merge` to hold it.
- Promotion to `main` is automatic: the *Promote dev to main* workflow merges the `dev` → `main` PR once
  CI and Socket Security are green and it has no conflicts, unless it is labelled `no-auto-merge`.

## Before merging

Run the `merge-pr-risk` skill and include its rating in your report. Merge only when the maintainer asked.
