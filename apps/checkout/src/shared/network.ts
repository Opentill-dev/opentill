// Wrong-network guard. The deployment serves one network (the worker's NETWORK var,
// handed to the page in its config). An address that does not look like that network's
// is never rendered, copied or encoded in a QR code, whatever the server sent.

export type Network = 'mainnet' | 'testnet';

const BASE58_REST = '[1-9A-HJ-NP-Za-km-z]{24,34}'; // after the leading version character
const BECH32 = '[02-9ac-hj-np-z]{11,87}'; // lowercase bech32 data part (no 1, b, i, o)

const PATTERNS: Record<Network, RegExp> = {
  // bc1 (segwit v0/v1), 1... (P2PKH), 3... (P2SH)
  mainnet: new RegExp(`^(?:bc1${BECH32}|[13]${BASE58_REST})$`),
  // tb1 (segwit), m/n... (P2PKH), 2... (P2SH). bcrt1 (regtest) is refused.
  testnet: new RegExp(`^(?:tb1${BECH32}|[mn2]${BASE58_REST})$`),
};

/**
 * A shape check, not a checksum check: it catches the wrong network and garbage. The
 * address itself comes from the worker, which derives it from the merchant's wallet.
 */
export function isAddressForNetwork(address: unknown, network: Network): address is string {
  return typeof address === 'string' && PATTERNS[network].test(address);
}

export const parseNetwork = (value: unknown): Network | undefined => (value === 'mainnet' || value === 'testnet' ? value : undefined);
