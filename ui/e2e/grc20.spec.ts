// Seam 2, the faucet tokens and the GRC20 (spec F1–F4): both token faucet buttons (a claim, then the
// refused second claim with its next-claim time), the GRC20 gno → Ethereum to acknowledged and its
// voucher back. Expected values come from raw chain reads (./chain).
import { expect, test, type Page } from '@playwright/test';
import { devnet, faucetToken, grc20, record, shown } from './chain';
import { useRelayers } from './relayers';

test.skip(!devnet, 'devnet only (devnet amounts and waits)');

const AMOUNT = { gno: 10_000_000n, eth: 10n ** 19n }; // 10 SGT, 10 SPT
const client: string = record.gno.clients.ethereum;

test('the token faucet buttons claim once, then show the next claim time', async ({ page }) => {
  await page.goto('/');
  for (const chain of ['gno', 'eth'] as const) {
    const button = page.getByTestId(`faucet-token-${chain}`);
    const wait = page.getByTestId(`faucet-token-${chain}-wait`);
    const before = await faucetToken(chain);
    await expect(button).toBeEnabled({ timeout: 30_000 });
    await button.click();
    if (before.next * 1000 > Date.now()) {
      // The test user claimed within the hour (an earlier run on this devnet): refused without a transaction.
      console.log(`${chain}: claimed within the hour, next claim ${before.next}`);
      await expect(wait).toHaveAttribute('data-next', String(before.next), { timeout: 30_000 });
      expect(await faucetToken(chain)).toEqual(before);
      continue;
    }
    await expect(page.getByTestId(`faucet-token-${chain}-done`)).toBeVisible({ timeout: 60_000 });
    const after = await faucetToken(chain);
    expect(after.balance - before.balance).toBe(AMOUNT[chain]);
    expect(after.next * 1000).toBeGreaterThan(Date.now());
    // Pressed again: refused with the time the chain now holds, nothing minted.
    await button.click();
    await expect(wait).toHaveAttribute('data-next', String(after.next), { timeout: 30_000 });
    await expect(wait).toContainText('Already claimed');
    expect(await faucetToken(chain)).toEqual(after);
  }
});

test.describe('with both relayers', () => {
  useRelayers();

  async function send(page: Page, from: 'gno' | 'eth', token: string, amount: string): Promise<bigint> {
    await page.getByTestId(`send-from-${from}`).click();
    await page.getByTestId('send-token').selectOption(token);
    await page.getByTestId('send-amount').fill(amount);
    await page.getByTestId('send-submit').click();
    const done = page.getByTestId('send-done');
    await expect(done).toBeVisible({ timeout: 90_000 });
    return BigInt(/packet (\d+)/.exec((await done.textContent())!)![1]);
  }

  test('bridges the GRC20 gno → Ethereum to acknowledged and sends its voucher back', async ({ page }) => {
    test.setTimeout(30 * 60_000); // ~30 s to Ethereum, then two Ethereum finality waits (the ack, the voucher's return)
    await page.goto('/');
    const X = 1_500_000n; // 1.5 SGT
    const before = await grc20(client);
    expect(before.user).toBeGreaterThanOrEqual(X); // from the faucet test above (or an earlier claim)

    const g = await send(page, 'gno', 'grc20', '1.5');
    expect(await grc20(client)).toEqual({ ...before, user: before.user - X, escrow: before.escrow + X });
    await expect(page.getByTestId(`transfer-gno-${g}`)).toHaveAttribute('data-stage', 'acknowledged', { timeout: 10 * 60_000 });
    const there = await grc20(client);
    expect(there).toEqual({ ...before, user: before.user - X, escrow: before.escrow + X, voucher: before.voucher + X });
    await expect.poll(() => shown(page, 'eth-voucher-grc20'), { timeout: 30_000 }).toBe(there.voucher.toString());
    await expect.poll(() => shown(page, 'gno-grc20'), { timeout: 30_000 }).toBe(there.user.toString());

    const r = await send(page, 'eth', 'voucher-grc20', '1.5');
    await expect(page.getByTestId(`transfer-eth-${r}`)).toHaveAttribute('data-stage', 'acknowledged', { timeout: 10 * 60_000 });
    expect(await grc20(client)).toEqual(before); // burned on Ethereum, released from escrow on gno
    await expect.poll(() => shown(page, 'gno-grc20'), { timeout: 30_000 }).toBe(before.user.toString());
  });
});
