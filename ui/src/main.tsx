import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createBackend } from './backend';
import type { AppConfig } from './chain/types';
import { createWallets } from './chain/wallets';
import { App } from './App';
import { NetworkWarning } from './screens/NetworkWarning';
import './styles.css';

const root = createRoot(document.getElementById('root')!);

async function start() {
  try {
    const res = await fetch('/api/config');
    if (!res.ok) throw new Error(`/api/config: HTTP ${res.status}`);
    const cfg = (await res.json()) as AppConfig;
    const wallets = createWallets(cfg, import.meta.env);
    const backend = createBackend(cfg, wallets);
    root.render(
      <StrictMode>
        <QueryClientProvider client={new QueryClient()}>
          <NetworkWarning wallets={wallets} cfg={cfg} />
          <App backend={backend} cfg={cfg} />
        </QueryClientProvider>
      </StrictMode>,
    );
  } catch (e) {
    root.render(
      <p className="error page">
        The app cannot start: {e instanceof Error ? e.message : String(e)}. The signer server (<code>npm run signer</code>) serves its config.
      </p>,
    );
  }
}
start();
