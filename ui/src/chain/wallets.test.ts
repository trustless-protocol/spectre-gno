import { afterEach, describe, expect, it, vi } from 'vitest';
import facts from '../fixtures/tracker-facts.json';
import { tapeFetch, tapeRpc, type Tape } from '../tape';
import { GnoReader } from './gnoReader';
import type { AppConfig, Intent, TxConfirmation } from './types';
import { AdenaWallet, createWallets, LocalKeyWallet, MetaMaskWallet, type Adena, type AdenaResponse, type Eip1193 } from './wallets';

const ICS20 = '0x0c3f497a207ab01262d4c1bd74dd86c7028003b7';
const ERC20 = '0x96a6724f03966b5702a61ae5ac34d8ac3926a74d';
const ME = '0xd8e2427a778ee3d7ed838018a95c6ad03f45453f';
const G_ME = 'g1d598tyfatprdstalqutk62cnzpm3thvyy9mypg';
const cfg = {
  network: 'testnet',
  gno: { chainId: 'onyx-1', rpc: 'https://rpc.onyx.testnets.gno.land:443', transferRealm: 'gno.land/r/g1ns/spectre/transfer', router: 'gno.land/r/spectre/router' },
  eth: { chainId: '11155111', ics20Transfer: ICS20 },
  local: null,
} as unknown as AppConfig;

const ethIntent: Intent = { kind: 'ics20Transfer', denom: ERC20, amount: 1_500_000_000_000_000n, receiver: G_ME, sourceClient: 'gnoland-1', timeoutTimestamp: 1797173744n, memo: '' };
// Expected calldata from `cast calldata` (foundry 1.8.5), not from the app's ABI.
const APPROVE = '0x095ea7b30000000000000000000000000c3f497a207ab01262d4c1bd74dd86c7028003b70000000000000000000000000000000000000000000000000005543df729c000';
const SEND_TRANSFER =
  '0x2ac3dc38000000000000000000000000000000000000000000000000000000000000002000000000000000000000000096a6724f03966b5702a61ae5ac34d8ac3926a74d0000000000000000000000000000000000000000000000000005543df729c00000000000000000000000000000000000000000000000000000000000000000e000000000000000000000000000000000000000000000000000000000000001400000000000000000000000000000000000000000000000000000000000000180000000000000000000000000000000000000000000000000000000006b1eb1f000000000000000000000000000000000000000000000000000000000000001c0000000000000000000000000000000000000000000000000000000000000002867316435393874796661747072647374616c7175746b3632636e7a706d337468767979396d7970670000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000009676e6f6c616e642d31000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000087472616e736665720000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';
const word = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const rpcError = (code: number, message: string) => Object.assign(new Error(message), { code });

/**
 * MetaMask as an EIP-1193 provider: what it answers to each method (shapes as MetaMask returns them;
 * user rejection is EIP-1193 code 4001, an unknown chain 4902). `status` per sent tx: 1 mined, 0 reverted.
 */
function fakeMetaMask(o: { chain?: number; knows?: number[]; reject?: string[]; switchIgnored?: boolean; status?: number[]; callReverts?: string; revertData?: string } = {}) {
  let chain = o.chain ?? 11155111;
  const knows = new Set(o.knows ?? [1, 11155111]);
  const calls: { method: string; params?: unknown }[] = [];
  const sent: { to: string; data: string; from: string }[] = [];
  const provider: Eip1193 = {
    async request({ method, params }) {
      calls.push({ method, params });
      const p = params as Record<string, string>[];
      if (o.reject?.includes(method)) throw rpcError(4001, 'MetaMask Tx Signature: User denied transaction signature.');
      switch (method) {
        case 'eth_requestAccounts':
        case 'eth_accounts':
          return [ME];
        case 'eth_chainId':
          return `0x${chain.toString(16)}`;
        case 'wallet_switchEthereumChain': {
          const id = Number(p[0].chainId);
          if (!knows.has(id)) throw rpcError(4902, `Unrecognized chain ID "${p[0].chainId}". Try adding the chain using wallet_addEthereumChain first.`);
          if (!o.switchIgnored) chain = id;
          return null;
        }
        case 'wallet_addEthereumChain':
          knows.add(Number(p[0].chainId));
          chain = Number(p[0].chainId);
          return null;
        case 'eth_call':
          if (o.callReverts && p[0].data.startsWith(o.callReverts)) throw Object.assign(rpcError(3, 'execution reverted'), { data: o.revertData });
          return p[0].data.startsWith('0x095ea7b3') ? word(1) : word(7); // approve → true; sendTransfer → sequence 7
        case 'eth_sendTransaction':
          sent.push(p[0] as never);
          return word(0xa0 + sent.length);
        case 'eth_blockNumber':
          return '0x99';
        case 'eth_getTransactionReceipt': {
          const h = (params as string[])[0], i = Number(BigInt(h)) - 0xa1;
          return {
            transactionHash: h, blockHash: word(0xb0), blockNumber: `0x${(0x90 + i).toString(16)}`, status: `0x${o.status?.[i] ?? 1}`, from: ME, to: sent[i].to,
            logs: [], logsBloom: `0x${'0'.repeat(512)}`, gasUsed: '0x5208', cumulativeGasUsed: '0x5208', effectiveGasPrice: '0x1', transactionIndex: '0x0', type: '0x2', contractAddress: null,
          };
        }
      }
      throw rpcError(4200, `fake MetaMask: ${method} not answered`);
    },
  };
  return { provider, calls, sent, methods: () => calls.map((c) => c.method) };
}

