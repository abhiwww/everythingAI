# Runtime and trust boundaries

```text
Browser /chat /bookings /providers/requests /admin /support
  -> Next same-origin rewrite -> Express /api/v1 <- Expo Chat / Bookings / Admin
  -> JWT signature + hashed session + current user and role
  -> conversation owner lock -> deterministic slots -> compliance
  -> requests -> provider_capabilities + provider_profiles -> request_offers
  -> customer approval -> orders -> request_events + order_events
  -> PostgreSQL (or volatile demo subset without booking guarantees)

Development / and Expo Market -> market router -> jobs + workers
  -> PostgreSQL 004 or process memory, ephemeral GPS
  -> optional external text/image model when configured
Production /market/options -> scheduledOnly -> web /chat
```

A cleaning draft collects details, awaits confirmation, enters matching, receives offers and becomes quoted. Customer acceptance creates one confirmed order with one provider, amount, start and end. Orders can progress through preparing and in_progress to completed, with cancellation and dispute edges in server/src/domain/request-flow.ts. Elapsed offer validity is checked on acceptance. Provider event transitions are authenticated, but customer proof of service is still missing. Request and order status have different meanings.

Legacy booking writes return 410. Existing history and quotes remain separate. Market jobs use open, accepted, travelling, done or cancelled. No automatic migration or cross-engine fulfillment. Demo membership and receipts are process-local only. Production disables the instant-job router. Scheduled clients contain demo labels that need a final environment review.

There is no live payment state machine. Proposed design separates quoted, pending, captured, failed, disputed, partially refunded and refunded collections from pending, held, settled and reversed payouts. Only authenticated gateway events matched to immutable amounts and orders may advance them. No gateway chosen.

Local Compose runs Next, Express, PostgreSQL and Redis. Category seed follows database health. Redis is not the rate limiter. No verified hosted deployment.
