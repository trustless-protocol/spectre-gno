import { BaseError, ContractFunctionRevertedError, isAddressEqual, keccak256, parseEventLogs, zeroHash, type Address, type Hash, type Hex, type PublicClient } from 'viem';
import { erc20Abi, ics20Abi, ics26Abi } from './abi';
import { ACK, ackOf, COMMITMENT, ics24Key, RECEIPT, tokenData } from './ics24';
import type { AppConfig, ChainReader, IncomingFacts, PacketEvent, PacketRef, TokenBalance, TxConfirmation } from './types';
import { erc20Tokens, UGNOT_DECIMALS } from './units';

/**
 * Ethereum reads through viem: the test ERC20 and the IBCERC20 voucher of ugnot; packet facts from
 * Spectre's ICS26Router (`getCommitment(keccak256(ICS24 path))`, the SendPacket log).
 */
export class EthReader implements ChainReader {
  constructor(
    private client: PublicClient,
    private cfg: AppConfig,
  ) {}

  /** The IBCERC20 of a denom path, or null while nothing has arrived over it (ICS20DenomNotFound). */
  async voucherContract(path: string): Promise<Address | null> {
    try {
      return await this.client.readContract({ address: this.cfg.eth.ics20Transfer, abi: ics20Abi, functionName: 'ibcERC20Contract', args: [path] });
    } catch (e) {
      const revert = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      if (revert instanceof ContractFunctionRevertedError && revert.data?.errorName === 'ICS20DenomNotFound') return null;
      throw e;
    }
  }

  private commitment(key: Uint8Array): Promise<Hash> {
    return this.client.readContract({ address: this.cfg.eth.ics26Router, abi: ics26Abi, functionName: 'getCommitment', args: [keccak256(key)] });
  }

  async hasCommitment(sourceClient: string, sequence: bigint): Promise<boolean> {
    return (await this.commitment(ics24Key(sourceClient, COMMITMENT, sequence))) !== zeroHash;
  }

  async incoming(destClient: string, sequence: bigint): Promise<IncomingFacts> {
    const [receipt, ack] = await Promise.all([RECEIPT, ACK].map((k) => this.commitment(ics24Key(destClient, k, sequence))));
    return { receipt: receipt !== zeroHash, ack: ackOf(ack) };
  }

  /** The router's SendPacket log in the transaction (only the router's: any contract can emit that event). */
  async sentPacket(tx: TxConfirmation): Promise<PacketRef> {
    const r = await this.client.getTransactionReceipt({ hash: tx.hash as Hash });
    if (r.status !== 'success' || Number(r.blockNumber) !== tx.height) throw new Error(`Ethereum tx ${tx.hash}: ${r.status} at block ${r.blockNumber}, expected success at ${tx.height}`);
    const logs = parseEventLogs({ abi: ics26Abi, eventName: 'SendPacket', logs: r.logs.filter((l) => isAddressEqual(l.address, this.cfg.eth.ics26Router)) });
    if (logs.length !== 1) throw new Error(`Ethereum tx ${tx.hash} emitted ${logs.length} packets from the router, expected 1`);
    const p = logs[0].args.packet;
    return {
      source: 'eth', sourceClient: p.sourceClient, destClient: p.destClient,
      sequence: p.sequence.toString(), timeoutTimestamp: p.timeoutTimestamp.toString(), tx,
    };
  }

  async instance(): Promise<string> {
    return (await this.client.getBlock({ blockNumber: 0n })).hash;
  }

  /**
   * The router's packet logs in blocks `from` up to the head, in ranges of LOG_RANGE blocks (public RPCs
   * cap a getLogs range). Testnet: `to` is the finalized block, so a reorg cannot leave a stale log in
   * the scan cache; logs after it come back as `pending` (shown at once, re-read on every scan), and the
   * scan starts at the router's deploy block. Devnet: everything up to the head (one proposer).
   */
  async packetEvents(from: number): Promise<{ events: PacketEvent[]; to: number; pending: PacketEvent[] }> {
    const t = this.cfg.testnet;
    const [head, final] = await Promise.all([
      this.client.getBlockNumber().then(Number),
      t ? this.client.getBlock({ blockTag: 'finalized' }).then((b) => Number(b.number)) : Promise.resolve(Infinity),
    ]);
    const to = Math.min(head, final);
    from = Math.max(from, t?.ethFirstBlock ?? 0);
    const all = from > head ? [] : await this.logsBetween(from, head);
    return { events: all.filter((e) => e.tx.height <= to), to, pending: all.filter((e) => e.tx.height > to).map((e) => ({ ...e, pending: true })) };
  }

