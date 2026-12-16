// Final audit O-09: a runbook alert that matches nothing never fires. Every event name the operator is told
// to alert on must be one the code emits.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');
const sources = (dir: string): string =>
  readdirSync(dir, { withFileTypes: true })
    .map((e) => (e.isDirectory() ? sources(join(dir, e.name)) : readFileSync(join(dir, e.name), 'utf8')))
    .join('\n');
const code = sources(join(import.meta.dirname, '..', 'src'));

/** Every backticked string in the first column of the tables of one section. */
function stringsIn(file: string, from: string, to: string): string[] {
  const doc = readFileSync(join(root, 'docs', file), 'utf8');
  const section = doc.slice(doc.indexOf(from), doc.indexOf(to));
  return section
    .split('\n')
    .filter((l) => l.startsWith('| `'))
    .flatMap((l) => [...l.split(' | ')[0]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!));
}

/**
 * An event name must be emitted as that exact string (`audit.x` is built from the action name `x`). Any other
 * string is searched for in the log text, so its literal parts (between placeholders) must be in the source.
 */
function emitted(text: string): boolean {
  if (/^[a-z]+([._][a-z]+)+$/.test(text)) return code.includes(`'${text.replace(/^audit\./, '')}'`);
  const parts = text.split(/<[^>]*>|\bN\b|XXX|\.\.\.|\(fail-open\)/).map((p) => p.trim()).filter((p) => p.length > 3);
  return parts.length > 0 && parts.every((p) => code.includes(p));
}

describe('runbook alert strings', () => {
  it.each([
    ['operations.md', '### Log lines', '### Queue, DLQ'],
    ['launch-controls.md', '### Alerts (`level: "alert"`)', '### Metric lines'],
  ])('%s names only strings the code logs', (file, from, to) => {
    const strings = stringsIn(file, from, to);
    expect(strings.length).toBeGreaterThan(3);
    expect(strings.filter((t) => !emitted(t))).toEqual([]);
  });

  it('no runbook tells the operator to search for "ALERT <event name>"', () => {
    for (const file of ['operations.md', 'deployment.md', 'launch-controls.md']) {
      expect(readFileSync(join(root, 'docs', file), 'utf8')).not.toMatch(/ALERT [a-z_]+\.[a-z_]+|\{"metric":"/);
    }
  });
});
