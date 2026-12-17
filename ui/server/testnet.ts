// The page's testnet config (AppConfig.testnet) from a network profile: null on the devnet; on any
// other network every field must be in the profile (format: devnet/README.md), but gno.faucet: none
// on gno.land mainnet.
import type { TestnetConfig } from '../src/chain/types.ts';

export function testnetConfig(p: { network: string; gno: Record<string, unknown>; ethereum: Record<string, unknown> }): TestnetConfig | null {
  if (p.network === 'devnet') return null;
  const need = <T>(v: unknown, name: string, ok: (v: unknown) => boolean): T => {
    if (!ok(v)) throw new Error(`the ${p.network} profile has no valid ${name}`);
    return v as T;
  };
  const url = (v: unknown, name: string) => need<string>(v, name, (v) => typeof v === 'string' && /^https:\/\/[^\s"'<>]+$/.test(v)).replace(/\/$/, '');
  return {
    gnoIndexer: url(p.gno.indexer, 'gno.indexer'),
    ethFirstBlock: need<number>(p.ethereum.first_block, 'ethereum.first_block (the router deploy block)', (v) => Number.isSafeInteger(v) && (v as number) > 0),
    explorer: { gno: url(p.gno.explorer, 'gno.explorer'), eth: url(p.ethereum.explorer, 'ethereum.explorer') },
    faucetUrl: { gno: p.gno.faucet == null ? null : url(p.gno.faucet, 'gno.faucet'), eth: url(p.ethereum.faucet, 'ethereum.faucet') },
  };
}
