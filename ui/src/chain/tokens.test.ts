// The faucet tokens and the GRC20 in the readers (spec F1, F2, F4): balances with and without them in
// the config, the GRC20 voucher on Ethereum, and the next claim time. Fake RPCs answer only the
// requests expected (exact qeval expressions, exact calldata from `cast`), anything else is an error.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPublicClient, custom, type PublicClient } from 'viem';
import { EthReader } from './ethReader';
import { GnoReader } from './gnoReader';
import type { AppConfig } from './types';

const ME = '0xd8e2427a778ee3d7ed838018a95c6ad03f45453f';
const G_ME = 'g1d598tyfatprdstalqutk62cnzpm3thvyy9mypg';
const ERC20 = '0x96a6724f03966b5702a61ae5ac34d8ac3926a74d';
const SPT = '0x2222222222222222222222222222222222222222';
const VOUCHER_SGT = '0x3333333333333333333333333333333333333333';
const SGT_REALM = 'gno.land/r/g1ns/spectre/faucetgrc20';
const TRANSFER = 'gno.land/r/g1ns/spectre/transfer';

const base = {
  network: 'devnet',
  gno: { chainId: 'spectre-gno-devnet', transferRealm: TRANSFER, clientId: 'spectre-1' },
  eth: { chainId: '3151908', ics20Transfer: '0x0c3f497a207ab01262d4c1bd74dd86c7028003b7', erc20: { address: ERC20, symbol: 'TERC', decimals: 18 }, clientId: 'gnoland-1' },
} as unknown as AppConfig;
const withTokens = {
  ...base,
  gno: { ...base.gno, faucetToken: { path: SGT_REALM, key: `${SGT_REALM}.SGT`, symbol: 'SGT', decimals: 6 } },
  eth: { ...base.eth, faucetToken: { address: SPT, symbol: 'SPT', decimals: 18 } },
} as AppConfig;

// sha256 of the trace path, upper hex (`printf %s <path> | sha256sum`).
const V_TERC = 'ibc/B79DCA48B60FD08D437B8DAD9C2D8C70183C36402844D1645CE7E9BAA4DC8339'; // transfer/spectre-1/<ERC20>
const V_SPT = 'ibc/339EDC7CD6992715D9871B7CD2EA9B16478C2C0871DDEA8EA6B56F4CD195AD50'; // transfer/spectre-1/<SPT>

/** gno RPC answering abci_query for exactly these (path, data) pairs. */
function fakeGno(answers: Record<string, string>) {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (_: string, init: { body: string }) => {
    const { method, params } = JSON.parse(init.body);
    const q = [params.path, atob(params.data)].filter(Boolean).join(' ');
    asked.push(q);
    if (method !== 'abci_query' || !(q in answers)) return new Response(JSON.stringify({ error: { message: `unexpected ${method} ${q}` } }));
    return new Response(JSON.stringify({ result: { response: { ResponseBase: { Error: null, Data: btoa(answers[q]), Log: '' } } } }));
  });
  return asked;
}

describe('GnoReader with the faucet tokens', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('without them in the config: GNOT and the test ERC20 voucher, as before', async () => {
    const asked = fakeGno({ [`bank/balances/${G_ME}`]: '"5000ugnot"', [`vm/qeval ${TRANSFER}.BalanceOf("${V_TERC}", "${G_ME}")`]: '(7 int64)' });
    expect((await new GnoReader('http://gno', base).balances(G_ME)).map((b) => [b.id, b.denom, b.amount, b.decimals])).toEqual([
      ['ugnot', 'ugnot', 5000n, 6],
      ['voucher-erc20', V_TERC, 7n, 18],
    ]);
    expect(asked).toHaveLength(2);
    await expect(new GnoReader('http://gno', base).nextClaim(G_ME)).rejects.toThrow('no gno faucet token');
  });

  it("with them: the GRC20 from its realm's BalanceOf (denom = its registry key) and the faucet ERC20's voucher", async () => {
    fakeGno({
      [`bank/balances/${G_ME}`]: '"5000ugnot"',
      [`vm/qeval ${TRANSFER}.BalanceOf("${V_TERC}", "${G_ME}")`]: '(7 int64)',
      [`vm/qeval ${TRANSFER}.BalanceOf("${V_SPT}", "${G_ME}")`]: '(9000000000000000000 int64)',
      [`vm/qeval ${SGT_REALM}.BalanceOf("${G_ME}")`]: '(10000000 int64)',
    });
    expect((await new GnoReader('http://gno', withTokens).balances(G_ME)).map((b) => [b.id, b.label, b.denom, b.amount, b.decimals])).toEqual([
      ['ugnot', 'GNOT', 'ugnot', 5000n, 6],
      ['voucher-erc20', 'TERC voucher', V_TERC, 7n, 18],
      ['voucher-faucet-erc20', 'SPT voucher', V_SPT, 9_000_000_000_000_000_000n, 18],
      ['grc20', 'SGT', `${SGT_REALM}.SGT`, 10_000_000n, 6],
    ]);
  });

  it('a failing GRC20 read fails the balances (never a zero)', async () => {
    fakeGno({ [`bank/balances/${G_ME}`]: '"5000ugnot"', [`vm/qeval ${TRANSFER}.BalanceOf("${V_TERC}", "${G_ME}")`]: '(7 int64)', [`vm/qeval ${TRANSFER}.BalanceOf("${V_SPT}", "${G_ME}")`]: '(0 int64)' });
    await expect(new GnoReader('http://gno', withTokens).balances(G_ME)).rejects.toThrow('unexpected');
  });

  it("reads the next claim time from the realm's NextClaim", async () => {
    fakeGno({ [`vm/qeval ${SGT_REALM}.NextClaim("${G_ME}")`]: '(1797180000 int64)' });
    expect(await new GnoReader('http://gno', withTokens).nextClaim(G_ME)).toBe(1797180000);
  });
});

