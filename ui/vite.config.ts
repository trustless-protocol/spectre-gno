import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The page talks only to this server: /api and /rpc go to the local signer server (server/signer.ts).
const signer = `http://127.0.0.1:${process.env.SIGNER_PORT ?? 37180}`;
const proxy = { '/api': signer, '/rpc': signer };
// Ports outside the ranges Windows reserves under WSL mirrored networking.
const port = Number(process.env.UI_PORT ?? 37173);

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port, strictPort: true, proxy },
  preview: { host: '127.0.0.1', port, strictPort: true, proxy },
  test: { environment: 'node', include: ['src/**/*.test.ts', 'server/**/*.test.ts'] },
} as Parameters<typeof defineConfig>[0]);
