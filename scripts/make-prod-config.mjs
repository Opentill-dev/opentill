#!/usr/bin/env node
// Derives apps/worker/wrangler.production.toml from apps/worker/wrangler.toml (docs/production-deploy.md).
// Reads and writes files only; never talks to Cloudflare. The output holds real ids and is git-ignored.
//
//   node scripts/make-prod-config.mjs --host pay.example.com --d1-id <uuid> --kv-id <id> \
//     --turnstile-key <site key> --source-url https://github.com/opentill-dev/opentill/tree/<commit> [--ceiling 100000]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const a = {};
for (let i = 2; i < process.argv.length; i += 2) a[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const need = ['host', 'd1-id', 'kv-id', 'turnstile-key', 'source-url'];
const missing = need.filter((k) => !a[k]);
if (missing.length) { console.error(`missing: ${missing.map((m) => '--' + m).join(' ')}`); process.exit(2); }
if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(a.host)) { console.error('--host must be a bare hostname'); process.exit(2); }
for (const [k, re] of [['d1-id', /^[0-9a-f-]{36}$/i], ['kv-id', /^[0-9a-f]{32}$/i], ['turnstile-key', /^[A-Za-z0-9_-]+$/]]) {
  if (!re.test(a[k])) { console.error(`--${k} looks wrong`); process.exit(2); }
}
if (a.ceiling !== undefined && !/^\d+$/.test(a.ceiling)) { console.error('--ceiling must be a positive integer'); process.exit(2); }
if (!/^https:\/\//.test(a['source-url'])) { console.error('--source-url must be https'); process.exit(2); }

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'worker');
let t = readFileSync(join(dir, 'wrangler.toml'), 'utf8');
const sub = (re, to) => { if (!re.test(t)) { console.error(`pattern not found: ${re}`); process.exit(1); } t = t.replace(re, to); };

sub(/^name = "opentill"/m, 'name = "opentill-prod"\nworkers_dev = false');
sub(/database_name = "opentill"/, 'database_name = "opentill-prod"');
sub(/database_id = "[^"]*"/, `database_id = "${a['d1-id']}"`);
sub(/id = "REPLACE_WITH_KV_NAMESPACE_ID"/, `id = "${a['kv-id']}"`); // first (RATES); CHAIN_CACHE stays commented
t = t.replace(/"opentill-webhooks-dlq"/g, '"opentill-prod-webhooks-dlq"').replace(/"opentill-webhooks"/g, '"opentill-prod-webhooks"');
// own rate-limit counters: 3000 + the shared default, so nothing is shared with signet (1xxx) or staging (2xxx)
t = t.replace(/namespace_id = "(\d+)"/g, (_, n) => `namespace_id = "${3000 + (Number(n) % 1000)}"`);
sub(/^PUBLIC_BASE_URL = .*/m, `PUBLIC_BASE_URL = "https://${a.host}"`);
sub(/^TURNSTILE_SITE_KEY = .*/m, `TURNSTILE_SITE_KEY = "${a['turnstile-key']}"`);
sub(/^NETWORK = .*/m, 'NETWORK = "mainnet"');
sub(/^# SOURCE_URL = .*/m, `SOURCE_URL = "${a['source-url']}"`);
sub(/^# MAX_INVOICE_SATS_CEILING = "[^"]*"/m, `MAX_INVOICE_SATS_CEILING = "${a.ceiling ?? '100000'}"`);
t += `\n[[routes]]\npattern = "${a.host}"\ncustom_domain = true\n`;
writeFileSync(join(dir, 'wrangler.production.toml'), t);
console.log('wrote apps/worker/wrangler.production.toml (git-ignored). Next: npm run preflight -- --config apps/worker/wrangler.production.toml --queue opentill-prod-webhooks');
