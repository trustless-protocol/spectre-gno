import { useMutation, useQuery } from '@tanstack/react-query';
import type { AppConfig, ChainKey, Wallet } from '../chain/types';
import type { SwitchingWallet } from '../chain/wallets';

const NAME: Record<ChainKey, string> = { gno: 'Adena', eth: 'MetaMask' };
const NETWORK: Record<ChainKey, string> = { gno: 'Onyx', eth: 'Sepolia' };

/** A warning per extension wallet that sits on another network than the app's, with a switch button. */
export function NetworkWarning({ wallets, cfg }: { wallets: Record<ChainKey, Wallet>; cfg: AppConfig }) {
  return (['gno', 'eth'] as const).map((c) =>
    'switchChain' in wallets[c] ? <Check key={c} chain={c} wallet={wallets[c] as SwitchingWallet} want={cfg[c].chainId} /> : null,
  );
}

function Check({ chain, wallet, want }: { chain: ChainKey; wallet: SwitchingWallet; want: string }) {
  // Polled only while the wallet answers: a refused connection is not asked again.
  const on = useQuery({ queryKey: ['walletChain', chain], queryFn: () => wallet.chainId(), retry: false, refetchInterval: (q) => (q.state.status === 'success' ? 3000 : false) });
  const sw = useMutation({ mutationFn: () => wallet.switchChain(), onSettled: () => on.refetch() });
  if (on.isError) return <p className="error page" data-testid={`wallet-error-${chain}`}>{NAME[chain]}: {on.error.message}</p>;
  if (!on.data || on.data === want) return null;
  return (
    <p className="error page" data-testid={`wrong-network-${chain}`}>
      {NAME[chain]} is on network {on.data}, not {NETWORK[chain]} ({want}); the app will not sign there.{' '}
      <button onClick={() => sw.mutate()} disabled={sw.isPending}>Switch to {NETWORK[chain]}</button>
      {sw.isError && <> {sw.error.message}</>}
    </p>
  );
}
