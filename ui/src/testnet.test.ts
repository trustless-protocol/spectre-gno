// Testnet history sources, explorer links and config (testnet ticket 10).
// - Real answers recorded from Onyx's tx-indexer and Sepolia's public RPC (fixtures/testnet-history.json,
//   history.record.test.ts). Our router has no packets yet, so the recording follows a busy Onyx realm
//   (its own and grc20's events) and a busy Sepolia contract (none of the router's events): the readers
//   must find no packet in them, ask exactly the ranges recorded, and stop at the indexer's head and
//   Sepolia's finalized block.
// - The MVP 08 devnet journey's real router events and logs, served in the indexer's shape and on the
//   finalized-bounded path: the testnet readers must find the same packet events as the devnet scan.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256, toHex } from 'viem';
import { EthReader } from './chain/ethReader';
import { GnoReader } from './chain/gnoReader';
import type { AppConfig, ChainKey, TestnetConfig } from './chain/types';
import scanFixture from './fixtures/history-scan.json';
import testnetFixture from './fixtures/testnet-history.json';
import { findHistory } from './history';
import { stepLinks } from './screens/Transfers';
import { tapeClient, tapeFetch, tapeGraphql, tapeRpc, type Tape } from './tape';
import { testnetConfig } from '../server/testnet.ts';
import { expectedWait } from './tracker';

afterEach(() => vi.unstubAllGlobals());

type Event = { '@type'?: string; type?: string; pkg_path?: string; attrs?: { key: string; value: string }[] };
type IndexedTx = { hash: string; block_height: number; success: boolean; response: { events: Event[] } };
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x));

async function gnoEvents(cfg: AppConfig, tape: Tape, from: number) {
  vi.stubGlobal('fetch', tapeFetch(tapeRpc(tape, 'gno'), tapeGraphql(tape)));
  try {
    return await new GnoReader('http://gno', cfg).packetEvents(from);
  } finally {
    vi.unstubAllGlobals();
  }
}
const ethEvents = (cfg: AppConfig, tape: Tape, from: number) => new EthReader(tapeClient(tapeRpc(tape, 'eth')), cfg).packetEvents(from);

describe('recorded Onyx indexer and Sepolia answers (no packets yet)', () => {
  const rec = testnetFixture as unknown as { cfg: AppConfig; to: Record<ChainKey, number>; tape: Tape };
  const txsKey = Object.keys(rec.tape).find((k) => k.startsWith('gno graphql RouterTxs'))!;
  const txs = (t: Tape) => (t[txsKey] as { data: { getTransactions: IndexedTx[] } }).data.getTransactions;
  const realm = rec.cfg.gno.router;

  it("finds no packet in a realm's real transactions, which also carry other realms' events", async () => {
    const all = txs(rec.tape).flatMap((t) => t.response.events);
    expect(all.some((e) => e.pkg_path === realm)).toBe(true);
    expect(all.some((e) => e.pkg_path && e.pkg_path !== realm)).toBe(true); // grc20's Transfer
    expect(all.some((e) => !e.type)).toBe(true); // bank and storage events come back empty
    expect(await gnoEvents(rec.cfg, rec.tape, 1)).toEqual({ events: [], to: rec.to.gno });
  });

  it("takes another realm's send_packet for nothing, and refuses the router's own without its packet", async () => {
    const t = copy(rec.tape);
    const foreign = txs(t).flatMap((x) => x.response.events).find((e) => e.pkg_path && e.pkg_path !== realm)!;
    foreign.type = 'send_packet';
    expect((await gnoEvents(rec.cfg, t, 1)).events).toEqual([]);
    const own = txs(t).flatMap((x) => x.response.events).find((e) => e.pkg_path === realm)!;
    own.type = 'send_packet';
    await expect(gnoEvents(rec.cfg, t, 1)).rejects.toThrow('send_packet has no packet_source_client');
  });

  it("ignores a failed transaction's router events", async () => {
    const t = copy(rec.tape);
    const tx = txs(t).find((x) => x.response.events.some((e) => e.pkg_path === realm))!;
    for (const e of tx.response.events) if (e.pkg_path === realm) e.type = 'send_packet';
    tx.success = false;
    expect((await gnoEvents(rec.cfg, t, 1)).events).toEqual([]);
  });

  it('refuses an indexer error, an answer outside the range asked, and a block it did not answer', async () => {
    const t = copy(rec.tape);
    // A real answer of the Onyx indexer (2026-12-14) to a malformed query.
    t[txsKey] = { errors: [{ message: 'Variable "$router" is never used in operation "RouterTxs".', locations: [{ line: 1, column: 17 }], extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }], data: null };
    await expect(gnoEvents(rec.cfg, t, 1)).rejects.toThrow('GRAPHQL_VALIDATION_FAILED');
    // A partial answer (the schema's documented hard cap) is refused, not taken as complete.
    const t2 = copy(rec.tape);
    (t2[txsKey] as { errors?: unknown }).errors = [{ message: 'max elements reached', extensions: { code: 'MAX_ELEMENTS_REACHED', lastCompleteBlockHeight: 1800000 } }];
    await expect(gnoEvents(rec.cfg, t2, 1)).rejects.toThrow('MAX_ELEMENTS_REACHED');
    const t3 = copy(rec.tape);
    txs(t3)[0].block_height = rec.to.gno + 1;
    await expect(gnoEvents(rec.cfg, t3, 1)).rejects.toThrow('outside');
    await expect(gnoEvents(rec.cfg, rec.tape, 2)).rejects.toThrow('not on the tape'); // another range: asked anew
  });

  it("reads Sepolia from the router's first block to the finalized block in 10,000-block ranges", async () => {
    const first = rec.cfg.testnet!.ethFirstBlock, to = rec.to.eth;
    const ranges = Object.keys(rec.tape).filter((k) => k.startsWith('eth eth_getLogs')).map((k) => JSON.parse(k.slice('eth eth_getLogs '.length))[0]).map((p) => [Number(p.fromBlock), Number(p.toBlock)]);
    expect(ranges).toEqual([[first, first + 9_999], [first + 10_000, first + 19_999], [first + 20_000, to]]);
    const finalized = rec.tape['eth eth_getBlockByNumber ["finalized",false]'] as { number: string };
    expect(Number(finalized.number)).toBe(to);
    // An empty cache asks from block 1: it starts at the first block, and stops at finalized (nothing else is on the tape;
    // the head is set to the finalized block, so there is nothing pending).
    const tape = { ...rec.tape, 'eth eth_blockNumber undefined': finalized.number };
    expect(await ethEvents(rec.cfg, tape, 1)).toEqual({ events: [], to, pending: [] });
    expect(await ethEvents(rec.cfg, tape, to + 1)).toEqual({ events: [], to, pending: [] });
  });
});

