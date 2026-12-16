#!/usr/bin/env node
// WALLET_ENC_KEY rotation (final audit O-12; docs/operations.md, "WALLET_ENC_KEY rotation").
//
// Re-encrypts every ciphertext the Worker keeps under WALLET_ENC_KEY with a new key, offline, and prints the SQL that
// swaps them in. Nothing here talks to Cloudflare: you export the rows, run this, review the SQL, apply it.
//
//   1. Set MAINTENANCE="1" and WALLET_CHANGE_REQUESTS_ENABLED="false", deploy.
//   2. Export the rows (from apps/worker):
//        npx wrangler d1 execute opentill --remote --json --command "$(node ../../scripts/rotate-wallet-key.mjs --query)" > rows.json
//   3. OLD_WALLET_ENC_KEY=... NEW_WALLET_ENC_KEY=... node ../../scripts/rotate-wallet-key.mjs rows.json > rotate.sql
//   4. npx wrangler d1 execute opentill --remote --file rotate.sql
//      then at once: npx wrangler secret put WALLET_ENC_KEY (the new key).
//   5. Export again (step 2, to rows-after.json) and NEW_WALLET_ENC_KEY=... node ../../scripts/rotate-wallet-key.mjs --verify rows-after.json
//      must report every row (GET /health/config only checks the newest wallet).
//   6. Back up the new key offline, clear MAINTENANCE and WALLET_CHANGE_REQUESTS_ENABLED, deploy.
//
// Each UPDATE only applies if the row still holds the ciphertext that was exported, so a row changed in between is
// left alone (and then fails to decrypt with the new key: --verify shows it). The audit row records the rows the SQL
// covers, not that each UPDATE applied: --verify is the proof. The script refuses to print
// anything if a single row does not decrypt with the old key. Keys are read from the environment, never arguments.
import { webcrypto as crypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** Every ciphertext under WALLET_ENC_KEY: table, column, and the AAD the Worker binds it to (apps/worker/src/env.ts). */
export const TARGETS = [
  { table: 'wallets', column: 'encrypted_config' },
  { table: 'wallet_change_requests', column: 'encrypted_config' },
  { table: 'webhooks', column: 'encrypted_secret' },
];
const aad = (t, storeId, id) => `${storeId}|${t.table}.${t.column}|${id}`;

export const QUERY = TARGETS.map((t) => `SELECT '${t.table}' AS t, id, store_id, ${t.column} AS ct FROM ${t.table}`).join(' UNION ALL ');

const b64 = {
  encode: (bytes) => Buffer.from(bytes).toString('base64'),
  decode: (s) => new Uint8Array(Buffer.from(s, 'base64')),
};

async function importKey(secretB64, name) {
  const raw = b64.decode(secretB64 ?? '');
  if (raw.length !== 32 || b64.encode(raw) !== secretB64) throw new Error(`${name} must be 32 bytes of base64`);
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function decrypt(key, blob, ad) {
  const [v, iv, ct] = String(blob).split(':');
  if (v !== 'v1' || !iv || !ct) throw new Error('unsupported ciphertext format');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64.decode(iv), additionalData: new TextEncoder().encode(ad) }, key, b64.decode(ct));
  return new Uint8Array(pt);
}

async function encrypt(key, plaintext, ad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(ad) }, key, plaintext);
  return `v1:${b64.encode(iv)}:${b64.encode(new Uint8Array(ct))}`;
}

const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** Rows as `wrangler d1 execute --json` prints them ([{ results: [...] }]) or a plain array of rows. */
export function parseRows(json) {
  const data = typeof json === 'string' ? JSON.parse(json) : json;
  const rows = Array.isArray(data) && data.length > 0 && Array.isArray(data[0]?.results) ? data.flatMap((d) => d.results) : data;
  if (!Array.isArray(rows)) throw new Error('expected the JSON output of wrangler d1 execute --json');
  return rows;
}

