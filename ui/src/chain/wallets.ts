import { BaseError, createWalletClient, custom, hexToBytes, publicActions, type Abi, type Address, type ContractFunctionName } from 'viem';
import { sepolia } from 'viem/chains';
import { erc20Abi, ics20Abi } from './abi';
import type { AppConfig, ChainKey, Intent, TxConfirmation, Wallet } from './types';

/** POST to the signer server (through the dev server's /api proxy); its `{ error }` becomes the thrown message. */
export async function api<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
  return j as T;
}

/** Bigints travel as decimal strings. */
export const intentToWire = (i: Intent) => (i.kind === 'faucet' ? i : { ...i, amount: i.amount.toString(), timeoutTimestamp: i.timeoutTimestamp.toString() });

/**
 * A test account whose key the local signer server (server/signer.ts) holds; the browser only names
 * the intent and the chain id, and the server refuses any chain but its network's (devnet; testnet
 * only with ALLOW_TESTNET_LOCAL_SIGNER=1 and the profile's test-user keys).
 */
export class LocalKeyWallet implements Wallet {
  constructor(
    private addr: string,
    private id: string,
  ) {}

  address = async () => this.addr;
  chainId = async () => this.id;

  async signAndSend(intent: Intent, onConfirm?: (c: TxConfirmation) => void): Promise<string> {
    // The server answers once the transaction is in a block.
    const c = await api<TxConfirmation>('sign', { chainId: this.id, intent: intentToWire(intent) });
    onConfirm?.(c);
    return c.hash;
  }
}

/** A wallet that can be asked to move to the app's chain (the wrong-network warning's button). */
export interface SwitchingWallet extends Wallet {
  switchChain(): Promise<void>;
}

/** An EIP-1193 provider (window.ethereum). */
export interface Eip1193 {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
}

/** Whether `e` is, or wraps, an EIP-1193 user rejection (code 4001). */
const userRejected = (e: unknown) =>
  e instanceof BaseError ? !!e.walk((x) => (x as { code?: unknown }).code === 4001) : (e as { code?: unknown })?.code === 4001;

/**
 * MetaMask (or any EIP-1193 wallet) on Sepolia, through a viem walletClient over the injected
 * provider. Signs only while the wallet is on Sepolia: it asks to switch (adding Sepolia if the
 * wallet lacks it) and refuses if the wallet stays elsewhere. The intent is LocalKeyWallet's
 * Ethereum path: `approve` then `sendTransfer`, each simulated first and waited for; a faucet claim
 * is the token's `faucet()`, simulated (so a FaucetWait revert is never sent) and waited for.
 */
export class MetaMaskWallet implements SwitchingWallet {
  constructor(
    private provider: Eip1193 | undefined,
    private cfg: AppConfig,
    private pollingInterval = 2_000,
  ) {
    if (cfg.eth.chainId !== String(sepolia.id)) throw new Error(`MetaMaskWallet signs on Sepolia (${sepolia.id}) only, the app is on ${cfg.eth.chainId}`);
  }

  private client() {
    if (!this.provider) throw new Error('MetaMask not found: install the extension (or another EIP-1193 wallet) and reload');
    return createWalletClient({ chain: sepolia, transport: custom(this.provider), pollingInterval: this.pollingInterval }).extend(publicActions);
  }

