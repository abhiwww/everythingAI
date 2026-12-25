# Release decisions · 15 December 2026

No gate signed off. Internal engineering tests only. A passing check covers the tested scope, not approval to operate.

Gate | Owner | Required evidence | Current finding / sign-off
---|---|---|---
G0 stabilization | Engineering and QA | Reproducible checkout, critical regression and security matrix, engine decision | In progress. Local results in TEST_MATRIX. Missing remote provenance, Compose trial, complete endpoint audit and device coverage. Unsigned.
G1 internal alpha | Product, operations, engineering | Approved category and areas, end-to-end PostgreSQL, roles, chat, concurrency and working clients | Cleaning journey demonstrated with fixtures. Real onboarding, lifecycle safeguards, mobile and production boundaries still under review. Unsigned.
G2 private staging | Platform, security, finance | Restricted deployment, restoration drill, alerts, payment sandbox and support evidence | Blocked. Unprovisioned, no provider approval. Unsigned.
G3 paid pilot | Founder, legal, finance, operations | Applicable P0 and critical P1 closure, live settlement test approval, staffed monitoring, invitation controls, caps and rollback | Blocked. No public access or real money authorized. Unsigned.
G4 launch | Founder and release leads | Pilot service quality, reconciled economics, support capacity and commercial P1 decisions | Blocked pending real evidence. Unsigned.
G5 expansion | Regional and governance leads | Demand, regional approvals, localization, human oversight and regression tests | Deferred. Unsigned.

A reviewer records date, scope, exact revision, evidence, decision and rollback owner before changing a gate. Never count fixture orders or visual indicators as operational evidence.