/** The rotation SQL for `rows`. Throws, printing nothing, if the keys are bad or any row does not decrypt. */
export async function rotationSql(rows, oldKeyB64, newKeyB64, now = Date.now()) {
  const oldKey = await importKey(oldKeyB64, 'OLD_WALLET_ENC_KEY');
  const newKey = await importKey(newKeyB64, 'NEW_WALLET_ENC_KEY');
  if (oldKeyB64 === newKeyB64) throw new Error('NEW_WALLET_ENC_KEY is the same as OLD_WALLET_ENC_KEY');
  const sql = [`-- WALLET_ENC_KEY rotation, generated ${new Date(now).toISOString()}. Contains no secret in the clear.`];
  const counts = {};
  const failed = [];
  for (const r of rows) {
    const t = TARGETS.find((x) => x.table === r.t);
    if (!t) throw new Error(`unknown table ${r.t}`);
    const ad = aad(t, r.store_id, r.id);
    let pt;
    try {
      pt = await decrypt(oldKey, r.ct, ad);
    } catch {
      failed.push(`${r.t} ${r.id}`);
      continue;
    }
    const next = await encrypt(newKey, pt, ad);
    await decrypt(newKey, next, ad); // round trip before printing
    sql.push(`UPDATE ${t.table} SET ${t.column} = ${sqlStr(next)} WHERE id = ${sqlStr(r.id)} AND store_id = ${sqlStr(r.store_id)} AND ${t.column} = ${sqlStr(r.ct)};`);
    counts[t.table] = (counts[t.table] ?? 0) + 1;
  }
  if (failed.length > 0) throw new Error(`${failed.length} row(s) do not decrypt with OLD_WALLET_ENC_KEY (wrong key?): ${failed.slice(0, 5).join(', ')}`);
  sql.push(`INSERT INTO audit_log (at, action, detail) VALUES (${now}, 'operator_wallet_key_rotated', ${sqlStr(JSON.stringify({ by: 'rotate-wallet-key.mjs', ...counts }))});`);
  return { sql: sql.join('\n') + '\n', counts };
}

/**
 * After the swap: every row decrypts with the new key? Returns the rows that do not (empty when the rotation is
 * complete). Run on a fresh export: the guarded UPDATEs skip a row that changed in between, and only this shows it.
 */
export async function verifyRows(rows, keyB64) {
  const key = await importKey(keyB64, 'NEW_WALLET_ENC_KEY');
  const bad = [];
  for (const r of rows) {
    const t = TARGETS.find((x) => x.table === r.t);
    try {
      if (!t) throw new Error('unknown table');
      await decrypt(key, r.ct, aad(t, r.store_id, r.id));
    } catch {
      bad.push(`${r.t} ${r.id}`);
    }
  }
  return bad;
}

async function main(argv) {
  if (argv.includes('--query')) return void process.stdout.write(QUERY + '\n');
  if (argv.includes('--verify')) {
    const rows = parseRows(await readFile(argv.find((a) => !a.startsWith('-')), 'utf8'));
    const bad = await verifyRows(rows, process.env.NEW_WALLET_ENC_KEY);
    if (bad.length > 0) throw new Error(`${bad.length} of ${rows.length} row(s) do not decrypt with NEW_WALLET_ENC_KEY: ${bad.slice(0, 10).join(', ')}`);
    return void process.stderr.write(`verified: all ${rows.length} row(s) decrypt with the new key\n`);
  }
  const file = argv.find((a) => !a.startsWith('-'));
  if (!file || argv.includes('--help')) {
    process.stderr.write('usage: OLD_WALLET_ENC_KEY=... NEW_WALLET_ENC_KEY=... node scripts/rotate-wallet-key.mjs rows.json > rotate.sql\n       node scripts/rotate-wallet-key.mjs --query\n');
    process.exit(file ? 0 : 2);
  }
  const { sql, counts } = await rotationSql(parseRows(await readFile(file, 'utf8')), process.env.OLD_WALLET_ENC_KEY, process.env.NEW_WALLET_ENC_KEY);
  process.stdout.write(sql);
  process.stderr.write(`re-encrypted: ${JSON.stringify(counts)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`rotate-wallet-key: ${e.message}\n`);
    process.exit(1);
  });
}
