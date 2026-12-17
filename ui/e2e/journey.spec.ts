// Seam 2, the whole user journey along the app's guided demo path: both faucets, GNOT gno → Ethereum,
// TERC Ethereum → gno, the GNOT voucher back home (on testnet: both token faucets, SGT Onyx → Sepolia,
// SPT Sepolia → Onyx, the SGT voucher back home). Then the history, found on chain, is there after a
// reload and in a fresh browser profile, each step naming a transaction that the chains confirm.
// Expected values come from raw chain reads (./chain), never the app's readers.
// One test per network profile (SPECTRE_NETWORK): the devnet journey, and the testnet one (Onyx ⇄ Sepolia,
// local signer behind its testnet flag, the operators' supervised relayers).
import { expect, test, type Locator, type Page } from '@playwright/test';
import { toEventSelector } from 'viem';
import { chainBalances, devnet, ethTx, faucetToken, gnoTx, grc20, record, shown, shownBalances } from './chain';
import { useRelayers } from './relayers';

useRelayers();

const PACKET = '(uint64,string,string,uint64,(string,string,string,string,bytes)[])';
const TOPIC = {
  send: toEventSelector(`SendPacket(string,uint256,${PACKET})`),
  recv: toEventSelector(`WriteAcknowledgement(string,uint256,${PACKET},bytes[])`),
  ack: toEventSelector(`AckPacket(string,uint256,${PACKET},bytes)`),
};
const GNO_EVENT = { send: 'send_packet', recv: 'recv_packet', ack: 'acknowledge_packet' };

async function send(page: Page, from: 'gno' | 'eth', token: string, amount: string): Promise<bigint> {
  await page.getByTestId(`send-from-${from}`).click();
  await page.getByTestId('send-token').selectOption(token);
  await page.getByTestId('send-amount').fill(amount);
  await page.getByTestId('send-submit').click();
  const done = page.getByTestId('send-done');
  await expect(done).toBeVisible({ timeout: 90_000 });
  return BigInt(/packet (\d+)/.exec((await done.textContent())!)![1]);
}

// By client too: on testnet the router also holds an abandoned client pair's packets with the same sequences.
const CLIENT = { gno: record.gno.clients.ethereum, eth: record.ethereum.clients.gno };
const row = (page: Page, from: 'gno' | 'eth', seq: bigint) => page.locator(`[data-testid="transfer-${from}-${seq}"][data-client="${CLIENT[from]}"]`);

// Testnet: the official faucets (ticket 10) and the public explorers, named here, not read from the profile.
const FAUCET = { gno: 'https://faucet.gno.land', eth: 'https://cloud.google.com/application/web3/faucet/ethereum/sepolia' };
const EXPLORER = { gno: 'https://onyx.testnets.gno.land/$search&q=', eth: 'https://sepolia.etherscan.io/' };
const guide = (page: Page, id: string) => page.getByTestId(`guide-${id}`);

/** The stepper highlights exactly the first step not done. */
async function checkGuide(page: Page) {
  const states = await page.locator('[data-testid^="guide-"][data-state]').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')));
  expect(states).toHaveLength(5);
  const first = states.indexOf('next');
  expect(states.map((s, i) => (i < first || first < 0 ? s === 'done' : i === first ? s === 'next' : s !== 'next'))).toEqual(states.map(() => true));
}

/**
 * Each step line names a transaction at a height; the chain holding it must have that tx there, with the router's event for this packet.
 * On testnet the line links to the public explorer's tx and block pages. `wait`: Sepolia steps show once finalized there (~15 min).
 */
