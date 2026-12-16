// node --test scripts/preflight.test.mjs   (also run by `npm test`)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkRepo, parseEnvInterface, parseToml } from './preflight.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tmps = [];
after(() => tmps.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A copy of the files preflight reads, so a test can break one. */
function fixture(mutate = {}) {
  const root = mkdtempSync(join(tmpdir(), 'preflight-'));
  tmps.push(root);
  const w = join(root, 'apps/worker');
  mkdirSync(join(w, 'src'), { recursive: true });
  for (const f of ['wrangler.toml']) cpSync(join(repo, 'apps/worker', f), join(w, f));
  for (const f of ['env.ts', 'index.ts', 'webhook-consumer.ts']) cpSync(join(repo, 'apps/worker/src', f), join(w, 'src', f));
  cpSync(join(repo, 'apps/worker/migrations'), join(w, 'migrations'), { recursive: true });
  if (mutate.toml) writeFileSync(join(w, 'wrangler.toml'), mutate.toml(readFileSync(join(w, 'wrangler.toml'), 'utf8')));
  return { root, w };
}

const REAL = {
  '00000000-0000-0000-0000-000000000000': '4f9c1c0e-1111-4222-8333-944455556666',
  REPLACE_WITH_KV_NAMESPACE_ID: '0123456789abcdef0123456789abcdef',
  'https://pay.example.com': 'https://pay.shop.test',
  REPLACE_WITH_TURNSTILE_SITE_KEY: '0x4AAAAAAAexample',
};
const fillPlaceholders = (t) => Object.entries(REAL).reduce((s, [k, v]) => s.replace(k, v), t);
const errorsOf = (root) => checkRepo({ root }).errors;

describe('toml reader', () => {
  it('reads tables, arrays of tables, sub-tables and ignores comments', () => {
    const t = parseToml('a = "x # not a comment" # comment\n[[r]]\nname = "n"\n  [r.simple]\n  limit = 3\n[[r]]\nname = "m"\n[v]\nk = "v"\nl = ["a", "b"]\n');
    assert.equal(t.a, 'x # not a comment');
    assert.equal(t.r.length, 2);
    assert.equal(t.r[0].simple.limit, 3);
    assert.deepEqual(t.v.l, ['a', 'b']);
  });
});

describe('env.ts reader', () => {
  it('finds bindings, optionality and secrets', () => {
    const f = parseEnvInterface(readFileSync(join(repo, 'apps/worker/src/env.ts'), 'utf8'));
    const by = Object.fromEntries(f.map((x) => [x.name, x]));
    assert.equal(by.DB.type, 'D1Database');
    assert.equal(by.WALLET_ENC_KEY.secret, true);
    assert.equal(by.TURNSTILE_SECRET.secret, true);
    assert.equal(by.TURNSTILE_SECRET.optional, true);
    assert.equal(by.WEBHOOK_REDELIVER_RATE_LIMIT_PER_STORE.type, 'RateLimit');
    assert.equal(by.NETWORK.secret, false);
  });
});

describe('preflight on this repository', () => {
  it('flags exactly the placeholders and nothing else', () => {
    const errors = errorsOf(repo);
    assert.ok(errors.length >= 3, errors.join('\n'));
    for (const e of errors) assert.match(e, /placeholder left in config/);
    assert.ok(errors.some((e) => e.includes('database_id')));
    assert.ok(errors.some((e) => e.includes('REPLACE_WITH_KV_NAMESPACE_ID')));
    assert.ok(errors.some((e) => e.includes('TURNSTILE_SITE_KEY')));
  });

  it('exits non-zero from the command line', () => {
    const r = spawnSync(process.execPath, [join(repo, 'scripts/preflight.mjs')], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /preflight FAILED/);
  });

  it('passes once the placeholders are replaced', () => {
    const { root } = fixture({ toml: fillPlaceholders });
    assert.deepEqual(errorsOf(root), []);
  });
});

describe('preflight detects', () => {
  const ok = fillPlaceholders;
  const cases = [
    ['a missing binding', (t) => ok(t).replace('binding = "RATES"', 'binding = "RATES2"'), /binding RATES .* missing/],
    ['a missing rate limit', (t) => ok(t).replace('WEBHOOK_REDELIVER_RATE_LIMIT_PER_STORE', 'SOMETHING_ELSE'), /WEBHOOK_REDELIVER_RATE_LIMIT_PER_STORE .* missing/],
    ['a wrong dead-letter queue', (t) => ok(t).replace('dead_letter_queue = "opentill-webhooks-dlq"', 'dead_letter_queue = "other-dlq"'), /dead_letter_queue/],
    ['a missing dead-letter queue', (t) => ok(t).replace('dead_letter_queue = "opentill-webhooks-dlq"\n', ''), /dead_letter_queue/],
    ['a producer queue rename', (t) => ok(t).replace('queue = "opentill-webhooks"\n\n# Webhook', 'queue = "renamed"\n\n# Webhook'), /expected "opentill-webhooks"/],
    ['max_retries drift', (t) => ok(t).replace('max_retries = 10', 'max_retries = 3'), /max_retries is 3/],
    ['a secret placed in [vars]', (t) => `${ok(t)}\nWALLET_ENC_KEY = "abc"\n`, /secret WALLET_ENC_KEY is set in \[vars\]/],
    ['a missing required var', (t) => ok(t).replace(/^NETWORK = .*$/m, ''), /variable NETWORK/],
    ['a bad NETWORK', (t) => ok(t).replace('NETWORK = "mainnet"', 'NETWORK = "signet"'), /NETWORK must be/],
    ['a duplicate rate-limit namespace', (t) => ok(t).replace('namespace_id = "1004"', 'namespace_id = "1001"'), /share namespace_id 1001/],
    ['a bad rate-limit period', (t) => ok(t).replace(/period = 60/, 'period = 30'), /period must be 10 or 60/],
    ['a skipped DO migration tag', (t) => ok(t).replace('tag = "v2"', 'tag = "v4"'), /expected "v2"/],
    ['a missing cron', (t) => ok(t).replace(/crons = .*/, 'crons = []'), /no cron trigger/],
    ['a missing HEADER_CHAIN class migration', (t) => ok(t).replace('new_sqlite_classes = ["HeaderChainObject"]', 'new_sqlite_classes = []'), /HeaderChainObject .* no \[\[migrations\]\]/],
  ];
  for (const [name, mutate, re] of cases) {
    it(name, () => {
      const { root } = fixture({ toml: mutate });
      const errors = errorsOf(root);
      assert.ok(errors.some((e) => re.test(e)), `expected ${re}, got:\n${errors.join('\n')}`);
    });
  }

  it('a staging queue name, only when asked for', () => {
    const { root } = fixture({ toml: (t) => ok(t).replaceAll('opentill-webhooks', 'opentill-staging-webhooks') });
    assert.ok(errorsOf(root).some((e) => /expected "opentill-webhooks"/.test(e)));
    assert.deepEqual(checkRepo({ root, queue: 'opentill-staging-webhooks' }).errors, []);
  });

  it('a gap in the migrations', () => {
    const { root, w } = fixture({ toml: ok });
    unlinkSync(join(w, 'migrations/0004_wallet_change_requested_by.sql'));
    assert.ok(errorsOf(root).some((e) => /not contiguous: expected 0004 but found 0005/.test(e)));
  });

  it('a duplicate migration number', () => {
    const { root, w } = fixture({ toml: ok });
    writeFileSync(join(w, 'migrations/0009_other.sql'), '-- x\n');
    assert.ok(errorsOf(root).some((e) => /duplicate migration number 0009/.test(e)));
  });

  it('a missing Durable Object export', () => {
    const { root, w } = fixture({ toml: ok });
    const p = join(w, 'src/index.ts');
    writeFileSync(p, readFileSync(p, 'utf8').replace("export { HeaderChainObject } from './header-chain-object';", ''));
    assert.ok(errorsOf(root).some((e) => /HeaderChainObject is not exported/.test(e)));
  });
});

describe('launch controls config (REV-36)', () => {
  const set = (line) => errorsOf(fixture({ toml: (t) => fillPlaceholders(t).replace(/^MAINTENANCE = .*$/m, line) }).root);

  it('MAINTENANCE must be a recognised on or off value', () => {
    for (const v of ['"enabled"', '"tru"', '"2"', '"maintenance"', '1', 'true']) assert.ok(set(`MAINTENANCE = ${v}`).some((e) => /^MAINTENANCE must be/.test(e)), v);
    for (const v of ['"1"', '"true"', '"ON"', '" yes "', '"0"', '"false"', '"off"', '"No"', '""']) assert.deepEqual(set(`MAINTENANCE = ${v}`), [], v);
  });

  it('O-10: unsafe-but-accepted settings are errors', () => {
    const one = (mutate) => errorsOf(fixture({ toml: (t) => mutate(fillPlaceholders(t)) }).root);
    assert.ok(one((t) => t.replace(/^BLOCKSTREAM_URL = .*$/m, 'BLOCKSTREAM_URL = "https://Mempool.space/"')).some((e) => /MEMPOOL_URL and BLOCKSTREAM_URL are the same/.test(e)));
    assert.ok(one((t) => t.replace(/^enabled = true$/m, 'enabled = false')).some((e) => /observability/.test(e)));
    assert.ok(one((t) => t.replace('0x4AAAAAAAexample', '1x00000000000000000000AA')).some((e) => /Cloudflare test key/.test(e)));
    assert.deepEqual(one((t) => t.replace('0x4AAAAAAAexample', '1x00000000000000000000AA').replace('https://pay.shop.test', 'http://localhost:8787')), []);
    const budget = (v) => one((t) => t.replace(/^MAINTENANCE = .*$/m, `MAINTENANCE = "0"\nPROOF_TX_BUDGET = ${v}`));
    for (const v of ['"0"', '"51"', '"abc"', '"2.5"', '10']) assert.ok(budget(v).some((e) => /^PROOF_TX_BUDGET must be/.test(e)), v);
    for (const v of ['"1"', '"10"', '"50"']) assert.deepEqual(budget(v), [], v);
  });

  it('O-10: auth headers are secrets and may not sit in [vars]', () => {
    const e = set('MAINTENANCE = "0"\nMEMPOOL_AUTH_HEADER = "X-Key: abc"');
    assert.ok(e.some((x) => /secret MEMPOOL_AUTH_HEADER is set in \[vars\]/.test(x)));
  });

  it('a malformed MAX_INVOICE_SATS_CEILING is an error', () => {
    const ceiling = (v) => set(`MAINTENANCE = "0"\nMAX_INVOICE_SATS_CEILING = ${v}`);
    for (const v of ['"100_000"', '"100,000"', '"0.001"', '"1e6"', '"-1"', '"545"', '"0"', '"99999999999999999"', '100000']) {
      assert.ok(ceiling(v).some((e) => /^MAX_INVOICE_SATS_CEILING must be/.test(e)), v);
    }
    for (const v of ['"546"', '"100000"', '" 5000000 "', '""']) assert.deepEqual(ceiling(v), [], v);
  });
});

describe('merchant sign-in config (ADR 0011)', () => {
  it('the shipped config declares the four sign-in rate limits with unique namespaces and no new errors', () => {
    const { root } = fixture({ toml: fillPlaceholders });
    assert.deepEqual(errorsOf(root), []);
    const cfg = parseToml(readFileSync(join(repo, 'apps/worker/wrangler.toml'), 'utf8'));
    const names = cfg.ratelimits.map((r) => r.name);
    for (const n of ['AUTH_RATE_LIMIT_PER_IP', 'MAGIC_LINK_RATE_LIMIT_PER_EMAIL', 'SESSION_RATE_LIMIT_PER_USER', 'WALLET_RATE_LIMIT_PER_STORE']) assert.ok(names.includes(n), n);
    assert.equal(new Set(cfg.ratelimits.map((r) => r.namespace_id)).size, cfg.ratelimits.length);
  });

  it('an EMAIL binding needs EMAIL_FROM; the wallet kill switch must be a boolean', () => {
    const withEmail = fixture({ toml: (t) => fillPlaceholders(t).replace('# [[send_email]]\n# name = "EMAIL"', '[[send_email]]\nname = "EMAIL"') });
    assert.ok(errorsOf(withEmail.root).some((e) => /EMAIL_FROM/.test(e)));
    const ok = fixture({ toml: (t) => fillPlaceholders(t).replace('# [[send_email]]\n# name = "EMAIL"', '[[send_email]]\nname = "EMAIL"').replace('[vars]\n', '[vars]\nEMAIL_FROM = "Pay <no-reply@shop.test>"\n') });
    assert.deepEqual(errorsOf(ok.root), []);
    const bad = fixture({ toml: (t) => fillPlaceholders(t).replace('[vars]\n', '[vars]\nWALLET_CHANGE_REQUESTS_ENABLED = "maybe"\n') });
    assert.ok(errorsOf(bad.root).some((e) => /WALLET_CHANGE_REQUESTS_ENABLED/.test(e)));
  });

  it('NEW_FACTOR_HOLD_HOURS must be a number from 24 to 720 (LOGINFIX-01, -18)', () => {
    const set = (v) => fixture({ toml: (t) => fillPlaceholders(t).replace(/NEW_FACTOR_HOLD_HOURS = "72"/, `NEW_FACTOR_HOLD_HOURS = "${v}"`) });
    for (const v of ['23', '0', 'soon', '-5', '721', '100000']) assert.ok(errorsOf(set(v).root).some((e) => /NEW_FACTOR_HOLD_HOURS/.test(e)), v);
    for (const v of ['24', '72', '168', '720']) assert.deepEqual(errorsOf(set(v).root).filter((e) => /NEW_FACTOR_HOLD_HOURS/.test(e)), [], v);
    assert.ok(/NEW_FACTOR_HOLD_HOURS = "72"/.test(fillPlaceholders(readFileSync(join(repo, 'apps', 'worker', 'wrangler.toml'), 'utf8'))), 'the template sets it');
  });
});
