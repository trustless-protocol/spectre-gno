// Records both readers' history scans from the live devnets into src/fixtures/history-scan.json
// (replayed by history.test.ts). Read-only. Skipped unless RECORD_HISTORY is set:
//   RECORD_FROM=<gno height> RECORD_FROM_ETH=<Ethereum block> RECORD_HISTORY=1 npx vitest run src/history.record.test.ts
// Besides the scan's own calls it records, for an independent check, the node's answer for every
// step transaction found (gno `tx`, Ethereum receipt).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, vi } from 'vitest';
import { EthReader } from './chain/ethReader';
import { GnoReader } from './chain/gnoReader';
import type { AppConfig } from './chain/types';
import { findHistory } from './history';
import { tapeClient, tapeFetch, tapeGraphql, tapeRpc, type Tape } from './tape';

describe.runIf(process.env.RECORD_HISTORY)('record history scan', () => {
  it('records both scans', async () => {
    const record = (await import('../server/profile.ts')).profile; // only when recording: needs a live profile
    const cfg = { gno: { router: record.gno.realms.router }, eth: { ics26Router: record.ethereum.contracts.ics26Router } } as AppConfig;
    const accounts = {
      gno: record.gno.keys.find((k: { name: string }) => k.name === 'user').address as string,
      eth: record.ethereum.keys.find((k: { name: string }) => k.name === 'user').address as string,
    };
    const from = { gno: Number(process.env.RECORD_FROM), eth: Number(process.env.RECORD_FROM_ETH) };
    const tape: Tape = {};
    const gnoRpc = tapeRpc(tape, 'gno', record.gno.rpc), ethRpc = tapeRpc(tape, 'eth', record.ethereum.rpc);
    vi.stubGlobal('fetch', tapeFetch(gnoRpc));
    const gno = await new GnoReader('http://gno', cfg).packetEvents(from.gno);
    const eth = await new EthReader(tapeClient(ethRpc), cfg).packetEvents(from.eth);
    const history = findHistory({ gno: gno.events, eth: eth.events }, accounts);
    for (const h of history)
      for (const [step, chain] of [[h.sent, h.packet.source], [h.received, h.packet.source === 'gno' ? 'eth' : 'gno'], [h.settled, h.packet.source]] as const)
        if (step) await (chain === 'gno' ? gnoRpc('tx', { hash: step.tx.hash }) : ethRpc('eth_getTransactionReceipt', [step.tx.hash]));
    vi.unstubAllGlobals();
    const out = { recorded: new Date().toISOString(), cfg, accounts, from, to: { gno: gno.to, eth: eth.to }, tape };
    writeFileSync(join(import.meta.dirname, 'fixtures/history-scan.json'), JSON.stringify(out, null, 1) + '\n');
    console.log(`recorded ${history.length} transfers, ${Object.keys(tape).length} answers`);
  }, 120_000);
});

// Records the testnet history sources into src/fixtures/testnet-history.json (replayed by
// history.test.ts): Onyx's tx-indexer (RecordRealm's transactions from block 1) and Sepolia's finalized
// block and router logs (from RECORD_ETH_FIRST, chunked). Read-only. Skipped unless RECORD_TESTNET is set:
//   SPECTRE_NETWORK=testnet RECORD_TESTNET=1 [RECORD_GNO_REALM=<realm>] [RECORD_ETH_ROUTER=<address>] [RECORD_ETH_FIRST=<block>] npx vitest run src/history.record.test.ts
// The defaults are the profile's router realm, ICS26Router and first_block; while they have no packets
// yet, any realm with events and any busy contract record the real answers' shape.
describe.runIf(process.env.RECORD_TESTNET)('record testnet history sources', () => {
  it('records the indexer and Sepolia answers', async () => {
    const record = (await import('../server/profile.ts')).profile;
    const env = process.env;
    const testnet = {
      gnoIndexer: 'http://indexer', ethFirstBlock: Number(env.RECORD_ETH_FIRST ?? record.ethereum.first_block),
      explorer: { gno: 'https://gno', eth: 'https://eth' }, faucetUrl: { gno: 'https://gno', eth: 'https://eth' },
    };
    const cfg = { gno: { router: env.RECORD_GNO_REALM ?? record.gno.realms.router }, eth: { ics26Router: env.RECORD_ETH_ROUTER ?? record.ethereum.contracts.ics26Router }, testnet } as AppConfig;
    const tape: Tape = {};
    vi.stubGlobal('fetch', tapeFetch(tapeRpc(tape, 'gno', record.gno.rpc), tapeGraphql(tape, record.gno.indexer)));
    const gno = await new GnoReader('http://gno', cfg).packetEvents(1);
    const eth = await new EthReader(tapeClient(tapeRpc(tape, 'eth', record.ethereum.rpc)), cfg).packetEvents(1);
    vi.unstubAllGlobals();
    const out = { recorded: new Date().toISOString(), cfg, to: { gno: gno.to, eth: eth.to }, events: { gno: gno.events.length, eth: eth.events.length }, tape };
    writeFileSync(join(import.meta.dirname, 'fixtures/testnet-history.json'), JSON.stringify(out, null, 1) + '\n');
    console.log(`recorded ${gno.events.length} gno and ${eth.events.length} Ethereum packet events, ${Object.keys(tape).length} answers`);
  }, 300_000);
});
