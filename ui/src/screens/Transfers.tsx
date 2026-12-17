import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { AppConfig, Backend, ChainKey, HistoryEntry, PacketRef, Stage, Step, TokenData, TxConfirmation } from '../chain/types';
import { erc20Tokens, formatAmount, UGNOT_DECIMALS } from '../chain/units';
import { expectedWait, pollMs, refundPending, TERMINAL } from '../tracker';

/** A transfer row: the packet, what it carried, and the step transactions seen so far. */
export interface Transfer {
  packet: PacketRef;
  /** What was sent, e.g. "1.5 TERC" or "2 GNOT voucher". */
  amount: string;
  receiver: string;
  sent: Step;
  received?: Step;
  settled?: Step;
}

/**
 * The amount in the origin token's units; a denom with a trace (`transfer/<client>/<base>`) is a voucher going home.
 * The base is ugnot, an ERC20 address or a GRC20 registry key (`<realm path>.<SYMBOL>`, slashes included).
 */
export function tokenLabel(d: TokenData, cfg: AppConfig): string {
  const back = d.denom.startsWith('transfer/');
  const base = back ? d.denom.split('/').slice(2).join('/') : d.denom;
  const { symbol, decimals } =
    base === 'ugnot' ? { symbol: 'GNOT', decimals: UGNOT_DECIMALS }
    : erc20Tokens(cfg).find((t) => t.address.toLowerCase() === base.toLowerCase())
      ?? (base === cfg.gno.faucetToken?.key ? cfg.gno.faucetToken : { symbol: d.denom, decimals: 0 });
  return `${formatAmount(BigInt(d.amount), decimals)} ${symbol}${back ? ' voucher' : ''}`;
}

const fromHistory = (h: HistoryEntry, cfg: AppConfig): Transfer => ({ ...h, amount: tokenLabel(h.data, cfg), receiver: h.data.receiver });
const key = (p: PacketRef) => `${p.source}-${p.sourceClient}-${p.sequence}`;

const LABEL: Record<Stage, string> = {
  sent: 'Sent',
  received: 'Received',
  acknowledged: 'Acknowledged',
  errorAcknowledged: 'Error acknowledged, refunded',
  timedOut: 'Timed out, refunded',
};
const STEPS: Stage[] = ['sent', 'received', 'acknowledged'];
const NAME = { gno: 'gno', eth: 'Ethereum' };
const other = (c: ChainKey): ChainKey => (c === 'gno' ? 'eth' : 'gno');

/**
 * The test accounts' transfers found on chain (Backend.history), plus the ones just sent from this
 * page until the next scan finds them. Each row's stage is read from the chains (tracker.ts).
 */
export function Transfers({ backend, cfg, justSent }: { backend: Backend; cfg: AppConfig; justSent: Transfer[] }) {
  const history = useQuery({ queryKey: ['history'], queryFn: () => backend.history(), refetchInterval: pollMs(cfg, 5000) });
  const found = (history.data ?? []).map((h) => fromHistory(h, cfg));
  const seen = new Set(found.map((t) => key(t.packet)));
  const list = [...justSent.filter((t) => !seen.has(key(t.packet))), ...found];
  return (
    <section className="card wide" data-testid="transfers" data-loaded={history.isSuccess}>
      <h2>Transfers</h2>
      <p className="muted">Every transfer of the two test accounts, found in both routers' events; the steps are read from chain.</p>
      {history.isPending && <p className="muted">Reading the history from both chains…</p>}
      {history.error && <p className="error">Cannot read the history: {history.error.message}</p>}
      {history.isSuccess && !list.length && <p className="muted">No transfers yet.</p>}
      {list.map((t) => (
        <TransferRow key={key(t.packet)} backend={backend} cfg={cfg} t={t} />
      ))}
    </section>
  );
}

