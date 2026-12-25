# Security review · scheduled cleaning slice

Asset | Access | Mitigation and remaining work
---|---|---
Credentials and sessions | User, authentication middleware | bcrypt, JWT signature, hashed server session, active user lookup, revocation. Web localStorage and mobile AsyncStorage remain sensitive. Offline logout can only clear the client. Plan secure storage, token expiry cleanup, reset flow, admin MFA and distributed throttling.
Conversation and address | Owner only in chat | Owner-filtered lookup for reads and writes, no-store, capped content/history. Regression originally returned 200 to another customer. Now returns 404. Do not accept address or identity in public scope. Free text can still contain identifying details. Add disclosure checks and retention controls.
Order | Customer, assigned provider, staff | Eligibility checked on offer, acceptance and provider progression. Inbox excludes address. Closed provider responses omit address. Review time-limited access before arrival, provider suspension after assignment and staff minimization.
Review and incidents | Administrator decides, support can read queue | Review and audit commit together. Ticket and incident commit together. Human identity evidence and least-privilege support/finance roles remain launch blockers.
GPS, photos, work messages | Development market participants | Production instant-job writes disabled. Before release verify authorization on every media path, expiry, malware scanning, deletion, consent and private storage. Never include real identity documents in tests.
Payments | Disabled | No client assertion is financial evidence. Require sandbox, signed-event validation, reconciliation and refund tests.

Threats include object access across accounts, stale approvals, double assignments, misleading demo status, external disclosures and lost audit records. See TEST_MATRIX. This is a focused review. Full endpoint, infrastructure, recovery and independent security reviews remain open. Treat error logs as restricted. Avoid printing database URLs or request bodies.
