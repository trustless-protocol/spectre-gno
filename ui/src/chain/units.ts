import { bech32 } from '@scure/base';
import { bytesToHex, formatUnits, parseUnits, sha256, stringToBytes } from 'viem';
import type { AppConfig } from './types';

/** gno coins and GRC20 vouchers are int64 base units: the most one gno-side amount can be. */
export const GNO_MAX_AMOUNT = 2n ** 63n - 1n;

/** ugnot is GNOT's base unit: 1 GNOT = 10^6 ugnot. */
export const UGNOT_DECIMALS = 6;

/** Base units as human units, e.g. 1500000 ugnot → "1.5". */
export const formatAmount = (raw: bigint, decimals: number): string => formatUnits(raw, decimals);

/**
 * A typed amount in base units. Throws a message the form can show for anything that is not a
 * positive number with at most `decimals` decimals.
 */
export function parseAmount(text: string, decimals: number): bigint {
  const t = text.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error('Enter a positive number, like 1.5');
  if ((t.split('.')[1] ?? '').length > decimals) throw new Error(`At most ${decimals} decimals`);
  const raw = parseUnits(t, decimals);
  if (raw === 0n) throw new Error('Enter more than 0');
  return raw;
}

/** Throws when gno cannot hold `raw` base units (spec "Amounts": int64 on the gno side of any transfer). */
export function checkGnoAmount(raw: bigint, decimals: number): void {
  if (raw > GNO_MAX_AMOUNT)
    throw new Error(`gno counts at most ${formatUnits(GNO_MAX_AMOUNT, decimals)} of this token per transfer (int64 base units)`);
}

/** ibc-go's voucher denom: `ibc/` + upper-hex SHA-256 of the full trace path (as the transfer realm's IBCDenom). */
export const ibcDenom = (path: string): string => 'ibc/' + bytesToHex(sha256(stringToBytes(path), 'bytes')).slice(2).toUpperCase();

/** A gno account address: bech32 with prefix `g` over 20 bytes, checksum included (as gno's address validation). */
export function isGnoAddress(a: string): boolean {
  try {
    const { prefix, bytes } = bech32.decodeToBytes(a as `${string}1${string}`);
    return prefix === 'g' && bytes.length === 20 && a === a.toLowerCase();
  } catch {
    return false;
  }
}

/** The ERC20s the app shows: the test ERC20 and, when it is another contract, the faucet token (F1). */
export function erc20Tokens(cfg: AppConfig): { id: 'erc20' | 'faucet-erc20'; address: `0x${string}`; symbol: string; decimals: number }[] {
  const { erc20, faucetToken: f } = cfg.eth;
  return [{ id: 'erc20', ...erc20 }, ...(f && f.address.toLowerCase() !== erc20.address.toLowerCase() ? [{ id: 'faucet-erc20' as const, ...f }] : [])];
}
