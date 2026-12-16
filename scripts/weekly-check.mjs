#!/usr/bin/env node
// The weekly checks that need no AI and no secrets. Run from a clean checkout of main after `npm ci`:
//
//   node scripts/weekly-check.mjs https://pay.example.com [report-file]
//
// Dependency advisories, the committed checkpoint against both chain sources, and the public health routes.
// Exits 1 when anything needs a look.
import { execSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const [base, reportFile] = process.argv.slice(2);
if (!base?.startsWith('https://')) {
  console.error('usage: node scripts/weekly-check.mjs https://your-host [report-file]');
  process.exit(2);
}

const lines = [`Opentill weekly check, ${new Date().toISOString()}`];
let problems = 0;
const record = (ok, what, detail = '') => {
  if (!ok) problems++;
  lines.push(`${ok ? 'ok  ' : 'LOOK'} ${what}${detail ? `\n${detail}` : ''}`);
};
const run = (what, command) => {
  try {
    execSync(command, { stdio: 'pipe', timeout: 300_000 });
    record(true, what);
  } catch (err) {
    const output = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim() || err.message;
    record(false, what, output.split('\n').slice(-25).join('\n'));
  }
};

run('dependencies shipped to production (npm audit)', 'npm audit --omit=dev');
// Build and test tooling is not deployed: listed so it is seen, but it does not by itself fail the check.
try {
  execSync('npm audit --audit-level=high', { stdio: 'pipe', timeout: 300_000 });
  lines.push('ok   development tooling (npm audit)');
} catch (err) {
  const summary = `${err.stdout ?? ''}`.trim().split('\n').filter((l) => /vulnerabilit/i.test(l)).pop();
  lines.push(`note development tooling has advisories: ${summary ?? 'run npm audit'}`);
}
run('mainnet checkpoint matches both sources', 'node scripts/verify-checkpoint.mjs');
for (const route of ['chain', 'sources', 'webhooks', 'config']) {
  const url = `${base.replace(/\/+$/, '')}/health/${route}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    // The body too: a 200 from a catch-all page is not an answer from the health route.
    const ok = res.status === 200 && (await res.json().catch(() => null))?.alert === false;
    record(ok, `/health/${route}`, ok ? '' : res.status === 200 ? 'no "alert":false in the answer' : `HTTP ${res.status}`);
  } catch (err) {
    record(false, `/health/${route}`, err.message);
  }
}
lines.push(problems ? `${problems} item(s) need a look.` : 'All clear.', '');
const report = lines.join('\n');
console.log(report);
if (reportFile) appendFileSync(reportFile, `${report}\n`);
process.exit(problems ? 1 : 0);
