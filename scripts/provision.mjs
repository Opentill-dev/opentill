#!/usr/bin/env node
// Provision a user, store, API key, wallet and webhook (audit REV-37). Prints SQL for
// `wrangler d1 execute`; never talks to Cloudflare. The code that parses the wallet, encrypts it and validates
// the webhook URL is the worker's own (bundled from apps/worker/src and packages/core/src with esbuild, which
// wrangler already installs), so the rows are exactly what the Worker reads back.
//
//   WALLET_ENC_KEY=<base64 of the 32-byte key, the same value as the Worker secret> \
//   node scripts/provision.mjs --email owner@example.com --store-name "Corner Shop" \
//     --wallet "wpkh([abcd1234/84h/0h/0h]xpub.../0/*)" \
//     --webhook-url https://shop.example.com/hooks/opentill > provision.sql
//   npx wrangler d1 execute opentill --remote --file provision.sql      # from apps/worker
//
// stdout is the SQL only (no secret in it: the API key is stored as its SHA-256, the wallet and webhook secret
// encrypted, the invite link as its HMAC). stderr gets the API key, the webhook secret and the owner's invite
// link, ONCE: they cannot be read back afterwards.
//
// Merchant sign-in (ADR 0011): a new user is the store's owner (memberships). With SESSION_PEPPER and
// PUBLIC_BASE_URL in the environment (the Worker's values) the script also prints a one-time invite link
// (24 h): the owner opens it, lands signed in, and registers a passkey. The same is the operator-only account
// recovery: --user-id <id> --reset-access drops the user's passkeys and recovery codes, ends their sessions, voids
// their links, revokes the API keys they created, cancels open wallet changes of the stores they own, and prints a new
// invite link. There is no other recovery path (no support backdoor in the Worker).
//
// Options (each value follows its flag):
//   --email <address>              owner (creates the user; or --user-id <id> to reuse one)
//   --store-name <text>            store name (creates the store; or --store-id <id> with --user-id to add to an existing store)
//   --wallet <descriptor|xpub>     watch-only wallet: descriptor, zpub/ypub/vpub/upub, or a bare xpub with --script-type
//   --script-type <type>           p2wpkh | p2sh-p2wpkh | p2tr (only for a bare xpub/tpub; never guessed)
//   --webhook-url <https url>      receiver; same checks as the Worker (https, no IP literal, no local names, port 443)
//   --webhook-events <a,b|*>       default *
//   --permissions <a,b>            default cancreateinvoice,canviewinvoices; each is scoped to the store
//   --no-api-key                   do not create a key
//   --api-key-label <text>
//   --currency <BTC|SATS|ISO>      store default currency (default BTC)
//   --max-invoice-sats <n>         per-invoice cap (default 1000000 = 0.01 BTC)
//   --required-confirmations <n>   1..99 (default 2; amount tiers can only raise it)
//   --expiration-minutes <n>       1..1440 (default 15)
//   --wallet-gap-limit <n>         1..1000 (default 20): MUST equal the gap limit set in the merchant's wallet
//   --network <mainnet|testnet>    default $NETWORK or mainnet; must equal the Worker's NETWORK
//   --role <owner|viewer>          with --store-id and --email: add a NEW user to an existing store (default owner)
//   --invite                       print a one-time sign-in link for the user (needs SESSION_PEPPER, PUBLIC_BASE_URL)
//   --reset-access                 with --user-id only: remove the user's passkeys and recovery codes, end their
//                                  sessions, void their links, revoke their API keys, cancel open wallet changes of
//                                  their stores, and print a new invite link (operator account recovery)
//   --help
// Environment: WALLET_ENC_KEY (required with --wallet or --webhook-url), NETWORK, WEBHOOK_ALLOWED_PORTS,
// SESSION_PEPPER and PUBLIC_BASE_URL (for invite links; the same values as the Worker's).
import { build } from 'esbuild';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';

const root = fileURLToPath(new URL('..', import.meta.url));

