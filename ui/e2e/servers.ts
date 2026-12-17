// Playwright globalSetup: starts the signer server and the dev server, and stops them afterwards
// (unless the stack already serves them).
// Not Playwright's webServer: under WSL mirrored networking a connect to a closed loopback port
// hangs (~2 min) instead of being refused, and webServer probes the URL before starting anything.
import { spawn, type ChildProcess } from 'node:child_process';

function start(args: string[], ready: RegExp): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => reject(new Error(`${args[0]}: not ready after 60 s: ${out}`)), 60_000);
    const on = (d: Buffer) => {
      out += d;
      if (ready.test(out)) clearTimeout(timer), resolve(p);
    };
    p.stdout!.on('data', on);
    p.stderr!.on('data', on);
    p.on('exit', (code) => (clearTimeout(timer), reject(new Error(`${args[0]} exited with ${code}: ${out}`))));
  });
}

export default async function servers() {
  // A running stack (`make up`) already serves the app and its signer on these ports: test that one.
  const app = `http://127.0.0.1:${process.env.UI_PORT ?? 37173}`;
  if (await fetch(`${app}/api/config`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false)) {
    console.log(`e2e: using the app served at ${app}`);
    return async () => {};
  }
  const signer = await start(['server/signer.ts'], /listening on/);
  const vite = await start(['node_modules/vite/bin/vite.js'], /Local:/).catch((e) => (signer.kill(), Promise.reject(e)));
  return async () => {
    vite.kill();
    signer.kill();
  };
}
