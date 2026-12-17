import { createPublicClient, defineChain, http } from 'viem';
import { EthReader } from './chain/ethReader';
import { GnoReader } from './chain/gnoReader';
import type { AppConfig, Backend, ChainKey, ChainReader, Intent, PacketRef, TxConfirmation, Wallet } from './chain/types';
import { api } from './chain/wallets';
import { findHistory, localScanStore, scan, type ScanStore } from './history';
import { trackPacket } from './tracker';

/** Who funds a devnet address: the signer server, as the deployer. Not a Wallet: the user does not sign it. */
export type Faucet = (chain: ChainKey, address: string) => Promise<TxConfirmation>;

const CHAINS: ChainKey[] = ['gno', 'eth'];

/** A faucet claim refused because the account claimed within the wait (F1 `FaucetWait`, F2 "faucet: wait until"). */
export class FaucetWaitError extends Error {
  constructor(public nextClaim: number) {
    super(`Already claimed: next claim at ${new Date(nextClaim * 1000).toLocaleString()}`);
  }
}

/** The Backend over one reader and one wallet per chain; it never knows which wallet it has. */
export class ChainBackend implements Backend {
  constructor(
    private readers: Record<ChainKey, ChainReader>,
    private wallets: Record<ChainKey, Wallet>,
    private fund: Faucet,
    private scans: ScanStore,
    /** Per chain, the faucet token's address or realm path (F1, F2); none: no claim there. */
    private faucetTokens: Partial<Record<ChainKey, string>> = {},
  ) {}

  async accounts(): Promise<Record<ChainKey, string>> {
    const [gno, eth] = await Promise.all(CHAINS.map((c) => this.wallets[c].address()));
    return { gno, eth };
  }

  async balances() {
    const [gno, eth] = await Promise.all(CHAINS.map(async (c) => this.readers[c].balances(await this.wallets[c].address())));
    return { gno, eth };
  }

  async faucet(chain: ChainKey) {
    return this.fund(chain, await this.wallets[chain].address());
  }

  async claim(chain: ChainKey): Promise<TxConfirmation> {
    const token = this.faucetTokens[chain];
    if (!token) throw new Error(`no faucet token on ${chain} in the app's config`);
    const owner = await this.wallets[chain].address();
    const refuseBefore = (next: number) => {
      if (next * 1000 > Date.now()) throw new FaucetWaitError(next);
    };
    refuseBefore(await this.readers[chain].nextClaim(owner)); // no wallet prompt for a claim the token refuses
    try {
      // Resolves on the wallet's confirmation, once the claim is in a block.
      return await new Promise<TxConfirmation>((resolve, reject) => this.wallets[chain].signAndSend({ kind: 'faucet', chain, token }, resolve).catch(reject));
    } catch (e) {
      // A claim that failed because another landed first says when to come back; anything else as it was.
      refuseBefore(await this.readers[chain].nextClaim(owner).catch(() => 0));
      throw e;
    }
  }

  send(chain: ChainKey, intent: Intent, onConfirm?: (c: TxConfirmation) => void) {
    return this.wallets[chain].signAndSend(intent, onConfirm);
  }

  sentPacket(chain: ChainKey, tx: TxConfirmation) {
    return this.readers[chain].sentPacket(tx);
  }

  track(packet: PacketRef) {
    return trackPacket(this.readers, packet);
  }

  async history() {
    const [accounts, gno, eth] = await Promise.all([this.accounts(), scan(this.readers.gno, this.scans.get('gno')), scan(this.readers.eth, this.scans.get('eth'))]);
    this.scans.set('gno', gno);
    this.scans.set('eth', eth);
    return findHistory({ gno: [...gno.events, ...(gno.pending ?? [])], eth: [...eth.events, ...(eth.pending ?? [])] }, accounts);
  }
}

/** The app's backend: readers through the dev server's /rpc proxy, and the wallets createWallets chose. */
export function createBackend(cfg: AppConfig, wallets: Record<ChainKey, Wallet>): Backend {
  const chain = defineChain({
    id: Number(cfg.eth.chainId),
    name: 'Ethereum devnet',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: ['/rpc/eth'] } },
  });
  const client = createPublicClient({ chain, transport: http(new URL('/rpc/eth', location.href).href) });
  return new ChainBackend(
    { gno: new GnoReader('/rpc/gno', cfg), eth: new EthReader(client, cfg) },
    wallets,
    (chain, address) => api<TxConfirmation>('faucet', { chain, address }),
    localScanStore,
    { gno: cfg.gno.faucetToken?.path, eth: cfg.eth.faucetToken?.address },
  );
}