describe("the devnet journey's real events through the testnet readers", () => {
  const rec = scanFixture as unknown as { cfg: AppConfig; accounts: Record<ChainKey, string>; from: Record<ChainKey, number>; to: Record<ChainKey, number>; tape: Tape };
  const testnet: TestnetConfig = { gnoIndexer: 'http://indexer', ethFirstBlock: rec.from.eth, explorer: { gno: 'https://gno', eth: 'https://eth' }, faucetUrl: { gno: 'https://gno', eth: 'https://eth' } };
  const cfg = { ...rec.cfg, testnet } as AppConfig;
  const router = rec.cfg.gno.router;

  /** The tx-indexer's answers for the router, made from the devnet's recorded blocks: what the indexer stores (base64 sha256 tx hash, gno events, others empty). */
  function indexerTape(): Tape {
    const t = rec.tape, txs: IndexedTx[] = [], times = new Map<number, string>();
    for (const [k, v] of Object.entries(t)) {
      if (k.startsWith('gno blockchain')) for (const m of (v as { block_metas: { header: { height: string; time: string } }[] }).block_metas) times.set(Number(m.header.height), m.header.time);
      if (!k.startsWith('gno block_results')) continue;
      const height = Number(JSON.parse(k.slice('gno block_results '.length)).height);
      (v as { results: { deliver_tx: { ResponseBase: { Error: unknown; Events: Event[] } }[] } }).results.deliver_tx.forEach((d, i) => {
        if (!d.ResponseBase.Events.some((e) => e.pkg_path === router)) return;
        // The block's txs were recorded for blocks with packet events; the others' hashes are never read.
        const block = t[`gno block ${JSON.stringify({ height: String(height) })}`] as { block: { data: { txs: string[] } } } | undefined;
        const bytes = block && Uint8Array.from(atob(block.block.data.txs[i]), (c) => c.charCodeAt(0));
        txs.push({
          hash: bytes ? btoa(String.fromCharCode(...sha256(bytes, 'bytes'))) : `not recorded (block ${height})`, block_height: height, success: !d.ResponseBase.Error,
          response: { events: d.ResponseBase.Events.map((e) => (e['@type'] === '/tm.Event' ? { type: e.type, pkg_path: e.pkg_path, attrs: e.attrs } : {})) },
        });
      });
    }
    txs.sort((a, b) => a.block_height - b.block_height);
    const packet = (x: IndexedTx) => x.response.events.some((e) => e.pkg_path === router && ['send_packet', 'recv_packet', 'acknowledge_packet', 'timeout_packet'].includes(e.type!));
    const heights = [...new Set(txs.filter(packet).map((x) => x.block_height))];
    return {
      'gno graphql Head {}': { data: { latestBlockHeight: rec.to.gno } },
      [`gno graphql RouterTxs ${JSON.stringify({ router, after: rec.from.gno - 1, before: rec.to.gno + 1 })}`]: { data: { getTransactions: txs } },
      [`gno graphql BlockTimes ${JSON.stringify({ where: { _or: heights.map((h) => ({ height: { eq: h } })) } })}`]: { data: { getBlocks: heights.map((h) => ({ height: h, time: times.get(h) })) } },
    };
  }

  /** Sepolia-style answers from the devnet's: finalized = the last block with a router log, one 10,000-block range up to it. */
  function finalizedTape(): { tape: Tape; to: number } {
    const t = copy(rec.tape);
    const logsKey = Object.keys(t).find((k) => k.startsWith('eth eth_getLogs'))!;
    const logs = t[logsKey] as { blockNumber: string; address: string }[];
    const to = Math.max(...logs.map((l) => Number(l.blockNumber)));
    t['eth eth_getBlockByNumber ["finalized",false]'] = t[`eth eth_getBlockByNumber ${JSON.stringify([toHex(to), false])}`];
    t['eth eth_blockNumber undefined'] = toHex(to); // head = finalized: nothing pending
    const params = JSON.parse(logsKey.slice('eth eth_getLogs '.length));
    params[0].toBlock = toHex(to);
    t[`eth eth_getLogs ${JSON.stringify(params)}`] = logs;
    return { tape: t, to };
  }

  it('finds from the indexer the same gno events as the devnet block scan, and the same history', async () => {
    const scanned = await gnoEvents(rec.cfg, rec.tape, rec.from.gno);
    const indexed = await gnoEvents(cfg, indexerTape(), rec.from.gno);
    expect(scanned.events.length).toBeGreaterThan(0);
    expect(indexed).toEqual(scanned);
  });

  it('finds the same Ethereum events when bounded to the finalized block', async () => {
    const devnet = await ethEvents(rec.cfg, rec.tape, rec.from.eth);
    const { tape, to } = finalizedTape();
    const finalized = await ethEvents(cfg, tape, 1);
    expect(finalized).toEqual({ events: devnet.events, to, pending: [] });
    const gno = await gnoEvents(cfg, indexerTape(), rec.from.gno);
    expect(findHistory({ gno: gno.events, eth: finalized.events }, rec.accounts).map((h) => [h.packet.source, h.packet.sequence, !!h.received, !!h.settled]))
      .toEqual([['eth', '2', true, true], ['eth', '1', true, true], ['gno', '1', true, true]]);
  });

  it('drops a log from another contract, past the finalized block, or not decodable as its event', async () => {
    const { tape, to } = finalizedTape();
    const key = Object.keys(tape).find((k) => k.startsWith('eth eth_getLogs') && k.includes(`"toBlock":"${toHex(to)}"`))!;
    const all = (await ethEvents(cfg, tape, 1)).events.length;
    (tape[key] as { address: string }[])[0].address = '0x0000000000000000000000000000000000000001';
    (tape[key] as { blockNumber: string }[])[1].blockNumber = toHex(to + 1);
    expect((await ethEvents(cfg, tape, 1)).events.length).toBe(all - 2);
    (tape[key] as { data: string }[])[2].data = '0x1234'; // viem's strict decoding drops it, as on the devnet
    expect((await ethEvents(cfg, tape, 1)).events.length).toBe(all - 3);
  });

  it('returns logs past the finalized block as pending: shown in the history, never cached', async () => {
    const { tape, to } = finalizedTape();
    const all = (await ethEvents(cfg, tape, 1)).events;
    const last = all[all.length - 1], final = all[all.length - 2].tx.height; // finalized one log short of the head
    expect(last.tx.height).toBeGreaterThan(final);
    tape['eth eth_getBlockByNumber ["finalized",false]'] = { ...(tape['eth eth_getBlockByNumber ["finalized",false]'] as object), number: toHex(final) };
    const r = await ethEvents(cfg, tape, 1);
    expect(r.to).toBe(final);
    expect(r.events).toEqual(all.filter((e) => e.tx.height <= final));
    expect(r.pending).toEqual(all.filter((e) => e.tx.height > final).map((e) => ({ ...e, pending: true })));
    // The history marks a step from a pending log; the scan keeps pending out of what it extends.
    const gno = await gnoEvents(cfg, indexerTape(), rec.from.gno);
    const h = findHistory({ gno: gno.events, eth: [...r.events, ...r.pending] }, rec.accounts);
    const steps = h.flatMap((x) => [x.sent, x.received, x.settled]).filter((x) => x?.tx.hash === last.tx.hash);
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.every((x) => x!.pending)).toBe(true);
    expect(to).toBe(last.tx.height);
  });

  it("refuses the router's indexed event with a malformed packet", async () => {
    const t = indexerTape();
    const tx = Object.entries(t).find(([k]) => k.startsWith('gno graphql RouterTxs'))![1] as { data: { getTransactions: IndexedTx[] } };
    const a = tx.data.getTransactions.flatMap((x) => x.response.events).find((e) => e.type === 'send_packet')!.attrs!.find((x) => x.key === 'encoded_packet_hex')!;
    a.value = a.value.slice(0, 40);
    await expect(gnoEvents(cfg, t, rec.from.gno)).rejects.toThrow('protobuf');
  });
});

