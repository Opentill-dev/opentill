// Final audit M-04: slow polling for a held invoice; a late proven observation never clears a reorg review.
import { describe, expect, it } from 'vitest';
import { HELD_POLL_MS, nextCheckAt } from '../src/invoice-events';
import { newInvoice, transition, type InvoiceState } from '../src/invoice-state';

const EXP = 1_000_000;
const H = 3_600_000;
const inv = () => newInvoice({ amountSats: 150_000, expiresAt: EXP });

describe('final audit follow-ups', () => {
  it('polls a held invoice slowly once it is over an hour past expiry', () => {
    const at = (now: number) => nextCheckAt({ now, state: inv(), hasAddress: true, outboxPending: false, failures: 0 })! - now;
    expect(at(EXP + 60_000)).toBe(30_000);
    expect(at(EXP + 2 * H)).toBe(HELD_POLL_MS);
  });

  it('a late smaller observation keeps a block-reorged review', () => {
    const s: InvoiceState = { ...inv(), status: 'Expired', method: 'onchain', paidSats: 150_000, reviewReason: 'block-reorged' };
    const next = transition(s, { type: 'onchain_observed', totalSats: 330, confirmations: 6, final: true, at: EXP + 30 * H });
    expect(next).toMatchObject({ status: 'Expired', paidSats: 330, reviewReason: 'block-reorged' });
  });

  it('a replaced late-review payment no longer shows as fully paid', () => {
    const s: InvoiceState = { ...inv(), status: 'Expired', method: 'onchain', paidSats: 150_000, paidLate: true, reviewReason: 'unconfirmed-at-deadline' };
    const next = transition(s, { type: 'onchain_observed', totalSats: 330, confirmations: 6, final: true, at: EXP + 30 * H });
    expect(next).toMatchObject({ status: 'Expired', paidSats: 330, paidLate: false, paidPartial: true });
    expect(next.reviewReason).toBeUndefined();
  });
});