async function checkSteps(r: Locator, from: 'gno' | 'eth', seq: bigint, wait = 60_000) {
  const to = from === 'gno' ? 'eth' : 'gno';
  for (const [step, chain, kind] of [['sent', from, 'send'], ['received', to, 'recv'], ['settled', from, 'ack']] as const) {
    const line = r.getByTestId(`step-${step}`);
    await expect(line).toBeVisible({ timeout: wait });
    const [hash, height] = [(await line.getAttribute('data-hash'))!, Number(await line.getAttribute('data-height'))];
    if (!devnet)
      expect(await line.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href')))).toEqual(
        chain === 'gno' ? [`${EXPLORER.gno}block:${height}`, `${EXPLORER.gno}tx:${encodeURIComponent(hash)}`] : [`${EXPLORER.eth}block/${height}`, `${EXPLORER.eth}tx/${hash}`]);
    if (chain === 'gno') {
      const tx = await gnoTx(hash);
      expect(tx.height).toBe(height);
      expect(tx.events.some((e) => e.type === GNO_EVENT[kind] && e.attrs.some((a) => a.key === 'packet_sequence' && a.value === String(seq)))).toBe(true);
    } else {
      const tx = await ethTx(hash);
      expect(tx.height).toBe(height);
      expect(tx.topics.some((t) => t[0] === TOPIC[kind] && BigInt(t[2]) === seq)).toBe(true);
    }
  }
}

test('guided journey: faucets, both directions, a voucher back; history from chain after reload and in a fresh profile', async ({ page, browser }) => {
  test.skip(!devnet, 'devnet only');
  test.setTimeout(30 * 60_000); // two waits for Ethereum finality (~3 min each) plus proofs
  await page.goto('/');
  await page.getByTestId('about').locator('summary').click();
  for (const s of ['ed25519', 'bn254', 'committee-keys', 'Merkle-Patricia', 'bptree', 'allow-listed relayer', '4'])
    await expect(page.getByTestId('about')).toContainText(s);

  // 1. Faucets.
  const start = await chainBalances();
  for (const c of ['gno', 'eth']) {
    await page.getByTestId(`faucet-${c}`).click();
    await expect(page.getByTestId(`faucet-${c}-done`)).toBeVisible({ timeout: 60_000 });
  }
  await expect(guide(page, 'faucet')).toHaveAttribute('data-state', 'done', { timeout: 15_000 });
  await checkGuide(page);
  const before = await chainBalances();
  expect(BigInt(before['eth-erc20'])).toBeGreaterThan(BigInt(start['eth-erc20']));

  // 2. GNOT to Ethereum, 3. watch, 4. TERC to gno (sent while the first one settles).
  const g = await send(page, 'gno', 'ugnot', '1');
  await expect(guide(page, 'gno-to-eth')).toHaveAttribute('data-state', 'done', { timeout: 30_000 });
  const e = await send(page, 'eth', 'erc20', '0.002');
  await expect(guide(page, 'eth-to-gno')).toHaveAttribute('data-state', 'done', { timeout: 30_000 });
  for (const [from, seq] of [['gno', g], ['eth', e]] as const)
    await expect(row(page, from, seq)).toHaveAttribute('data-stage', 'acknowledged', { timeout: 10 * 60_000 });
  await expect(guide(page, 'watch')).toHaveAttribute('data-state', 'done', { timeout: 30_000 });
  await checkGuide(page); // 'return' is next on a fresh stack; done already if earlier specs sent vouchers back

  // 5. The GNOT voucher back to gno.
  const r = await send(page, 'eth', 'voucher-ugnot', '1');
  await expect(row(page, 'eth', r)).toHaveAttribute('data-stage', 'acknowledged', { timeout: 10 * 60_000 });
  await expect(page.getByTestId('guide-complete')).toBeVisible({ timeout: 30_000 });

  const delta = Object.fromEntries(Object.entries(await chainBalances()).map(([k, v]) => [k, BigInt(v) - BigInt(before[k])]));
  expect(delta['eth-erc20']).toBe(-2_000_000_000_000_000n);
  expect(delta['gno-voucher-erc20']).toBe(2_000_000_000_000_000n);
  expect(delta['eth-voucher-ugnot']).toBe(0n); // 1 GNOT arrived, 1 went back
  await expect.poll(async () => JSON.stringify(await shownBalances(page)) === JSON.stringify(await chainBalances()), { timeout: 30_000 }).toBe(true);

  // The history comes from the chains: after a reload, and in a profile with empty local storage.
  await page.reload();
  const fresh = await (await browser.newContext()).newPage(); // a new context: a fresh profile, no local storage
  await fresh.goto('/');
  for (const p of [page, fresh]) {
    await expect(p.getByTestId('transfers')).toHaveAttribute('data-loaded', 'true', { timeout: 60_000 });
    for (const [from, seq, amount] of [['gno', g, '1 GNOT'], ['eth', e, '0.002 TERC'], ['eth', r, '1 GNOT voucher']] as const) {
      await expect(row(p, from, seq)).toHaveAttribute('data-stage', 'acknowledged', { timeout: 30_000 });
      await expect(row(p, from, seq)).toContainText(amount);
      await checkSteps(row(p, from, seq), from, seq);
    }
    await expect(p.getByTestId('guide-complete')).toBeVisible();
  }
});

