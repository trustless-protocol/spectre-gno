import { useState } from 'react';
import type { AppConfig, Backend } from './chain/types';
import { Balances } from './screens/Balances';
import { About, Guide } from './screens/Guide';
import { Send } from './screens/Send';
import { Transfers, type Transfer } from './screens/Transfers';

export function App({ backend, cfg }: { backend: Backend; cfg: AppConfig }) {
  // Sent from this page, shown until the history scan finds them on chain (a few seconds).
  const [justSent, setJustSent] = useState<Transfer[]>([]);
  return (
    <div className="page">
      <header>
        <h1>Spectre on gno</h1>
        <span className="muted">IBC v2 ICS20 bridge · {cfg.network === 'devnet' ? 'local devnets' : 'Onyx ⇄ Sepolia testnets'}</span>
      </header>
      <div className="cards">
        <Guide backend={backend} cfg={cfg} />
        <About cfg={cfg} />
      </div>
      <Balances backend={backend} cfg={cfg} />
      <div className="cards">
        <Send backend={backend} cfg={cfg} onSent={(t) => setJustSent((l) => [t, ...l])} />
        <Transfers backend={backend} cfg={cfg} justSent={justSent} />
      </div>
    </div>
  );
}
