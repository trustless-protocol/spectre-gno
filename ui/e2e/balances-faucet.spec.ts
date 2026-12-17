// Seam 2, first slice: the app on the running devnet shows what the chains hold, and the faucet
// funds both test accounts. Expected values come from the chains directly (the deployment record
// and raw RPC), never from the app's readers.
import { expect, test } from '@playwright/test';
import { devnet, chainBalances, ethUser, gnoUser, shown, shownBalances } from './chain';

test.skip(!devnet, 'devnet only (faucets, devnet amounts and waits); on testnet journey.spec.ts runs its testnet journey');

test('shows both accounts and the balances the chains hold; the faucet funds both chains', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('address-gno')).toHaveText(gnoUser);
  await expect(page.getByTestId('address-eth')).toHaveText(ethUser);

  // Displayed = read from the chains (retried: the page polls every 4 s).
  await expect.poll(async () => JSON.stringify(await shownBalances(page)) === JSON.stringify(await chainBalances()), { timeout: 30_000 }).toBe(true);
  // Human units: the raw ugnot shown as GNOT.
  const ugnot = BigInt((await shown(page, 'gno-ugnot'))!);
  await expect(page.getByTestId('balance-gno-ugnot')).toHaveText(new RegExp(`^${ugnot / 1_000_000n}(\\.\\d+)?$`));

  for (const [chain, id, amount] of [['gno', 'gno-ugnot', 10_000_000n], ['eth', 'eth-erc20', 5n * 10n ** 18n]] as const) {
    const before = BigInt((await chainBalances())[id]);
    await page.getByTestId(`faucet-${chain}`).click();
    await expect(page.getByTestId(`faucet-${chain}-done`)).toBeVisible({ timeout: 60_000 });
    const after = BigInt((await chainBalances())[id]);
    expect(after - before).toBe(amount);
    await expect.poll(() => shown(page, id), { timeout: 15_000 }).toBe(after.toString());
  }
});
