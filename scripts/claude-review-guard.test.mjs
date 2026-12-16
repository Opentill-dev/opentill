import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defang, denyReason, redact } from './claude-review-guard.mjs';

const root = mkdtempSync(join(tmpdir(), 'review-guard-'));
mkdirSync(join(root, 'src'));
writeFileSync(join(root, 'src', 'a.ts'), 'x');
const outside = mkdtempSync(join(tmpdir(), 'review-outside-'));
writeFileSync(join(outside, 'secret'), 'hunter2');
symlinkSync(outside, join(root, 'escape'));
symlinkSync(join(outside, 'secret'), join(root, 'src', 'link'));

test('reads inside the checkout are allowed', () => {
  assert.equal(denyReason(root, 'Read', { file_path: join(root, 'src', 'a.ts') }), null);
  assert.equal(denyReason(root, 'Read', { file_path: 'src/a.ts' }), null);
  assert.equal(denyReason(root, 'Grep', { pattern: 'token', path: '.' }), null);
  assert.equal(denyReason(root, 'Grep', { pattern: 'token', glob: '**/*.ts' }), null);
  assert.equal(denyReason(root, 'Glob', { pattern: 'src/**/*.ts' }), null);
  assert.equal(denyReason(root, 'Read', { file_path: 'src/not-there-yet.ts' }), null);
});

test('paths outside the checkout are refused', () => {
  for (const p of ['/etc/passwd', '/proc/self/environ', '../outside', 'src/../../x', join(root, '..', 'x'), '~/.ssh/id_rsa']) {
    assert.match(denyReason(root, 'Read', { file_path: p }) ?? '', /inside the checkout/, p);
  }
  assert.match(denyReason(root, 'Grep', { pattern: 'a', path: '/' }) ?? '', /inside the checkout/);
});

test('a symlink that leaves the checkout is refused', () => {
  assert.match(denyReason(root, 'Read', { file_path: join(root, 'src', 'link') }) ?? '', /inside the checkout/);
  assert.match(denyReason(root, 'Read', { file_path: 'escape/secret' }) ?? '', /inside the checkout/);
  assert.match(denyReason(root, 'Grep', { pattern: 'a', path: 'escape' }) ?? '', /inside the checkout/);
});

test('globs must be relative and stay inside', () => {
  for (const g of ['/proc/*/environ', '../**', 'src/../../*', '~/*']) {
    assert.match(denyReason(root, 'Glob', { pattern: g }) ?? '', /glob/, g);
  }
  assert.match(denyReason(root, 'Grep', { pattern: 'a', glob: '/etc/*' }) ?? '', /glob/);
  // Grep's pattern is a regular expression, not a path, so a slash in it is fine.
  assert.equal(denyReason(root, 'Grep', { pattern: '/etc/passwd' }), null);
});

test('.git is off limits', () => {
  assert.match(denyReason(root, 'Read', { file_path: '.git/config' }) ?? '', /\.git/);
  assert.match(denyReason(root, 'Glob', { pattern: '.git/**' }) ?? '', /\.git/);
});

test('only the read-only tools exist', () => {
  for (const tool of ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Task', 'NotebookEdit', 'mcp__x__y']) {
    assert.match(denyReason(root, tool, {}) ?? '', /not available/, tool);
  }
  assert.match(denyReason(root, 'Read', null) ?? '', /object/);
  assert.match(denyReason(root, 'Read', { file_path: 5 }) ?? '', /text/);
});

test('redact removes exact secrets and token shapes', () => {
  const key = 'sk-ant-api03-abcdefghijklmnop';
  assert.equal(redact(`key ${key} here`, [key]), 'key [redacted] here');
  assert.equal(redact('x sk-ant-api03-zzzzzzzzzzzz y'), 'x [redacted] y');
  assert.equal(redact('t ghp_abcdefghijklmnopqrstuvwxyz0123 u'), 't [redacted] u');
  assert.equal(redact('t github_pat_abcdefghijklmnopqrstuvwxyz t'), 't [redacted] t');
  assert.equal(redact('plain text', ['short']), 'plain text'); // too short to be a secret: not replaced
  assert.equal(redact('nothing to hide', [undefined, '']), 'nothing to hide');
});

test('defang stops @mentions', () => {
  assert.notEqual(defang('ping @someone'), 'ping @someone');
  assert.equal(defang('mail me at a@ b'), 'mail me at a@ b');
  assert.equal(defang('ping @someone').replace('​', ''), 'ping @someone');
});
