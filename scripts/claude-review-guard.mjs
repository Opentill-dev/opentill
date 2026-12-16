// Safety checks for scripts/claude-review.mjs. The reviewer reads a pull request's files, so it must
// never be able to read anything outside that checkout (the runner's environment, tokens, other jobs)
// and must never repeat a secret in the comment it posts. Pure functions, tested in
// scripts/claude-review-guard.test.mjs.
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

// The only tools the reviewer gets. None of them can change a file or run a command.
export const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'];

const hasDotDot = (p) => p.split(/[\\/]+/).includes('..');
const touchesGit = (p) => p.split(/[\\/]+/).includes('.git');

// Returns null when the call is fine, otherwise a short reason (never contains the input).
export function denyReason(root, toolName, input) {
  if (!READ_ONLY_TOOLS.includes(toolName)) return `the ${String(toolName).slice(0, 40)} tool is not available in a review`;
  if (!input || typeof input !== 'object') return 'tool input is not an object';
  const rootReal = realpathSync(root);
  const inside = (p) => {
    const lexical = resolve(rootReal, p);
    let real = lexical;
    try {
      real = realpathSync(lexical); // follows symlinks: a link that points out of the checkout is outside
    } catch {
      /* does not exist: the lexical path decides */
    }
    return real === rootReal || real.startsWith(rootReal + sep);
  };
  // Paths the tool will open or search in.
  for (const key of ['file_path', 'path', 'notebook_path']) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return `${key} must be text`;
    if (touchesGit(value)) return `${key} must not point into .git`;
    // A tool may expand "~" to the home directory, which is outside the checkout.
    if (value.startsWith('~') || !inside(value)) return `${key} must stay inside the checkout`;
  }
  // Glob patterns and Grep's glob filter are matched against paths: no absolute patterns, no "..".
  const globs = [];
  if (toolName === 'Glob' && input.pattern !== undefined) globs.push(input.pattern);
  if (input.glob !== undefined && input.glob !== null) globs.push(input.glob);
  for (const g of globs) {
    if (typeof g !== 'string') return 'a glob must be text';
    if (isAbsolute(g) || g.startsWith('~') || hasDotDot(g)) return 'a glob must be relative and stay inside the checkout';
    if (touchesGit(g)) return 'a glob must not point into .git';
  }
  return null;
}

// Removes the exact secret values the job holds, and anything shaped like a token, from model output.
export function redact(text, secrets = []) {
  let out = String(text);
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 8) out = out.split(s).join('[redacted]');
  }
  return out.replace(/(sk-ant-[A-Za-z0-9_-]{8,}|gh[opsur]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})/g, '[redacted]');
}

// Model output and file names must not notify anyone on GitHub.
export const defang = (text) => String(text).replace(/@(?=\w)/g, '@​');
