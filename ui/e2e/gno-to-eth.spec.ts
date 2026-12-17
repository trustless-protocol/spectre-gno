// Seam 2, gno → Ethereum: send ugnot from the app with both relayers running, follow the tracker to
// "acknowledged", and check both chains moved. Expected values come from raw chain reads (./chain).
import { expect, test } from '@playwright/test';
import { devnet, chainBalances, escrowed, ethUser, gnoCommitted, record, shown } from './chain';
import { useRelayers } from './relayers';

test.skip(!devnet, 'devnet only (faucets, devnet amounts and waits); on testnet journey.spec.ts runs its testnet journey');
useRelayers();

const GAS_FEE = 1_000_000n; // the signer server's fixed -gas-fee, in ugnot
const client: string = record.gno.clients.ethereum;

test('sends ugnot gno → Ethereum and tracks it to acknowledged', async ({ page }) => {
  test.setTimeout(12 * 60_000); // ~30 s to Ethereum, then ~4 min for the ack to reach gno (Ethereum finality)
  await page.goto('/');
  await expect(page.getByTestId('send-receiver')).toHaveValue(ethUser); // defaults to the Ethereum test account

  // Refused before sending, with the reason.
  for (const [amount, receiver, why] of [
    ['0.0000001', ethUser, 'At most 6 decimals'],
    ['9223372036854.775808', ethUser, 'int64'], // one ugnot over int64
    ['1', 'g1notaneth', 'Ethereum address'],
  ]) {
    await page.getByTestId('send-amount').fill(amount);
    await page.getByTestId('send-receiver').fill(receiver);
    await expect(page.getByTestId('send-invalid')).toContainText(why);
    await expect(page.getByTestId('send-submit')).toBeDisabled();
  }

  const [before, escrowBefore] = [await chainBalances(), await escrowed(client)];
  await page.getByTestId('send-receiver').fill(ethUser);
  await page.getByTestId('send-amount').fill('0.0012'); // 1200 ugnot
  await page.getByTestId('send-submit').click();
  const done = page.getByTestId('send-done');
  await expect(done).toBeVisible({ timeout: 90_000 });
  const seq = BigInt(/packet (\d+)/.exec((await done.textContent())!)![1]);

  // Sent: 1200 ugnot went into escrow, the sender paid that plus the fee (and any storage deposit),
  // and the router holds the commitment.
  expect(await escrowed(client)).toBe(escrowBefore + 1200n);
  expect(BigInt((await chainBalances())['gno-ugnot'])).toBeLessThanOrEqual(BigInt(before['gno-ugnot']) - 1200n - GAS_FEE);
  expect(await gnoCommitted(client, seq)).toBe(true);
  const row = page.getByTestId(`transfer-gno-${seq}`);
  await expect(row).toHaveAttribute('data-stage', /^(sent|received)$/);
  await expect(row).toContainText('Expected: about 15 s');

  // Received on Ethereum: the voucher arrived, and the page shows it.
  await expect(row).toHaveAttribute('data-stage', /^(received|acknowledged)$/, { timeout: 3 * 60_000 });
  const voucher = BigInt((await chainBalances())['eth-voucher-ugnot']);
  expect(voucher).toBe(BigInt(before['eth-voucher-ugnot']) + 1200n);
  await expect.poll(() => shown(page, 'eth-voucher-ugnot'), { timeout: 15_000 }).toBe(voucher.toString());

  // Acknowledged: the ack reached gno and cleared the commitment.
  await expect(row).toHaveAttribute('data-stage', 'acknowledged', { timeout: 8 * 60_000 });
  expect(await gnoCommitted(client, seq)).toBe(false);
  expect(await escrowed(client)).toBe(escrowBefore + 1200n); // a success ack keeps the escrow (no refund)

  // State comes from the chains, so a reload shows the same.
  await page.reload();
  await expect(page.getByTestId(`transfer-gno-${seq}`)).toHaveAttribute('data-stage', 'acknowledged', { timeout: 30_000 });
});
