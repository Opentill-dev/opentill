#!/usr/bin/env node
// Applies the migrations with wrangler to a LOCAL D1 (workerd), which refuses SQL that node:sqlite accepts
// (final audit M-01: a TEMP table). Twice: all at once on an empty database, and on one that already holds
// rows from the first migrations. Nothing remote is touched.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'apps', 'worker', 'migrations');
const files = readdirSync(source).filter((f) => f.endsWith('.sql')).sort();
const wrangler = join(root, 'node_modules', '.bin', 'wrangler');

// Valid from 0001 on; the migrations after the seed point run over these rows.
const SEED = `
INSERT INTO users (id, email, created_at) VALUES ('u1', 'a@example.com', 0);
INSERT INTO stores (id, owner_user_id, name, created_at) VALUES ('s1', 'u1', 'Shop', 0);
INSERT INTO wallets (id, store_id, kind, encrypted_config, created_at) VALUES ('w1', 's1', 'onchain', 'x', 0);
INSERT INTO invoices (id, store_id, wallet_id, amount, currency, amount_sats, derivation_index, address, created_at, expires_at, updated_at)
VALUES ('i1', 's1', 'w1', '1', 'BTC', 100000000, 0, 'bc1qexample', 0, 0, 0);
`;

function check(label, seedAfter) {
  const dir = mkdtempSync(join(tmpdir(), 'd1check-'));
  try {
    mkdirSync(join(dir, 'migrations'));
    writeFileSync(
      join(dir, 'wrangler.toml'),
      'name = "d1check"\ncompatibility_date = "2026-01-01"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "d1check"\ndatabase_id = "d1check"\n',
    );
    const run = (...args) =>
      execFileSync(wrangler, ['d1', ...args, '--local', '--persist-to', join(dir, 'state')], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
      });
    const add = (list) => list.forEach((f) => copyFileSync(join(source, f), join(dir, 'migrations', f)));
    if (seedAfter) {
      add(files.filter((f) => f <= seedAfter));
      run('migrations', 'apply', 'DB');
      writeFileSync(join(dir, 'seed.sql'), SEED);
      run('execute', 'DB', '--file', 'seed.sql');
    }
    add(files);
    run('migrations', 'apply', 'DB');
    const out = run('execute', 'DB', '--json', '--command', "SELECT name FROM d1_migrations ORDER BY name");
    const applied = JSON.parse(out.slice(out.indexOf('[')))[0].results.map((r) => r.name);
    const missing = files.filter((f) => !applied.includes(f));
    if (missing.length) throw new Error(`not applied: ${missing.join(', ')}`);
    console.log(`ok    ${label}: ${applied.length} migrations applied`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  check('empty database', undefined);
  // 0010 is the last file before the one that rewrites invoice rows and indexes (0011).
  check('populated database (rows added after 0010)', files.find((f) => f.startsWith('0010_')));
} catch (err) {
  console.error(`FAIL  ${err.stdout ?? ''}${err.stderr ?? ''}${err.message}`);
  process.exit(1);
}
