import { defineConfig, devices } from '@playwright/test';

// Live test on the running shared devnet; e2e/servers.ts starts the signer server and the dev
// server. Run under the e2e lock: flock -o <e2e-v2.lock> npm run e2e.
const ui = process.env.UI_PORT ?? '37173';

export default defineConfig({
  testDir: 'e2e',
  timeout: 120_000,
  workers: 1,
  reporter: 'list',
  use: { baseURL: `http://127.0.0.1:${ui}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  globalSetup: './e2e/servers.ts',
});