  private async wrap<T>(f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (userRejected(e)) throw new Error('Rejected in MetaMask');
      throw e;
    }
  }

  // Asked once per page load (the app polls; a rejection stays until reload instead of prompting again).
  private connected?: Promise<unknown>;

  address = () =>
    this.wrap(async () => {
      await (this.connected ??= this.client().requestAddresses());
      const [a] = await this.client().getAddresses();
      if (!a) throw new Error('MetaMask has no account connected');
      return a;
    });

  chainId = () => this.wrap(async () => String(await this.client().getChainId()));

  switchChain = () =>
    this.wrap(async () => {
      const c = this.client();
      try {
        await c.switchChain({ id: sepolia.id });
      } catch (e) {
        // 4902: the wallet does not know the chain; adding it also switches to it.
        if (!(e instanceof BaseError && e.walk((x) => (x as { code?: unknown }).code === 4902))) throw e;
        await c.addChain({ chain: sepolia });
      }
    });

  signAndSend(intent: Intent, onConfirm?: (c: TxConfirmation) => void): Promise<string> {
    return this.wrap(async () => {
      if ((await this.chainId()) !== String(sepolia.id)) await this.switchChain();
      const on = await this.chainId();
      if (on !== String(sepolia.id)) throw new Error(`MetaMask is on chain ${on}, not Sepolia (${sepolia.id}): refusing to sign`);
      const c = this.client(), account = await this.address();
      const tx = async <const abi extends Abi>(address: Address, abi: abi, functionName: ContractFunctionName<abi, 'nonpayable'>, args: readonly unknown[]): Promise<TxConfirmation> => {
        // viem's generic types do not narrow a runtime function name; the ABI check happens in simulate.
        const { request } = await c.simulateContract({ account, address, abi, functionName, args } as never);
        const hash = await c.writeContract(request as never);
        const r = await c.waitForTransactionReceipt({ hash });
        if (r.status !== 'success') throw new Error(`transaction ${hash} reverted`);
        return { hash, height: Number(r.blockNumber) };
      };
      if (intent.kind === 'faucet') {
        const claimed = await tx(intent.token as Address, erc20Abi, 'faucet', []);
        onConfirm?.(claimed);
        return claimed.hash;
      }
      const { denom, amount, receiver, sourceClient, timeoutTimestamp, memo } = intent;
      await tx(denom as Address, erc20Abi, 'approve', [this.cfg.eth.ics20Transfer, amount]);
      const sent = await tx(this.cfg.eth.ics20Transfer, ics20Abi, 'sendTransfer', [
        { denom: denom as Address, amount, receiver, sourceClient, destPort: 'transfer', timeoutTimestamp, memo },
      ]);
      onConfirm?.(sent);
      return sent.hash;
    });
  }
}

/** Adena's answer to every call (`WalletResponse` of onbloc/adena-wallet's sdk). */
export interface AdenaResponse<D = unknown> {
  code: number;
  status: 'success' | 'failure';
  type: string;
  message: string;
  data: D | null;
}
type TxResult = { ResponseBase?: { Error?: unknown; Log?: string } };

/** The part of Adena's injected provider (window.adena) this app calls. */
export interface Adena {
  AddEstablish(name: string): Promise<AdenaResponse>;
  GetAccount(): Promise<AdenaResponse<{ address: string; chainId: string }>>;
  SwitchNetwork(chainId: string): Promise<AdenaResponse>;
  AddNetwork(network: { chainId: string; chainName: string; rpcUrl: string }): Promise<AdenaResponse>;
  DoContract(tx: { messages: { type: string; value: unknown }[]; memo?: string; commit?: boolean }): Promise<
    AdenaResponse<{ hash: string; height: string; check_tx?: TxResult; deliver_tx?: TxResult }>
  >;
}

/** The public gno chains AdenaWallet signs on (chain id -> the name Adena adds it under). */
export const GNO_CHAINS: Record<string, string> = { 'onyx-1': 'Onyx testnet', 'gnoland-1': 'gno.land mainnet' };

/** A tx hash as gnokey and the tm2 `tx` RPC take it (base64); Adena's tm2-js-client gives hex. */
export function gnoTxHash(h: string): string {
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(h)) return btoa(String.fromCharCode(...hexToBytes(`0x${h.replace(/^0x/, '')}`)));
  if (/^[A-Za-z0-9+/]{43}=$/.test(h)) return h;
  throw new Error(`Adena returned an unknown tx hash ${JSON.stringify(h)}`);
}

