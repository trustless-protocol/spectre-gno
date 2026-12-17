import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EthReader } from './chain/ethReader';
import { GnoReader } from './chain/gnoReader';
import type { AppConfig, ChainKey, ChainReader, IncomingFacts, PacketRef, Stage } from './chain/types';
import ethSend from './fixtures/eth-send.json';
import facts from './fixtures/tracker-facts.json';
import { tapeClient, tapeFetch, tapeRpc, type Tape } from './tape';
import { refundPending, stageOf, trackPacket } from './tracker';

const none: IncomingFacts = { receipt: false, ack: null };
const ok: IncomingFacts = { receipt: true, ack: 'success' };
const err: IncomingFacts = { receipt: true, ack: 'error' };

describe('stageOf', () => {
  it.each([
    [true, none, 'sent'],
    [true, ok, 'received'],
    [true, err, 'received'],
    [false, ok, 'acknowledged'],
    [false, err, 'errorAcknowledged'],
    [false, none, 'timedOut'],
  ] as const)('commitment %s, incoming %o → %s', (committed, incoming, stage) => {
    expect(stageOf(committed, incoming)).toBe(stage);
  });

  it('refuses a cleared commitment with a receipt but no ack', () => {
    expect(() => stageOf(false, { receipt: true, ack: null })).toThrow('inconsistent');
  });
});

describe('refundPending', () => {
  const p = { timeoutTimestamp: '1000' } as PacketRef;
  it('only for a packet still sent at or after its timeout', () => {
    expect(refundPending(p, 'sent', 1_000_000)).toBe(true);
    expect(refundPending(p, 'sent', 999_999)).toBe(false);
    for (const s of ['received', 'acknowledged', 'errorAcknowledged', 'timedOut'] as const) expect(refundPending(p, s, 2_000_000)).toBe(false);
  });
});

// Real devnet answers (src/fixtures/tracker-facts.json, recorded by tracker.record.test.ts),
// replayed to the real readers. Expected stages come from the raw facts, read here by hand: the
// source's commitment present or not (gno store value / Ethereum getCommitment), and the
// destination's ack commitment against the error ack's.
const sha = (...b: Buffer[]) => createHash('sha256').update(Buffer.concat(b)).digest();
const ERROR_ACK = '0x' + sha(Buffer.from([2]), sha(sha(Buffer.from('UNIVERSAL_ERROR_ACKNOWLEDGEMENT')))).toString('hex');
const cfg = { gno: { router: 'gno.land/r/spectre/router' }, eth: { ics26Router: '0x885d37e4cf064654d11566aeb12a057cac3919fa' } } as unknown as AppConfig;
const cases = facts as { name: string; packet: PacketRef; tape: Tape }[];

function readers(tape: Tape): Record<ChainKey, ChainReader> {
  vi.stubGlobal('fetch', tapeFetch(tapeRpc(tape, 'gno')));
  return { gno: new GnoReader('http://gno', cfg), eth: new EthReader(tapeClient(tapeRpc(tape, 'eth')), cfg) };
}
/** The tape's answers by method: gno store values (base64 or null) and Ethereum eth_call results. */
const answers = (tape: Tape, prefix: string) => Object.entries(tape).filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
/** Stored values as hex, absent as null: gno store reads (base64) or Ethereum getCommitment (zero = absent). */
const stored = (t: Tape, chain: ChainKey) =>
  chain === 'gno'
    ? answers(t, 'gno abci_query').map((r) => (r as { response: { Value: string | null } }).response.Value).map((v) => (v === null ? null : '0x' + Buffer.from(v, 'base64').toString('hex')))
    : (answers(t, 'eth eth_call') as string[]).map((v) => (/^0x0+$/.test(v) ? null : v));

const EXPECTED: Record<string, { stage: Stage; check: (t: Tape) => void }> = {};
/** Keyed by `<source> <seq> <recorded stage>`; the raw check fails if the recorded answers say otherwise. */
const expectRaw = (key: string, stage: Stage, committed: boolean, destAck: 'none' | 'error' | 'other') =>
  (EXPECTED[key] = {
    stage,
    check: (t) => {
      const src = key.split(' ')[0] as ChainKey, dst: ChainKey = src === 'gno' ? 'eth' : 'gno';
      expect(stored(t, src).map((v) => v !== null)).toEqual([committed]);
      const dest = stored(t, dst); // receipt and ack commitment
      expect(dest.includes(ERROR_ACK) ? 'error' : dest.some((v) => v !== null) ? 'other' : 'none').toBe(destAck);
    },
  });
