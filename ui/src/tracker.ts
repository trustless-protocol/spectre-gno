// The per-packet tracker (spec "Tracker model"): state derived from chain facts only, so it is right
// after a reload or with the browser closed during the transfer.
import type { AppConfig, ChainKey, ChainReader, IncomingFacts, PacketRef, PacketStatus, Stage } from './chain/types';

export const TERMINAL: readonly Stage[] = ['acknowledged', 'errorAcknowledged', 'timedOut'];

/**
 * The stage from the source's commitment and the destination's receipt and ack. A cleared
 * commitment without a receipt can only be a timeout; with a receipt, an ack (error or not).
 */
export function stageOf(committed: boolean, incoming: IncomingFacts): Stage {
  if (!incoming.receipt) return committed ? 'sent' : 'timedOut';
  if (committed) return 'received';
  // Spectre and the gno router write the ack with the receipt (no async acks), so it must be there.
  if (!incoming.ack) throw new Error('commitment cleared with a receipt but no acknowledgement: inconsistent chain facts');
  return incoming.ack === 'error' ? 'errorAcknowledged' : 'acknowledged';
}

const other = (c: ChainKey): ChainKey => (c === 'gno' ? 'eth' : 'gno');

/** Reads the packet's facts and derives its stage. */
export async function trackPacket(readers: Record<ChainKey, ChainReader>, p: PacketRef): Promise<PacketStatus> {
  const seq = BigInt(p.sequence);
  // Source first: once the commitment reads as cleared, the receipt that an ack needs is already on
  // the destination. Read the other way round, an ack landing in between would look like a timeout.
  const committed = await readers[p.source].hasCommitment(p.sourceClient, seq);
  const incoming = await readers[other(p.source)].incoming(p.destClient, seq);
  return { stage: stageOf(committed, incoming), committed, incoming };
}

/**
 * Still only sent, with its timeout passed: it can no longer be received, and the refund waits for
 * the relayer to prove the timeout (towards gno, Ethereum finality past it: a few minutes).
 */
export const refundPending = (p: PacketRef, stage: Stage, nowMs = Date.now()): boolean =>
  stage === 'sent' && BigInt(p.timeoutTimestamp) * 1000n <= BigInt(nowMs);

/**
 * What the user should expect per direction (keyed by the source chain). Devnet: measured by MVP 07's
 * recorder. Testnet: Sepolia finalizes in about 13–15 min (two epochs), which every proof of an
 * Ethereum fact waits for; Onyx commits a block every few seconds and the gno → Ethereum proof takes
 * about a minute.
 */
export const EXPECTED_WAIT: Record<'devnet' | 'testnet', Record<ChainKey, string>> = {
  devnet: {
    gno: 'about 15 s until received on Ethereum; the acknowledgement takes about 2½–3 min more to reach gno (it waits for Ethereum finality)',
    eth: 'about 2½–3 min until received on gno (it waits for Ethereum finality); acknowledged about 20 s later',
  },
  testnet: {
    gno: 'about 1–2 min until received on Sepolia; the acknowledgement takes about 15 min more to reach Onyx (it waits for Sepolia finality)',
    eth: 'about 15 min until received on Onyx (it waits for Sepolia finality); acknowledged about 1–2 min later',
  },
};

/** The expected waits of the app's network. */
/**
 * How often the screens re-read the chains: every few seconds on the devnet; every 15 s on testnet,
 * where each step takes minutes and Onyx's public RPC limits requests per IP (F07: two open pages
 * and the relayers on one machine were refused for about a minute).
 */
export const pollMs = (cfg: AppConfig, devnetMs: number) => (cfg.testnet ? 15_000 : devnetMs);
export const expectedWait = (cfg: AppConfig) => EXPECTED_WAIT[cfg.testnet ? 'testnet' : 'devnet'];
