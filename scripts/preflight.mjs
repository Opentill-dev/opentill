#!/usr/bin/env node
// Deployment preflight (docs/deployment.md). Dependency-free; reads files only, never talks to Cloudflare.
//
//   node scripts/preflight.mjs                        # checks apps/worker/wrangler.toml
//   node scripts/preflight.mjs --config path/to.toml  # another config (e.g. a staging copy)
//   node scripts/preflight.mjs --config staging.toml --queue opentill-staging-webhooks
//   npm run preflight
//
// Checks:
//   1. placeholder ids left in the config (all-zero UUIDs, REPLACE_WITH_*, example.com URLs);
//   2. D1 migrations are numbered 0001.. without gaps or duplicates;
//   3. every binding declared in apps/worker/src/env.ts exists in the config with the right
//      kind (D1, KV, queue producer, Durable Object, rate limit, vars) and secrets are not in [vars];
//   4. queue names agree (producer, consumer, dead-letter queue) and max_retries matches
//      MAX_DELIVERY_ATTEMPTS - 1 in src/webhook-consumer.ts;
//   5. Durable Object classes are exported from src/index.ts and have contiguous migration tags;
//   6. rate-limit bindings have unique namespace_ids and a 10 or 60 second period; a cron trigger exists;
//   7. merchant sign-in (ADR 0011): the EMAIL binding has an EMAIL_FROM, the wallet kill switch and cooldown are sane;
//   8. launch controls: MAINTENANCE is a recognised on or off value, MAX_INVOICE_SATS_CEILING is readable;
//   9. safeguards (O-10): two distinct chain sources, observability on, no Turnstile test site key outside
//      localhost, PROOF_TX_BUDGET from 1 to 50.
//
// Exit code 0: no errors (warnings are printed). 1: at least one error. 2: usage error.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_QUEUE = 'opentill-webhooks';

/** What an optional secret turns on (printed with the reminder to set it). */
const SECRET_NOTES = {
  TURNSTILE_SECRET: 'optional in code, required for Turnstile-gated routes: checkout reveal and merchant sign-in',
  SESSION_PEPPER: 'optional in code, required for merchant sign-in: base64 of at least 32 random bytes (ADR 0011)',
  HEALTH_TOKEN: 'optional: unlocks the detail of /health/chain',
};
/** The dead-letter queue is always `<queue>-dlq`. */
export const dlqFor = (queue) => `${queue}-dlq`;

// ---------------------------------------------------------------------------------------------
// A small TOML reader: enough for wrangler.toml as it is written in this repo (tables, arrays of
// tables, strings, integers, booleans and one-line arrays). Not a general TOML parser.
// ---------------------------------------------------------------------------------------------

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseValue(raw, where) {
  const v = raw.trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) return JSON.parse(v);
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1);
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^[+-]?\d+$/.test(v)) return Number(v);
  if (v.startsWith('[') && v.endsWith(']')) {
    const inner = v.slice(1, -1).trim();
    if (inner === '') return [];
    const items = [];
    let depthQuote = null;
    let cur = '';
    for (const ch of inner) {
      if (depthQuote) {
        cur += ch;
        if (ch === depthQuote) depthQuote = null;
      } else if (ch === '"' || ch === "'") {
        depthQuote = ch;
        cur += ch;
      } else if (ch === ',') {
        if (cur.trim()) items.push(parseValue(cur, where));
        cur = '';
      } else cur += ch;
    }
    if (cur.trim()) items.push(parseValue(cur, where));
    return items;
  }
  throw new Error(`${where}: unsupported TOML value ${v}`);
}

