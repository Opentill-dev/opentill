// Can this Worker read both chain sources? (`GET /health/sources`.)
//
// A source that stops answering the Worker (down, blocking it, rate limiting it, or stuck on an old block) makes
// payments wait: nothing is recorded or settled on one source alone (unless a store opted into single-source).
// `/health/chain` does not see it (it watches header sync, and an address lookup can fail while the tip still
// answers), so the cron asks each source what an invoice check asks it.
import { networkOf, type Env } from './env';
import { chainSources } from './chain-sources';
import { logAlert, redactAddresses } from './log';

export const SOURCE_PROBE_KEY = 'health:sources';
/** Results kept per source, one per cron tick (5 minutes). */
export const SOURCE_PROBE_WINDOW = 6;
/** This many failures within the window alert. One slow answer is not news; a source that often fails is. */
export const SOURCE_FAILURES_TO_ALERT = 3;
/** No probe recorded for this long means the cron or the probe is not working: that alerts too. */
export const SOURCE_PROBE_STALE_MS = 20 * 60_000;
/** The whole probe of one source, response bodies included. */
export const SOURCE_PROBE_DEADLINE_MS = 15_000;
/** A tip more than this many blocks behind the other source's counts as a failure. */
export const SOURCE_MAX_TIP_LAG = 3;
/** Looked up while no invoice has an address yet: nobody holds a key to these, so their history stays short. */
export const SOURCE_PROBE_ADDRESS = {
  mainnet: 'bc1qey2q9gfge5hd4k06z2h3g5tpm27t6u8qa44xut',
  testnet: 'tb1qey2q9gfge5hd4k06z2h3g5tpm27t6u8qhnw48c',
} as const;

export interface SourceProbe {
  at: number;
  /** Latest results (1 = failed), newest last; primary (`MEMPOOL_URL`) then secondary (`BLOCKSTREAM_URL`). */
  results: [number[], number[]];
}

export function parseProbe(raw: string | null): SourceProbe | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as SourceProbe;
    const list = (l: unknown) => Array.isArray(l) && l.length <= SOURCE_PROBE_WINDOW && l.every((n) => n === 0 || n === 1);
    return Number.isFinite(v.at) && Array.isArray(v.results) && v.results.length === 2 && v.results.every(list) ? v : undefined;
  } catch {
    return undefined;
  }
}

const failuresIn = (results: number[]) => results.reduce((sum, n) => sum + n, 0);

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no complete answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function probeSources(env: Env, now: number, deadlineMs: number = SOURCE_PROBE_DEADLINE_MS): Promise<SourceProbe> {
  const previous = parseProbe(await env.RATES.get(SOURCE_PROBE_KEY));
  // The address of the latest invoice: the same lookup an invoice check makes.
  const row = await env.DB.prepare('SELECT address FROM invoices WHERE address IS NOT NULL ORDER BY created_at DESC LIMIT 1').first<{ address: string }>();
  const address = row?.address ?? SOURCE_PROBE_ADDRESS[networkOf(env)];
  const answers = await Promise.all(
    chainSources(env, { cache: false }).map((source) =>
      withDeadline(
        (async () => {
          const tip = await source.tipHeight();
          await source.addressTxs(address);
          return tip;
        })(),
        deadlineMs,
      ).then(
        (tip) => ({ tip, error: undefined }),
        (err: Error) => ({ tip: undefined, error: redactAddresses(err.message) }),
      ),
    ),
  );
  const best = Math.max(...answers.map((a) => a.tip ?? 0));
  const results = answers.map((answer, i) => {
    const error = answer.error ?? (best - answer.tip! > SOURCE_MAX_TIP_LAG ? `tip ${answer.tip} is behind the other source (${best})` : undefined);
    const list = [...(previous?.results[i] ?? []), error ? 1 : 0].slice(-SOURCE_PROBE_WINDOW);
    if (error) {
      const name = i === 0 ? 'primary' : 'secondary';
      const fields = { source: name, failures: failuresIn(list), checks: list.length, error };
      if (fields.failures >= SOURCE_FAILURES_TO_ALERT) {
        logAlert('chain.source_failing', `chain source ${name} failed ${fields.failures} of the last ${fields.checks} checks: payments wait`, fields);
      } else {
        console.warn('chain source probe failed', fields);
      }
    }
    return list;
  }) as [number[], number[]];
  const probe: SourceProbe = { at: now, results };
  await env.RATES.put(SOURCE_PROBE_KEY, JSON.stringify(probe));
  return probe;
}

/** Alert when a source failed often lately, or when no recent probe exists. */
export function sourceAlert(probe: SourceProbe | undefined, now: number): boolean {
  if (!probe || now - probe.at > SOURCE_PROBE_STALE_MS) return true;
  return probe.results.some((list) => failuresIn(list) >= SOURCE_FAILURES_TO_ALERT);
}
