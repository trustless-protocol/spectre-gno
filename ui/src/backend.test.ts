import { describe, expect, it, vi } from 'vitest';
import { ChainBackend, FaucetWaitError } from './backend';
import type { AppConfig, ChainKey, ChainReader, IncomingFacts, Intent, PacketRef, TokenBalance, TxConfirmation, Wallet } from './chain/types';
import { createWallets, intentToWire, LocalKeyWallet } from './chain/wallets';

const bal = (id: string, amount: bigint): TokenBalance => ({ id, symbol: id, label: id, denom: id, amount, decimals: 0 });

/**
 * A reader that answers per owner, so a read at the wrong address shows; packet facts only for the
 * (client, sequence) given, so a read on the wrong chain or client shows too.
 */
const reader = (
  byOwner: Record<string, TokenBalance[]>,
  packets: { sent?: PacketRef; commitments?: Record<string, boolean>; incoming?: Record<string, IncomingFacts>; nextClaim?: Record<string, number> } = {},
): ChainReader => ({
  balances: async (owner) => {
    const b = byOwner[owner];
    if (!b) throw new Error(`no account ${owner}`);
    return b;
  },
  sentPacket: async (tx) => {
    if (packets.sent?.tx.hash !== tx.hash) throw new Error(`no send ${tx.hash}`);
    return packets.sent;
  },
  hasCommitment: async (client, seq) => {
    const c = packets.commitments?.[`${client}/${seq}`];
    if (c === undefined) throw new Error(`no commitment read for ${client}/${seq}`);
    return c;
  },
  incoming: async (client, seq) => {
    const i = packets.incoming?.[`${client}/${seq}`];
    if (!i) throw new Error(`no incoming read for ${client}/${seq}`);
    return i;
  },
  instance: async () => 'chain',
  packetEvents: async () => ({ events: [], to: 0 }),
  nextClaim: async (owner) => {
    const n = packets.nextClaim?.[owner];
    if (n === undefined) throw new Error(`no nextClaim read for ${owner}`);
    return n;
  },
});

const wallet = (addr: string, id: string): Wallet & { sent: Intent[] } => {
  const sent: Intent[] = [];
  return {
    sent,
    address: async () => addr,
    chainId: async () => id,
    signAndSend: async (intent, onConfirm) => {
      sent.push(intent);
      onConfirm?.({ hash: `${id}-tx`, height: 7 });
      return `${id}-tx`;
    },
  };
};

const intent: Intent = {
  kind: 'ics20Transfer', denom: 'ugnot', amount: 1000n, receiver: '0xfCd9569Ab54097047D3b512510674826aaf444d6',
  sourceClient: 'spectre-1', timeoutTimestamp: 1_797_173_744n, memo: '',
};

function setup() {
  const wallets = { gno: wallet('g1user', 'spectre-gno-devnet'), eth: wallet('0xuser', '3151908') };
  const readers: Record<ChainKey, ChainReader> = {
    gno: reader({ g1user: [bal('ugnot', 5n)], g1other: [bal('ugnot', 1n)] }),
    eth: reader({ '0xuser': [bal('erc20', 9n)], '0xother': [bal('erc20', 2n)] }),
  };
  const fund = vi.fn(async (chain: ChainKey, address: string): Promise<TxConfirmation> => ({ hash: `${chain}:${address}`, height: 1 }));
  return { wallets, readers, fund, backend: new ChainBackend(readers, wallets, fund, new Map()) };
}