const PERMISSIONS = [
  'btcpay.store.cancreateinvoice',
  'btcpay.store.canviewinvoices',
  'btcpay.store.canmodifyinvoices',
  'btcpay.store.canmanageinvoicestatus',
  'btcpay.store.canviewstoresettings',
  'btcpay.store.canmodifystoresettings',
];
const DEFAULT_PERMISSIONS = ['btcpay.store.cancreateinvoice', 'btcpay.store.canviewinvoices'];
const EVENTS = ['InvoiceReceivedPayment', 'InvoiceProcessing', 'InvoiceSettled', 'InvoiceExpired', 'InvoicePaymentReorged', 'InvoiceInvalid', 'InvoiceApproved'];

/** Bundle the worker's own helpers once per process and import them. */
let workerCode;
const loadWorkerCode = () => (workerCode ??= bundleWorkerCode());
async function bundleWorkerCode() {
  const dir = await mkdtemp(join(tmpdir(), 'opentill-provision-'));
  try {
    const out = await build({
      stdin: {
        contents: `
          export { checkWebhookUrl, parseAllowedPorts, loadWallet, serializeWallet, deriveAddress } from './packages/core/src/index.ts';
          export { resolveWalletInput } from './apps/worker/src/wallet-onboarding.ts';
          export { encryptConfig, decryptConfig, sha256Hex } from './apps/worker/src/crypto.ts';
          export { pepperedHash, pepperBytes, randomToken } from './apps/worker/src/auth/tokens.ts';
          export { walletAad, webhookSecretAad } from './apps/worker/src/env.ts';
          export { DEFAULT_MAX_INVOICE_SATS, DEFAULT_MAX_INVOICE_SATS_CEILING, MIN_MAX_INVOICE_SATS } from './apps/worker/src/launch-controls.ts';
        `,
        resolveDir: root,
        sourcefile: 'provision-entry.ts',
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      write: false,
      logLevel: 'silent',
    });
    const file = join(dir, 'worker-code.mjs');
    await writeFile(file, out.outputFiles[0].text);
    return await import(pathToFileURL(file).href);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export class ProvisionError extends Error {}
const fail = (m) => {
  throw new ProvisionError(m);
};

const sqlStr = (s) => `'${String(s).replaceAll("'", "''")}'`;
const sqlInt = (n) => {
  if (!Number.isSafeInteger(n)) fail(`not an integer: ${n}`);
  return String(n);
};
const intOpt = (v, name, min, max, dflt) => {
  if (v === undefined) return dflt;
  if (!/^\d{1,16}$/.test(String(v)) || Number(v) < min || Number(v) > max) fail(`${name} must be an integer from ${min} to ${max}`);
  return Number(v);
};
const base64url = (bytes) => Buffer.from(bytes).toString('base64url');

/**
 * Build the SQL and the one-time secrets. Pure apart from randomness and `now`; throws ProvisionError on bad input.
 * `opts` mirrors the flags in camelCase; `env` is the environment (WALLET_ENC_KEY, NETWORK, WEBHOOK_ALLOWED_PORTS).
 */
export async function buildProvision(opts, env = process.env, now = Date.now()) {
  const w = await loadWorkerCode();
  const network = opts.network ?? env.NETWORK ?? 'mainnet';
  if (network !== 'mainnet' && network !== 'testnet') fail('network must be mainnet or testnet');
  if (!opts.userId && !opts.email) fail('--email is required (or --user-id to reuse a user)');
  if (opts.email && !/^[^\s@]{1,64}@[^\s@]{1,255}$/.test(opts.email)) fail('--email does not look like an email address');
  if (!opts.storeId && !opts.storeName && !opts.resetAccess && !(opts.invite && opts.userId)) fail('--store-name is required (or --store-id to add to an existing store)');
  if (opts.storeName && (opts.storeName.length > 100 || /[\u0000-\u001f]/.test(opts.storeName))) fail('--store-name must be at most 100 characters, without control characters');
  for (const [name, id] of [['--user-id', opts.userId], ['--store-id', opts.storeId]]) {
    if (id !== undefined && !/^[0-9A-Za-z_-]{1,64}$/.test(id)) fail(`${name} must be 1 to 64 letters, digits, - or _`);
  }
  if (opts.storeId && (opts.currency || opts.maxInvoiceSats || opts.requiredConfirmations || opts.expirationMinutes || opts.walletGapLimit)) {
    fail('store settings (--currency, --max-invoice-sats, ...) apply when creating a store; with --store-id change them through the API or SQL');
  }
  if (opts.storeId && !opts.userId && !opts.email) fail('--store-id needs --user-id (an existing user) or --email (a new member)');
  if (opts.role !== undefined && (opts.role !== 'owner' && opts.role !== 'viewer')) fail('--role must be owner or viewer');
  if (opts.role !== undefined && !(opts.storeId && opts.email)) fail('--role applies when adding a new user (--email) to an existing store (--store-id)');
  if (opts.resetAccess && (!opts.userId || opts.storeId || opts.storeName || opts.wallet || opts.webhookUrl)) {
    fail('--reset-access takes --user-id only (it touches nothing but that user\'s sign-in)');
  }
  const accessOnly = opts.resetAccess === true || (opts.invite === true && opts.userId && !opts.storeId && !opts.storeName);
  const wantsInvite = opts.invite === true || opts.resetAccess === true || (Boolean(env.SESSION_PEPPER) && Boolean(env.PUBLIC_BASE_URL) && !opts.userId);
  if (wantsInvite) {
    if (!w.pepperBytes(env.SESSION_PEPPER)) fail('SESSION_PEPPER (base64 of at least 32 bytes, the Worker secret) is required in the environment for an invite link');
    if (!/^https?:\/\/[^/]+/.test(env.PUBLIC_BASE_URL ?? '')) fail('PUBLIC_BASE_URL (the Worker var, e.g. https://pay.example.com) is required in the environment for an invite link');
  }

  const needsKey = opts.wallet !== undefined || opts.webhookUrl !== undefined;
  const encKey = env.WALLET_ENC_KEY;
  if (needsKey) {
    if (!encKey) fail('WALLET_ENC_KEY is required in the environment (the same base64 value as the Worker secret)');
    if (Buffer.from(encKey, 'base64').length !== 32) fail('WALLET_ENC_KEY must be base64 of exactly 32 bytes');
  }

  const currency = (opts.currency ?? 'BTC').toUpperCase();
  if (!/^[A-Z]{3,4}$/.test(currency)) fail('--currency must be BTC, SATS or a 3-letter ISO code');
  const maxInvoiceSats = intOpt(opts.maxInvoiceSats, '--max-invoice-sats', w.MIN_MAX_INVOICE_SATS, 2_100_000_000_000_000, w.DEFAULT_MAX_INVOICE_SATS);
  const requiredConfirmations = intOpt(opts.requiredConfirmations, '--required-confirmations', 1, 99, 2);
  const expirationMinutes = intOpt(opts.expirationMinutes, '--expiration-minutes', 1, 1440, 15);
  const walletGapLimit = intOpt(opts.walletGapLimit, '--wallet-gap-limit', 1, 1000, 20);

  const userId = opts.userId ?? randomUUID();
  const storeId = opts.storeId ?? randomUUID();
  const sql = [`-- Opentill provisioning, generated ${new Date(now).toISOString()}. Contains no secret in the clear.`];
  const secrets = {};
  const summary = accessOnly ? { userId } : { userId, storeId, network, maxInvoiceSats, requiredConfirmations, walletGapLimit };

  if (opts.resetAccess) {
    // Operator-only account recovery (docs/operations.md): the user signs in again with the invite link below and
    // registers a new passkey. Their store memberships and wallet are untouched.
    sql.push(`DELETE FROM passkeys WHERE user_id = ${sqlStr(userId)};`);
    sql.push(`DELETE FROM recovery_codes WHERE user_id = ${sqlStr(userId)};`);
    sql.push(`UPDATE sessions SET revoked_at = ${sqlInt(now)} WHERE user_id = ${sqlStr(userId)} AND revoked_at IS NULL;`);
    sql.push(`UPDATE magic_links SET used_at = ${sqlInt(now)} WHERE user_id = ${sqlStr(userId)} AND used_at IS NULL;`);
    // W-06 (final audit): whoever held the account may have left a door open. "This was not me" links for the user die,
    // API keys the user created are revoked, and open wallet changes of the stores the user owns are cancelled (in D1
    // only: the allocator's record of cancelled changes is not updated from here, so treat a later D1 restore to before
    // this reset like any restore and cancel open changes again).
    sql.push(`UPDATE not_me_links SET used_at = ${sqlInt(now)} WHERE user_id = ${sqlStr(userId)} AND used_at IS NULL;`);
    sql.push(`UPDATE api_keys SET revoked_at = ${sqlInt(now)} WHERE user_id = ${sqlStr(userId)} AND revoked_at IS NULL;`);
    sql.push(
      `UPDATE wallet_change_requests SET status = 'cancelled', decided_at = ${sqlInt(now)} WHERE status IN ('pending', 'approved') ` +
        `AND store_id IN (SELECT store_id FROM memberships WHERE user_id = ${sqlStr(userId)} AND role = 'owner');`,
    );
    sql.push(`INSERT INTO audit_log (at, user_id, action, detail) VALUES (${sqlInt(now)}, ${sqlStr(userId)}, 'operator_access_reset', '{"by":"provision.mjs"}');`);
  }
  if (!opts.userId) {
    sql.push(`INSERT INTO users (id, email, created_at) VALUES (${sqlStr(userId)}, ${sqlStr(opts.email.toLowerCase())}, ${sqlInt(now)});`);
  }
  if (!opts.storeId && !accessOnly) {
    sql.push(
      `INSERT INTO stores (id, owner_user_id, name, default_currency, invoice_expiration_minutes, required_confirmations, wallet_gap_limit, max_invoice_sats, created_at) VALUES (` +
        [sqlStr(storeId), sqlStr(userId), sqlStr(opts.storeName), sqlStr(currency), sqlInt(expirationMinutes), sqlInt(requiredConfirmations), sqlInt(walletGapLimit), sqlInt(maxInvoiceSats), sqlInt(now)].join(', ') +
        ');',
    );
    sql.push(`INSERT INTO memberships (user_id, store_id, role, created_at) VALUES (${sqlStr(userId)}, ${sqlStr(storeId)}, 'owner', ${sqlInt(now)});`);
    summary.role = 'owner';
  } else if (opts.storeId && opts.email) {
    const role = opts.role ?? 'owner';
    sql.push(`INSERT INTO memberships (user_id, store_id, role, created_at) VALUES (${sqlStr(userId)}, ${sqlStr(storeId)}, ${sqlStr(role)}, ${sqlInt(now)});`);
    summary.role = role;
  }
  if (wantsInvite) {
    const token = w.randomToken(32);
    sql.push(
      `INSERT INTO magic_links (token_hash, user_id, purpose, nonce_hash, created_at, expires_at) VALUES (` +
        [sqlStr(await w.pepperedHash(env.SESSION_PEPPER, 'link', token)), sqlStr(userId), "'invite'", 'NULL', sqlInt(now), sqlInt(now + (opts.resetAccess ? 3_600_000 : 24 * 3_600_000))].join(', ') +
        ');',
    );
    secrets.inviteLink = `${new URL(env.PUBLIC_BASE_URL).origin}/dashboard#link=${token}`;
  }

  if (opts.noApiKey !== true && !accessOnly && !(opts.storeId && opts.email)) {
    const permissions = (opts.permissions ?? DEFAULT_PERMISSIONS.join(',')).split(',').map((p) => p.trim()).filter(Boolean);
    if (permissions.length === 0) fail('--permissions is empty');
    for (const p of permissions) if (!PERMISSIONS.includes(p)) fail(`unknown permission ${JSON.stringify(p)}; known: ${PERMISSIONS.join(', ')}`);
    const keyId = randomUUID();
    // 256 bits of randomness. The Worker looks the key up by SHA-256 of the whole token, so entropy is the only protection: do not shorten it.
    const token = `otk_${base64url(randomBytes(32))}`;
    const label = opts.apiKeyLabel ?? 'provisioned';
    if (label.length > 100) fail('--api-key-label is too long');
    sql.push(
      `INSERT INTO api_keys (id, key_hash, store_id, user_id, label, permissions, created_at) VALUES (` +
        [sqlStr(keyId), sqlStr(await w.sha256Hex(token)), sqlStr(storeId), sqlStr(userId), sqlStr(label), sqlStr(JSON.stringify([...new Set(permissions)].map((p) => `${p}:${storeId}`))), sqlInt(now)].join(', ') +
        ');',
    );
    secrets.apiKey = token;
    summary.apiKeyId = keyId;
    summary.permissions = permissions;
  }

  if (opts.wallet !== undefined) {
    const r = w.resolveWalletInput(opts.wallet, opts.scriptType, network);
    if (!r.ok) {
      if (r.code === 'address-type-required') {
        fail(
          `${r.message}\nFirst address of each type (compare with your wallet, then pass --script-type):\n` +
            r.choices.map((c) => `  ${c.scriptType}: ${c.firstAddress}`).join('\n'),
        );
      }
      fail(`wallet: ${r.message}`);
    }
    const walletId = randomUUID();
    const encrypted = await w.encryptConfig(encKey, w.serializeWallet(r.config), w.walletAad(storeId, walletId));
    sql.push(
      `INSERT INTO wallets (id, store_id, kind, encrypted_config, created_at) VALUES (${sqlStr(walletId)}, ${sqlStr(storeId)}, 'onchain', ${sqlStr(encrypted)}, ${sqlInt(now)});`,
    );
    summary.walletId = walletId;
    summary.scriptType = r.config.scriptType;
    summary.firstAddress = r.firstAddress;
  }

  if (opts.webhookUrl !== undefined) {
    const problem = w.checkWebhookUrl(opts.webhookUrl, { allowedPorts: w.parseAllowedPorts(env.WEBHOOK_ALLOWED_PORTS) });
    if (problem) fail(`webhook URL: ${problem}`);
    const events = (opts.webhookEvents ?? '*').split(',').map((e) => e.trim()).filter(Boolean);
    if (events.length === 0) fail('--webhook-events is empty');
    for (const e of events) if (e !== '*' && !EVENTS.includes(e)) fail(`unknown webhook event ${JSON.stringify(e)}; known: ${EVENTS.join(', ')}, or *`);
    const webhookId = randomUUID();
    const secret = `whsec_${randomBytes(32).toString('hex')}`;
    const encrypted = await w.encryptConfig(encKey, secret, w.webhookSecretAad(storeId, webhookId));
    sql.push(
      `INSERT INTO webhooks (id, store_id, url, encrypted_secret, enabled, events, created_at) VALUES (` +
        [sqlStr(webhookId), sqlStr(storeId), sqlStr(opts.webhookUrl), sqlStr(encrypted), '1', sqlStr(JSON.stringify([...new Set(events)])), sqlInt(now)].join(', ') +
        ');',
    );
    secrets.webhookSecret = secret;
    summary.webhookId = webhookId;
  }

  if (sql.length === 1) fail('nothing to provision');
  return { sql: sql.join('\n') + '\n', secrets, summary, inviteValidHours: opts.resetAccess ? 1 : 24, warnings: maxInvoiceSats > w.DEFAULT_MAX_INVOICE_SATS_CEILING ? [`--max-invoice-sats is above ${w.DEFAULT_MAX_INVOICE_SATS_CEILING} (1 BTC), the default ceiling for the API; raise MAX_INVOICE_SATS_CEILING to change it later through the API`] : [] };
}

const FLAGS = {
  '--email': 'email', '--user-id': 'userId', '--store-id': 'storeId', '--store-name': 'storeName', '--wallet': 'wallet',
  '--script-type': 'scriptType', '--webhook-url': 'webhookUrl', '--webhook-events': 'webhookEvents', '--permissions': 'permissions',
  '--api-key-label': 'apiKeyLabel', '--currency': 'currency', '--max-invoice-sats': 'maxInvoiceSats', '--required-confirmations': 'requiredConfirmations',
  '--expiration-minutes': 'expirationMinutes', '--wallet-gap-limit': 'walletGapLimit', '--network': 'network', '--role': 'role',
};

export function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--no-api-key') opts.noApiKey = true;
    else if (a === '--invite') opts.invite = true;
    else if (a === '--reset-access') opts.resetAccess = true;
    else if (a === '--enc-key' || a === '--wallet-enc-key') fail('the encryption key is read from the WALLET_ENC_KEY environment variable only (a flag would land in shell history)');
    else if (FLAGS[a]) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) fail(`${a} needs a value`);
      opts[FLAGS[a]] = v;
    } else fail(`unknown option ${a}; see --help`);
  }
  return opts;
}