describe('explorer links, faucets and waits', () => {
  const devnet = { gno: { rpc: 'http://127.0.0.1:27657' }, testnet: null } as unknown as AppConfig;
  const onyx = {
    gno: { rpc: 'x' },
    testnet: { gnoIndexer: 'x', ethFirstBlock: 1, explorer: { gno: 'https://onyx.testnets.gno.land', eth: 'https://sepolia.etherscan.io' }, faucetUrl: { gno: 'x', eth: 'x' } },
  } as unknown as AppConfig;

  it('links gno steps to gnoweb on testnet (the hash URL-encoded) and Sepolia steps to Etherscan', () => {
    // The Onyx deploy of our router (ticket 04): gnoweb answers this search with that transaction, and block:1856567 with its block.
    expect(stepLinks('gno', { hash: 'SDyQG2CScA+zmh9Iw8xp/QRh/dlww0EdntDclBWKOdQ=', height: 1856567 }, onyx)).toEqual({
      block: 'https://onyx.testnets.gno.land/$search&q=block:1856567',
      tx: 'https://onyx.testnets.gno.land/$search&q=tx:SDyQG2CScA%2Bzmh9Iw8xp%2FQRh%2Fdlww0EdntDclBWKOdQ%3D',
    });
    expect(stepLinks('eth', { hash: '0xabc', height: 7 }, onyx)).toEqual({ block: 'https://sepolia.etherscan.io/block/7', tx: 'https://sepolia.etherscan.io/tx/0xabc' });
  });

  it("keeps the devnet's RPC links for gno and none for Ethereum", () => {
    expect(stepLinks('gno', { hash: 'AAEC', height: 5 }, devnet)).toEqual({ block: 'http://127.0.0.1:27657/block?height=5', tx: 'http://127.0.0.1:27657/tx?hash=0x000102' });
    expect(stepLinks('eth', { hash: '0xabc', height: 5 }, devnet)).toBeNull();
  });

  it('expects about 15 min towards gno on testnet, the devnet waits otherwise', () => {
    expect(expectedWait(onyx).eth).toMatch(/^about 15 min until received on Onyx/);
    expect(expectedWait(onyx).gno).toMatch(/^about 1–2 min until received on Sepolia/);
    expect(expectedWait(devnet).gno).toMatch(/^about 15 s/);
  });

  it('builds the testnet config from the profile, refusing a missing or non-https value', async () => {
    const { readFileSync } = await import('node:fs');
    const profile = JSON.parse(readFileSync(new URL('../../networks/testnet.json', import.meta.url), 'utf8'));
    expect(testnetConfig({ ...profile, network: 'devnet' })).toBeNull();
    const unset = copy(profile);
    unset.ethereum.first_block = null;
    expect(() => testnetConfig(unset)).toThrow('ethereum.first_block');
    const ok = profile; // the Sepolia deploy (ticket 06's redeploy) recorded the router's deploy block
    expect(testnetConfig(ok)).toEqual({
      gnoIndexer: 'https://indexer.onyx.testnets.gno.land/graphql/query', ethFirstBlock: 12349008,
      explorer: { gno: 'https://onyx.testnets.gno.land', eth: 'https://sepolia.etherscan.io' },
      faucetUrl: { gno: 'https://faucet.gno.land', eth: 'https://cloud.google.com/application/web3/faucet/ethereum/sepolia' },
    });
    const bad = copy(ok);
    bad.gno.explorer = 'javascript:alert(1)';
    expect(() => testnetConfig(bad)).toThrow('gno.explorer');
  });

  it('builds the gno.land mainnet config: no gno faucet, explorers gno.land and Etherscan', async () => {
    const { readFileSync } = await import('node:fs');
    const profile = JSON.parse(readFileSync(new URL('../../networks/mainnet.json', import.meta.url), 'utf8'));
    expect(testnetConfig(profile)).toEqual({
      gnoIndexer: 'https://indexer.gno.land/graphql/query', ethFirstBlock: 12349008,
      explorer: { gno: 'https://gno.land', eth: 'https://sepolia.etherscan.io' },
      faucetUrl: { gno: null, eth: 'https://cloud.google.com/application/web3/faucet/ethereum/sepolia' },
    });
    expect(() => testnetConfig({ ...profile, gno: { ...profile.gno, faucet: 'http://faucet' } })).toThrow('gno.faucet');
  });
});
