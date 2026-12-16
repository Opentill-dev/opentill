# ADR 0015: Checkout branding (store name, logo, colour)

Status: accepted. Migration 0021.

## Context
Merchants want the payment page to look like their shop. The page is public (an invoice link is a capability), strict about its CSP (`img-src 'self' data:`, no third-party code) and shows money details, so branding must not open a way to run script, load a third-party resource or imitate another site.

## Decision
- The shopper status carries `branding: { name, color?, logo? }`: the store's name, an optional `#rrggbb` colour and whether a logo exists. The page validates the colour again (`#rrggbb` only) and sets only four CSS variables from it, nudged toward white or black so links and button text stay readable in light and dark.
- The logo is a PNG, JPEG or WebP of at most 32 KB, kept as base64 in `stores.logo_b64` with its type. The upload is checked for type, size and the file's real magic bytes; SVG is refused (it can carry script). It is served only at `GET /i/:invoiceId/logo` (same origin, found through an invoice so no store id is put in a URL), with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'`, rate limited by the status route's per-IP counter, 404 for anything unknown.
- Only an owner changes it (`PUT /stores/:id/branding`, dashboard session with a recent step-up; an API key is refused) and every change is audited as `branding_changed`.

## Consequences
- No new third-party origin and no new script. A merchant can show any name, logo and colour on their own checkout; the footer ("Non-custodial checkout by Opentill", source link) and the address and amount are not themable.
- The status response grows by the store name and colour only; the logo is fetched once and cached for five minutes.