const mm = (f: ReturnType<typeof fakeMetaMask>) => new MetaMaskWallet(f.provider, cfg, 5);

describe('MetaMaskWallet', () => {
  it('connects once and reads the account and chain', async () => {
    const f = fakeMetaMask();
    const w = mm(f);
    expect(await w.address()).toBe('0xd8e2427A778ee3d7eD838018A95C6Ad03f45453F'); // checksummed, as cast printed it
    await w.address();
    expect(await w.chainId()).toBe('11155111');
    expect(f.methods().filter((m) => m === 'eth_requestAccounts')).toHaveLength(1);
  });

  it('sends approve then sendTransfer on Sepolia, confirms once after inclusion with the sendTransfer tx', async () => {
    const f = fakeMetaMask();
    const onConfirm = vi.fn();
    const hash = await mm(f).signAndSend(ethIntent, onConfirm);
    expect(f.sent.map((t) => [t.to.toLowerCase(), t.data, t.from.toLowerCase()])).toEqual([
      [ERC20, APPROVE, ME],
      [ICS20, SEND_TRANSFER, ME],
    ]);
    // The approve is mined before the transfer is simulated and sent.
    const m = f.methods();
    expect(m.indexOf('eth_getTransactionReceipt')).toBeLessThan(m.lastIndexOf('eth_sendTransaction'));
    expect(hash).toBe(word(0xa2));
    expect(onConfirm.mock.calls).toEqual([[{ hash: word(0xa2), height: 0x91 }]]);
  });

  it('on another chain: asks to switch to Sepolia, then signs', async () => {
    const f = fakeMetaMask({ chain: 1 });
    await mm(f).signAndSend(ethIntent);
    expect(f.calls.find((c) => c.method === 'wallet_switchEthereumChain')?.params).toEqual([{ chainId: '0xaa36a7' }]);
    expect(f.sent).toHaveLength(2);
  });

  it('adds Sepolia when the wallet does not know it (4902)', async () => {
    const f = fakeMetaMask({ chain: 1, knows: [1] });
    await mm(f).switchChain();
    expect(f.calls.find((c) => c.method === 'wallet_addEthereumChain')?.params).toMatchObject([{ chainId: '0xaa36a7' }]);
    expect(await mm(f).chainId()).toBe('11155111');
  });

  it('refuses to sign when the wallet stays on another chain', async () => {
    const f = fakeMetaMask({ chain: 1, switchIgnored: true });
    const onConfirm = vi.fn();
    await expect(mm(f).signAndSend(ethIntent, onConfirm)).rejects.toThrow('MetaMask is on chain 1, not Sepolia (11155111): refusing to sign');
    expect(f.sent).toEqual([]);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('a refused switch, connection or signature is "Rejected in MetaMask", never confirmed', async () => {
    for (const [reject, chain, sends] of [
      ['wallet_switchEthereumChain', 1, 0],
      ['eth_requestAccounts', 11155111, 0],
      ['eth_sendTransaction', 11155111, 0],
    ] as const) {
      const f = fakeMetaMask({ chain, reject: [reject] });
      const onConfirm = vi.fn();
      await expect(mm(f).signAndSend(ethIntent, onConfirm), reject).rejects.toThrow('Rejected in MetaMask');
      expect(f.sent, reject).toHaveLength(sends);
      expect(onConfirm).not.toHaveBeenCalled();
    }
  });

  it('a reverted approve or sendTransfer rejects, never confirmed', async () => {
    for (const status of [[0], [1, 0]]) {
      const f = fakeMetaMask({ status });
      const onConfirm = vi.fn();
      await expect(mm(f).signAndSend(ethIntent, onConfirm)).rejects.toThrow(/transaction 0x0+a\d reverted/);
      expect(f.sent).toHaveLength(status.length);
      expect(onConfirm).not.toHaveBeenCalled();
    }
  });

  it('a sendTransfer that would revert is not sent', async () => {
    const f = fakeMetaMask({ callReverts: '0x2ac3dc38' });
    const onConfirm = vi.fn();
    await expect(mm(f).signAndSend(ethIntent, onConfirm)).rejects.toThrow('execution reverted');
    expect(f.sent.map((t) => t.data.slice(0, 10))).toEqual(['0x095ea7b3']);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('without the extension: a clear error; off Sepolia: refused at construction', async () => {
    await expect(new MetaMaskWallet(undefined, cfg).address()).rejects.toThrow('MetaMask not found');
    expect(() => new MetaMaskWallet(fakeMetaMask().provider, { ...cfg, eth: { ...cfg.eth, chainId: '1' } })).toThrow('Sepolia (11155111) only');
  });
});

// A real gno Transfer (MVP 07's devnet, src/fixtures/tracker-facts.json): its `tx` answer, and what
// Adena's DoContract with commit returns for such a tx (tm2-js-client 4.0.0's broadcast_tx_commit
// adapter: hash as upper-case hex, height as a decimal string, check_tx/deliver_tx ResponseBase).
const real = (facts as { packet: { tx: TxConfirmation }; tape: Tape }[]).find((c) => c.packet.tx.hash === 'X1wiigYnLh1a3dE0E7n/OEMKjStc2Sgft7ukmDTTxJ8=')!;
const realTx = real.tape[`gno tx ${JSON.stringify({ hash: real.packet.tx.hash })}`] as { tx_result: unknown };
const committed = {
  hash: Buffer.from(real.packet.tx.hash, 'base64').toString('hex').toUpperCase(),
  height: String(real.packet.tx.height),
  check_tx: { ResponseBase: { Error: null, Log: '' } },
  deliver_tx: realTx.tx_result,
};
const res = <D,>(status: 'success' | 'failure', type: string, data: D | null = null, code = status === 'success' ? 0 : 4001): AdenaResponse<D> => ({ code, status, type, message: type, data });

/** Adena's injected provider, answering as onbloc/adena-wallet's sdk types say (codes and types from its WalletResponse tables). */
function fakeAdena(o: { network?: string; knows?: string[]; reject?: string[]; switchIgnored?: boolean; connected?: boolean; doContract?: AdenaResponse<never> } = {}) {
  let network = o.network ?? 'onyx-1';
  const knows = new Set(o.knows ?? ['gnoland1', 'onyx-1']);
  const calls: [string, unknown][] = [];
  const rejected = (m: string, type: string) => (o.reject?.includes(m) ? res('failure', type, null, 4000) : null);
  const adena: Adena = {
    async AddEstablish(name) {
      calls.push(['AddEstablish', name]);
      return rejected('AddEstablish', 'CONNECTION_REJECTED') ?? (o.connected ? res('failure', 'ALREADY_CONNECTED') : res('success', 'CONNECTION_SUCCESS', {}));
    },
    async GetAccount() {
      calls.push(['GetAccount', null]);
      return res('success', 'GET_ACCOUNT', { address: G_ME, chainId: network });
    },
    async SwitchNetwork(chainId) {
      calls.push(['SwitchNetwork', chainId]);
      if (!knows.has(chainId)) return res('failure', 'UNADDED_NETWORK');
      if (chainId === network) return res('failure', 'REDUNDANT_CHANGE_REQUEST');
      const r = rejected('SwitchNetwork', 'SWITCH_NETWORK_REJECTED');
      if (r) return r;
      if (!o.switchIgnored) network = chainId;
      return res('success', 'SWITCH_NETWORK_SUCCESS', { chainId });
    },
    async AddNetwork(n) {
      calls.push(['AddNetwork', n]);
      knows.add(n.chainId);
      return res('success', 'ADD_NETWORK_SUCCESS', n);
    },
    async DoContract(tx) {
      calls.push(['DoContract', tx]);
      return (rejected('DoContract', 'TRANSACTION_REJECTED') ?? o.doContract ?? res('success', 'TRANSACTION_SUCCESS', committed)) as never;
    },
  };
  return { adena, calls, named: (m: string) => calls.filter(([n]) => n === m).map(([, a]) => a) };
}

const gnoIntent: Intent = { kind: 'ics20Transfer', denom: 'ugnot', amount: 1000n, receiver: ME, sourceClient: 'spectre-1', timeoutTimestamp: 1797175171n, memo: '' };
const call = (send: string, denom = 'ugnot') => ({
  messages: [{ type: '/vm.m_call', value: { caller: G_ME, send, pkg_path: 'gno.land/r/g1ns/spectre/transfer', func: 'Transfer', args: [denom, '1000', ME, 'spectre-1', '1797175171', ''] } }],
  memo: '',
  commit: true,
});

describe('AdenaWallet', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('connects once (already connected is fine) and reads the account and chain', async () => {
    for (const connected of [false, true]) {
      const f = fakeAdena({ connected });
      const w = new AdenaWallet(f.adena, cfg);
      expect([await w.address(), await w.chainId()]).toEqual([G_ME, 'onyx-1']);
      expect(f.named('AddEstablish')).toEqual(['Spectre on gno']);
    }
  });

  it('signs ugnot as one MsgCall of Transfer sending the ugnot, confirms once with the tx the tracker can read', async () => {
    const f = fakeAdena();
    const onConfirm = vi.fn();
    const hash = await new AdenaWallet(f.adena, cfg).signAndSend(gnoIntent, onConfirm);
    expect(f.named('DoContract')).toEqual([call('1000ugnot')]);
    expect(hash).toBe(real.packet.tx.hash);
    expect(onConfirm.mock.calls).toEqual([[real.packet.tx]]);
    // The confirmation is in gnokey's form: the real reader finds the packet from it.
    vi.stubGlobal('fetch', tapeFetch(tapeRpc(real.tape, 'gno')));
    const packet = await new GnoReader('http://gno', { gno: { router: 'gno.land/r/spectre/router' } } as AppConfig).sentPacket(onConfirm.mock.calls[0][0]);
    expect(packet).toMatchObject({ sourceClient: 'spectre-1', destClient: 'gnoland-1', sequence: '1' });
  });

  it('a voucher sends no coins', async () => {
    const f = fakeAdena();
    const denom = `ibc/${'AB'.repeat(32)}`;
    await new AdenaWallet(f.adena, cfg).signAndSend({ ...gnoIntent, denom });
    expect(f.named('DoContract')).toEqual([call('', denom)]);
  });

  it('on another network: switches to Onyx, adding it first when Adena lacks it', async () => {
    const f = fakeAdena({ network: 'gnoland1', knows: ['gnoland1'] });
    await new AdenaWallet(f.adena, cfg).signAndSend(gnoIntent);
    expect(f.named('AddNetwork')).toEqual([{ chainId: 'onyx-1', chainName: 'Onyx testnet', rpcUrl: 'https://rpc.onyx.testnets.gno.land:443' }]);
    expect(f.named('SwitchNetwork')).toEqual(['onyx-1', 'onyx-1']);
    expect(f.named('DoContract')).toHaveLength(1);
  });

  it('refuses to sign when Adena stays on another network', async () => {
    const f = fakeAdena({ network: 'gnoland1', switchIgnored: true });
    const onConfirm = vi.fn();
    await expect(new AdenaWallet(f.adena, cfg).signAndSend(gnoIntent, onConfirm)).rejects.toThrow('Adena is on gnoland1, not Onyx testnet (onyx-1): refusing to sign');
    expect(f.named('DoContract')).toEqual([]);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('a refused connection, switch or transaction is "Rejected in Adena", never confirmed', async () => {
    for (const [reject, network] of [['AddEstablish', 'onyx-1'], ['SwitchNetwork', 'gnoland1'], ['DoContract', 'onyx-1']] as const) {
      const f = fakeAdena({ reject: [reject], network });
      const onConfirm = vi.fn();
      const w = new AdenaWallet(f.adena, cfg);
      await expect(w.signAndSend(gnoIntent, onConfirm), reject).rejects.toThrow('Rejected in Adena');
      expect(onConfirm).not.toHaveBeenCalled();
      if (reject !== 'DoContract') expect(f.named('DoContract'), reject).toEqual([]);
      // A refused connection is not asked again on the next poll.
      if (reject === 'AddEstablish') await expect(w.address()).rejects.toThrow('Rejected in Adena');
      if (reject === 'AddEstablish') expect(f.named('AddEstablish')).toHaveLength(1);
    }
  });

  it('a failed transaction rejects, never confirmed', async () => {
    const failed = { ...committed, deliver_tx: { ResponseBase: { Error: { '@type': '/std.InternalError' }, Log: 'panic: insufficient funds' } } };
    for (const [doContract, msg] of [
      [res('failure', 'TRANSACTION_FAILED', { hash: committed.hash, error: 'insufficient funds' }), 'Adena transfer: TRANSACTION_FAILED'],
      [res('success', 'TRANSACTION_SUCCESS', failed), 'failed: panic: insufficient funds'],
      [res('success', 'TRANSACTION_SUCCESS', { hash: committed.hash }), 'not in a block'], // a broadcast_tx_sync answer: no height
      [res('success', 'TRANSACTION_SUCCESS', { ...committed, hash: 'zz' }), 'unknown tx hash'],
    ] as const) {
      const onConfirm = vi.fn();
      await expect(new AdenaWallet(fakeAdena({ doContract: doContract as never }).adena, cfg).signAndSend(gnoIntent, onConfirm)).rejects.toThrow(msg);
      expect(onConfirm).not.toHaveBeenCalled();
    }
  });

  it('without the extension: a clear error; off Onyx: refused at construction', async () => {
    await expect(new AdenaWallet(undefined, cfg).address()).rejects.toThrow('Adena not found');
    expect(() => new AdenaWallet(fakeAdena().adena, { ...cfg, gno: { ...cfg.gno, chainId: 'gnoland1' } })).toThrow('Onyx testnet (onyx-1) or gno.land mainnet (gnoland-1) only');
  });

  it('on gno.land mainnet: switches to gnoland-1, adding it as "gno.land mainnet" when Adena lacks it', async () => {
    const f = fakeAdena({ network: 'onyx-1', knows: ['onyx-1'] });
    const main = { ...cfg, network: 'mainnet', gno: { ...cfg.gno, chainId: 'gnoland-1', rpc: 'https://rpc.gno.land:443' } };
    await new AdenaWallet(f.adena, main).signAndSend(gnoIntent);
    expect(f.named('AddNetwork')).toEqual([{ chainId: 'gnoland-1', chainName: 'gno.land mainnet', rpcUrl: 'https://rpc.gno.land:443' }]);
    expect(f.named('SwitchNetwork')).toEqual(['gnoland-1', 'gnoland-1']);
    expect(f.named('DoContract')).toHaveLength(1);
  });

  it('finds window.adena injected after the app started', async () => {
    const w = new AdenaWallet(undefined, cfg); // the extension had not injected yet
    const g = globalThis as { adena?: unknown };
    g.adena = fakeAdena().adena;
    try {
      await expect(w.address()).resolves.toMatch(/^g1/);
    } finally {
      delete g.adena;
    }
  });
});

describe('wallet choice from config', () => {
  const devnet = { network: 'devnet', local: { gno: 'g1user', eth: '0xuser' }, gno: { chainId: 'spectre-gno-devnet' }, eth: { chainId: '3151908' } } as unknown as AppConfig;
  const injected = { ethereum: fakeMetaMask().provider, adena: fakeAdena().adena };

  it('devnet defaults to the local signer; testnet to MetaMask and Adena', () => {
    const d = createWallets(devnet, {}, injected);
    expect([d.eth, d.gno].map((w) => w.constructor)).toEqual([LocalKeyWallet, LocalKeyWallet]);
    const t = createWallets(cfg, {}, injected);
    expect(t.eth).toBeInstanceOf(MetaMaskWallet);
    expect(t.gno).toBeInstanceOf(AdenaWallet);
  });

  it('the local signer on testnet needs the VITE flag and a signer server that signs', async () => {
    expect(() => createWallets(cfg, { VITE_ETH_WALLET: 'local' }, injected)).toThrow('needs VITE_ALLOW_TESTNET_LOCAL_SIGNER=1');
    expect(() => createWallets(cfg, { VITE_GNO_WALLET: 'local', VITE_ALLOW_TESTNET_LOCAL_SIGNER: 'true' }, injected)).toThrow('needs VITE_ALLOW_TESTNET_LOCAL_SIGNER=1');
    const flag = { VITE_ETH_WALLET: 'local', VITE_GNO_WALLET: 'local', VITE_ALLOW_TESTNET_LOCAL_SIGNER: '1' };
    expect(() => createWallets(cfg, flag, injected)).toThrow('the signer server signs nothing on testnet');
    const w = createWallets({ ...cfg, local: { gno: 'g1tester', eth: '0xtester' } }, flag, injected);
    expect([await w.gno.address(), await w.gno.chainId(), await w.eth.address(), await w.eth.chainId()]).toEqual(['g1tester', 'onyx-1', '0xtester', '11155111']);
  });

  it('the extension wallets refuse the devnet chains', () => {
    expect(() => createWallets(devnet, { VITE_ETH_WALLET: 'metamask' }, injected)).toThrow('Sepolia (11155111) only');
    expect(() => createWallets(devnet, { VITE_GNO_WALLET: 'adena' }, injected)).toThrow('Onyx testnet (onyx-1) or gno.land mainnet (gnoland-1) only');
  });
});

// --- Faucet claims and GRC20 sends (spec F1, F2, F4) ---

const SPT = '0x2222222222222222222222222222222222222222';
const SGT_REALM = 'gno.land/r/g1ns/spectre/faucetgrc20';
const SGT = `${SGT_REALM}.SGT`; // grc20reg key = the ICS20 denom
const TRANSFER_ADDR = 'g1ah6rxwkf7jz2qcrkmw4yph6dwxtj5yh0xlq0pd';
const ethFaucet: Intent = { kind: 'faucet', chain: 'eth', token: SPT };
const gnoFaucet: Intent = { kind: 'faucet', chain: 'gno', token: SGT_REALM };
// From `cast sig 'faucet()'` and `cast calldata 'FaucetWait(uint256)' 1797180000` (foundry 1.8.5).
const FAUCET = '0xde5f72fd';
const FAUCET_WAIT = '0x381a74f6000000000000000000000000000000000000000000000000000000006b1eca60';

describe('MetaMaskWallet faucet claim', () => {
  it("calls the token's faucet() and confirms once after inclusion", async () => {
    const f = fakeMetaMask();
    const onConfirm = vi.fn();
    expect(await mm(f).signAndSend(ethFaucet, onConfirm)).toBe(word(0xa1));
    expect(f.sent.map((t) => [t.to.toLowerCase(), t.data, t.from.toLowerCase()])).toEqual([[SPT, FAUCET, ME]]);
    expect(onConfirm.mock.calls).toEqual([[{ hash: word(0xa1), height: 0x90 }]]);
  });

  it('a claim within the wait reverts in simulation (FaucetWait): nothing sent, never confirmed', async () => {
    const f = fakeMetaMask({ callReverts: FAUCET, revertData: FAUCET_WAIT });
    const onConfirm = vi.fn();
    await expect(mm(f).signAndSend(ethFaucet, onConfirm)).rejects.toThrow(/FaucetWait[\s\S]*1797180000/);
    expect(f.sent).toEqual([]);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('a rejected signature or a reverted claim rejects, never confirmed', async () => {
    for (const [o, msg] of [[{ reject: ['eth_sendTransaction'] }, 'Rejected in MetaMask'], [{ status: [0] }, 'reverted']] as [Parameters<typeof fakeMetaMask>[0], string][]) {
      const onConfirm = vi.fn();
      await expect(mm(fakeMetaMask(o)).signAndSend(ethFaucet, onConfirm)).rejects.toThrow(msg);
      expect(onConfirm).not.toHaveBeenCalled();
    }
  });
});

describe('AdenaWallet faucet claim and GRC20 send', () => {
  const grc20Cfg = { ...cfg, gno: { ...cfg.gno, transferAddress: TRANSFER_ADDR } } as AppConfig;
  const msg = (pkg_path: string, func: string, args: string[], send = '') => ({ type: '/vm.m_call', value: { caller: G_ME, send, pkg_path, func, args } });

  it("claims with one MsgCall of the realm's Faucet and confirms once", async () => {
    const f = fakeAdena();
    const onConfirm = vi.fn();
    await new AdenaWallet(f.adena, cfg).signAndSend(gnoFaucet, onConfirm);
    expect(f.named('DoContract')).toEqual([{ messages: [msg(SGT_REALM, 'Faucet', [])], memo: '', commit: true }]);
    expect(onConfirm.mock.calls).toEqual([[real.packet.tx]]);
  });

  it('a claim within the wait fails in the block (the realm panics): rejected with its log, never confirmed', async () => {
    const waited = { ...committed, deliver_tx: { ResponseBase: { Error: { '@type': '/vm.VMError' }, Log: 'faucet: wait until 1797180000' } } };
    const onConfirm = vi.fn();
    const w = new AdenaWallet(fakeAdena({ doContract: res('success', 'TRANSACTION_SUCCESS', waited) as never }).adena, cfg);
    await expect(w.signAndSend(gnoFaucet, onConfirm)).rejects.toThrow('faucet: wait until 1797180000');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('a rejected claim is "Rejected in Adena"', async () => {
    const onConfirm = vi.fn();
    await expect(new AdenaWallet(fakeAdena({ reject: ['DoContract'] }).adena, cfg).signAndSend(gnoFaucet, onConfirm)).rejects.toThrow('Rejected in Adena');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("a GRC20 send is one approval: the token realm's Approve of the transfer realm, then Transfer of the registry key, no coins", async () => {
    const f = fakeAdena();
    const onConfirm = vi.fn();
    expect(await new AdenaWallet(f.adena, grc20Cfg).signAndSend({ ...gnoIntent, denom: SGT }, onConfirm)).toBe(real.packet.tx.hash);
    expect(f.named('DoContract')).toEqual([
      {
        messages: [msg(SGT_REALM, 'Approve', [TRANSFER_ADDR, '1000']), msg('gno.land/r/g1ns/spectre/transfer', 'Transfer', [SGT, '1000', ME, 'spectre-1', '1797175171', ''])],
        memo: '',
        commit: true,
      },
    ]);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('a GRC20 under a registered-name namespace (nym-…, with a hyphen) approves its own realm', async () => {
    const f = fakeAdena();
    const realm = 'gno.land/r/nym-trustless001/spectre/faucetgrc20';
    await new AdenaWallet(f.adena, grc20Cfg).signAndSend({ ...gnoIntent, denom: `${realm}.SGT` });
    expect((f.named('DoContract') as { messages: unknown[] }[])[0].messages[0]).toEqual(msg(realm, 'Approve', [TRANSFER_ADDR, '1000']));
  });

  it('a GRC20 send is refused before any prompt without the transfer realm address, or for a denom that is no registry key', async () => {
    for (const [c, denom, m] of [
      [cfg, SGT, 'gno.realms.transfer_address'],
      [grc20Cfg, SGT_REALM, 'not ugnot, ibc/<HASH> or a GRC20 registry key'], // the bare realm path is not the key
      [grc20Cfg, 'gno.land/r/x/../y.SGT', 'not ugnot'],
    ] as const) {
      const f = fakeAdena();
      await expect(new AdenaWallet(f.adena, c).signAndSend({ ...gnoIntent, denom }), denom).rejects.toThrow(m);
      expect(f.named('DoContract')).toEqual([]);
    }
  });
});

describe('LocalKeyWallet', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts a faucet intent as it is (no bigints) with its chain id; confirms with the server answer', async () => {
    const posted: unknown[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
      posted.push([url, JSON.parse(init.body)]);
      return new Response(JSON.stringify({ hash: 'h', height: 5 }));
    });
    const onConfirm = vi.fn();
    expect(await new LocalKeyWallet(G_ME, 'onyx-1').signAndSend(gnoFaucet, onConfirm)).toBe('h');
    expect(posted).toEqual([['/api/sign', { chainId: 'onyx-1', intent: gnoFaucet }]]);
    expect(onConfirm.mock.calls).toEqual([[{ hash: 'h', height: 5 }]]);
  });

  it("a server refusal rejects, never confirmed", async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: "token must be the profile's gno faucet token" }), { status: 400 }));
    const onConfirm = vi.fn();
    await expect(new LocalKeyWallet(G_ME, 'onyx-1').signAndSend(gnoFaucet, onConfirm)).rejects.toThrow('faucet token');
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