expectRaw('gno 1 acknowledged', 'acknowledged', false, 'other');
expectRaw('gno 2 errorAcknowledged', 'errorAcknowledged', false, 'error'); // sent to "not-an-eth-address" by the acceptance test
expectRaw('gno 5 timedOut', 'timedOut', false, 'none'); // sent with a past timeout by the timeout test
// The Playwright run's send (0.0012 GNOT from the app), recorded as it went: +0 s, +14 s, +3m08s.
expectRaw('gno 11 sent', 'sent', true, 'none');
expectRaw('gno 11 received', 'received', true, 'other');
expectRaw('gno 11 acknowledged', 'acknowledged', false, 'other');
// Ethereum → gno, from the protocol e2e: the acceptance test's ERC20 send (seq 1) and its send to
// "not-a-gno-address" (seq 2, error ack: the ERC20 refunded), and MVP 02's 45 s timeout (seq 5).
expectRaw('eth 1 acknowledged', 'acknowledged', false, 'other');
expectRaw('eth 2 errorAcknowledged', 'errorAcknowledged', false, 'error');
expectRaw('eth 5 timedOut', 'timedOut', false, 'none');
// The Playwright run (MVP 07), recorded as it went: 0.0015 TERC from the app (seq 12: received +2m35s,
// acknowledged +2m58s); 0.0007 TERC with the receiver forged to "not-a-gno-address" (seq 13: the
// receipt and error ack on gno while the commitment is still on Ethereum, then cleared and refunded);
// the GNOT voucher back to gno (eth seq 14) and the TERC voucher back to Ethereum (gno seq 14).
expectRaw('eth 12 sent', 'sent', true, 'none');
expectRaw('eth 12 received', 'received', true, 'other');
expectRaw('eth 12 acknowledged', 'acknowledged', false, 'other');
expectRaw('eth 13 sent', 'sent', true, 'none');
expectRaw('eth 13 received', 'received', true, 'error');
expectRaw('eth 13 errorAcknowledged', 'errorAcknowledged', false, 'error');
expectRaw('eth 14 acknowledged', 'acknowledged', false, 'other');
expectRaw('gno 14 acknowledged', 'acknowledged', false, 'other');
const expected = (c: { name: string }) => EXPECTED[/^(\w+) seq (\d+ \w+)/.exec(c.name)!.slice(1).join(' ')];

describe('tracker on recorded devnet facts', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(cases.map((c) => [c.name, c] as const))('%s', async (_, c) => {
    const want = expected(c);
    expect(want, `no expectation for ${c.name}`).toBeDefined();
    want.check(c.tape);
    const r = readers(c.tape);
    // The packet as the send transaction logged it; its sequence is also what Transfer returned.
    const sent = await r[c.packet.source].sentPacket(c.packet.tx);
    expect(sent).toEqual(c.packet);
    if (c.packet.source === 'gno') {
      const data = atob((c.tape[`gno tx ${JSON.stringify({ hash: c.packet.tx.hash })}`] as { tx_result: { ResponseBase: { Data: string } } }).tx_result.ResponseBase.Data);
      expect(data.trim()).toBe(`(${sent.sequence} uint64)`);
    } else {
      // The router's SendPacket log indexes the sequence as its third topic.
      const receipt = c.tape[`eth eth_getTransactionReceipt ${JSON.stringify([c.packet.tx.hash])}`] as { logs: { address: string; topics: string[] }[] };
      const log = receipt.logs.filter((l) => l.address === cfg.eth.ics26Router && l.topics.length === 3);
      expect(log.map((l) => BigInt(l.topics[2]))).toEqual([BigInt(sent.sequence)]);
    }
    expect((await trackPacket(r, sent)).stage).toBe(want.stage);
  });

  it.each(['gno', 'eth'])('covers every stage of %s sends', (source) => {
    expect(new Set(cases.filter((c) => c.packet.source === source).map((c) => expected(c)?.stage))).toEqual(new Set(['sent', 'received', 'acknowledged', 'errorAcknowledged', 'timedOut']));
  });

  it('refuses a send transaction at another height, or one that emitted no packet', async () => {
    const c = cases[0];
    const r = readers(c.tape);
    await expect(r.gno.sentPacket({ ...c.packet.tx, height: c.packet.tx.height + 1 })).rejects.toThrow('not ' + (c.packet.tx.height + 1));
    const key = `gno tx ${JSON.stringify({ hash: c.packet.tx.hash })}`;
    const tx = structuredClone(c.tape[key]) as { tx_result: { ResponseBase: { Events: { type?: string; pkg_path?: string }[] } } };
    // The same event from another realm does not count (any realm can emit it).
    for (const e of tx.tx_result.ResponseBase.Events) if (e.type === 'send_packet') e.pkg_path = 'gno.land/r/evil/router';
    await expect(readers({ ...c.tape, [key]: tx }).gno.sentPacket(c.packet.tx)).rejects.toThrow('emitted 0 packets');
  });

  it('fails the read when the store query fails, never reading it as absent', async () => {
    const c = cases[0];
    const tape = structuredClone(c.tape);
    for (const k of Object.keys(tape)) if (k.startsWith('gno abci_query')) (tape[k] as { response: { ResponseBase: { Error: unknown; Log: string } } }).response.ResponseBase = { Error: {}, Log: 'store down' } as never;
    await expect(trackPacket(readers(tape), c.packet)).rejects.toThrow('store down');
  });
});

describe('Ethereum sentPacket on a recorded sendTransfer receipt', () => {
  // ERC20 1000 → g1d598… over gnoland-1, timeout 1797256771 (the tx input, decoded with cast); the router logged seq 6.
  const tx = { hash: '0x76995babf037959e3e4fee21035b19cef1332b45f4aa0625962e2490217d63fe', height: 543 };
  const eth = new EthReader(tapeClient(tapeRpc(ethSend, 'eth')), cfg);

  it("reads the router's SendPacket log", async () => {
    expect(await eth.sentPacket(tx)).toEqual({ source: 'eth', sourceClient: 'gnoland-1', destClient: 'spectre-1', sequence: '6', timeoutTimestamp: '1797256771', tx });
  });

  it('refuses another block, or a log from another contract', async () => {
    await expect(eth.sentPacket({ ...tx, height: 544 })).rejects.toThrow('expected success at 544');
    const other = new EthReader(tapeClient(tapeRpc(ethSend, 'eth')), { eth: { ics26Router: '0x0c3f497a207ab01262d4c1bd74dd86c7028003b7' } } as unknown as AppConfig);
    await expect(other.sentPacket(tx)).rejects.toThrow('emitted 0 packets');
  });
});
