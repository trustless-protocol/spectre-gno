import { describe, expect, it } from 'vitest';
import { checkGnoAmount, formatAmount, GNO_MAX_AMOUNT, ibcDenom, isGnoAddress, parseAmount, UGNOT_DECIMALS } from './units';

describe('amounts', () => {
  it('shows base units in human units', () => {
    expect(formatAmount(1_500_000n, UGNOT_DECIMALS)).toBe('1.5');
    expect(formatAmount(998_000n, 18)).toBe('0.000000000000998');
    expect(formatAmount(0n, 18)).toBe('0');
  });

  it('parses typed amounts into base units', () => {
    expect(parseAmount('1.5', UGNOT_DECIMALS)).toBe(1_500_000n);
    expect(parseAmount(' 2 ', 18)).toBe(2_000_000_000_000_000_000n);
    expect(parseAmount('0.000001', UGNOT_DECIMALS)).toBe(1n);
  });

  it.each([
    ['', 'Enter a positive number'],
    ['-1', 'Enter a positive number'],
    ['1e6', 'Enter a positive number'],
    ['1.', 'Enter a positive number'],
    ['.5', 'Enter a positive number'],
    ['1,5', 'Enter a positive number'],
    ['0', 'Enter more than 0'],
    ['0.000', 'Enter more than 0'],
    ['0.0000001', 'At most 6 decimals'],
  ])('rejects %j', (text, why) => {
    expect(() => parseAmount(text, UGNOT_DECIMALS)).toThrow(why);
  });

  it('blocks gno amounts above int64 base units', () => {
    // 2^63-1 base units of an 18-decimal token is 9.223372036854775807 tokens.
    expect(() => checkGnoAmount(parseAmount('9.223372036854775807', 18), 18)).not.toThrow();
    expect(() => checkGnoAmount(parseAmount('9.223372036854775808', 18), 18)).toThrow('9.223372036854775807');
    expect(() => checkGnoAmount(GNO_MAX_AMOUNT + 1n, UGNOT_DECIMALS)).toThrow('int64');
  });
});

describe('ibcDenom', () => {
  it('matches the transfer realm', () => {
    // gno.land/r/spectre/transfer.IBCDenom(...) via vm/qeval on the shared devnet.
    expect(ibcDenom('transfer/spectre-1/0x96a6724f03966b5702a61ae5ac34d8ac3926a74d')).toBe(
      'ibc/B79DCA48B60FD08D437B8DAD9C2D8C70183C36402844D1645CE7E9BAA4DC8339',
    );
    // ticket 03's notes: the devnet ERC20 over gno client spectre-0.
    expect(ibcDenom('transfer/spectre-0/0x96a6724f03966b5702a61ae5ac34d8ac3926a74d')).toBe(
      'ibc/8859EFBF1607BB3D30B3B238345E2878B516E40A4ED5A238F06D233CC58438E9',
    );
  });
});

describe('isGnoAddress', () => {
  // Addresses from the devnet record (gnokey-generated): the relayer and validator val0.
  it.each(['g1kcdd3n0d472g2p5l8svyg9t0wq6h5857nq992f', 'g1dsyeuqk3xq58ethm0haz64eckv86cwekt3slkd'])('accepts %s', (a) => {
    expect(isGnoAddress(a)).toBe(true);
  });

  it.each([
    ['g1kcdd3n0d472g2p5l8svyg9t0wq6h5857nq992g', 'checksum broken (last character)'],
    ['G1KCDD3N0D472G2P5L8SVYG9T0WQ6H5857NQ992F', 'upper case'],
    ['cosmos1kcdd3n0d472g2p5l8svyg9t0wq6h5857quextd', 'the same bytes under another prefix'],
    ['g1notaneth', 'too short'],
    ['0x70997970C51812dc3A010C7d01b50e0d17dc79C8', 'an Ethereum address'],
    ['', 'empty'],
    ['not-a-gno-address', 'free text'],
  ])('rejects %j (%s)', (a) => {
    expect(isGnoAddress(a)).toBe(false);
  });

  it('rejects a valid bech32 g-address over 32 bytes', () => {
    expect(isGnoAddress('g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqemfmay')).toBe(false);
  });
});
