# BuildorA / ShoporA checkpoint · 15 December 2026

Local branch buildora/booking-workflow. Git HEAD e31a692 plus uncommitted changes, including pre-existing ShoporA work. Main remains d27ee39. No remote configured. No publish, merge, credential changes or live deployment. No single commit contains the tested state. Review git diff and git status --short together.

## Work receipts

- WP01 inventory. BASELINE.md, ARCHITECTURE.md and MASTER_BACKLOG.md. Extracted 383 original requirements across 16 phases. Compared ID, priority and exact requirement in order against the supplied Markdown. Zero mismatches, 14 columns per row. Intake classified 251 unassessed, 42 external and 90 growth items. Individual assessment remains open for 162 rows.
- WP02 chat and integrity. P01-001 through P01-005, P03-004. Owner-only reads and writes, bounded history, deterministic follow-ups, locked turn, assistant metadata and retry/version checks. Migrations 005, server/src/db, modules/chat, modules/ai, domain and modules/requests. CHAT, PG and WEB passed. Older clients without keys cannot replay safely across retries.
- WP03 persistence and operations. P01-007 through P01-009, P01-014 and P01-015. Guarded repairs, UUID-linked disabled demo identities, atomic incident and admin audit, canonical requests view, provider access restrictions and eligibility recheck. DB, HEALTH and ADMIN passed. No real verification integration.
- WP04 clients and delivery. P01-010 through P01-013 and P01-016, P10-016. Updated web and mobile cards, admin actions and session revocation, pinned React 19, ESLint, Dockerfiles, Compose, CI and production safeguards. See TEST_MATRIX for commands and limitations. Roll back per RUNBOOK, preserve schema and avoid restoring cross-account reads.
- WP05 reproducibility. Initial 88 tests, 15 PostgreSQL scenarios and a broken lint command. Final 89 tests, 25 scenarios, both builds and typechecks pass. Web lint passes with five warnings. Fresh snapshot copied only Git-listed source and untracked nonignored application files, with no installed dependencies or private .env. Each npm ci --prefer-offline --no-audit --no-fund succeeded. Repeated typechecks, Jest, web build and integration including server compilation and Chromium in that copy, all exit 0. This establishes working-tree reproducibility on this Windows host only.

## Disposition by original priority

Priority | Verified | In progress | Implemented unverified | Existing unverified | Not started | External | Deferred | Total
---|---|---|---|---|---|---|---|---
P0 | 16 | 33 | 1 | 4 | 69 | 24 | 0 | 147
P1 | 4 | 27 | 2 | 2 | 93 | 18 | 0 | 146
P2 | 0 | 0 | 0 | 0 | 0 | 0 | 57 | 57
P3 | 0 | 0 | 0 | 0 | 0 | 0 | 33 | 33
All | 20 | 60 | 3 | 6 | 162 | 42 | 90 | 383

Verification is limited to the named tests and scheduled cleaning. Evidence key BASELINE refers to BASELINE.md. Additional findings outside the original count: D01 Windows PostgreSQL encoding mismatch resolved in fixtures, D02 per-IP interference resolved by separate simulated test clients, D03 stale chat after form submission resolved by WEB, D04 ESLint major support warning still open. Warnings also exist for deprecated transitive tooling. No dependency audit clearance claimed.

## Next package · G0 still open

Audit and test the remaining authorization matrix and pilot configuration before broadening scope. Start with server/src/modules/providers/routes.ts, orders/routes.ts and admin/routes.ts. Test customer, unrelated provider, assigned worker, suspended worker, support and admin against profile edits, inbox, order details and overrides. Require audited state changes, prevent access outside the approved service window and test production mode with demo flags rejected and instant market writes unreachable. Then test devices, private Compose rollout and recovery. See RELEASE_GATES and EXTERNAL_DEPENDENCIES for owner decisions. No paid traffic.
