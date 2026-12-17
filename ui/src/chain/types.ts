// The app's three layers (spec "Architecture for replaceable wallets"):
//   screens → Backend → one ChainReader + one Wallet per chain.
// Screens never touch a chain or a key; the Backend never knows which Wallet implementation it has.
// Shared with the signer server (server/signer.ts): type-only imports there.

export type ChainKey = 'gno' | 'eth';

/**
 * A chain-neutral description of what the user wants signed. Each Wallet maps it to its chain's
 * transactions: on gno one MsgCall `Transfer` of the transfer realm (sending the ugnot along; for a
 * GRC20, the token's `Approve` of the transfer realm first); on Ethereum `approve(ICS20Transfer,
 * amount)` then `ICS20Transfer.sendTransfer`, as one intent. A faucet claim calls the faucet token's
 * `faucet()` (Ethereum) or `Faucet` (gno).
 */
export type Intent = Ics20TransferIntent | FaucetIntent;

/** Spec F4: claim the faucet token (F1 on Ethereum, F2 on gno) for the signing account. */
export interface FaucetIntent {
  kind: 'faucet';
  chain: ChainKey;
  /** The ERC20 address (Ethereum) or the GRC20 realm path (gno). */
  token: string;
}

export interface Ics20TransferIntent {
  kind: 'ics20Transfer';
  /** gno: `ugnot`, a voucher `ibc/<HASH>` or a GRC20's registry key `<realm path>.<SYMBOL>`. Ethereum: the ERC20 (or IBCERC20 voucher) address. */
  denom: string;
  /** Base units. gno takes at most int64 (see units.ts). */
  amount: bigint;
  /** The address on the other chain (Ethereum `0x…`, gno `g1…`). */
  receiver: string;
  /** The client on the sending chain that the packet leaves through. */
  sourceClient: string;
  /** Unix seconds; the gno router accepts at most 24 h ahead. */
  timeoutTimestamp: bigint;
  memo: string;
}

/** A transaction included in a block. `hash` is 0x-hex on Ethereum, base64 on gno (gnokey's form). */
export interface TxConfirmation {
  hash: string;
  height: number;
}

/**
 * One chain's signer. Implementations (src/chain/wallets.ts): LocalKeyWallet (both chains, through
 * the local signer server), MetaMaskWallet (Ethereum, EIP-1193 through a viem walletClient) and
 * AdenaWallet (gno, Adena's injected provider). Async throughout, because both extensions ask the
 * user before they answer.
 */
export interface Wallet {
  /** The account that signs (`0x…` on Ethereum, `g1…` on gno). */
  address(): Promise<string>;
  /** Ethereum: the decimal chain id (`"3151908"`); gno: the chain id (`"spectre-gno-devnet"`). */
  chainId(): Promise<string>;
  /**
   * Signs and broadcasts the intent. Resolves with the hash of the transaction that carries it (for
   * an Ethereum transfer, the sendTransfer one) once it is submitted; calls `onConfirm` once it is in
   * a block. Rejects, and never calls `onConfirm`, when it is refused or reverts.
   */
  signAndSend(intent: Intent, onConfirm?: (c: TxConfirmation) => void): Promise<string>;
}

/** A balance in base units with what the screen needs to show it. */
export interface TokenBalance {
  /**
   * Stable per chain: gno `ugnot`, `grc20` (the faucet GRC20), `voucher-erc20`, `voucher-faucet-erc20`;
   * Ethereum `erc20`, `faucet-erc20` (when it is not `erc20`), `voucher-ugnot`, `voucher-grc20`.
   */
  id: string;
  /** What the user reads: the origin token's symbol; vouchers say so in `label`. */
  symbol: string;
  label: string;
  /** The on-chain denom: `ugnot`, `ibc/<HASH>`, a GRC20 registry key, or an ERC20 address. */
  denom: string;
  amount: bigint;
  /** The origin token's decimals (a voucher shows like the token it stands for). */
  decimals: number;
}

/**
 * An IBC v2 packet a send transaction emitted, as the source chain's router logged it. JSON-safe,
 * so the tracker can keep it in local storage; everything else about the packet is read from chain.
 */
