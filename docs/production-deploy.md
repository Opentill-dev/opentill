# Production deploy

Short runbook for the first mainnet worker, `opentill-prod`. The owner chose to skip the 48-hour signet rehearsal
([signet-rehearsal.md](signet-rehearsal.md)), so the safety net is small amounts and the kill switch, not a rehearsal.
Background: [deployment.md](deployment.md) (sections 2, 3, 6, 7, 10, 11), [operations.md](operations.md),
[launch-controls.md](launch-controls.md). **Never touch `opentill-signet` or `opentill-staging`**: new resources,
new secrets, new rate-limit counters (the script below uses 3xxx).

Run everything in your own terminal, on a machine with open internet (`api.cloudflare.com`, mempool.space,
blockstream.info). Secrets are typed or generated there and never pasted into chat.

## 1. Before anything else

```sh
git clone https://github.com/opentill-dev/opentill && cd opentill   # or git pull on main
npm ci && npm run typecheck && npm test
node scripts/verify-checkpoint.mjs        # must end with every line ok; any FAIL is a no-go
npx wrangler login                        # or set CLOUDFLARE_API_TOKEN (Workers, D1, KV, Queues: edit; zone read)
```

## 2. Resources (all new, prefix `opentill-prod`)

```sh
npx wrangler d1 create opentill-prod                 # note database_id
npx wrangler kv namespace create RATES               # note id (name it opentill-prod-RATES if asked)
npx wrangler queues create opentill-prod-webhooks
npx wrangler queues create opentill-prod-webhooks-dlq
```

Turnstile: dashboard > Turnstile > add widget for hostname `pay.example.com` (change below if you pick another).
Note the **site key** and keep the **secret key** for step 4. Durable Objects need no creation (the migrations in the
config make them). The hostname must be on your example.com zone; `custom_domain = true` creates the DNS record and
certificate on first deploy (the name must not already have a DNS record).

## 3. Config

```sh
node scripts/make-prod-config.mjs --host pay.example.com --d1-id <D1_ID> --kv-id <KV_ID> \
  --turnstile-key <SITE_KEY> --source-url https://github.com/opentill-dev/opentill/tree/$(git rev-parse HEAD) --ceiling 100000
npm run preflight -- --config apps/worker/wrangler.production.toml --queue opentill-prod-webhooks   # no errors
```

This writes the git-ignored `apps/worker/wrangler.production.toml`: name `opentill-prod`, `workers_dev = false`,
the custom domain route, `NETWORK = "mainnet"`, own queues and rate-limit ids, `SOURCE_URL`, and
`MAX_INVOICE_SATS_CEILING` (100000 sats, about the most any invoice may be while testing). It keeps `MAINTENANCE = "0"`,
72-hour cooldown and hold. Email is off (passkey sign-in only; wallet changes from the dashboard then answer 501).
Edit the file by hand to add `[[send_email]]` and `EMAIL_FROM` later.

## 4. Secrets (from `apps/worker`)

```sh
cd apps/worker
openssl rand -base64 32 | tee wallet-enc-key.txt | npx wrangler secret put WALLET_ENC_KEY -c wrangler.production.toml
openssl rand -base64 32 | tee session-pepper.txt | npx wrangler secret put SESSION_PEPPER -c wrangler.production.toml
npx wrangler secret put TURNSTILE_SECRET -c wrangler.production.toml     # paste the widget secret when prompted
```

Move `wallet-enc-key.txt` to offline storage now (losing it loses every wallet config); keep `session-pepper.txt` until
step 6, then store it likewise. Delete both from the repo folder.

## 5. Deploy

```sh
npx wrangler d1 migrations apply DB --remote -c wrangler.production.toml
npx wrangler deploy -c wrangler.production.toml      # note the version id
```

Check: `curl -s https://pay.example.com/health` is `{"ok":true}`; `/health/config` and `/health/webhooks` 200;
`/health/sources` 200 after the first cron (5 to 10 minutes); `/health/chain` shows `anchored: true`, 200;
`/auth/session` shows `"signIn":true`. A `/health/chain` or `/health/sources` that stays non-200 is a no-go: take no payment until fixed. Wire the monitors (operations.md) and send yourself a test alert.

## 6. Store, wallet, first payments

```sh
cd ..    # repo root
WALLET_ENC_KEY="$(cat apps/worker/wallet-enc-key.txt)" SESSION_PEPPER="$(cat apps/worker/session-pepper.txt)" \
  PUBLIC_BASE_URL=https://pay.example.com node scripts/provision.mjs --email <you> --store-name "My Shop" > provision.sql
cd apps/worker && npx wrangler d1 execute DB --remote --file ../../provision.sql -c wrangler.production.toml
```

Open the invite link, register a passkey, connect a **new** mainnet wallet account used nowhere else (receive
descriptor `wpkh([fp/84'/0'/0']xpub.../0/*)`), and compare the first address with your wallet. Set
`required_confirmations` to 3 or more and `allow_single_source = 0`. Create an API key with `cancreateinvoice` and
`canviewinvoices` only.

Start with a few thousand sats per invoice (dust minimum 546). Order: one paid and settled, one underpaid, one
expired, one late payment; compare every address with the wallet each time. Raise limits only gradually
(deployment.md section 10, stages 2 to 4).

## 7. Kill switch and rollback

- Stop new invoices at once: set `MAINTENANCE = "1"` in `wrangler.production.toml`, `npx wrangler deploy -c wrangler.production.toml`. A dashboard-only change is overwritten by the next deploy. Do not leave it on while a wallet change is waiting.
- Roll back a bad deploy: `npx wrangler rollback -c wrangler.production.toml` (verify the flags with `--help`).
- Back up D1 before any change to a database holding data: `npx wrangler d1 export opentill-prod --remote --output backup.sql` (sensitive file).
