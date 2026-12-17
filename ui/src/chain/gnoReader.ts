import { bytesToHex, concat, hexToBytes, sha256, stringToBytes, type Hex } from 'viem';
import { ACK, ackOf, COMMITMENT, ics24Key, protoPayloadValue, RECEIPT, tokenData } from './ics24';
import type { AppConfig, ChainReader, IncomingFacts, PacketEvent, PacketRef, TokenBalance, TxConfirmation } from './types';
import { erc20Tokens, ibcDenom, UGNOT_DECIMALS } from './units';

/**
 * gno reads over tm2 JSON-RPC `abci_query`: `bank/balances/<addr>` for ugnot and `vm/qeval` of the
 * transfer realm's non-crossing `BalanceOf` for vouchers (qeval cannot call crossing functions).
 * Packet facts: the router's params straight from the main store, as the relayer reads them
 * (the router's `GetPacket*` getters are crossing), and the send's `send_packet` event via `tx`.
 */
export class GnoReader implements ChainReader {
  constructor(
    private rpc: string,
    private cfg: AppConfig,
  ) {}

  /** One JSON-RPC call's result; any RPC error is thrown. */
  private async call(method: string, params: object, what: string) {
    const res = await fetch(this.rpc, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) throw new Error(`gno RPC ${what}: HTTP ${res.status}`);
    const j = await res.json();
    if (j.error) throw new Error(`gno RPC ${what}: ${j.error.message ?? JSON.stringify(j.error)}`);
    if (!j.result) throw new Error(`gno RPC ${what}: no result`);
    return j.result;
  }

  /** `abci_query` with binary data (a binary string); any ABCI error is thrown, never read as empty. */
  private async abci(path: string, data: string) {
    const r = (await this.call('abci_query', { path, data: btoa(data) }, path)).response;
    if (!r?.ResponseBase) throw new Error(`gno RPC ${path}: no response`);
    if (r.ResponseBase.Error) throw new Error(`gno ${path}: ${r.ResponseBase.Log || JSON.stringify(r.ResponseBase.Error)}`);
    return r;
  }

  /** The query's answer as text. */
  async query(path: string, data = ''): Promise<string> {
    const d = (await this.abci(path, data)).ResponseBase.Data;
    return d ? atob(d) : '';
  }

  /** A router param from the main store (`"/pv/vm:<router>:" ‖ key`) as hex, null when absent. */
  private async routerParam(key: Uint8Array): Promise<Hex | null> {
    const full = concat([stringToBytes(`/pv/vm:${this.cfg.gno.router}:`), key]);
    const v: string | null = (await this.abci('.store/main/key', String.fromCharCode(...full))).Value;
    return v ? bytesToHex(Uint8Array.from(atob(v), (c) => c.charCodeAt(0))) : null;
  }

  async hasCommitment(sourceClient: string, sequence: bigint): Promise<boolean> {
    return (await this.routerParam(ics24Key(sourceClient, COMMITMENT, sequence))) !== null;
  }

  async incoming(destClient: string, sequence: bigint): Promise<IncomingFacts> {
    const [receipt, ack] = await Promise.all([RECEIPT, ACK].map((k) => this.routerParam(ics24Key(destClient, k, sequence))));
    return { receipt: receipt !== null, ack: ackOf(ack) };
  }

  /** The `send_packet` event the router emitted in the transaction (any realm can emit that name: only the router's count). */
  async sentPacket(tx: TxConfirmation): Promise<PacketRef> {
    const r = await this.call('tx', { hash: tx.hash }, `tx ${tx.hash}`);
    if (Number(r.height) !== tx.height) throw new Error(`gno tx ${tx.hash} is at height ${r.height}, not ${tx.height}`);
    const base = r.tx_result?.ResponseBase;
    if (!base || base.Error) throw new Error(`gno tx ${tx.hash} failed: ${base?.Log ?? 'no result'}`);
    const sends = (base.Events ?? []).filter((e: GnoEvent) => e.type === 'send_packet' && e.pkg_path === this.cfg.gno.router);
    if (sends.length !== 1) throw new Error(`gno tx ${tx.hash} emitted ${sends.length} packets from ${this.cfg.gno.router}, expected 1`);
    const a = Object.fromEntries((sends[0] as GnoEvent).attrs.map((x) => [x.key, x.value]));
    for (const k of ['packet_source_client', 'packet_dest_client', 'packet_sequence', 'packet_timeout_timestamp'])
      if (!a[k]) throw new Error(`gno tx ${tx.hash}: send_packet has no ${k}`);
    return {
      source: 'gno', sourceClient: a.packet_source_client, destClient: a.packet_dest_client,
      sequence: a.packet_sequence, timeoutTimestamp: a.packet_timeout_timestamp, tx,
    };
  }

  async instance(): Promise<string> {
    return (await this.call('block', { height: '1' }, 'block 1')).block_meta.block_id.hash;
  }

