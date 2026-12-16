import { describe, expect, it } from 'vitest';
import { isAddressForNetwork, parseNetwork } from '../src/shared/network';

const MAIN = [
  'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
  'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
  '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy',
  '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2',
];
const TEST = [
  'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
  'tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c',
  '2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc',
  'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn',
  'n1LKejAadN6hg2FrBXoU1KrwX4uK16mco9',
];

describe('wrong-network guard', () => {
  it('accepts own-network addresses', () => {
    for (const a of MAIN) expect(isAddressForNetwork(a, 'mainnet'), a).toBe(true);
    for (const a of TEST) expect(isAddressForNetwork(a, 'testnet'), a).toBe(true);
  });
  it('refuses the other network', () => {
    for (const a of MAIN) expect(isAddressForNetwork(a, 'testnet'), a).toBe(false);
    for (const a of TEST) expect(isAddressForNetwork(a, 'mainnet'), a).toBe(false);
  });
  it('refuses regtest, uppercase bech32, junk and non-strings', () => {
    expect(isAddressForNetwork('bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', 'mainnet')).toBe(false);
    expect(isAddressForNetwork('bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', 'testnet')).toBe(false);
    expect(isAddressForNetwork(MAIN[0]!.toUpperCase(), 'mainnet')).toBe(false);
    expect(isAddressForNetwork('', 'mainnet')).toBe(false);
    expect(isAddressForNetwork('bc1q', 'mainnet')).toBe(false);
    expect(isAddressForNetwork(`${MAIN[0]}?amount=1`, 'mainnet')).toBe(false);
    expect(isAddressForNetwork(`${MAIN[0]}\n`, 'mainnet')).toBe(false);
    expect(isAddressForNetwork('javascript:alert(1)', 'mainnet')).toBe(false);
    expect(isAddressForNetwork(undefined, 'mainnet')).toBe(false);
    expect(isAddressForNetwork(12, 'mainnet')).toBe(false);
  });
  it('parses the network config strictly', () => {
    expect(parseNetwork('mainnet')).toBe('mainnet');
    expect(parseNetwork('testnet')).toBe('testnet');
    expect(parseNetwork('regtest')).toBeUndefined();
    expect(parseNetwork(undefined)).toBeUndefined();
  });
});