export interface PacketRef {
  /** The chain the packet left from. */
  source: ChainKey;
  sourceClient: string;
  destClient: string;
  /** uint64, decimal. */
  sequence: string;
  /** Unix seconds, decimal. */
  timeoutTimestamp: string;
  /** The send transaction. */
  tx: TxConfirmation;
}

/** What the destination chain holds for an incoming packet: its receipt, and the acknowledgement written. */
export interface IncomingFacts {
  receipt: boolean;
  /** The ack commitment classified: the universal error ack (receive failed), any other ack, or none yet. */
  ack: 'success' | 'error' | null;
}

/** A transaction with its block's time (unix ms). */
export interface Step {
  tx: TxConfirmation;
  time: number;
  /** In a block not yet finalized (testnet Sepolia): shown at once, re-read until final. */
  pending?: boolean;
}

/** The ICS20 FungibleTokenPacketData of a packet's payload; `amount` in base units, decimal. */
export interface TokenData {
  denom: string;
  sender: string;
  receiver: string;
  amount: string;
  memo: string;
}

/**
 * One packet event of a chain's router, with its transaction and block time. JSON-safe (the history
 * cache keeps them in local storage). `send` is the source's SendPacket; `recv` the destination's
 * receive (gno `recv_packet`, Ethereum `WriteAcknowledgement`); `ack` and `timeout` the source's.
 */
export interface PacketEvent extends Step {
  kind: 'send' | 'recv' | 'ack' | 'timeout';
  sourceClient: string;
  destClient: string;
  /** uint64, decimal. */
  sequence: string;
  timeoutTimestamp: string;
  data: TokenData;
}

/** Read-only access to one chain: balances and the packet facts the tracker derives its state from. */
export interface ChainReader {
  balances(owner: string): Promise<TokenBalance[]>;
  /** The packet the confirmed send transaction emitted from this chain's router; throws if it emitted none. */
  sentPacket(tx: TxConfirmation): Promise<PacketRef>;
  /** Whether this chain's router still holds the commitment of a packet it sent (ICS24 `client ‖ 0x01 ‖ seq`). */
  hasCommitment(sourceClient: string, sequence: bigint): Promise<boolean>;
  /** Receipt (`‖ 0x02 ‖`) and ack commitment (`‖ 0x03 ‖`) of a packet this chain received. */
  incoming(destClient: string, sequence: bigint): Promise<IncomingFacts>;
  /** Identifies this chain instance (its first block's hash): a recreated devnet answers differently. */
  instance(): Promise<string>;
  /** The router's packet events in blocks `from`..head, in chain order, and the head read (`to`). */
  /** Router events from block `from` to `to` (safe to cache), plus any in blocks after `to` that are not final yet (`pending`, never cached). */
  packetEvents(from: number): Promise<{ events: PacketEvent[]; to: number; pending?: PacketEvent[] }>;
  /** The faucet token's next claim time for `owner` (F1 `nextClaim`, F2 `NextClaim`): unix seconds, 0 if never claimed. */
  nextClaim(owner: string): Promise<number>;
}

/**
 * A transfer from the test accounts, found on chain: the packet, what it carried, and the step
 * transactions seen so far (received on the destination; settled = ack or timeout on the source).
 */
export interface HistoryEntry {
  packet: PacketRef;
  data: TokenData;
  sent: Step;
  received?: Step;
  settled?: Step;
}

/** What the screens can ask for. */
export interface Backend {
  accounts(): Promise<Record<ChainKey, string>>;
  balances(): Promise<Record<ChainKey, TokenBalance[]>>;
  /** Test tokens from the devnet deployer to this chain's wallet: ugnot on gno, the test ERC20 on Ethereum. */
  faucet(chain: ChainKey): Promise<TxConfirmation>;
  /**
   * Claims the chain's faucet token with its wallet; resolves once the claim is in a block. Refused
   * with a FaucetWaitError (no wallet prompt) while the account must wait, or when the claim failed
   * because it had to.
   */
  claim(chain: ChainKey): Promise<TxConfirmation>;
  /** Signs the intent with the chain's wallet. */
  send(chain: ChainKey, intent: Intent, onConfirm?: (c: TxConfirmation) => void): Promise<string>;
  /** The packet a confirmed send on `chain` emitted. */
  sentPacket(chain: ChainKey, tx: TxConfirmation): Promise<PacketRef>;
  /** The packet's tracker state, from chain facts only (see tracker.ts). */
  track(packet: PacketRef): Promise<PacketStatus>;
  /** Both accounts' transfers found on chain (newest first); local storage only caches the scan. */
  history(): Promise<HistoryEntry[]>;
}