/** @returns {Record<string, any>} */
export function parseToml(text) {
  const root = {};
  let target = root;
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const line = stripComment(lines[n]).trim();
    if (!line) continue;
    const where = `line ${n + 1}`;
    let m = /^\[\[\s*([A-Za-z0-9_.-]+)\s*\]\]$/.exec(line);
    if (m) {
      const path = m[1].split('.');
      let obj = root;
      for (const key of path.slice(0, -1)) {
        obj[key] ??= {};
        obj = Array.isArray(obj[key]) ? obj[key][obj[key].length - 1] : obj[key];
      }
      const last = path[path.length - 1];
      obj[last] ??= [];
      const entry = {};
      obj[last].push(entry);
      target = entry;
      continue;
    }
    m = /^\[\s*([A-Za-z0-9_.-]+)\s*\]$/.exec(line);
    if (m) {
      let obj = root;
      for (const key of m[1].split('.')) {
        obj[key] ??= {};
        obj = Array.isArray(obj[key]) ? obj[key][obj[key].length - 1] : obj[key];
      }
      target = obj;
      continue;
    }
    m = /^([A-Za-z0-9_-]+|"[^"]+")\s*=\s*(.+)$/.exec(line);
    if (!m) throw new Error(`${where}: cannot parse "${line}"`);
    target[m[1].replace(/^"|"$/g, '')] = parseValue(m[2], where);
  }
  return root;
}

// ---------------------------------------------------------------------------------------------
// Bindings declared by env.ts
// ---------------------------------------------------------------------------------------------

/** Fields of `interface Env` with their type, optionality and whether the doc comment says "Secret". */
export function parseEnvInterface(source) {
  const start = source.indexOf('export interface Env {');
  if (start === -1) throw new Error('cannot find "export interface Env" in env.ts');
  const body = source.slice(start).split('\n');
  const fields = [];
  let comment = [];
  for (const line of body.slice(1)) {
    if (/^}/.test(line)) break;
    const t = line.trim();
    if (t.startsWith('/**') || t.startsWith('*') || t.startsWith('//')) {
      if (t.startsWith('/**')) comment = [];
      comment.push(t);
      continue;
    }
    const m = /^(\w+)(\?)?:\s*(.+?);$/.exec(t);
    if (m) {
      fields.push({ name: m[1], optional: Boolean(m[2]), type: m[3], secret: /\bSecret:/i.test(comment.join(' ')) });
    }
    comment = [];
  }
  return fields;
}

function kindOf(type) {
  if (/^D1Database\b/.test(type)) return 'd1';
  if (/^KVNamespace\b/.test(type)) return 'kv';
  if (/^Queue\b/.test(type)) return 'queue';
  if (/^DurableObjectNamespace\b/.test(type)) return 'do';
  if (/^RateLimit\b/.test(type)) return 'ratelimit';
  return 'var';
}

const PLACEHOLDER_PATTERNS = [
  [/^0{8}-0{4}-0{4}-0{4}-0{12}$/, 'all-zero UUID'],
  [/REPLACE_WITH_/, 'REPLACE_WITH_ placeholder'],
  [/(^|[/.@])example\.(com|org|net)\b/i, 'example domain'],
];

