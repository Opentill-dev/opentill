// Wallet input from the dashboard: descriptor, zpub/ypub, or a bare xpub whose
// address type the merchant picks before anything is saved (audit REV-14).
import {
  AddressTypeRequiredError,
  DescriptorError,
  deriveAddress,
  parseWallet,
  previewBareXpub,
  SCRIPT_TYPES,
  type AddressTypeChoice,
  type Network,
  type OnchainWalletConfig,
  type ScriptType,
} from '@opentill/core';

export type WalletInputResult =
  | { ok: true; config: OnchainWalletConfig; firstAddress: string }
  | { ok: false; code: 'invalid-wallet'; message: string }
  /** A bare xpub: show `choices`, then submit again with the picked `scriptType`. */
  | { ok: false; code: 'address-type-required'; message: string; network: Network; choices: AddressTypeChoice[] };

/**
 * Turn what the merchant pasted into a wallet config, or say what is missing.
 * A bare xpub/tpub is never saved without a pick: the first call returns the
 * first address of each address type, the merchant picks the one their wallet
 * shows, and the second call carries `scriptType`. zpub/ypub and descriptors
 * go straight through, since their type is implied.
 */
export function resolveWalletInput(input: unknown, scriptType: unknown, network: Network): WalletInputResult {
  if (typeof input !== 'string' || input.trim() === '') {
    return { ok: false, code: 'invalid-wallet', message: 'descriptor is required' };
  }
  if (scriptType !== undefined && !SCRIPT_TYPES.includes(scriptType as ScriptType)) {
    return { ok: false, code: 'invalid-wallet', message: `scriptType must be one of ${SCRIPT_TYPES.join(', ')}` };
  }
  try {
    const config = parseWallet(input, { network, ...(scriptType !== undefined ? { scriptType: scriptType as ScriptType } : {}) });
    return { ok: true, config, firstAddress: deriveAddress(config, 0) };
  } catch (err) {
    if (err instanceof AddressTypeRequiredError) {
      // The preview re-parses the key for every type, so it can throw a
      // DescriptorError of its own (wrong depth, wrong network): answer it as
      // invalid input, never a 500 (REV-23).
      try {
        const preview = previewBareXpub(input, { network });
        if (preview) {
          return { ok: false, code: 'address-type-required', message: err.message, network: preview.network, choices: preview.choices };
        }
      } catch (previewErr) {
        if (previewErr instanceof DescriptorError) return { ok: false, code: 'invalid-wallet', message: previewErr.message };
        throw previewErr;
      }
    }
    if (err instanceof DescriptorError) return { ok: false, code: 'invalid-wallet', message: err.message };
    throw err;
  }
}
