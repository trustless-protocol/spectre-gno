// Seam 2, Ethereum → gno and both return trips: from the app, send the test ERC20 to gno, one ERC20
// send that gno refuses (error ack, refunded), and ugnot to Ethereum; then send both vouchers back
// and check every balance is where it started. Expected values come from raw chain reads (./chain).
import { expect, test, type Page } from '@playwright/test';
import { devnet, chainBalances, escrowed, ethCommitted, ethUser, gnoCommitted, gnoUser, record, shownBalances } from './chain';
import { useRelayers } from './relayers';

test.skip(!devnet, 'devnet only (faucets, devnet amounts and waits); on testnet journey.spec.ts runs its testnet journey');
useRelayers();

const GAS_FEE = 1_000_000n; // the signer server's fixed -gas-fee per gno tx, in ugnot
const [gnoClient, ethClient]: string[] = [record.gno.clients.ethereum, record.ethereum.clients.gno];
const X = 1_500_000_000_000_000n, Y = 700_000_000_000_000n, Z = 2_000_000n; // 0.0015 and 0.0007 TERC, 2 GNOT

/** Sends from the form and returns the packet sequence the page reports. */
async function send(page: Page, from: 'gno' | 'eth', token: string, amount: string): Promise<bigint> {
  await page.getByTestId(`send-from-${from}`).click();
  await page.getByTestId('send-token').selectOption(token);
  await page.getByTestId('send-amount').fill(amount);
  await page.getByTestId('send-submit').click();
  const done = page.getByTestId('send-done');
  await expect(done).toBeVisible({ timeout: 90_000 });
  return BigInt(/packet (\d+)/.exec((await done.textContent())!)![1]);
}

const settled = (page: Page, from: 'gno' | 'eth', seq: bigint, stage: string) =>
  expect(page.getByTestId(`transfer-${from}-${seq}`)).toHaveAttribute('data-stage', stage, { timeout: 10 * 60_000 });

const delta = (a: Record<string, string>, b: Record<string, string>) => Object.fromEntries(Object.keys(a).map((k) => [k, BigInt(a[k]) - BigInt(b[k])]));

test('Ethereum → gno to acknowledged, an error ack refunded, and both return trips restore the balances', async ({ page }) => {
  test.setTimeout(30 * 60_000); // two rounds of ~5 min (Ethereum finality towards gno, and for acks back to gno)
  await page.goto('/');
  await page.getByTestId('send-from-eth').click();
  await expect(page.getByTestId('send-receiver')).toHaveValue(gnoUser); // defaults to the gno test account
  await expect(page.getByTestId('send-token')).toHaveValue('erc20');

  // Refused before sending, with the reason.
  for (const [amount, receiver, why] of [
    ['9.223372036854775808', gnoUser, 'int64'], // one base unit over int64 (18 decimals)
    ['0.0000000000000000001', gnoUser, 'At most 18 decimals'],
    ['1e-3', gnoUser, 'Enter a positive number'],
    ['0.001', ethUser, 'gno address'],
    ['0.001', 'g1kcdd3n0d472g2p5l8svyg9t0wq6h5857nq992g', 'gno address'], // checksum broken
  ]) {
    await page.getByTestId('send-amount').fill(amount);
    await page.getByTestId('send-receiver').fill(receiver);
    await expect(page.getByTestId('send-invalid')).toContainText(why);
    await expect(page.getByTestId('send-submit')).toBeDisabled();
  }

  // Enough to send, from the faucets.
  const start = await chainBalances();
  if (BigInt(start['eth-erc20']) < X + Y) await page.getByTestId('faucet-eth').click(), await expect(page.getByTestId('faucet-eth-done')).toBeVisible({ timeout: 60_000 });
  if (BigInt(start['gno-ugnot']) < Z + 5n * GAS_FEE) await page.getByTestId('faucet-gno').click(), await expect(page.getByTestId('faucet-gno-done')).toBeVisible({ timeout: 60_000 });
  const [before, escrowBefore] = [await chainBalances(), await escrowed(gnoClient)];

  // Round 1: TERC to gno; TERC that gno refuses; GNOT to Ethereum.
  const a = await send(page, 'eth', 'erc20', '0.0015');
  // The app refuses a receiver gno cannot hold; forge one at the wallet boundary so gno's transfer realm error-acks.
  await page.route('**/api/sign', async (r) => {
    const body = r.request().postDataJSON();
    await r.continue({ postData: JSON.stringify({ ...body, intent: { ...body.intent, receiver: 'not-a-gno-address' } }) });
  }, { times: 1 });
  const b = await send(page, 'eth', 'erc20', '0.0007');
  const c = await send(page, 'gno', 'ugnot', '2');
  expect(await ethCommitted(ethClient, a)).toBe(true);
  expect(await ethCommitted(ethClient, b)).toBe(true);
  expect(await escrowed(gnoClient)).toBe(escrowBefore + Z);
  await expect(page.getByTestId(`transfer-eth-${a}`)).toContainText('Expected: about 2½–3 min');

  await settled(page, 'eth', a, 'acknowledged');
  await settled(page, 'eth', b, 'errorAcknowledged');
  await settled(page, 'gno', c, 'acknowledged');
  await expect(page.getByTestId(`transfer-eth-${b}`).getByTestId('refunded')).toContainText('0.0007');
  for (const s of [a, b]) expect(await ethCommitted(ethClient, s)).toBe(false);
  expect(await gnoCommitted(gnoClient, c)).toBe(false);
  const mid = delta(await chainBalances(), before);
  console.log('round 1 balance changes', mid);
  expect(mid['eth-erc20']).toBe(-X); // Y came back: the error ack refunded it
  expect(mid['gno-voucher-erc20']).toBe(X);
  expect(mid['eth-voucher-ugnot']).toBe(Z);
  expect(await escrowed(gnoClient)).toBe(escrowBefore + Z);

  // Round 2: both vouchers back to their origin.
  const d = await send(page, 'gno', 'voucher-erc20', '0.0015');
  const e = await send(page, 'eth', 'voucher-ugnot', '2');
  await settled(page, 'gno', d, 'acknowledged');
  await settled(page, 'eth', e, 'acknowledged');
  const end = delta(await chainBalances(), before);
  console.log('round trip balance changes', end);
  expect(end['eth-erc20']).toBe(0n);
  expect(end['gno-voucher-erc20']).toBe(0n);
  expect(end['eth-voucher-ugnot']).toBe(0n);
  expect(await escrowed(gnoClient)).toBe(escrowBefore); // the 2 GNOT left escrow for their owner
  // gno paid two tx fees, plus or minus storage deposits: burning a voucher balance to zero deletes it
  // and refunds its deposit (~0.07 GNOT on a fresh devnet). Had the 2 GNOT not come back, it would be ≥ 4 GNOT down.
  expect(-end['gno-ugnot']).toBeGreaterThan(GAS_FEE);
  expect(-end['gno-ugnot']).toBeLessThan(3n * GAS_FEE);
  // The page shows what the chains hold.
  await expect.poll(async () => JSON.stringify(await shownBalances(page)) === JSON.stringify(await chainBalances()), { timeout: 30_000 }).toBe(true);
});
