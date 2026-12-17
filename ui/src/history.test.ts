import { afterEach, describe, expect, it, vi } from 'vitest';
import { hexToBytes, toEventSelector } from 'viem';
import { EthReader } from './chain/ethReader';
import { GnoReader } from './chain/gnoReader';
import { protoPayloadValue, tokenData } from './chain/ics24';
import type { AppConfig, ChainKey, ChainReader, PacketEvent } from './chain/types';
import scanFixture from './fixtures/history-scan.json';
import facts from './fixtures/tracker-facts.json';
import { findHistory, scan } from './history';
import { tapeClient, tapeFetch, tapeRpc, type Tape } from './tape';

afterEach(() => vi.unstubAllGlobals());

/** The journey's sends, newest first, as journey.spec.ts made them: source, sequence, ICS20 denom, base units. */
const JOURNEY: [ChainKey, string, string, string][] = [
  ['eth', '2', 'transfer/gnoland-1/ugnot', '1000000'], // 1 GNOT voucher back to gno
  ['eth', '1', '0x96a6724f03966b5702a61ae5ac34d8ac3926a74d', '2000000000000000'], // 0.002 TERC (the devnet's test ERC20)
  ['gno', '1', 'ugnot', '1000000'], // 1 GNOT
];

const ev = (kind: PacketEvent['kind'], seq: string, sender: string, height: number, clients = ['spectre-1', 'gnoland-1']): PacketEvent => ({
  kind, sourceClient: clients[0], destClient: clients[1], sequence: seq, timeoutTimestamp: '1', time: height * 1000,
  data: { denom: 'ugnot', sender, receiver: 'r', amount: '1', memo: '' }, tx: { hash: `${kind}-${seq}-${height}`, height },
});

/** A reader whose chain grows: answers packetEvents(from) with the events at or after `from`, up to `head`. */
function growing(instance: string, events: PacketEvent[], head: { h: number }, calls: number[]): ChainReader {
  return {
    instance: async () => instance,
    packetEvents: async (from) => (calls.push(from), { events: events.filter((e) => e.tx.height >= from && e.tx.height <= head.h), to: head.h }),
  } as ChainReader;
}

describe('scan', () => {
  it('reads from the first block, then only the new blocks, keeping what it found', async () => {
    const calls: number[] = [], head = { h: 10 };
    const r = growing('A', [ev('send', '1', 'g1u', 5), ev('send', '2', 'g1u', 15)], head, calls);
    const first = await scan(r, undefined);
    head.h = 20;
    const second = await scan(r, first);
    expect(calls).toEqual([1, 11]);
    expect(second.to).toBe(20);
    expect(second.events.map((e) => e.sequence)).toEqual(['1', '2']);
  });

  it('starts over when the chain is another instance (a recreated devnet)', async () => {
    const calls: number[] = [];
    const cached = { instance: 'old', to: 500, events: [ev('send', '7', 'g1u', 400)] };
    const s = await scan(growing('new', [ev('send', '1', 'g1u', 3)], { h: 9 }, calls), cached);
    expect(calls).toEqual([1]);
    expect(s).toMatchObject({ instance: 'new', to: 9 });
    expect(s.events.map((e) => e.sequence)).toEqual(['1']);
  });

  it('keeps pending events out of what it extends: each scan replaces them', async () => {
    const ev = (h: number) => ({ kind: 'send', sourceClient: 'c', destClient: 'd', sequence: String(h), timeoutTimestamp: '0', data: {}, tx: { hash: `0x${h}`, height: h }, time: h }) as unknown as PacketEvent;
    let pending = [{ ...ev(5), pending: true }];
    const r = { instance: async () => 'A', packetEvents: async () => ({ events: [ev(3)], to: 4, pending }) } as unknown as ChainReader;
    const first = await scan(r, undefined);
    expect(first).toMatchObject({ to: 4, events: [ev(3)], pending });
    pending = []; // block 5 dropped by a reorg before it finalized
    const second = await scan(r, first);
    expect(second.pending).toEqual([]);
    expect(second.events.map((e) => e.tx.height)).toEqual([3, 3]); // the fake answers block 3 again; nothing of block 5 stuck
  });

  it('passes a read failure through', async () => {
    const r = { instance: async () => 'A', packetEvents: () => Promise.reject(new Error('gno RPC down')) } as unknown as ChainReader;
    await expect(scan(r, undefined)).rejects.toThrow('gno RPC down');
  });
});

