// Structured log lines (REV-35). Every line the operator may alert on is ONE JSON object with a `level`
// and an `event`, so a log search (Workers Logs, Logpush, `wrangler tail --format json | jq`) can filter
// on fields instead of substrings. Levels: `alert` (page someone), `error`, `warn`, `info`.
//
// `alert` lines also carry `message` starting with "ALERT ", so a plain-text search for ALERT still works.

export type LogLevel = 'alert' | 'error' | 'warn' | 'info';

/** A chain-source error names the request path: keep the reason and the host, not the address looked up. */
export const redactAddresses = (message: string): string => message.replace(/\/address\/[^/\s]+/g, '/address/<redacted>');

/** Build the line. Fields cannot override `level` or `event`. Never throws (an unserialisable field is dropped to its string form). */
export function logLine(level: LogLevel, event: string, fields: Record<string, unknown> = {}): string {
  const safe = (v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof Error ? v.message : v);
  try {
    return JSON.stringify({ ...fields, level, event }, (_k, v) => safe(v));
  } catch {
    return JSON.stringify({ level, event, fieldsError: 'unserialisable fields' });
  }
}

/** Emit one structured line on the console method that matches the level. */
export function logEvent(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const line = logLine(level, event, fields);
  if (level === 'alert' || level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

/** An alert: the event name, and a human message that starts with `ALERT `. */
export function logAlert(event: string, message: string, fields: Record<string, unknown> = {}): void {
  logEvent('alert', event, { message: `ALERT ${message}`, ...fields });
}

/**
 * An audit line for a settings change by an API key (there is no audit table; this log line is the only
 * record, so keep logs long enough). Event names are `audit.<what>`; `message` is `audit: <what>` for plain greps.
 */
export function logAudit(what: string, fields: Record<string, unknown>): void {
  console.info(logLine('info', `audit.${what}`, { message: `audit: ${what.replaceAll('_', ' ')}`, ...fields, at: Date.now() }));
}