function walkStrings(value, path, out) {
  if (typeof value === 'string') out.push([path, value]);
  else if (Array.isArray(value)) value.forEach((v, i) => walkStrings(v, `${path}[${i}]`, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walkStrings(v, path ? `${path}.${k}` : k, out);
}

/**
 * @param {{ root: string, configPath?: string, queue?: string }} opts `root` is the repository root; `queue` is
 * the expected webhook queue name (default opentill-webhooks; its dead-letter queue is `<queue>-dlq`).
 * @returns {{ errors: string[], warnings: string[], notes: string[] }}
 */
export function checkRepo({ root, configPath, queue = REQUIRED_QUEUE }) {
  const errors = [];
  const warnings = [];
  const notes = [];
  const workerDir = join(root, 'apps/worker');
  const cfgFile = configPath ? (isAbsolute(configPath) ? configPath : resolve(configPath)) : join(workerDir, 'wrangler.toml');
  const read = (p) => readFileSync(p, 'utf8');

  let cfg;
  try {
    cfg = parseToml(read(cfgFile));
  } catch (err) {
    errors.push(`cannot read ${cfgFile}: ${err.message}`);
    return { errors, warnings, notes };
  }
  notes.push(`config: ${cfgFile}`);

  // 1. Placeholders ----------------------------------------------------------------------------
  const strings = [];
  walkStrings(cfg, '', strings);
  for (const [path, value] of strings) {
    for (const [re, what] of PLACEHOLDER_PATTERNS) {
      if (re.test(value)) errors.push(`placeholder left in config: ${path} = "${value}" (${what}); replace it with your real value (docs/deployment.md, "Create the resources")`);
    }
  }

  // 2. D1 migrations ---------------------------------------------------------------------------
  const d1 = cfg.d1_databases ?? [];
  const migrationsDirName = d1[0]?.migrations_dir ?? 'migrations';
  const migrationsDir = join(dirname(cfgFile), migrationsDirName);
  if (!existsSync(migrationsDir)) {
    errors.push(`migrations directory not found: ${migrationsDir}`);
  } else {
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    const seen = new Map();
    let reportedGap = false;
    files.forEach((f, i) => {
      const m = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(f);
      if (!m) {
        errors.push(`migration file name must look like 0001_name.sql: ${f}`);
        return;
      }
      const num = Number(m[1]);
      if (seen.has(num)) {
        errors.push(`duplicate migration number ${m[1]}: ${seen.get(num)} and ${f}`);
        return;
      }
      seen.set(num, f);
      if (num !== seen.size && !reportedGap) {
        reportedGap = true;
        errors.push(`migrations are not contiguous: expected ${String(seen.size).padStart(4, '0')} but found ${f}`);
      }
    });
    if (files.length === 0) errors.push(`no .sql migrations in ${migrationsDir}`);
    else notes.push(`migrations: ${files.length} (${files[0]} .. ${files[files.length - 1]})`);
  }

  // 3. Bindings of env.ts -----------------------------------------------------------------------
  const envPath = join(workerDir, 'src/env.ts');
  let fields = [];
  try {
    fields = parseEnvInterface(read(envPath));
  } catch (err) {
    errors.push(err.message);
  }
  const vars = cfg.vars ?? {};
  const named = {
    d1: new Set(d1.map((b) => b.binding)),
    kv: new Set((cfg.kv_namespaces ?? []).map((b) => b.binding)),
    queue: new Set((cfg.queues?.producers ?? []).map((b) => b.binding)),
    do: new Set((cfg.durable_objects?.bindings ?? []).map((b) => b.name)),
    ratelimit: new Set((cfg.ratelimits ?? []).map((b) => b.name)),
  };
  const label = { d1: '[[d1_databases]]', kv: '[[kv_namespaces]]', queue: '[[queues.producers]]', do: '[[durable_objects.bindings]]', ratelimit: '[[ratelimits]]' };
  for (const f of fields) {
    const kind = kindOf(f.type);
    if (kind !== 'var') {
      // The optional rate limits are optional for the code (it degrades), not for a production deployment.
      // An optional KV cache (CHAIN_CACHE, REV-34) may stay unbound; it is only a cache of hash-checked immutable data.
      if (kind === 'kv' && f.optional && !named[kind].has(f.name)) {
        notes.push(`optional binding ${f.name} is not configured (no shared chain-data cache; see docs/launch-controls.md)`);
        continue;
      }
      if (!named[kind].has(f.name)) errors.push(`binding ${f.name} (env.ts: ${f.type}) is missing from ${label[kind]} in the config`);
      continue;
    }
    if (f.secret) {
      if (f.name in vars) errors.push(`secret ${f.name} is set in [vars]; remove it and use "wrangler secret put ${f.name}"`);
      notes.push(`secret to set with wrangler: ${f.name}${f.optional ? ` (${SECRET_NOTES[f.name] ?? 'optional in code'})` : ''}`);
    } else if (!f.optional && !(f.name in vars)) {
      errors.push(`variable ${f.name} (required in env.ts) is missing from [vars]`);
    }
  }
  const knownNames = new Set(fields.map((f) => f.name));
  for (const kind of Object.keys(named)) {
    for (const n of named[kind]) if (!knownNames.has(n)) warnings.push(`${label[kind]} binding ${n} is not declared in env.ts (unused or typo)`);
  }
  for (const k of Object.keys(vars)) if (!knownNames.has(k)) warnings.push(`[vars] ${k} is not declared in env.ts (unused or typo)`);

  // Email (ADR 0011): optional, but without it email sign-in, the wallet-change email fallback, owner alerts and
  // therefore wallet CHANGES from the dashboard are unavailable.
  const sendEmail = cfg.send_email ?? [];
  if (!sendEmail.some((b) => b.name === 'EMAIL')) {
    notes.push('no [[send_email]] binding named EMAIL: email sign-in links, owner alerts and wallet changes from the dashboard are off (passkey sign-in and first wallet connect work); see docs/deployment.md, "Email"');
  } else if (typeof vars.EMAIL_FROM !== 'string' || !vars.EMAIL_FROM.includes('@')) {
    errors.push('the EMAIL binding is configured but EMAIL_FROM is not set in [vars] (a sender on a domain onboarded to Cloudflare Email Service)');
  }
  if (vars.WALLET_CHANGE_REQUESTS_ENABLED !== undefined && !/^(true|false|1|0|on|off|yes|no)$/i.test(String(vars.WALLET_CHANGE_REQUESTS_ENABLED))) {
    errors.push(`WALLET_CHANGE_REQUESTS_ENABLED must be "true" or "false", got "${vars.WALLET_CHANGE_REQUESTS_ENABLED}"`);
  }
  if (vars.STORE_CREATION_ENABLED !== undefined && !/^(true|false|1|0|on|off|yes|no)$/i.test(String(vars.STORE_CREATION_ENABLED))) {
    errors.push(`STORE_CREATION_ENABLED must be "true" or "false", got "${vars.STORE_CREATION_ENABLED}"`);
  }
  if (vars.NEW_FACTOR_HOLD_HOURS !== undefined && Number(vars.NEW_FACTOR_HOLD_HOURS) > 720) {
    errors.push(`NEW_FACTOR_HOLD_HOURS is capped at 720 (30 days); got "${vars.NEW_FACTOR_HOLD_HOURS}", which would be silently cut to 720`);
  }
  if (vars.NEW_FACTOR_HOLD_HOURS !== undefined && !(Number(vars.NEW_FACTOR_HOLD_HOURS) >= 24)) {
    errors.push(`NEW_FACTOR_HOLD_HOURS must be a number of at least 24 (hours a new passkey or recovery-code set cannot confirm a wallet change), got "${vars.NEW_FACTOR_HOLD_HOURS}"`);
  }
  if (vars.WALLET_CHANGE_COOLDOWN_HOURS !== undefined && !(Number(vars.WALLET_CHANGE_COOLDOWN_HOURS) >= 24)) {
    warnings.push(`WALLET_CHANGE_COOLDOWN_HOURS is "${vars.WALLET_CHANGE_COOLDOWN_HOURS}": below 24 the code uses 24 hours (ADDR-01)`);
  }

  // Launch controls (REV-36), with the same rules as src/launch-controls.ts. A number or boolean is refused too:
  // the code reads these as strings.
  if (vars.MAINTENANCE !== undefined && !(typeof vars.MAINTENANCE === 'string' && /^(|1|true|on|yes|0|false|off|no)$/i.test(vars.MAINTENANCE.trim()))) {
    errors.push(`MAINTENANCE must be "1", "true", "on" or "yes" (on), or "0", "false", "off" or "no" (off); got ${JSON.stringify(vars.MAINTENANCE)}, which the code treats as on (fail closed)`);
  }
  const ceiling = vars.MAX_INVOICE_SATS_CEILING;
  if (ceiling !== undefined && !(typeof ceiling === 'string' && (ceiling.trim() === '' || (/^\d{1,16}$/.test(ceiling.trim()) && Number.isSafeInteger(Number(ceiling)) && Number(ceiling) >= 546)))) {
    errors.push(`MAX_INVOICE_SATS_CEILING must be a quoted whole number of satoshis, at least 546, digits only (no "_" or ","); got ${JSON.stringify(ceiling)}, with which no invoice above 546 sats can be created`);
  }

  if (vars.NETWORK !== undefined && vars.NETWORK !== 'mainnet' && vars.NETWORK !== 'testnet') {
    errors.push(`NETWORK must be "mainnet" or "testnet" (anything else is treated as mainnet by the code), got "${vars.NETWORK}"`);
  }
  if (vars.NETWORK === 'testnet') warnings.push('NETWORK = "testnet": no anchored header chain on testnet or signet (ADR 0010); never use this configuration with real value');
  if (typeof vars.PUBLIC_BASE_URL === 'string' && !/^https:\/\//.test(vars.PUBLIC_BASE_URL) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(vars.PUBLIC_BASE_URL)) {
    errors.push(`PUBLIC_BASE_URL must be an https:// URL (it is the Turnstile hostname and the checkout link base), got "${vars.PUBLIC_BASE_URL}"`);
  }
  if (vars.HEADER_SYNC_BATCH !== undefined) {
    const n = Number(vars.HEADER_SYNC_BATCH);
    if (!Number.isInteger(n) || n < 1 || n > 200) errors.push(`HEADER_SYNC_BATCH must be an integer from 1 to 200, got "${vars.HEADER_SYNC_BATCH}"`);
  }
  // O-10: configurations the code accepts silently but that remove a safeguard.
  const origin = (u) => String(u ?? '').trim().replace(/\/+$/, '').toLowerCase();
  if (vars.RATES_URL !== undefined && !/^https:\/\/[^\s/]+/.test(String(vars.RATES_URL))) {
    errors.push(`RATES_URL must be an https URL of a mempool instance with a price feed, got "${vars.RATES_URL}"`);
  }
  if (typeof vars.MEMPOOL_URL === 'string' && origin(vars.MEMPOOL_URL) !== '' && origin(vars.MEMPOOL_URL) === origin(vars.BLOCKSTREAM_URL)) {
    errors.push(`MEMPOOL_URL and BLOCKSTREAM_URL are the same ("${vars.MEMPOOL_URL}"): payments are cross-checked against two independent chain sources, so one source would confirm itself`);
  }
  if (cfg.observability?.enabled !== true) {
    errors.push('[observability] enabled must be true: without it the security log lines (sign-in, wallet change, key health) are not kept');
  }
  const local = typeof vars.PUBLIC_BASE_URL === 'string' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(vars.PUBLIC_BASE_URL);
  if (typeof vars.TURNSTILE_SITE_KEY === 'string' && /^[123]x0{20,}[A-Z]{2}$/.test(vars.TURNSTILE_SITE_KEY.trim()) && !local) {
    errors.push(`TURNSTILE_SITE_KEY is a Cloudflare test key ("${vars.TURNSTILE_SITE_KEY}"), which every visitor passes; use the site key of your widget`);
  }
  if (vars.PROOF_TX_BUDGET !== undefined && !(typeof vars.PROOF_TX_BUDGET === 'string' && /^\d+$/.test(vars.PROOF_TX_BUDGET.trim()) && Number(vars.PROOF_TX_BUDGET) >= 1 && Number(vars.PROOF_TX_BUDGET) <= 50)) {
    errors.push(`PROOF_TX_BUDGET must be a quoted whole number from 1 to 50; got ${JSON.stringify(vars.PROOF_TX_BUDGET)}, which the code would clamp or replace with 10`);
  }
  if (vars.HEADER_CHAIN_RESET !== undefined && String(vars.HEADER_CHAIN_RESET).trim() !== '') {
    warnings.push(`HEADER_CHAIN_RESET is set ("${vars.HEADER_CHAIN_RESET}"): the header chain resets to its checkpoint when this value changes. Leave it unset except for a deliberate recovery (ADR 0010)`);
  }

  // 4. Queues -----------------------------------------------------------------------------------
  const producers = cfg.queues?.producers ?? [];
  const consumers = cfg.queues?.consumers ?? [];
  const hooksProducer = producers.find((p) => p.binding === 'WEBHOOKS');
  const dlq = dlqFor(queue);
  if (!hooksProducer) errors.push('no [[queues.producers]] with binding = "WEBHOOKS"');
  else if (hooksProducer.queue !== queue) errors.push(`WEBHOOKS producer queue is "${hooksProducer.queue}", expected "${queue}"${queue === REQUIRED_QUEUE ? '' : ' (from --queue)'}`);
  const consumer = consumers.find((c) => c.queue === (hooksProducer?.queue ?? queue));
  if (!consumer) {
    errors.push(`no [[queues.consumers]] for queue "${hooksProducer?.queue ?? queue}"; the worker must consume what it produces`);
  } else {
    if (consumer.dead_letter_queue !== dlq) errors.push(`consumer of "${consumer.queue}" must set dead_letter_queue = "${dlq}", got ${JSON.stringify(consumer.dead_letter_queue ?? null)}`);
    try {
      const m = /export const MAX_DELIVERY_ATTEMPTS = (\d+);/.exec(read(join(workerDir, 'src/webhook-consumer.ts')));
      if (!m) warnings.push('cannot find MAX_DELIVERY_ATTEMPTS in src/webhook-consumer.ts; max_retries not cross-checked');
      else if (consumer.max_retries !== Number(m[1]) - 1) errors.push(`consumer max_retries is ${consumer.max_retries} but MAX_DELIVERY_ATTEMPTS - 1 is ${Number(m[1]) - 1} (src/webhook-consumer.ts); failed deliveries would be recorded on the wrong attempt`);
    } catch (err) {
      warnings.push(`cannot read webhook-consumer.ts: ${err.message}`);
    }
  }
  for (const c of consumers) if (c.queue === c.dead_letter_queue) errors.push(`queue "${c.queue}" is its own dead-letter queue`);

  // 5. Durable Objects --------------------------------------------------------------------------
  let indexSrc = '';
  try {
    indexSrc = read(join(workerDir, 'src/index.ts'));
  } catch (err) {
    errors.push(`cannot read src/index.ts: ${err.message}`);
  }
  const migrations = cfg.migrations ?? [];
  const classesInMigrations = new Set();
  migrations.forEach((mig, i) => {
    if (mig.tag !== `v${i + 1}`) errors.push(`Durable Object migration #${i + 1} has tag "${mig.tag}", expected "v${i + 1}" (tags v1..vN in order; never edit or reorder applied ones)`);
    for (const k of ['new_sqlite_classes', 'new_classes']) for (const c of mig[k] ?? []) classesInMigrations.add(c);
  });
  for (const b of cfg.durable_objects?.bindings ?? []) {
    if (!classesInMigrations.has(b.class_name)) errors.push(`Durable Object class ${b.class_name} (binding ${b.name}) has no [[migrations]] entry with new_sqlite_classes`);
    if (indexSrc && !new RegExp(`export\\s*\\{[^}]*\\b${b.class_name}\\b[^}]*\\}\\s*from|export\\s+class\\s+${b.class_name}\\b`).test(indexSrc)) {
      errors.push(`Durable Object class ${b.class_name} is not exported from src/index.ts`);
    }
  }
  if (cfg.main && !existsSync(join(dirname(cfgFile), cfg.main))) errors.push(`main = "${cfg.main}" does not exist relative to the config`);

  // 6. Rate limits and cron ---------------------------------------------------------------------
  const ids = new Map();
  for (const r of cfg.ratelimits ?? []) {
    if (!/^[1-9]\d*$/.test(String(r.namespace_id ?? ''))) errors.push(`rate limit ${r.name}: namespace_id must be a positive integer (as a string), got ${JSON.stringify(r.namespace_id ?? null)}`);
    else if (ids.has(r.namespace_id)) errors.push(`rate limits ${ids.get(r.namespace_id)} and ${r.name} share namespace_id ${r.namespace_id} (they would share counters)`);
    else ids.set(r.namespace_id, r.name);
    const s = r.simple;
    if (!s || !Number.isInteger(s.limit) || s.limit < 1) errors.push(`rate limit ${r.name}: simple.limit must be a positive integer`);
    if (!s || (s.period !== 10 && s.period !== 60)) errors.push(`rate limit ${r.name}: simple.period must be 10 or 60 (seconds), got ${s?.period}`);
  }
  if (!(cfg.triggers?.crons ?? []).length) errors.push('no cron trigger in [triggers]: rates, the reconciler and the header-chain alarm are driven by it');

  return { errors, warnings, notes };
}

// ---------------------------------------------------------------------------------------------

function main(argv) {
  let configPath;
  let queue;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1]) configPath = argv[++i];
    else if (argv[i] === '--queue' && argv[i + 1]) queue = argv[++i];
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('usage: node scripts/preflight.mjs [--config path/to/wrangler.toml] [--queue webhook-queue-name]');
      return 0;
    } else {
      console.error(`unknown argument: ${argv[i]}`);
      return 2;
    }
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const { errors, warnings, notes } = checkRepo({ root, ...(configPath ? { configPath } : {}), ...(queue ? { queue } : {}) });
  for (const n of notes) console.log(`info  ${n}`);
  for (const w of warnings) console.log(`warn  ${w}`);
  for (const e of errors) console.log(`ERROR ${e}`);
  console.log(errors.length ? `\npreflight FAILED: ${errors.length} error(s), ${warnings.length} warning(s)` : `\npreflight passed (${warnings.length} warning(s)). Preflight reads files only; it does not prove the Cloudflare resources exist.`);
  return errors.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
