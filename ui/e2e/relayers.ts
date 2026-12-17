// Starts the relayers a live spec needs before its tests, and stops afterwards only the ones it started.
import { test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { profile as record } from '../server/profile.ts';

const repo = join(import.meta.dirname, '../..');
const env = { GOMAXPROCS: '4', GOFLAGS: '-p=2', GOMEMLIMIT: '3GiB', ...process.env };
const script = (s: string, cmd: string) => execFileSync('bash', [join(repo, 'devnet', s), cmd], { env, stdio: cmd === 'running' ? 'ignore' : 'inherit' });
const running = (s: string) => {
  try {
    script(s, 'running');
    return true;
  } catch {
    return false;
  }
};

/**
 * Both relayers: each direction's packets go one way, their acks (and timeouts) come back through the other.
 * Off the devnet the supervised relayers are the operators': never started or stopped here, only
 * checked healthy (`devnet/testnet.sh status` exits 0, read-only).
 */
export function useRelayers() {
  const started: string[] = [];
  test.beforeAll(async () => {
    if (record.network !== 'devnet') return void execFileSync('bash', [join(repo, 'devnet/testnet.sh'), 'status'], { env, stdio: 'inherit', timeout: 5 * 60_000 });
    test.setTimeout(20 * 60_000); // proverd loads its keys (~35 s), and may wait for free memory
    for (const s of ['gno-to-eth.sh', 'eth-to-gno.sh'])
      if (!running(s)) {
        script(s, 'start');
        started.push(s);
      }
  });
  test.afterAll(async () => {
    for (const s of started) script(s, 'stop');
  });
}
