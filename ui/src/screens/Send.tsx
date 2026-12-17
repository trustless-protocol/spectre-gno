import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isAddress } from 'viem';
import type { AppConfig, Backend, ChainKey, Ics20TransferIntent, TxConfirmation } from '../chain/types';
import { checkGnoAmount, formatAmount, isGnoAddress, parseAmount } from '../chain/units';
import { expectedWait, pollMs } from '../tracker';
import type { Transfer } from './Transfers';

const NAME: Record<ChainKey, string> = { gno: 'gno', eth: 'Ethereum' };
const other = (c: ChainKey): ChainKey => (c === 'gno' ? 'eth' : 'gno');

/**
 * Sends any token the source wallet holds to the other chain: the chain's own token (ugnot, the test
 * ERC20) goes out, a voucher goes back to its origin. The receiver defaults to the wallet on the other chain.
 */
export function Send({ backend, cfg, onSent }: { backend: Backend; cfg: AppConfig; onSent: (t: Transfer) => void }) {
  const qc = useQueryClient();
  const accounts = useQuery({ queryKey: ['accounts'], queryFn: () => backend.accounts() });
  const balances = useQuery({ queryKey: ['balances'], queryFn: () => backend.balances(), refetchInterval: pollMs(cfg, 4000) });
  const [from, setFrom] = useState<ChainKey>('gno');
  const to = other(from);
  const [tokenId, setTokenId] = useState<string>();
  const [amount, setAmount] = useState('');
  const [typed, setReceiver] = useState<string>();
  const receiver = typed ?? accounts.data?.[to] ?? '';
  // A voucher that never arrived has no denom yet (no IBCERC20 on Ethereum): nothing to send.
  const tokens = (balances.data?.[from] ?? []).filter((b) => b.denom);
  const token = tokens.find((t) => t.id === tokenId) ?? tokens[0];

  let intent: Ics20TransferIntent | undefined, invalid: string | undefined;
  try {
    if (!token) throw new Error('Reading balances…');
    const raw = parseAmount(amount, token.decimals);
    checkGnoAmount(raw, token.decimals); // gno is one side of every transfer
    if (raw > token.amount) throw new Error(`You hold ${formatAmount(token.amount, token.decimals)} ${token.label}`);
    if (to === 'eth' && !isAddress(receiver)) throw new Error('The receiver must be an Ethereum address (0x…)');
    if (to === 'gno' && !isGnoAddress(receiver)) throw new Error('The receiver must be a gno address (g1…, 20 bytes, valid checksum)');
    intent = {
      kind: 'ics20Transfer', denom: token.denom, amount: raw, receiver,
      sourceClient: from === 'gno' ? cfg.gno.clientId : cfg.eth.clientId,
      // 1 h; both routers allow at most 24 h ahead.
      timeoutTimestamp: BigInt(Math.floor(Date.now() / 1000) + 3600), memo: '',
    };
  } catch (e) {
    invalid = (e as Error).message;
  }

  const send = useMutation({
    mutationFn: async (i: Ics20TransferIntent) => {
      // Wallets confirm through the callback (an extension may resolve on submission, before the block).
      const tx = await new Promise<TxConfirmation>((resolve, reject) => backend.send(from, i, resolve).catch(reject));
      const packet = await backend.sentPacket(from, tx);
      onSent({ packet, amount: `${amount} ${token!.label}`, receiver: i.receiver, sent: { tx: packet.tx, time: Date.now() } });
      return packet;
    },
    onSuccess: () => {
      setAmount('');
      qc.invalidateQueries({ queryKey: ['balances'] });
    },
  });

  const switchTo = (c: ChainKey) => {
    setFrom(c);
    setTokenId(undefined);
    setReceiver(undefined);
    send.reset();
  };

  return (
    <section className="card send">
      <h2>Send</h2>
      <div className="tabs" role="tablist">
        {(['gno', 'eth'] as const).map((c) => (
          <button key={c} role="tab" aria-selected={from === c} data-testid={`send-from-${c}`} className={from === c ? 'on' : ''} disabled={send.isPending} onClick={() => switchTo(c)}>
            {NAME[c]} → {NAME[other(c)]}
          </button>
        ))}
      </div>
      <label>
        Token
        <select data-testid="send-token" value={token?.id ?? ''} onChange={(e) => setTokenId(e.target.value)}>
          {tokens.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
              {t.id.startsWith('voucher') ? ` (back to ${NAME[to]})` : ''} · {formatAmount(t.amount, t.decimals)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Amount{token ? ` (${token.symbol})` : ''}
        <input data-testid="send-amount" inputMode="decimal" placeholder="1.5" value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label>
        Receiver on {NAME[to]}
        <input data-testid="send-receiver" className="mono" value={receiver} onChange={(e) => setReceiver(e.target.value)} />
      </label>
      {amount && invalid && <p className="error" data-testid="send-invalid">{invalid}</p>}
      <button data-testid="send-submit" disabled={!intent || send.isPending} onClick={() => intent && send.mutate(intent)}>
        {send.isPending ? 'Sending…' : 'Send'}
      </button>
      <p className="muted">Expected: {expectedWait(cfg)[from]}.</p>
      {send.isSuccess && <p className="ok" data-testid="send-done">Sent: packet {send.data.sequence} in {NAME[from]} block {send.data.tx.height}</p>}
      {send.isError && <p className="error">Send failed: {send.error.message}</p>}
    </section>
  );
}