test('testnet journey: both token faucets, SGT Onyx → Sepolia and SPT Sepolia → Onyx at once, the SGT voucher back; history from chain with explorer links', async ({ page, browser }) => {
  test.skip(record.network !== 'testnet', 'testnet only (Onyx faucets and explorer): SPECTRE_NETWORK=testnet with the local signer flags (ui/README.md)');
  // ~20 min to the last ack (one Sepolia finality, all three in parallel), then up to ~15 min more until
  // the last Sepolia steps (the acks of the Sepolia sends) are finalized, which the history waits for.
  test.setTimeout(60 * 60_000);
  const t0 = Date.now();
  const mark = (what: string) => console.log(`journey: ${what} at ${((Date.now() - t0) / 60_000).toFixed(1)} min`);
  await page.goto('/');
  await page.getByTestId('about').locator('summary').click();
  for (const s of ['ed25519', 'bn254', 'committee-keys', 'allow-listed relayer', '512', 'MetaMask', 'Adena'])
    await expect(page.getByTestId('about')).toContainText(s);

  // The app re-reads the chains every 15 s on testnet (pollMs), so page checks wait up to a minute.
  // 1. The gas faucets are links to the official ones; the token faucets (SGT on Onyx, SPT on Sepolia) are
  // buttons that sign a claim: done, or refused with the next claim time when the test user claimed within the hour.
  for (const c of ['gno', 'eth'] as const) {
    await expect(page.getByTestId(`faucet-${c}`)).toHaveAttribute('href', FAUCET[c]);
    await expect(page.getByTestId(`faucet-${c}`)).toHaveJSProperty('tagName', 'A');
  }
  for (const c of ['gno', 'eth'] as const) {
    const claim = await faucetToken(c);
    await expect(page.getByTestId(`faucet-token-${c}`)).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId(`faucet-token-${c}`).click();
    if (claim.next * 1000 > Date.now()) {
      await expect(page.getByTestId(`faucet-token-${c}-wait`)).toHaveAttribute('data-next', String(claim.next), { timeout: 30_000 });
      expect(await faucetToken(c)).toEqual(claim);
      mark(`${c} token faucet: claimed within the hour, next claim ${claim.next}`);
    } else {
      await expect(page.getByTestId(`faucet-token-${c}-done`)).toBeVisible({ timeout: 3 * 60_000 });
      const after = await faucetToken(c);
      expect(after.balance - claim.balance).toBe(c === 'gno' ? 10_000_000n : 10n ** 19n); // 10 SGT, 10 SPT
      expect(after.next * 1000).toBeGreaterThan(Date.now());
      mark(`${c} token faucet: claimed, next claim ${after.next}`);
    }
  }
  await expect(guide(page, 'faucet')).toHaveAttribute('data-state', 'done', { timeout: 60_000 });
  const before = await chainBalances();
  const sgt = await grc20(CLIENT.gno);
  const SGT = 1_000_000n; // 1 SGT

  // 2. SGT Onyx → Sepolia (approve + transfer) and 4. SPT Sepolia → Onyx, one right after the other.
  const g = await send(page, 'gno', 'grc20', '1');
  mark(`sent gno packet ${g}`);
  const sentSGT = await grc20(CLIENT.gno); // the voucher may be on Sepolia already
  expect([sentSGT.user, sentSGT.escrow]).toEqual([sgt.user - SGT, sgt.escrow + SGT]);
  const e = await send(page, 'eth', 'erc20', '1');
  mark(`sent eth packet ${e}`);
  // 5. The SGT voucher reaches Sepolia in about a minute (no finality wait that way): send it back at once.
  await expect.poll(async () => (await grc20(CLIENT.gno)).voucher, { timeout: 10 * 60_000, intervals: [20_000] }).toBe(sgt.voucher + SGT);
  mark('SGT voucher on Sepolia');
  await expect.poll(() => shown(page, 'eth-voucher-grc20'), { timeout: 60_000 }).toBe((sgt.voucher + SGT).toString());
  const r = await send(page, 'eth', 'voucher-grc20', '1');
  mark(`sent eth packet ${r} (voucher back)`);

  // 3. Watch all three settle: each waits for one Sepolia finality (the ack to Onyx, the receives on Onyx).
  for (const [from, seq] of [['gno', g], ['eth', e], ['eth', r]] as const) {
    await expect(row(page, from, seq)).toHaveAttribute('data-stage', 'acknowledged', { timeout: 45 * 60_000 });
    mark(`${from} packet ${seq} acknowledged`);
  }

  const delta = Object.fromEntries(Object.entries(await chainBalances()).map(([k, v]) => [k, BigInt(v) - BigInt(before[k])]));
  expect(delta['eth-erc20']).toBe(-(10n ** 18n));
  expect(delta['gno-voucher-erc20']).toBe(10n ** 18n);
  expect(delta['eth-voucher-ugnot']).toBe(0n);
  expect(await grc20(CLIENT.gno)).toEqual(sgt); // escrowed by the send, burned on Sepolia and released by the voucher's return
  // The user signed two Onyx txs (Approve, Transfer): 0.1 GNOT fee each (signer.ts) plus storage deposits.
  console.log(`journey: Onyx user ugnot ${delta['gno-ugnot']}`);
  expect(delta['gno-ugnot']).toBeLessThanOrEqual(-200_000n);
  expect(delta['gno-ugnot']).toBeGreaterThan(-400_000n);
  await expect.poll(async () => JSON.stringify(await shownBalances(page)) === JSON.stringify(await chainBalances()), { timeout: 60_000 }).toBe(true);
  for (const [id, raw] of [['gno-grc20', sgt.user], ['eth-voucher-grc20', sgt.voucher]] as const)
    await expect.poll(() => shown(page, id), { timeout: 60_000 }).toBe(raw.toString());

  // The history from the chains (Onyx's indexer, Sepolia's finalized logs): after a reload and in a fresh profile.
  await page.reload();
  const fresh = await (await browser.newContext()).newPage();
  await fresh.goto('/');
  for (const p of [page, fresh]) {
    await expect(p.getByTestId('transfers')).toHaveAttribute('data-loaded', 'true', { timeout: 5 * 60_000 });
    for (const [from, seq, amount] of [['gno', g, '1 SGT'], ['eth', e, '1 SPT'], ['eth', r, '1 SGT voucher']] as const) {
      await expect(row(p, from, seq)).toHaveAttribute('data-stage', 'acknowledged', { timeout: 20 * 60_000 });
      await expect(row(p, from, seq)).toContainText(amount);
      await checkSteps(row(p, from, seq), from, seq, 20 * 60_000);
    }
    await expect(p.getByTestId('guide-complete')).toBeVisible();
    mark(p === page ? 'history after reload' : 'history in a fresh profile');
  }
});
