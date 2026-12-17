// Records the tracker's chain facts from the live devnets into src/fixtures/tracker-facts.json
// (replayed by tracker.test.ts). Skipped unless RECORD_FACTS is set:
//   RECORD_FROM=<gno height> RECORD_FROM_ETH=<Ethereum block> RECORD_FACTS=1 npx vitest run src/tracker.record.test.ts
// It finds the routers' sends from those heights on (gno → Ethereum from RECORD_FROM, Ethereum → gno
// from RECORD_FROM_ETH; either may be left out) and any that appear while it runs, and records each
// packet's facts now and again at every stage change, until all are terminal (and, with
// RECORD_COUNT=<n>, at least n were found: sends that start later, e.g. a return trip, are waited for).
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http, parseEventLogs, sha256 } from 'viem';
import { ics26Abi } from './chain/abi';
import { describe, it, vi } from 'vitest';
import { EthReader } from './chain/ethReader';
import { GnoReader } from './chain/gnoReader';
import type { AppConfig, ChainKey, ChainReader, PacketRef } from './chain/types';
import { tapeClient, tapeFetch, tapeRpc, type Tape } from './tape';
import { TERMINAL, trackPacket } from './tracker';

const OUT = join(import.meta.dirname, 'fixtures/tracker-facts.json');

export interface FactsCase {
  name: string;
  packet: PacketRef;
  /** The stage the code derived when recording: informational; tracker.test.ts states its own expectations. */
  derived: string;
  tape: Tape;
}

describe.runIf(process.env.RECORD_FACTS)('record tracker facts', () => {
  it('records packets phase by phase', async () => {
    const record = (await import('../server/profile.ts')).profile; // only when recording: needs a live profile
    const cfg = { gno: { router: record.gno.realms.router }, eth: { ics26Router: record.ethereum.contracts.ics26Router } } as AppConfig;
    const gnoRpc: string = record.gno.rpc, client: string = record.gno.clients.ethereum, ethClient: string = record.ethereum.clients.gno;
    const eth = createPublicClient({ transport: http(record.ethereum.rpc) });
    const out: FactsCase[] = JSON.parse(readFileSync(OUT, { encoding: 'utf8', flag: 'a+' }) || '[]');
    const get = async (p: string) => (await (await fetch(gnoRpc + p)).json()).result;

    let next = process.env.RECORD_FROM ? Number(process.env.RECORD_FROM) : Infinity;
    let nextEth = process.env.RECORD_FROM_ETH ? BigInt(process.env.RECORD_FROM_ETH) : null;
    const packets: PacketRef[] = [], last = new Map<PacketRef, string>();
    const deadline = Date.now() + 29 * 60_000;
    while (Date.now() < deadline) {
      for (const top = Number((await get('/status')).sync_info.latest_block_height); next <= top; next++) {
        const [block, results] = await Promise.all([get(`/block?height=${next}`), get(`/block_results?height=${next}`)]);
        (results.results.deliver_tx ?? []).forEach((tx: { ResponseBase: { Events?: { type: string; pkg_path: string; attrs: { key: string; value: string }[] }[] } }, i: number) => {
          for (const e of tx.ResponseBase.Events ?? []) {
            const a = Object.fromEntries(e.attrs?.map((x) => [x.key, x.value]) ?? []);
            if (e.type !== 'send_packet' || e.pkg_path !== cfg.gno.router || a.packet_source_client !== client) continue;
            const hash = btoa(String.fromCharCode(...sha256(Uint8Array.from(atob(block.block.data.txs[i]), (c) => c.charCodeAt(0)), 'bytes')));
            packets.push({ source: 'gno', sourceClient: client, destClient: a.packet_dest_client, sequence: a.packet_sequence, timeoutTimestamp: a.packet_timeout_timestamp, tx: { hash, height: next } });
          }
        });
      }
      if (nextEth !== null) {
        const top = await eth.getBlockNumber();
        if (nextEth <= top) {
          const logs = await eth.getLogs({ address: cfg.eth.ics26Router, fromBlock: nextEth, toBlock: top });
          for (const l of parseEventLogs({ abi: ics26Abi, eventName: 'SendPacket', logs })) {
            const k = l.args.packet;
            if (k.sourceClient !== ethClient) continue;
            packets.push({ source: 'eth', sourceClient: k.sourceClient, destClient: k.destClient, sequence: k.sequence.toString(), timeoutTimestamp: k.timeoutTimestamp.toString(), tx: { hash: l.transactionHash, height: Number(l.blockNumber) } });
          }
          nextEth = top + 1n;
        }
      }
      for (const p of packets) {
        if (TERMINAL.includes(last.get(p) as never)) continue;
        const tape: Tape = {};
        vi.stubGlobal('fetch', tapeFetch(tapeRpc(tape, 'gno', gnoRpc)));
        const readers: Record<ChainKey, ChainReader> = { gno: new GnoReader(gnoRpc, cfg), eth: new EthReader(tapeClient(tapeRpc(tape, 'eth', record.ethereum.rpc)), cfg) };
        await readers[p.source].sentPacket(p.tx);
        const { stage } = await trackPacket(readers, p);
        vi.unstubAllGlobals();
        if (last.get(p) === stage) continue;
        last.set(p, stage);
        out.push({ name: `${p.source} seq ${p.sequence} ${stage} (${new Date().toISOString()})`, packet: p, derived: stage, tape });
        writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
        console.log(`recorded ${p.source} seq ${p.sequence}: ${stage}`);
      }
      if (packets.length >= Number(process.env.RECORD_COUNT ?? 1) && packets.every((p) => TERMINAL.includes(last.get(p) as never))) return;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`not all packets terminal by the deadline: ${packets.map((p) => `${p.source} ${p.sequence}=${last.get(p)}`).join(', ')}`);
  }, 30 * 60_000);
});

