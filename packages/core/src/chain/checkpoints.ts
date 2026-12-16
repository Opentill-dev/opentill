/**
 * Hard-coded header checkpoints (audit REV-04, ADR 0010).
 *
 * A checkpoint is a real block that the verified header chain starts from.
 * Every value below was fetched from BOTH mempool.space and Blockstream
 * (esplora) and committed only because both returned the same answer, and
 * `scripts/verify-checkpoint.mjs` repeats that check (plus the header hash and
 * proof of work) against live data. See ADR 0010 for how it was verified and
 * when to refresh it. Refreshing is optional for safety: an older checkpoint
 * only means more headers to download at first start.
 */
import type { Checkpoint } from './header-chain';

/**
 * Mainnet block 978400 (hash 00000000000000000000b6405cda226668ea04e0cde76ea25b2d56ea4ba6172a),
 * nBits 0x1701f0a3 (386003107), time 1796173473 (2026-12-02), plus the first block of its
 * difficulty epoch, 977760 (hash 0000000000000000000141189eb49e8b217f8e8dc9871358c4661d9f13f345cc,
 * time 1795756640), whose timestamp anchors the retarget at height 979776.
 */
export const MAINNET_CHECKPOINT: Checkpoint = Object.freeze({
  network: 'mainnet',
  height: 978400,
  headerHex:
    '00c03d238d8f006a16be2f1cf18321912c274366af1c668edc090100000000000000000048200b33344cc121526f0896ff119c87a5f2326327f24b1e0c8feb0a2df921cca16e0f6ba3f00117af828fa0',
  epochStartHeight: 977760,
  epochStartHeaderHex:
    '0040bf31bfddb3ed4ce890a6cd46f25dfc6c8b324096898e894c01000000000000000000a65c6dc9d964e093e833374e7905849eef42f34000bc039f960f9e2d8c4d5edc6012096ba3f00117c42a2697',
});

/** Block hashes the checkpoint headers must hash to (display hex); asserted by tests and the verify script. */
export const MAINNET_CHECKPOINT_HASH = '00000000000000000000b6405cda226668ea04e0cde76ea25b2d56ea4ba6172a';
export const MAINNET_EPOCH_START_HASH = '0000000000000000000141189eb49e8b217f8e8dc9871358c4661d9f13f345cc';

export function checkpointFor(network: 'mainnet' | 'testnet'): Checkpoint | undefined {
  return network === 'mainnet' ? MAINNET_CHECKPOINT : undefined;
}
