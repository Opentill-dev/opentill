// BIP21 payment URI and BTC amounts. Mirrors @opentill/core's bip21()/satsToBtc() (the
// worker builds the same URI); test/bip21.test.ts checks both give identical output.
// Kept here so the browser bundle does not pull in the core package's crypto dependencies.

const SATS_PER_BTC = 100_000_000;

/** Sats as a BTC decimal string with 8 decimals, integer arithmetic only. */
export function satsToBtc(sats: number): string {
  if (!Number.isSafeInteger(sats) || sats < 0) throw new RangeError('sats must be a non-negative safe integer');
  const whole = Math.floor(sats / SATS_PER_BTC);
  return `${whole}.${String(sats % SATS_PER_BTC).padStart(8, '0')}`;
}

/** BTC amount for a BIP21 `amount=` parameter: no trailing zeros, no exponent. */
export function bip21Amount(sats: number): string {
  return satsToBtc(sats).replace(/\.?0+$/, '');
}

/**
 * `bitcoin:<address>?amount=<btc>`. The address is NOT encoded: callers pass only
 * addresses that passed `isAddressForNetwork`, whose alphabet needs no escaping.
 * A zero amount returns the bare address URI (no amount parameter).
 */
export function buildBip21(address: string, sats: number): string {
  if (!/^[0-9A-Za-z]+$/.test(address)) throw new RangeError('address contains characters that need escaping');
  return sats > 0 ? `bitcoin:${address}?amount=${bip21Amount(sats)}` : `bitcoin:${address}`;
}