/**
 * Adena on the app's public gno chain (GNO_CHAINS): connects (AddEstablish), reads the account (GetAccount), switches or adds it
 * (SwitchNetwork, AddNetwork) and signs one MsgCall of the transfer realm's `Transfer` (DoContract
 * with `commit: true`, so it answers once the tx is in a block), sending the ugnot along for ugnot.
 * A GRC20 (denom = its registry key `<realm path>.<SYMBOL>`) goes as two MsgCalls in that one
 * transaction, so one approval in Adena: the token realm's `Approve(transfer realm address, amount)`,
 * then `Transfer`. Adena signs every message of a
 * DoContract in one document (onbloc/adena-wallet @ 02b38c62, as at ee9dd38d:
 * `src/inject/executor/executor.ts` validateMessages loops over all, `services/transaction/transaction.ts`
 * createDocument maps them all into `msgs`). A faucet claim is one MsgCall of the token's `Faucet`.
 */
export class AdenaWallet implements SwitchingWallet {
  constructor(
    private adena: Adena | undefined,
    private cfg: AppConfig,
  ) {
    if (!Object.hasOwn(GNO_CHAINS, cfg.gno.chainId))
      throw new Error(`AdenaWallet signs on ${Object.entries(GNO_CHAINS).map(([id, n]) => `${n} (${id})`).join(' or ')} only, the app is on ${cfg.gno.chainId}`);
    this.chain = cfg.gno.chainId;
  }

  /** The app's gno chain id, one of GNO_CHAINS. */
  private chain: string;

  private wallet(): Adena {
    // Adena injects window.adena from a script it loads after the page starts, so look again on use.
    this.adena ??= (globalThis as { adena?: Adena }).adena;
    if (!this.adena) throw new Error('Adena not found: install the extension and reload');
    return this.adena;
  }

  /** `r` must be a success; rejections say so plainly. */
  private static ok<D>(r: AdenaResponse<D>, what: string, also: string[] = []): AdenaResponse<D> {
    if (r?.status === 'success' || also.includes(r?.type)) return r;
    if (/REJECTED$/.test(r?.type)) throw new Error('Rejected in Adena');
    throw new Error(`Adena ${what}: ${r?.message ?? 'no answer'} (${r?.type})`);
  }

  // Asked once per page load (the app polls; a rejection stays until reload instead of prompting again).
  private connected?: Promise<unknown>;

  private async account() {
    const a = this.wallet();
    await (this.connected ??= a.AddEstablish('Spectre on gno').then((r) => AdenaWallet.ok(r, 'connect', ['ALREADY_CONNECTED'])));
    const d = AdenaWallet.ok(await a.GetAccount(), 'account').data;
    if (!d?.address) throw new Error('Adena has no account');
    return d;
  }

  address = async () => (await this.account()).address;
  chainId = async () => (await this.account()).chainId;

  async switchChain() {
    const a = this.wallet();
    let r = await a.SwitchNetwork(this.chain);
    if (r?.type === 'UNADDED_NETWORK') {
      AdenaWallet.ok(await a.AddNetwork({ chainId: this.chain, chainName: GNO_CHAINS[this.chain], rpcUrl: this.cfg.gno.rpc }), 'add network', ['NETWORK_ALREADY_EXISTS']);
      r = await a.SwitchNetwork(this.chain);
    }
    AdenaWallet.ok(r, 'switch network', ['REDUNDANT_CHANGE_REQUEST']);
  }