describe('findHistory', () => {
  const accounts = { gno: 'g1user', eth: '0xAbC0000000000000000000000000000000000001' };
  it("keeps only the accounts' sends, with their receive and settlement matched by clients and sequence, newest first", () => {
    const back = ['gnoland-1', 'spectre-1'];
    const h = findHistory(
      {
        gno: [
          ev('send', '1', 'g1user', 10), ev('send', '2', 'g1someoneelse', 11), ev('send', '3', 'g1user', 12),
          ev('ack', '1', 'g1user', 30), ev('timeout', '3', 'g1user', 40),
          ev('recv', '1', '0xabc0000000000000000000000000000000000001', 50, back), // Ethereum's packet 1, received on gno
        ],
        eth: [
          ev('recv', '1', 'g1user', 20), ev('recv', '3', 'g1user', 21, ['spectre-9', 'gnoland-1']), // another client's packet 3
          ev('send', '1', '0xabc0000000000000000000000000000000000001', 45, back), // lower case: still the account
        ],
      },
      accounts,
    );
    expect(h.map((x) => [x.packet.source, x.packet.sequence, x.received?.tx.height, x.settled?.tx.height])).toEqual([
      ['eth', '1', 50, undefined],
      ['gno', '3', undefined, 40],
      ['gno', '1', 20, 30],
    ]);
    expect(h[2].packet).toEqual({ source: 'gno', sourceClient: 'spectre-1', destClient: 'gnoland-1', sequence: '1', timeoutTimestamp: '1', tx: { hash: 'send-1-10', height: 10 } });
  });
});

describe('gno packet payload', () => {
  // gno seq 1's send_packet (recorded): the same tx moved 1000ugnot from the user to the transfer realm.
  const tx = Object.values(facts[0].tape as unknown as Record<string, { tx_result?: { ResponseBase: { Events: { type?: string; from?: string; coins?: string; attrs?: { key: string; value: string }[] }[] } } }>)
    .find((v) => v.tx_result)!.tx_result!.ResponseBase.Events;
  const hex = tx.find((e) => e.type === 'send_packet')!.attrs!.find((a) => a.key === 'encoded_packet_hex')!.value;
  const bank = tx.find((e) => e.from)!;

  it('decodes the ICS20 data from encoded_packet_hex', () => {
    expect(tokenData(protoPayloadValue(hexToBytes(`0x${hex}`)))).toEqual({
      denom: 'ugnot', sender: bank.from, receiver: '0xfCd9569Ab54097047D3b512510674826aaf444d6', amount: bank.coins!.replace('ugnot', ''), memo: '',
    });
  });

  it('refuses a truncated or foreign encoding', () => {
    const b = hexToBytes(`0x${hex}`);
    expect(() => protoPayloadValue(b.subarray(0, b.length - 1))).toThrow('truncated');
    expect(() => protoPayloadValue(b.subarray(0, 24))).toThrow(); // no payload field
    expect(() => protoPayloadValue(Uint8Array.from([0x0d, 1, 2, 3, 4]))).toThrow('wire type');
    expect(() => tokenData('0x1234')).toThrow();
  });
});

