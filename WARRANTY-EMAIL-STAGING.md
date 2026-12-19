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

## Owner automatic-email switch (V9.9.35)
- Release gate remains production-only; configured URL/token and WARRANTY_EMAIL_ENABLED=true permit manual delivery. Owner's Firebase automatic_email setting defaults off.
- Owner's server-verified signed session is required to change automatic_email, even if staff can activate warranties. Preview cannot change this setting.
- Both newly activated orders and newly self-activated warranties observe the same setting. Customer automatic delivery requires a verified signed account identity and validated stored contact; existing legacy activation remains available, but ambiguous deliveries need review.
- Fresh activation events created while off are not backfilled. Changing the setting replaces its revision; pending automatic jobs from an earlier revision are not automatically sent. Existing manual send/retry remains available. In-flight calls already transmitted to the Apps Script cannot be cancelled.
- User-supplied Shopify customer Liquid already sends the signed account proof when configured, so no template changes are required for this integration. Confirm valid signed activation before enabling.
- Deploy backend first with Owner switch off, then install the new Admin Liquid, verify both logged-in roles, run controlled tests, and enable from Owner when ready. Preview shares potentially live data, therefore never exercise live writes there.

## V9.9.36 queue recovery fix
Firebase RTDB can return an existing record from get() but first invoke a
transaction callback with null while the local cache is cold. A conditional job
claim then aborts with status queued and attempts 0. Keep an active value
listener until the claim completes; apply the same fix to large-job splitting.
Read-only diagnostics reproduced the cold-cache behavior and verified that
warming the listener sees the existing queued record. No customer email was
sent by the diagnostics. Existing queued jobs can be retried deliberately from
Admin; no historical bulk retry or background sweep is introduced.

## Owner email permissions (Admin V9.9.37)

`_warranty_admin_control/automatic_email` is the single server-side policy. The
existing `enabled` flag is the master switch; `channels` contains
`auto_admin`, `auto_customer`, `manual_activation`, and `manual_resend`.
Only a signed, authenticated Owner can change these flags in Production.
The prior automatic setting is preserved for both automatic channels; the
two new manual channels default OFF. All sends must satisfy the master switch,
the relevant channel, the Production transport flag and valid contact data.
Disabling a switch does not revoke already-dispatched mail. Re-enabling
automatic permissions does not create jobs for old activations. Explicit
manual retries require the matching manual permission; they retain the
original event ID and never bypass the master switch. Manual requests are
`send_confirmation` (activation content) and `resend` (customer-request
resend content). Both include the PNG attachment. No Apps Script or
customer-page changes are required. A sent status reflects Google's
submission acknowledgement, not proof of mailbox delivery.

## V9.9.38 — Delivery status, read-only DSN checks

The sender's submission acknowledgement remains `status: sent`; it is not
proof of inbox delivery. The updated Apps Script in
`scripts/warranty-email-appscript.gs` appends a compact non-personal per-event
reference to the subject and footer, and returns `trackingVersion: 1` after
successful submission. Existing responses without that field remain compatible
and show an unconfirmed delivery state (no guessing for historical messages).
The header logo width/height is reduced from 144px to 108px and vertical padding
is reduced proportionally. Sending deduplicates with the existing event property
key.

The authenticated `delivery_status` action reads only targeted delivery-status
notifications in the sending Gmail account. It does not send mail, modify mail,
or return email contents. It requires the script owner to run
`authorizeDeliveryMonitor` and authorize Gmail access before updating the
existing web-app deployment. The backend checks traceable submissions on
opening/refreshing email status (with a two-minute interval and a 30-day lookback,
up to eight events per request), even while the send master switch is off. No
inbox delivery or open receipt is asserted. Exact trace reference plus matching
recipient and structured DSN Action: failed are required. 5.1.1 is categorized
as address not found; other permanent/terminal failures are categorized as
delivery failed. Temporary delayed DSNs, unmatched reports, unavailable/bounded
searches and no discovered report remain unconfirmed. Confirmed bounce results
are persisted in the original Firebase job and never automatically re-send.
If an exact match is absent, no claim of successful receipt is made.

Admin V9.9.38 keeps all three administrative configuration panels exclusively
rendered for the signed Owner session, with neutral Vietnamese UI labels;
server authorization and master+channel gating are unchanged. Transport and
delivery have distinct chips in the modal and history. No customer page changes.