/**
 * Tracker states (spec "Tracker model"): sent → received → acknowledged, or one of the two terminal
 * refunded states: errorAcknowledged (the destination wrote the error ack, the source refunded) and
 * timedOut (the source cleared the commitment without a receipt on the destination: a timeout).
 */
export type Stage = 'sent' | 'received' | 'acknowledged' | 'errorAcknowledged' | 'timedOut';

export interface PacketStatus {
  stage: Stage;
  /** The facts it was derived from. */
  committed: boolean;
  incoming: IncomingFacts;
}

/** What the signer server tells the page (GET /api/config): no keys. */
export interface AppConfig {
  /** The profile's network (`devnet`, `testnet`): picks the default wallets (createWallets). */
  network: string;
  gno: {
    chainId: string;
    /** The node's RPC URL, for links to its `tx` and `block` pages (no explorer on the devnet). */
    rpc: string;
    transferRealm: string;
    /** The IBC router realm (record `gno.realms.router`), whose params hold the packet commitments. */
    router: string;
    /** The Ethereum client on gno (record `gno.clients.ethereum`): the source client of gno sends. */
    clientId: string;
    /** The transfer realm's address (record `gno.realms.transfer_address`): the spender a GRC20 send approves. */
    transferAddress?: string;
    /**
     * The GRC20 faucet token (record `gno.faucet_token`, spec F2/F4); absent: no GRC20 in the app. `path`
     * is its realm (Faucet, Approve, BalanceOf), `key` its grc20reg key `<path>.<SYMBOL>` (the ICS20 denom).
     */
    faucetToken?: { path: string; key: string; symbol: string; decimals: number };
  };
  eth: {
    chainId: string;
    ics20Transfer: `0x${string}`;
    /** Spectre's ICS26Router: SendPacket logs and the packet commitments, receipts and acks. */
    ics26Router: `0x${string}`;
    erc20: { address: `0x${string}`; symbol: string; decimals: number };
    /** The gno client on Ethereum (record `ethereum.clients.gno`). */
    clientId: string;
    /** The ERC20 faucet token (record `ethereum.faucet_token`, spec F1); absent: no token faucet. */
    faucetToken?: { address: `0x${string}`; symbol: string; decimals: number };
  };
  /** The accounts the signer server signs for (LocalKeyWallet); null when it signs nothing (testnet without its flag). */
  local: Record<ChainKey, string> | null;
  /** What one faucet press gives, in base units (decimal strings). */
  faucet: Record<ChainKey, string>;
  /**
   * Public testnet only (server/testnet.ts, from the profile); null on the devnet, which keeps its
   * block scan, RPC links, the signer's faucet and the devnet's expected waits.
   */
  testnet: TestnetConfig | null;
}

/** Where testnet history is read and what each step links to. */
export interface TestnetConfig {
  /** The gno tx-indexer's GraphQL endpoint (profile `gno.indexer`): gno history. */
  gnoIndexer: string;
  /** The router's deploy block (profile `ethereum.first_block`): Ethereum history starts there. */
  ethFirstBlock: number;
  /** Explorer base URLs: gnoweb (`$search&q=tx:…` / `block:…`, profile `gno.explorer`), Etherscan (`/tx/…`, `/block/…`, `ethereum.explorer`). */
  explorer: Record<ChainKey, string>;
  /** The official faucet pages (profile `gno.faucet`, `ethereum.faucet`; null: none, gno.land mainnet); the app holds no funded key. */
  faucetUrl: Record<ChainKey, string | null>;
}