async function main() {
  const argv = process.argv.slice(2);
  try {
    const opts = parseArgs(argv);
    if (opts.help || argv.length === 0) {
      const text = (await import('node:fs')).readFileSync(fileURLToPath(import.meta.url), 'utf8');
      process.stderr.write(text.split('\n').filter((l) => l.startsWith('//')).slice(1, 60).map((l) => l.replace(/^\/\/ ?/, '')).join('\n') + '\n');
      process.exit(opts.help ? 0 : 2);
    }
    const r = await buildProvision(opts);
    process.stdout.write(r.sql);
    const e = process.stderr;
    e.write('\n== Provisioning prepared. Nothing has been sent anywhere. ==\n');
    for (const [k, v] of Object.entries(r.summary)) e.write(`  ${k}: ${Array.isArray(v) ? v.join(', ') : v}\n`);
    for (const wmsg of r.warnings) e.write(`WARNING: ${wmsg}\n`);
    if (r.secrets.apiKey) e.write(`\nAPI KEY (shown once, store it now): ${r.secrets.apiKey}\n  use:  Authorization: token <key>\n`);
    if (r.secrets.webhookSecret) e.write(`\nWEBHOOK SECRET (shown once, give it to the receiver): ${r.secrets.webhookSecret}\n`);
    if (r.secrets.inviteLink) {
      e.write(`\nINVITE LINK (shown once, valid ${r.inviteValidHours} h from now, single use; send it to the user over a channel that is NOT their account mailbox):\n  ${r.secrets.inviteLink}\n`);
      e.write('  Opening it signs the user in; the dashboard then asks them to add a passkey.\n');
    } else if (!r.summary.apiKeyId && !r.summary.walletId) {
      e.write('\nNo invite link: set SESSION_PEPPER and PUBLIC_BASE_URL (the Worker values) in the environment, or pass --invite.\n');
    }
    if (r.summary.walletId) {
      e.write('\nIMPORTANT: this wallet account must be dedicated to this store. Never use it for another store, on another deployment, on staging or in BTCPay: they would hand out the same addresses, and one payment could settle two invoices.\n');
    }
    e.write('\nNext: review the SQL, then from apps/worker:\n  npx wrangler d1 execute opentill --remote --file provision.sql\n');
    if (r.summary.walletId) e.write(`Compare the first address with the merchant's wallet before taking payments: ${r.summary.firstAddress}\n`);
    e.write('Set the wallet gap limit in the merchant wallet to at least the store value, then create a dust invoice end to end.\n');
  } catch (err) {
    if (err instanceof ProvisionError) {
      process.stderr.write(`error: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
