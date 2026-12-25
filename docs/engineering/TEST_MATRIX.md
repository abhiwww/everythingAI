# Verification record · 15 December 2026

Evidence is local to the modified working tree on e31a692. Use PowerShell in the repository root. Install the three lockfiles with npm ci first. Use free loopback ports 4000, 3107 and 55439 and a local Playwright Chromium installation. Leave TEST_DATABASE_URL unset for the embedded database. CI uses a disposable PostgreSQL service. Never use an existing customer database.

```powershell
npm --prefix server ci
npm --prefix web ci
npm --prefix mobile ci
npm run typecheck
npm run build:server
npm run build:web
npm --prefix web run lint
npm test
$env:BROWSER_TEST = 'true'
npm --prefix server run test:integration
git diff --check
```

Key | Observed result | Scope
---|---|---
BUILD | Exit 0 for typechecks in all three packages, both builds and npm --prefix web ls react react-dom | Next 16.4.5 and React/DOM 19.3.0, Expo types only. ESLint exit 0 with four image warnings and one effect cleanup warning.
UNIT | Exit 0, 89 tests across 11 Jest suites | Includes HTTP tests, memory mode and deterministic domain checks. Root script uses forceExit. No evidence of clean open-handle shutdown.
CHAT | Initial isolated chat.test.ts failed with 200 vs expected 404. Now passes. PostgreSQL checks cross-owner GET/POST, role denial, one draft, preserved metadata, ordered history, stale card, concurrent replay and rollback after an injected write failure | server/tests/chat.test.ts, universal.test.ts, request-flow.test.ts and server/scripts/test-postgres.mjs. English fixtures only.
DB | SQL 001–005 fresh, 003 replay, individual missing constraint repairs with repeated 005, two runs of each actual seed, inactive UUID-linked accounts and row counts | Disposable UTF-8 PostgreSQL. Not a real production copy.
PG | Exit 0, 25 scenarios including WEB, DB, CHAT, HEALTH and ADMIN | server/scripts/test-postgres.mjs. Includes competing and identical offers, provider overlap, cancellations, expiry, suspension, closed address redaction, incident rollback, revocation and legacy write denial. Simulated client addresses in test harness only.
WEB | Chromium at 390px customer and 1280px provider, separate staff page. Login, partial chat draft reload, edit, send, offer, explicit acceptance, start, completion and reload. Next chat draft persisted and button sent once. | server/scripts/test-browser.mjs. Screenshots under work/browser-artifacts. No mobile device, cross-browser or payment claims.
ADMIN | Anonymous admin page exits loading. Staff rejection persists on reload. Audit entry shown. API approval, non-admin denial, injected audit failure rollback and canonical completed order visible. | Manual administrative decision only. No worker credentials verified.
HEALTH | Removing the required category in test causes /health 503 while /live remains 200. Restore returns /health to 200. | No uptime or alert evidence.
CONFIG | Compose and CI parsed with js-yaml. git diff --check exit 0. | Docker unavailable on PATH. CI not executed remotely.
DESIGN | Proposal recorded only | No gate credit or external actions.

Intermediate failures and corrections: database default WIN1252 rejected the rupee symbol, so the embedded suite creates UTF-8 databases. Expanded clients shared an IP and hit 429. The test proxy now distinguishes clients without increasing limits. An old chat draft swallowed a fresh request after form submission, reproduced in Chromium and fixed. A concurrent dependency installation temporarily left estree types unavailable. React 19 required explicit initial voice ref state. The final builds completed after dependency installation.

Outstanding: native UI runs, full market prototype browser suite, adversarial and multilingual fixtures, clean shutdown, worker evidence, financial flows, real infra, disaster recovery, load, accessibility and external reviews.
