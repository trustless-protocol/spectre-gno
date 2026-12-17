import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FaucetWaitError } from '../backend';
import type { AppConfig, Backend, ChainKey, TokenBalance } from '../chain/types';
import { formatAmount } from '../chain/units';
import { pollMs } from '../tracker';

const NAME: Record<ChainKey, string> = { gno: 'gno.land', eth: 'Ethereum' };

/**
 * Both test accounts' balances, with a faucet per chain (on testnet a link to the chain's official
 * faucet) and, where the config has one, the faucet token's claim signed by the chain's wallet.
 */
export function Balances({ backend, cfg }: { backend: Backend; cfg: AppConfig }) {
  const accounts = useQuery({ queryKey: ['accounts'], queryFn: () => backend.accounts() });
  const balances = useQuery({ queryKey: ['balances'], queryFn: () => backend.balances(), refetchInterval: pollMs(cfg, 4000) });
  const error = accounts.error ?? balances.error;
  return (
    <section className="cards">
      {(['gno', 'eth'] as const).map((c) => (
        <ChainCard key={c} chain={c} backend={backend} faucetUrl={cfg.testnet ? cfg.testnet.faucetUrl[c] : undefined} faucetToken={cfg[c].faucetToken?.symbol} address={accounts.data?.[c]} balances={balances.data?.[c]} />
      ))}
      {error && <p className="error wide">Cannot read balances: {error.message}</p>}
    </section>
  );
}

// faucetUrl: a public faucet's page; null: none (gno.land mainnet); undefined: the devnet signer's faucet.
function ChainCard({ chain, backend, faucetUrl, faucetToken, address, balances }: { chain: ChainKey; backend: Backend; faucetUrl?: string | null; faucetToken?: string; address?: string; balances?: TokenBalance[] }) {
  const qc = useQueryClient();
  const faucet = useMutation({
    mutationFn: () => backend.faucet(chain),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['balances'] }),
  });
  return (
    <div className="card" data-testid={`chain-${chain}`}>
      <h2>{NAME[chain]}</h2>
      <div className="mono muted" data-testid={`address-${chain}`}>{address ?? '…'}</div>
      <table>
        <tbody>
          {(balances ?? []).map((b) => (
            <tr key={b.id}>
              <td>{b.label}</td>
              <td className="mono num" data-testid={`balance-${chain}-${b.id}`} data-raw={b.amount.toString()} title={b.denom}>
                {formatAmount(b.amount, b.decimals)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {faucetUrl ? (
        <a className="button" data-testid={`faucet-${chain}`} href={faucetUrl} target="_blank" rel="noreferrer">
          {chain === 'gno' ? 'Faucet: GNOT (Gno Faucet Hub)' : 'Faucet: Sepolia ETH'}
        </a>
      ) : faucetUrl === undefined ? (
        <button data-testid={`faucet-${chain}`} disabled={faucet.isPending || !address} onClick={() => faucet.mutate()}>
          {faucet.isPending ? 'Funding…' : chain === 'gno' ? 'Faucet: GNOT' : 'Faucet: test ERC20'}
        </button>
      ) : null}
      {faucet.isSuccess && <p className="ok" data-testid={`faucet-${chain}-done`}>Funded in block {faucet.data.height}</p>}
      {faucet.isError && <p className="error">Faucet failed: {faucet.error.message}</p>}
      {faucetToken && <TokenFaucet chain={chain} backend={backend} symbol={faucetToken} ready={!!address} />}
    </div>
  );
}

/** The faucet token's claim (spec F1/F2), signed by the chain's wallet; a refusal for the wait says when to come back. */
function TokenFaucet({ chain, backend, symbol, ready }: { chain: ChainKey; backend: Backend; symbol: string; ready: boolean }) {
  const qc = useQueryClient();
  const claim = useMutation({
    mutationFn: () => backend.claim(chain),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['balances'] }),
  });
  const e = claim.error;
  return (
    <>
      <button data-testid={`faucet-token-${chain}`} disabled={claim.isPending || !ready} onClick={() => claim.mutate()}>
        {claim.isPending ? 'Claiming…' : `Faucet: ${symbol}`}
      </button>
      {claim.isSuccess && <p className="ok" data-testid={`faucet-token-${chain}-done`}>Claimed in block {claim.data.height}</p>}
      {e instanceof FaucetWaitError && <p className="error" data-testid={`faucet-token-${chain}-wait`} data-next={e.nextClaim}>{e.message}</p>}
      {e && !(e instanceof FaucetWaitError) && <p className="error">Faucet failed: {e.message}</p>}
    </>
  );
}
