import { describe, expect, it } from 'vitest';
import { nextIndex } from '../src/gap-limit';

describe('nextIndex (deprecated shim)', () => {
  it('never reuses an index, even when given reusable candidates', () => {
    expect(nextIndex({ nextFreshIndex: 10, lastUsedIndex: 3, reusable: [5, 7] })).toEqual({
      ok: true, index: 10, reused: false, nextFreshIndex: 11,
    });
  });

  it('delegates the gap limit to the allocator', () => {
    expect(nextIndex({ nextFreshIndex: 20, lastUsedIndex: -1 })).toEqual({
      ok: false, reason: 'gap_limit', unpaidAhead: 20,
    });
  });
});