  /**
   * The devnet's scan (tm2 has no event search): block metas 20 at a time (`blockchain`, tm2's cap), then `block_results`
   * of the blocks with transactions, and `block` (for the tx hashes) of those with router events.
   */
  async packetEvents(from: number): Promise<{ events: PacketEvent[]; to: number }> {
    if (this.cfg.testnet) return this.indexedEvents(this.cfg.testnet.gnoIndexer, from);
    const to = Number((await this.call('status', {}, 'status')).sync_info.latest_block_height);
    const windows: number[] = [];
    for (let h = from; h <= to; h += 20) windows.push(h);
    const metas = (await inBatches(windows, (h) => this.call('blockchain', { minHeight: String(h), maxHeight: String(Math.min(h + 19, to)) }, 'blockchain')))
      .flatMap((r: { block_metas: BlockMeta[] }) => r.block_metas)
      .filter((m) => Number(m.header.num_txs) > 0)
      .sort((a, b) => Number(a.header.height) - Number(b.header.height));
    const events = await inBatches(metas, (m) => this.blockEvents(Number(m.header.height), Date.parse(m.header.time)));
    return { events: events.flat(), to };
  }

  private async blockEvents(height: number, time: number): Promise<PacketEvent[]> {
    const r = await this.call('block_results', { height: String(height) }, `block_results ${height}`);
    const found: { index: number; e: GnoEvent }[] = [];
    (r.results.deliver_tx ?? []).forEach((t: { ResponseBase: { Error: unknown; Events?: GnoEvent[] } }, index: number) => {
      if (t.ResponseBase.Error) return; // a failed tx's events were reverted with it
      for (const e of t.ResponseBase.Events ?? []) if (e.pkg_path === this.cfg.gno.router && e.type in KIND) found.push({ index, e });
    });
    if (!found.length) return [];
    const txs: string[] = (await this.call('block', { height: String(height) }, `block ${height}`)).block.data.txs;
    // gnokey's tx hash: base64 of sha256 over the tx bytes.
    return found.map(({ index, e }) => packetEvent(e, { hash: b64(sha256(Uint8Array.from(atob(txs[index]), (c) => c.charCodeAt(0)), 'bytes')), height }, time, `gno block ${height}`));
  }

  /** One GraphQL query to the tx-indexer; any error (including a partial answer) is thrown. */
  private async graphql(url: string, operationName: string, query: string, variables: object) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationName, query, variables }) });
    if (!res.ok) throw new Error(`gno indexer ${operationName}: HTTP ${res.status}`);
    const j = await res.json();
    // shortcut: a MAX_ELEMENTS_REACHED answer (over 10000 router txs in one scan) is refused, not resumed from its lastCompleteBlockHeight; resume there if the router ever gets that busy.
    if (j.errors?.length) throw new Error(`gno indexer ${operationName}: ${j.errors.map((e: { message: string; extensions?: { code?: string } }) => `${e.extensions?.code ?? 'error'}: ${e.message}`).join('; ')}`);
    if (!j.data) throw new Error(`gno indexer ${operationName}: no data`);
    return j.data;
  }

  /**
   * Testnet: the tx-indexer's successful transactions in blocks `from`..its head with an event of the
   * router (the filter matches the transaction; its other realms' events are dropped here), and their
   * blocks' times. The head is read first, so a block indexed meanwhile waits for the next scan.
   */
  private async indexedEvents(url: string, from: number): Promise<{ events: PacketEvent[]; to: number }> {
    const router = this.cfg.gno.router;
    const to: number = (await this.graphql(url, 'Head', 'query Head { latestBlockHeight }', {})).latestBlockHeight;
    if (!Number.isSafeInteger(to)) throw new Error(`gno indexer: head ${to}`);
    if (from > to) return { events: [], to };
    const txs: IndexedTx[] = (await this.graphql(url, 'RouterTxs', ROUTER_TXS, { router, after: from - 1, before: to + 1 })).getTransactions ?? [];
    const found = txs.flatMap((t) => {
      if (t.block_height < from || t.block_height > to) throw new Error(`gno indexer: tx ${t.hash} at ${t.block_height}, outside ${from}..${to}`);
      if (!t.success) return []; // a failed tx's events were reverted with it
      return (t.response.events ?? []).filter((e): e is GnoEvent => e?.pkg_path === router && typeof e.type === 'string' && e.type in KIND && Array.isArray(e.attrs)).map((e) => ({ t, e }));
    });
    // Each event is checked before anything more is asked; its block's time is filled in below.
    const events = found.map(({ t, e }) => packetEvent(e, { hash: t.hash, height: t.block_height }, NaN, `gno tx ${t.hash}`));
    if (!events.length) return { events, to };
    const heights = [...new Set(events.map((e) => e.tx.height))];
    const blocks: { height: number; time: string }[] = (await this.graphql(url, 'BlockTimes', BLOCK_TIMES, { where: { _or: heights.map((h) => ({ height: { eq: h } })) } })).getBlocks ?? [];
    const times = new Map(blocks.map((b) => [b.height, Date.parse(b.time)]));
    for (const e of events) {
      e.time = times.get(e.tx.height) ?? NaN;
      if (Number.isNaN(e.time)) throw new Error(`gno indexer: no time for block ${e.tx.height}`);
    }
    return { events, to };
  }

  async balances(owner: string): Promise<TokenBalance[]> {
    const g = this.cfg.gno.faucetToken;
    // Each ERC20's voucher on gno: denom path transfer/<the client it arrived through>/<ERC20 address, lowercase>.
    const vouchers = erc20Tokens(this.cfg).map((t) => ({ t, denom: ibcDenom(`transfer/${this.cfg.gno.clientId}/${t.address.toLowerCase()}`) }));
    const [bank, grc20, ...held] = await Promise.all([
      this.query(`bank/balances/${owner}`),
      g ? this.query('vm/qeval', `${g.path}.BalanceOf("${owner}")`) : '',
      ...vouchers.map((v) => this.query('vm/qeval', `${this.cfg.gno.transferRealm}.BalanceOf("${v.denom}", "${owner}")`)),
    ]);
    return [
      { id: 'ugnot', symbol: 'GNOT', label: 'GNOT', denom: 'ugnot', amount: ugnotOf(bank), decimals: UGNOT_DECIMALS },
      ...vouchers.map((v, i) => ({ id: `voucher-${v.t.id}`, symbol: v.t.symbol, label: `${v.t.symbol} voucher`, denom: v.denom, amount: int64Of(held[i]), decimals: v.t.decimals })),
      // The GRC20 faucet token (F2): its denom in a transfer is its registry key.
      ...(g ? [{ id: 'grc20', symbol: g.symbol, label: g.symbol, denom: g.key, amount: int64Of(grc20), decimals: g.decimals }] : []),
    ];
  }

  async nextClaim(owner: string): Promise<number> {
    const g = this.cfg.gno.faucetToken;
    if (!g) throw new Error('the app has no gno faucet token (profile gno.faucet_token)');
    return Number(int64Of(await this.query('vm/qeval', `${g.path}.NextClaim("${owner}")`)));
  }
}