// Both readers' scans of MVP 08's Playwright journey, recorded live (history.record.test.ts) and
// replayed to the real GnoReader/EthReader. Each step is checked against the node's own answer for
// that transaction, recorded alongside: gno `tx` (height, the router's event for this packet) and the
// Ethereum receipt (block, the router's log with this sequence), never against the readers' output.
describe('recorded history scan (MVP 08 journey)', () => {
  type Rec = { cfg: AppConfig; accounts: Record<ChainKey, string>; from: Record<ChainKey, number>; to: Record<ChainKey, number>; tape: Tape };
  const rec = scanFixture as unknown as Rec;
  const PACKET = '(uint64,string,string,uint64,(string,string,string,string,bytes)[])';
  const TOPIC = {
    send: toEventSelector(`SendPacket(string,uint256,${PACKET})`),
    recv: toEventSelector(`WriteAcknowledgement(string,uint256,${PACKET},bytes[])`),
    ack: toEventSelector(`AckPacket(string,uint256,${PACKET},bytes)`),
  };
  const GNO_EVENT = { send: 'send_packet', recv: 'recv_packet', ack: 'acknowledge_packet' };

  async function history(tape: Tape) {
    vi.stubGlobal('fetch', tapeFetch(tapeRpc(tape, 'gno')));
    const gno = await new GnoReader('http://gno', rec.cfg).packetEvents(rec.from.gno);
    const eth = await new EthReader(tapeClient(tapeRpc(tape, 'eth')), rec.cfg).packetEvents(rec.from.eth);
    vi.unstubAllGlobals();
    return { gno, eth, h: findHistory({ gno: gno.events, eth: eth.events }, rec.accounts) };
  }
  const copy = (): Tape => JSON.parse(JSON.stringify(rec.tape));

  it("finds the journey's transfers with every step, each confirmed by the node", async () => {
    const { gno, eth, h } = await history(rec.tape);
    expect([gno.to, eth.to]).toEqual([rec.to.gno, rec.to.eth]);
    expect(h.map((x) => [x.packet.source, x.packet.sequence, x.data.denom, x.data.amount, x.data.sender.toLowerCase()])).toEqual(JOURNEY.map(([s, q, d, a]) => [s, q, d, a, rec.accounts[s].toLowerCase()]));
    for (const x of h) {
      const dst: ChainKey = x.packet.source === 'gno' ? 'eth' : 'gno';
      for (const [step, chain, kind] of [[x.sent, x.packet.source, 'send'], [x.received, dst, 'recv'], [x.settled, x.packet.source, 'ack']] as const) {
        expect(step, `${x.packet.source} ${x.packet.sequence} ${kind}`).toBeDefined();
        if (chain === 'gno') {
          const tx = rec.tape[`gno tx ${JSON.stringify({ hash: step!.tx.hash })}`] as { height: string; tx_result: { ResponseBase: { Events: { type: string; pkg_path: string; attrs: { key: string; value: string }[] }[] } } };
          expect(Number(tx.height)).toBe(step!.tx.height);
          expect(tx.tx_result.ResponseBase.Events.some((e) => e.pkg_path === rec.cfg.gno.router && e.type === GNO_EVENT[kind] && e.attrs.some((a) => a.key === 'packet_sequence' && a.value === x.packet.sequence))).toBe(true);
        } else {
          const r = rec.tape[`eth eth_getTransactionReceipt ${JSON.stringify([step!.tx.hash])}`] as { blockNumber: string; logs: { address: string; topics: string[] }[] };
          expect(Number(r.blockNumber)).toBe(step!.tx.height);
          expect(r.logs.some((l) => l.address.toLowerCase() === rec.cfg.eth.ics26Router.toLowerCase() && l.topics[0] === TOPIC[kind] && BigInt(l.topics[2]) === BigInt(x.packet.sequence))).toBe(true);
        }
      }
      expect(x.sent.time).toBeLessThan(x.received!.time);
      expect(x.received!.time).toBeLessThanOrEqual(x.settled!.time);
    }
  });

  /** The recorded gno `block_results` answers, for editing a copy of the tape. */
  const results = (t: Tape) => Object.entries(t).filter(([k]) => k.startsWith('gno block_results')).map(([, v]) => v as { results: { deliver_tx: { ResponseBase: { Error: unknown; Events: { type?: string; pkg_path?: string; attrs?: { key: string; value: string }[] }[] } }[] } });
  const routerEvents = (t: Tape, type: string) => results(t).flatMap((r) => r.results.deliver_tx.flatMap((d) => d.ResponseBase.Events.filter((e) => e.type === type && e.pkg_path === rec.cfg.gno.router)));

  it("ignores a send_packet emitted by another realm, and a failed transaction's events", async () => {
    const t = copy();
    const sends = routerEvents(t, 'send_packet');
    expect(sends.length).toBeGreaterThan(0);
    for (const e of sends) e.pkg_path = 'gno.land/r/someone/router';
    expect((await history(t)).h.filter((x) => x.packet.source === 'gno')).toEqual([]);
    const t2 = copy();
    for (const r of results(t2)) for (const d of r.results.deliver_tx) if (d.ResponseBase.Events.some((e) => e.type === 'send_packet')) d.ResponseBase.Error = { '@type': '/std.InternalError' };
    expect((await history(t2)).h.filter((x) => x.packet.source === 'gno')).toEqual([]);
  });

  it('refuses a router event without its packet, a malformed packet, or a failed RPC call', async () => {
    const t = copy();
    const e = routerEvents(t, 'send_packet')[0];
    e.attrs = e.attrs!.filter((a) => a.key !== 'encoded_packet_hex');
    await expect(history(t)).rejects.toThrow('has no encoded_packet_hex');
    const t2 = copy();
    const a = routerEvents(t2, 'send_packet')[0].attrs!.find((x) => x.key === 'encoded_packet_hex')!;
    a.value = a.value.slice(0, 40);
    await expect(history(t2)).rejects.toThrow('protobuf');
    const t3 = copy();
    delete t3[Object.keys(t3).find((k) => k.startsWith('gno block_results'))!];
    await expect(history(t3)).rejects.toThrow('not on the tape');
  });
});