// Exact calldata and revert data from `cast calldata` (foundry 1.8.5).
const IBC_UGNOT = '0xa50ee2b4000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000187472616e736665722f676e6f6c616e642d312f75676e6f740000000000000000';
const IBC_SGT = '0xa50ee2b40000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000003a7472616e736665722f676e6f6c616e642d312f676e6f2e6c616e642f722f67316e732f737065637472652f66617563657467726332302e534754000000000000';
const NOT_FOUND_UGNOT = '0xe1275e2f000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000187472616e736665722f676e6f6c616e642d312f75676e6f740000000000000000';
const BALANCE_OF_ME = '0x70a08231000000000000000000000000d8e2427a778ee3d7ed838018a95c6ad03f45453f';
const NEXT_CLAIM_ME = '0xcf007460000000000000000000000000d8e2427a778ee3d7ed838018a95c6ad03f45453f';
const word = (n: bigint | string) => `0x${(typeof n === 'string' ? n.slice(2) : n.toString(16)).padStart(64, '0')}`;

/** An Ethereum node answering eth_call for exactly these `<to> <data>` pairs; `revert:` answers revert with that data. */
function fakeEth(answers: Record<string, string>): PublicClient {
  return createPublicClient({
    transport: custom({
      async request({ method, params }) {
        if (method === 'eth_chainId') return '0x301824';
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
        const k = `${params[0].to.toLowerCase()} ${params[0].data}`;
        const a = answers[k];
        if (a === undefined) throw new Error(`unexpected eth_call ${k}`);
        if (a.startsWith('revert:')) throw Object.assign(new Error('execution reverted'), { code: 3, data: a.slice(7) });
        return a;
      },
    }, { retryCount: 0 }),
  }) as PublicClient;
}

describe('EthReader with the faucet tokens', () => {
  const ics20 = base.eth.ics20Transfer.toLowerCase();

  it('without them in the config: the test ERC20 and the GNOT voucher (none yet), as before', async () => {
    const r = new EthReader(fakeEth({ [`${ERC20} ${BALANCE_OF_ME}`]: word(5n), [`${ics20} ${IBC_UGNOT}`]: `revert:${NOT_FOUND_UGNOT}` }), base);
    expect((await r.balances(ME)).map((b) => [b.id, b.denom, b.amount, b.decimals])).toEqual([
      ['erc20', ERC20, 5n, 18],
      ['voucher-ugnot', '', 0n, 6],
    ]);
    await expect(r.nextClaim(ME)).rejects.toThrow('no Ethereum faucet token');
  });

  it("with them: the faucet ERC20, and the GRC20's IBCERC20 for transfer/<gno client>/<registry key> with the GRC20's decimals", async () => {
    const r = new EthReader(
      fakeEth({
        [`${ERC20} ${BALANCE_OF_ME}`]: word(5n),
        [`${SPT} ${BALANCE_OF_ME}`]: word(10n ** 19n),
        [`${ics20} ${IBC_UGNOT}`]: `revert:${NOT_FOUND_UGNOT}`,
        [`${ics20} ${IBC_SGT}`]: word(VOUCHER_SGT),
        [`${VOUCHER_SGT} ${BALANCE_OF_ME}`]: word(2_500_000n),
      }),
      withTokens,
    );
    expect((await r.balances(ME)).map((b) => [b.id, b.label, b.denom.toLowerCase(), b.amount, b.decimals])).toEqual([
      ['erc20', 'TERC', ERC20, 5n, 18],
      ['faucet-erc20', 'SPT', SPT, 10n ** 19n, 18],
      ['voucher-ugnot', 'GNOT voucher', '', 0n, 6],
      ['voucher-grc20', 'SGT voucher', VOUCHER_SGT, 2_500_000n, 6],
    ]);
  });

  it('the faucet ERC20 that is the test ERC20 is listed once', async () => {
    const same = { ...withTokens, gno: base.gno, eth: { ...withTokens.eth, faucetToken: { address: ERC20.toUpperCase().replace('0X', '0x'), symbol: 'SPT', decimals: 18 } } } as AppConfig;
    const r = new EthReader(fakeEth({ [`${ERC20} ${BALANCE_OF_ME}`]: word(5n), [`${ics20} ${IBC_UGNOT}`]: `revert:${NOT_FOUND_UGNOT}` }), same);
    expect((await r.balances(ME)).map((b) => b.id)).toEqual(['erc20', 'voucher-ugnot']);
  });

  it("reads the next claim time from the token's nextClaim", async () => {
    expect(await new EthReader(fakeEth({ [`${SPT} ${NEXT_CLAIM_ME}`]: word(1797180000n) }), withTokens).nextClaim(ME)).toBe(1797180000);
  });
});
