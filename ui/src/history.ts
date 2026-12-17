// Transfer history from chain data (spec "Tracker model": history is the user's sent packets found on
// chain, cached in local storage for speed only). Each chain's router events are scanned once and
// then incrementally; a recreated devnet (another first block) starts the scan over.
import type { ChainKey, ChainReader, HistoryEntry, PacketEvent } from './chain/types';

/** One chain's scanned router events up to block `to`, for the chain instance `instance`. */
export interface ScanCache {
  instance: string;
  to: number;
  events: PacketEvent[];
  /** Events after `to` in blocks not final yet: replaced on every scan, never extended. */
  pending?: PacketEvent[];
}

/** Where the scans are kept between calls (local storage in the app). */
export interface ScanStore {
  get(chain: ChainKey): ScanCache | undefined;
  set(chain: ChainKey, scan: ScanCache): void;
}

const CHAINS: ChainKey[] = ['gno', 'eth'];
const other = (c: ChainKey): ChainKey => (c === 'gno' ? 'eth' : 'gno');

/** The cache extended to the chain's head; a cache of another chain instance is dropped. */
export async function scan(reader: ChainReader, cached: ScanCache | undefined): Promise<ScanCache> {
  const instance = await reader.instance();
  const base = cached?.instance === instance ? cached : { instance, to: 0, events: [] };
  const { events, to, pending = [] } = await reader.packetEvents(base.to + 1);
  return { instance, to: Math.max(to, base.to), events: [...base.events, ...events], pending };
}

/**
 * The accounts' sends (from their router's `send` events, by the ICS20 sender), each with its receive
 * on the other chain and its ack or timeout on the source, newest first.
 */
export function findHistory(events: Record<ChainKey, PacketEvent[]>, accounts: Record<ChainKey, string>): HistoryEntry[] {
  const same = (a: PacketEvent, b: PacketEvent) => a.sourceClient === b.sourceClient && a.destClient === b.destClient && a.sequence === b.sequence;
  const step = (e?: PacketEvent) => e && { tx: e.tx, time: e.time, ...(e.pending && { pending: true }) };
  return CHAINS.flatMap((source) =>
    events[source]
      .filter((e) => e.kind === 'send' && e.data.sender.toLowerCase() === accounts[source].toLowerCase())
      .map((e) => ({
        packet: { source, sourceClient: e.sourceClient, destClient: e.destClient, sequence: e.sequence, timeoutTimestamp: e.timeoutTimestamp, tx: e.tx },
        data: e.data,
        sent: step(e)!,
        received: step(events[other(source)].find((x) => x.kind === 'recv' && same(x, e))),
        settled: step(events[source].find((x) => (x.kind === 'ack' || x.kind === 'timeout') && same(x, e))),
      })),
  ).sort((a, b) => b.sent.time - a.sent.time);
}

/** Local storage as the scan cache; an unreadable entry is a cache miss. */
export const localScanStore: ScanStore = {
  get: (c) => {
    try {
      return JSON.parse(localStorage.getItem(`spectre-gno.scan.${c}`) ?? 'null') ?? undefined;
    } catch {
      return undefined;
    }
  },
  set: (c, s) => localStorage.setItem(`spectre-gno.scan.${c}`, JSON.stringify({ ...s, pending: undefined })), // pending events are never cached
};