describe('ChainBackend', () => {
  it("reads each chain's balances at that chain's wallet address", async () => {
    const { backend } = setup();
    expect(await backend.accounts()).toEqual({ gno: 'g1user', eth: '0xuser' });
    expect(await backend.balances()).toEqual({ gno: [bal('ugnot', 5n)], eth: [bal('erc20', 9n)] });
  });

  it('fails the read when a chain fails, never showing a zero', async () => {
    const { wallets, fund } = setup();
    const broken: ChainReader = { ...reader({}), balances: () => Promise.reject(new Error('gno RPC down')) };
    const backend = new ChainBackend({ gno: broken, eth: reader({ '0xuser': [] }) }, wallets, fund, new Map());
    await expect(backend.balances()).rejects.toThrow('gno RPC down');
  });

  it("funds the chosen chain's wallet address", async () => {
    const { backend, fund } = setup();
    expect(await backend.faucet('eth')).toEqual({ hash: 'eth:0xuser', height: 1 });
    expect(await backend.faucet('gno')).toEqual({ hash: 'gno:g1user', height: 1 });
    expect(fund.mock.calls).toEqual([['eth', '0xuser'], ['gno', 'g1user']]);
  });

  it("sends an intent through that chain's wallet only, with the confirmation callback", async () => {
    const { backend, wallets } = setup();
    const confirmed: TxConfirmation[] = [];
    expect(await backend.send('gno', intent, (c) => confirmed.push(c))).toBe('spectre-gno-devnet-tx');
    expect(wallets.gno.sent).toEqual([intent]);
    expect(wallets.eth.sent).toEqual([]);
    expect(confirmed).toEqual([{ hash: 'spectre-gno-devnet-tx', height: 7 }]);
  });

  it('passes a wallet refusal through and confirms nothing', async () => {
    const { readers, fund } = setup();
    const refusing: Wallet = { ...wallet('0xuser', '1'), signAndSend: () => Promise.reject(new Error('chain 1 is not a local devnet')) };
    const onConfirm = vi.fn();
    const backend = new ChainBackend(readers, { gno: wallet('g1user', 'x'), eth: refusing }, fund, new Map());
    await expect(backend.send('eth', intent, onConfirm)).rejects.toThrow('not a local devnet');
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe('ChainBackend packets', () => {
  const packet: PacketRef = { source: 'gno', sourceClient: 'spectre-1', destClient: 'gnoland-1', sequence: '9', timeoutTimestamp: '1797173744', tx: { hash: 'h', height: 3 } };

  it("finds the sent packet with the sending chain's reader", async () => {
    const { wallets, fund } = setup();
    const backend = new ChainBackend({ gno: reader({}, { sent: packet }), eth: reader({}) }, wallets, fund, new Map());
    expect(await backend.sentPacket('gno', packet.tx)).toEqual(packet);
    await expect(backend.sentPacket('eth', packet.tx)).rejects.toThrow('no send');
  });

  it("tracks with the source's commitment and the destination's receipt and ack", async () => {
    const { wallets, fund } = setup();
    const gno = reader({}, { commitments: { 'spectre-1/9': false } });
    const eth = reader({}, { incoming: { 'gnoland-1/9': { receipt: true, ack: 'success' } } });
    const backend = new ChainBackend({ gno, eth }, wallets, fund, new Map());
    expect(await backend.track(packet)).toEqual({ stage: 'acknowledged', committed: false, incoming: { receipt: true, ack: 'success' } });
    // From Ethereum, the roles swap: the commitment is Ethereum's, the receipt gno's.
    const back = new ChainBackend({ gno: eth, eth: gno }, wallets, fund, new Map());
    await expect(back.track(packet)).rejects.toThrow('no commitment read');
  });
});

describe('wallet choice', () => {
  const cfg = { network: 'devnet', local: { gno: 'g1user', eth: '0xuser' }, gno: { chainId: 'spectre-gno-devnet' }, eth: { chainId: '3151908' } } as unknown as AppConfig;

  it('defaults to the local test keys', async () => {
    const w = createWallets(cfg, {});
    expect(w.gno).toBeInstanceOf(LocalKeyWallet);
    expect(w.eth).toBeInstanceOf(LocalKeyWallet);
    expect([await w.gno.address(), await w.gno.chainId(), await w.eth.address(), await w.eth.chainId()]).toEqual([
      'g1user', 'spectre-gno-devnet', '0xuser', '3151908',
    ]);
  });

  it('rejects an unknown wallet name', () => {
    expect(() => createWallets(cfg, { VITE_ETH_WALLET: 'adena' })).toThrow('VITE_ETH_WALLET=adena: expected one of local, metamask');
    expect(() => createWallets(cfg, { VITE_GNO_WALLET: 'metamask' })).toThrow('VITE_GNO_WALLET=metamask');
  });

  it('sends bigints as decimal strings', () => {
    expect(intentToWire(intent)).toMatchObject({ amount: '1000', timeoutTimestamp: '1797173744' });
  });
});

describe('ChainBackend faucet claims', () => {
  const TOKENS = { gno: 'gno.land/r/g1ns/spectre/faucet', eth: '0x1111111111111111111111111111111111111111' };
  const now = () => Math.floor(Date.now() / 1000);
  const claimSetup = (next: Record<string, number>, wallets = setup().wallets) => {
    const readers: Record<ChainKey, ChainReader> = { gno: reader({}, { nextClaim: next }), eth: reader({}, { nextClaim: next }) };
    return { wallets, backend: new ChainBackend(readers, wallets, vi.fn(), new Map(), TOKENS) };
  };

  it("signs the faucet intent for the chain's token with that chain's wallet; resolves with the confirmation", async () => {
    const { backend, wallets } = claimSetup({ g1user: 0, '0xuser': now() - 1 });
    expect(await backend.claim('gno')).toEqual({ hash: 'spectre-gno-devnet-tx', height: 7 });
    expect(await backend.claim('eth')).toEqual({ hash: '3151908-tx', height: 7 });
    expect(wallets.gno.sent).toEqual([{ kind: 'faucet', chain: 'gno', token: TOKENS.gno }]);
    expect(wallets.eth.sent).toEqual([{ kind: 'faucet', chain: 'eth', token: TOKENS.eth }]);
  });

  it('resolves only when the wallet confirms inclusion, not when it returns the hash', async () => {
    let confirm!: (c: TxConfirmation) => void;
    const w = { ...wallet('g1user', 'g'), signAndSend: async (_: Intent, onConfirm?: (c: TxConfirmation) => void) => ((confirm = onConfirm!), 'hash-at-submission') };
    const { backend } = claimSetup({ g1user: 0 }, { gno: w, eth: wallet('0xuser', 'e') });
    let done: TxConfirmation | undefined;
    const p = backend.claim('gno').then((c) => (done = c));
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBeUndefined();
    confirm({ hash: 'h', height: 12 });
    expect(await p).toEqual({ hash: 'h', height: 12 });
  });

  it('within the wait: refused with the next claim time, the wallet is never asked', async () => {
    const next = now() + 1800;
    const { backend, wallets } = claimSetup({ g1user: next, '0xuser': next });
    for (const c of ['gno', 'eth'] as const) {
      const e = await backend.claim(c).catch((e) => e);
      expect(e).toBeInstanceOf(FaucetWaitError);
      expect(e.nextClaim).toBe(next);
      expect(e.message).toContain('next claim at');
    }
    expect([wallets.gno.sent, wallets.eth.sent]).toEqual([[], []]);
  });

  it('a claim that fails because another landed first is a wait refusal; other failures pass through', async () => {
    const next = now() + 3600;
    let reads = 0;
    const r: ChainReader = { ...reader({}), nextClaim: async () => (reads++ ? next : 0) };
    const reverting: Wallet = { ...wallet('0xuser', 'e'), signAndSend: () => Promise.reject(new Error('The contract function "faucet" reverted: FaucetWait(1797180000)')) };
    const onWait = new ChainBackend({ gno: r, eth: r }, { gno: wallet('g1user', 'g'), eth: reverting }, vi.fn(), new Map(), TOKENS);
    const e = await onWait.claim('eth').catch((e) => e);
    expect(e).toBeInstanceOf(FaucetWaitError);
    expect(e.nextClaim).toBe(next);

    for (const [msg, after] of [
      ['Rejected in MetaMask', async () => 0], // user rejection: no claim happened
      ['transaction 0xa1 reverted', async () => 0],
      ['gno RPC down', () => Promise.reject(new Error('read failed'))], // the re-read failing keeps the first error
    ] as const) {
      let first = true;
      const rr: ChainReader = { ...reader({}), nextClaim: () => (first ? ((first = false), Promise.resolve(0)) : after()) };
      const failing: Wallet = { ...wallet('0xuser', 'e'), signAndSend: () => Promise.reject(new Error(msg)) };
      const b = new ChainBackend({ gno: rr, eth: rr }, { gno: wallet('g1user', 'g'), eth: failing }, vi.fn(), new Map(), TOKENS);
      await expect(b.claim('eth'), msg).rejects.toThrow(msg);
    }
  });

  it('without a faucet token in the config: refused, nothing read or signed', async () => {
    const { wallets, readers, fund } = setup();
    const backend = new ChainBackend(readers, wallets, fund, new Map(), { gno: TOKENS.gno });
    await expect(backend.claim('eth')).rejects.toThrow('no faucet token on eth');
    expect(wallets.eth.sent).toEqual([]);
  });
});