const KIND = { send_packet: 'send', recv_packet: 'recv', acknowledge_packet: 'ack', timeout_packet: 'timeout' } as const;

/** A router event as a PacketEvent; refuses one without its packet fields or with a malformed packet. */
function packetEvent(e: GnoEvent, tx: TxConfirmation, time: number, where: string): PacketEvent {
  const a = Object.fromEntries(e.attrs.map((x) => [x.key, x.value]));
  for (const k of ['packet_source_client', 'packet_dest_client', 'packet_sequence', 'packet_timeout_timestamp', 'encoded_packet_hex'])
    if (!a[k]) throw new Error(`${where}: ${e.type} has no ${k}`);
  return {
    kind: KIND[e.type as keyof typeof KIND], sourceClient: a.packet_source_client, destClient: a.packet_dest_client,
    sequence: a.packet_sequence, timeoutTimestamp: a.packet_timeout_timestamp,
    data: tokenData(protoPayloadValue(hexToBytes(`0x${a.encoded_packet_hex}`))), tx, time,
  };
}

// tx-indexer (gno.land/tx-indexer) queries. Its message filters let undecodable messages through, so
// the transactions are filtered by their events, and the events are checked again above.
const ROUTER_TXS = `query RouterTxs($router: String!, $after: Int!, $before: Int!) {
  getTransactions(where: { block_height: { gt: $after, lt: $before }, response: { events: { GnoEvent: { pkg_path: { eq: $router } } } } }, order: { heightAndIndex: ASC }, limit: 10000) {
    hash block_height success response { events { ... on GnoEvent { type pkg_path attrs { key value } } } }
  }
}`;
const BLOCK_TIMES = `query BlockTimes($where: FilterBlock!) { getBlocks(where: $where) { height time } }`;

interface IndexedTx {
  hash: string;
  block_height: number;
  success: boolean;
  /** Non-gno events (bank transfers, storage deposits) come back as empty objects. */
  response: { events: (Partial<GnoEvent> | null)[] | null };
}
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

interface BlockMeta {
  header: { height: string; time: string; num_txs: string };
}

/** `fn` over the items, 8 requests at a time, results in order. */
async function inBatches<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += 8) out.push(...(await Promise.all(items.slice(i, i + 8).map(fn))));
  return out;
}

interface GnoEvent {
  type: string;
  pkg_path: string;
  attrs: { key: string; value: string }[];
}

/** `"123ugnot,5foo"` (a JSON string) → 123n; an account without coins answers `""`. */
export function ugnotOf(bank: string): bigint {
  const coins = JSON.parse(bank) as string;
  if (typeof coins !== 'string') throw new Error(`unexpected bank balance ${bank}`);
  const m = /(?:^|,)(\d+)ugnot(?:,|$)/.exec(coins);
  return m ? BigInt(m[1]) : 0n;
}

/** qeval's `(123 int64)` → 123n. */
export function int64Of(qeval: string): bigint {
  const m = /^\((-?\d+) int64\)$/.exec(qeval.trim());
  if (!m) throw new Error(`unexpected qeval answer ${qeval}`);
  return BigInt(m[1]);
}
