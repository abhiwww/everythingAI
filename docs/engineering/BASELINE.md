# ShoporA engineering baseline · 15 December 2026

The nested Desktop checkout everythingAI-main/everythingAI-main is local. Git reported no remote. Base e31a692 on buildora/booking-workflow, main d27ee39. Uncommitted ShoporA home, mobile, API, test and branding work including migration 004 predated this review. A clean checkout of HEAD does **not** contain that work. Include untracked source in any review. Nothing published.

Windows, Node 26.14.0, npm 11.21.3. Locks at entry: Express 4.22.3, pg 8.23.1, TypeScript 5.9.3, web Next 16.4.5 with React 18.3.1, mobile Expo 58.0.26, React Native 0.88.1 with React 19.3.0. CI targets Node 24. Embedded PostgreSQL package 16.16.0-beta.19. Existing local dependencies available. Each package passed npm ci --dry-run --ignore-scripts --no-audit --no-fund. Clean installs not demonstrated.

Initial exit 0 for npm test (88 tests, 10 suites), npm run typecheck, both builds and browser-enabled integration (15 scenarios). Web build warned about React 18. npm --prefix web run lint exited 1 because next lint treated lint as a directory. No docker or psql on PATH. The historical sandbox failures did not reproduce. See TEST_MATRIX for final state.

Inventory by migration and router prefix (under /api/v1)

- 001 users, sessions, addresses, consents, provider profiles, service categories, legacy quotes/bookings, conversations/messages, support, incidents, flags and audit events. Routes auth, services, providers, matching, quotes, bookings, conversations, support, support/tickets, admin.
- 002 categories, capabilities, requests, request_offers, orders, order_events and compliance_checks. Routes catalog, requests and orders.
- 003 provider uniqueness, slots, request_events, order-linked support. Used by providers/inbox and scheduled booking.
- 004 market_workers and market_jobs. Separate market API for instant jobs. The uncommitted 004 must accompany 005.
- 005 added in this work. Independent constraint repairs, chat sequence, retry key and history/feed indexes. Test path and evidence in TEST_MATRIX.
