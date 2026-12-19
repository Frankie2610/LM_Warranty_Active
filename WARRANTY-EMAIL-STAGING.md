# L&M Warranty email — staging only
Base: production commit f5a9f30cabd1daf941ab5bc9dcbde875dea3942b.
No Shopify API or paid email service introduced. Preview always disables real mail
and never accesses warranty data via the email probe. Existing preview Firebase
credentials have not been verified to belong to a separate database. Do not
exercise write endpoints in this preview using live records.

- Local test: npm install; node --test tests/warranty-email.test.mjs
- Preview probe: GET /api/warranty?mailPreviewCheck=1 uses only a synthetic card
  and sends an intentionally invalid request (no recipient) to configured Apps
  Script. It verifies the secret without sending any email.
- Release gate: live sending requires both VERCEL_ENV=production and
  WARRANTY_EMAIL_ENABLED=true, plus WARRANTY_EMAIL_URL and WARRANTY_EMAIL_TOKEN.
  Do not release until reviewed and a controlled real-mail test is approved.
- Admin UI update must be manually applied to the user's current Shopify Liquid
  separately after verified backend readiness. It is not committed here because
  the supplied user file contains signing configuration.
- Activation marker is written atomically with activation (separate from the
  durable delivery ledger). Email is dispatched using waitUntil after commit.
  Grouped emails have at most two cards per message, further split on explicit
  too_large. Durable claims protect against duplicate sends. If invocation ends
  or Gmail reports uncertainty, Admin must inspect status; explicit retry is
  only for pending/queued/retryable events. A processing event older than
  three minutes is displayed as needs_review. There is no scheduled recovery
  service in this version. No historical backfill is scheduled.
- Server validates current recipient against both linked records and existing
  contact indexes, and verifies purchase/activation/term linkage. Legacy
  self-activation without independently verified customer name is flagged for
  review, even if activation succeeds. No mail is sent to arbitrary addresses.
- Catalog uses supplied 2885-SKU public Shopify CDN map. Uses original Canvas
  geometry with Liberation Sans bundled for server reliability; not guaranteed
  pixel-identical to browser Arial. Missing catalog SKU uses current design's
  placeholder; failed known image/logo fetch causes retryable error.
- Admin manual resend accepts only the current stored address and re-validates
  it. Access uses the existing active Admin authorization for activation and
  the existing rate limit. Audit actor is as established by current Admin auth.