function TransferRow({ backend, cfg, t }: { backend: Backend; cfg: AppConfig; t: Transfer }) {
  const p = t.packet;
  const status = useQuery({
    queryKey: ['track', p.source, p.sourceClient, p.sequence],
    queryFn: () => backend.track(p),
    refetchInterval: (q) => (q.state.data && TERMINAL.includes(q.state.data.stage) ? false : pollMs(cfg, 3000)),
  });
  const stage = status.data?.stage;
  const reached = stage ? (STEPS.includes(stage) ? STEPS.indexOf(stage) : 0) : -1;
  const settledLabel = stage === 'errorAcknowledged' ? 'Refunded (error ack)' : stage === 'timedOut' ? 'Refunded (timeout)' : 'Acknowledged';
  return (
    <div className="transfer" data-testid={`transfer-${p.source}-${p.sequence}`} data-client={p.sourceClient} data-stage={stage ?? ''}>
      <div>
        <b>{NAME[p.source]} → {NAME[other(p.source)]}</b> · packet {p.sequence} · {t.amount} → <span className="mono">{t.receiver}</span>
      </div>
      <ol className="steps">
        {stage && !STEPS.includes(stage) ? (
          <li className="done refunded">{LABEL[stage]}</li>
        ) : (
          STEPS.map((s, i) => <li key={s} className={i <= reached ? 'done' : ''}>{LABEL[s]}</li>)
        )}
      </ol>
      <table className="steptx">
        <tbody>
          <StepLine id="sent" label="Sent" chain={p.source} step={t.sent} cfg={cfg} />
          {t.received && <StepLine id="received" label="Received" chain={other(p.source)} step={t.received} cfg={cfg} />}
          {t.settled && <StepLine id="settled" label={settledLabel} chain={p.source} step={t.settled} cfg={cfg} />}
        </tbody>
      </table>
      {stage && refundPending(p, stage) ? (
        <div className="error" data-testid="refund-pending">Timeout passed ({new Date(Number(p.timeoutTimestamp) * 1000).toLocaleTimeString()}), refund pending: it can no longer be received, and the relayer is proving the timeout to {NAME[p.source]}.</div>
      ) : (
        stage && !TERMINAL.includes(stage) && <div className="muted">Expected: {expectedWait(cfg)[p.source]}.</div>
      )}
      {(stage === 'errorAcknowledged' || stage === 'timedOut') && (
        <div className="refunded" data-testid="refunded">
          {stage === 'timedOut' ? 'Not received before its timeout' : 'The receive failed on ' + NAME[other(p.source)]}: {t.amount} went back to the sender on {NAME[p.source]} (included in the balances above).
        </div>
      )}
      {status.data?.incoming.ack === 'error' && stage === 'received' && <div className="error">The receive failed (error acknowledgement); the refund follows.</div>}
      {status.error && <div className="error">Cannot read the packet: {status.error.message}</div>}
    </div>
  );
}

/** gno's hash is gnokey's base64; its RPC's `tx` page takes 0x-hex. */
const hexOf = (b64: string) => Array.from(atob(b64), (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');

/**
 * A step's block and transaction pages: on testnet the public explorers (gnoweb's indexer search for
 * Onyx, Etherscan for Sepolia); on the devnet the gno node's RPC (no explorer there), none on Ethereum.
 */
export function stepLinks(chain: ChainKey, { hash, height }: TxConfirmation, cfg: AppConfig): { block: string; tx: string } | null {
  const t = cfg.testnet;
  if (t && chain === 'gno') return { block: `${t.explorer.gno}/$search&q=block:${height}`, tx: `${t.explorer.gno}/$search&q=tx:${encodeURIComponent(hash)}` };
  if (t) return { block: `${t.explorer.eth}/block/${height}`, tx: `${t.explorer.eth}/tx/${encodeURIComponent(hash)}` };
  if (chain === 'gno') return { block: `${cfg.gno.rpc}/block?height=${height}`, tx: `${cfg.gno.rpc}/tx?hash=0x${hexOf(hash)}` };
  return null;
}

/** One step's transaction as text with copy, linked to its explorer (stepLinks). */
function StepLine({ id, label, chain, step, cfg }: { id: string; label: string; chain: ChainKey; step: Step; cfg: AppConfig }) {
  const [copied, setCopied] = useState(false);
  const { hash, height } = step.tx;
  const links = stepLinks(chain, step.tx, cfg);
  return (
    <tr data-testid={`step-${id}`} data-hash={hash} data-height={height}>
      <td>{label}</td>
      <td>
        {NAME[chain]} block {links ? <a href={links.block} target="_blank" rel="noreferrer">{height}</a> : height}
      </td>
      <td className="mono" title={hash}>
        tx {links ? <a href={links.tx} target="_blank" rel="noreferrer">{hash.slice(0, 12)}…</a> : `${hash.slice(0, 12)}…`}{' '}
        <button className="copy" aria-label={`Copy the ${label.toLowerCase()} transaction hash`} onClick={() => navigator.clipboard.writeText(hash).then(() => setCopied(true))}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </td>
      <td className="muted">
        {new Date(step.time).toLocaleTimeString()}
        {step.pending && <span className="muted" data-testid={`pending-${id}`} title="In a block Sepolia has not finalized yet (about 13 min)"> · not finalized yet</span>}
      </td>
    </tr>
  );
}