  async signAndSend(intent: Intent, onConfirm?: (c: TxConfirmation) => void): Promise<string> {
    let acct = await this.account();
    if (acct.chainId !== this.chain) {
      await this.switchChain();
      acct = await this.account();
      if (acct.chainId !== this.chain) throw new Error(`Adena is on ${acct.chainId}, not ${GNO_CHAINS[this.chain]} (${this.chain}): refusing to sign`);
    }
    const call = (pkg_path: string, func: string, args: unknown[], send = '') => ({ type: '/vm.m_call', value: { caller: acct.address, send, pkg_path, func, args: args.map(String) } });
    let messages;
    if (intent.kind === 'faucet') messages = [call(intent.token, 'Faucet', [])];
    else {
      const { denom, amount, receiver, sourceClient, timeoutTimestamp, memo } = intent;
      const transfer = call(this.cfg.gno.transferRealm, 'Transfer', [denom, amount, receiver, sourceClient, timeoutTimestamp, memo], denom === 'ugnot' ? `${amount}ugnot` : '');
      if (denom === 'ugnot' || denom.startsWith('ibc/')) messages = [transfer];
      else {
        // A GRC20: the transfer realm pulls it with TransferFrom, so approve it first on its realm.
        const realm = /^(gno\.land\/r\/[a-z0-9_/-]+)\.[A-Za-z0-9]+$/.exec(denom)?.[1];
        if (!realm) throw new Error(`denom ${denom} is not ugnot, ibc/<HASH> or a GRC20 registry key <realm path>.<SYMBOL>`);
        const spender = this.cfg.gno.transferAddress;
        if (!spender) throw new Error('the app has no transfer realm address (profile gno.realms.transfer_address): cannot approve a GRC20');
        messages = [call(realm, 'Approve', [spender, amount]), transfer];
      }
    }
    const r = AdenaWallet.ok(await this.wallet().DoContract({ messages, memo: '', commit: true }), intent.kind === 'faucet' ? 'faucet' : 'transfer');
    const d = r.data;
    const failed = d?.check_tx?.ResponseBase?.Error || d?.deliver_tx?.ResponseBase?.Error;
    if (!d?.hash || failed || !(Number(d.height) > 0))
      throw new Error(`Adena: transaction ${d?.hash ?? '(no hash)'} failed: ${d?.deliver_tx?.ResponseBase?.Log || d?.check_tx?.ResponseBase?.Log || 'not in a block'}`);
    const c = { hash: gnoTxHash(d.hash), height: Number(d.height) };
    onConfirm?.(c);
    return c.hash;
  }
}

type Choice = Record<string, () => Wallet>;

/**
 * Wallet per chain. The default comes from the network: devnet `local`, any other network
 * `metamask` (Ethereum) and `adena` (gno). VITE_ETH_WALLET=local|metamask and
 * VITE_GNO_WALLET=local|adena override it; `local` off the devnet also needs
 * VITE_ALLOW_TESTNET_LOCAL_SIGNER=1 and a signer server started with ALLOW_TESTNET_LOCAL_SIGNER=1.
 */
export function createWallets(
  cfg: AppConfig,
  env: { VITE_ETH_WALLET?: string; VITE_GNO_WALLET?: string; VITE_ALLOW_TESTNET_LOCAL_SIGNER?: string },
  injected: { ethereum?: Eip1193; adena?: Adena } = globalThis as never,
): Record<ChainKey, Wallet> {
  const devnet = cfg.network === 'devnet';
  const pick = (name: string, value: string, choices: Choice) => {
    const make = choices[value];
    if (!make) throw new Error(`${name}=${value}: expected one of ${Object.keys(choices).join(', ')}`);
    return make();
  };
  const local = (chain: ChainKey) => {
    if (!devnet && env.VITE_ALLOW_TESTNET_LOCAL_SIGNER !== '1')
      throw new Error(`the local signer on ${cfg.network} needs VITE_ALLOW_TESTNET_LOCAL_SIGNER=1 (and the signer server started with ALLOW_TESTNET_LOCAL_SIGNER=1)`);
    if (!cfg.local) throw new Error(`the signer server signs nothing on ${cfg.network}: start it with ALLOW_TESTNET_LOCAL_SIGNER=1`);
    return new LocalKeyWallet(cfg.local[chain], cfg[chain].chainId);
  };
  return {
    eth: pick('VITE_ETH_WALLET', env.VITE_ETH_WALLET || (devnet ? 'local' : 'metamask'), {
      local: () => local('eth'),
      metamask: () => new MetaMaskWallet(injected.ethereum, cfg),
    }),
    gno: pick('VITE_GNO_WALLET', env.VITE_GNO_WALLET || (devnet ? 'local' : 'adena'), {
      local: () => local('gno'),
      adena: () => new AdenaWallet(injected.adena, cfg),
    }),
  };
}