  private async logsBetween(from: number, to: number): Promise<PacketEvent[]> {
    const logs = [];
    for (let a = from; a <= to; a += LOG_RANGE) {
      const chunk = await this.client.getLogs({
        address: this.cfg.eth.ics26Router,
        events: ics26Abi.filter((x) => x.type === 'event' && x.name in KIND),
        fromBlock: BigInt(a),
        toBlock: BigInt(Math.min(a + LOG_RANGE - 1, to)),
        strict: true,
      });
      // Only the router's logs, in the range asked: any other contract can emit the same events.
      logs.push(...chunk.filter((l) => isAddressEqual(l.address, this.cfg.eth.ics26Router) && l.blockNumber >= BigInt(a) && l.blockNumber <= BigInt(to)));
    }
    const times = new Map<bigint, number>();
    for (const n of new Set(logs.map((l) => l.blockNumber)))
      times.set(n, Number((await this.client.getBlock({ blockNumber: n })).timestamp) * 1000);
    const events = logs.map((l): PacketEvent => {
      const p = (l.args as { packet: Packet }).packet;
      if (p.payloads.length !== 1) throw new Error(`Ethereum packet ${p.sequence}: ${p.payloads.length} payloads, expected 1`);
      return {
        kind: KIND[l.eventName as keyof typeof KIND], sourceClient: p.sourceClient, destClient: p.destClient,
        sequence: p.sequence.toString(), timeoutTimestamp: p.timeoutTimestamp.toString(), data: tokenData(p.payloads[0].value),
        tx: { hash: l.transactionHash, height: Number(l.blockNumber) }, time: times.get(l.blockNumber)!,
      };
    });
    return events;
  }

  async balances(owner: string): Promise<TokenBalance[]> {
    const g = this.cfg.gno.faucetToken;
    const tokens = erc20Tokens(this.cfg);
    const balanceOf = (token: Address) => this.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner as Address] });
    const held = (v: Address | null) => (v ? balanceOf(v) : 0n);
    const [own, voucher, grc20] = await Promise.all([
      Promise.all(tokens.map((t) => balanceOf(t.address))),
      this.voucherContract(`transfer/${this.cfg.eth.clientId}/ugnot`),
      g ? this.voucherContract(`transfer/${this.cfg.eth.clientId}/${g.key}`) : null,
    ]);
    return [
      ...tokens.map((t, i) => ({ id: t.id, symbol: t.symbol, label: t.symbol, denom: t.address, amount: own[i], decimals: t.decimals })),
      // An IBCERC20 counts its origin's base units: show it with the origin's decimals, not its own ERC20 default of 18.
      { id: 'voucher-ugnot', symbol: 'GNOT', label: 'GNOT voucher', denom: voucher ?? '', amount: await held(voucher), decimals: UGNOT_DECIMALS },
      ...(g ? [{ id: 'voucher-grc20', symbol: g.symbol, label: `${g.symbol} voucher`, denom: grc20 ?? '', amount: await held(grc20), decimals: g.decimals }] : []),
    ];
  }

  async nextClaim(owner: string): Promise<number> {
    const f = this.cfg.eth.faucetToken;
    if (!f) throw new Error('the app has no Ethereum faucet token (profile ethereum.faucet_token)');
    return Number(await this.client.readContract({ address: f.address, abi: erc20Abi, functionName: 'nextClaim', args: [owner as Address] }));
  }
}

/** Blocks per getLogs call: publicnode's Sepolia RPC allows 50,000; 10,000 also suits most other public RPCs. */
const LOG_RANGE = 10_000;
const KIND = { SendPacket: 'send', WriteAcknowledgement: 'recv', AckPacket: 'ack', TimeoutPacket: 'timeout' } as const;
type Packet = { sequence: bigint; sourceClient: string; destClient: string; timeoutTimestamp: bigint; payloads: readonly { value: Hex }[] };
