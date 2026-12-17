// The transfer rows' amounts (tokenLabel): each token in its own symbol and decimals, sent or going home.
import { describe, expect, it } from 'vitest';
import type { AppConfig, TokenData } from '../chain/types';
import { tokenLabel } from './Transfers';

const TERC = '0x96a6724f03966b5702a61ae5ac34d8ac3926a74d';
const SPT = '0x2222222222222222222222222222222222222222';
const SGT = 'gno.land/r/g1ns/v3/spectre/faucetgrc20.SGT';
const cfg = {
  gno: { faucetToken: { path: SGT.slice(0, -4), key: SGT, symbol: 'SGT', decimals: 6 } },
  eth: { erc20: { address: TERC, symbol: 'TERC', decimals: 18 }, faucetToken: { address: SPT, symbol: 'SPT', decimals: 18 } },
} as unknown as AppConfig;
const label = (denom: string, amount: string, c = cfg) => tokenLabel({ denom, amount, sender: '', receiver: '', memo: '' } as TokenData, c);

describe('tokenLabel', () => {
  it('names each origin token in its own decimals', () => {
    expect(label('ugnot', '1500000')).toBe('1.5 GNOT');
    expect(label(TERC, '2000000000000000')).toBe('0.002 TERC');
    expect(label(SPT.toUpperCase().replace('0X', '0x'), '1000000000000000000')).toBe('1 SPT');
    expect(label(SGT, '1500000')).toBe('1.5 SGT'); // a GRC20 key has slashes but no trace: not a voucher
  });

  it('marks a denom with a trace as a voucher going home, whatever its base', () => {
    expect(label('transfer/gnoland-0/ugnot', '1000000')).toBe('1 GNOT voucher');
    expect(label(`transfer/spectre-0/${TERC}`, '5000000000000000000')).toBe('5 TERC voucher');
    expect(label(`transfer/gnoland-0/${SGT}`, '1000000')).toBe('1 SGT voucher');
  });

  it('shows an unknown denom raw, and the GRC20 raw without a faucet token in the config', () => {
    expect(label('gno.land/r/other/token.OTH', '7')).toBe('7 gno.land/r/other/token.OTH');
    expect(label(SGT, '1500000', { ...cfg, gno: {} } as AppConfig)).toBe(`1500000 ${SGT}`);
  });
});
