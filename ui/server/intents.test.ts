// The signer server's request → transactions mapping and the profile's faucet tokens (spec F4).
import { describe, expect, it } from 'vitest';
import { plan, profileTokens, type Targets } from './intents.ts';

const SGT_REALM = 'gno.land/r/g1ns/spectre/faucetgrc20';
const SGT = `${SGT_REALM}.SGT`;
const TRANSFER = 'gno.land/r/g1ns/spectre/transfer';
const TRANSFER_ADDR = 'g1ah6rxwkf7jz2qcrkmw4yph6dwxtj5yh0xlq0pd';
const SPT = '0x2222222222222222222222222222222222222222';
const ICS20 = '0x0C3F497A207ab01262D4c1BD74dd86c7028003b7';
const ME = '0xd8e2427a778ee3d7ed838018a95c6ad03f45453f';
const G_ME = 'g1d598tyfatprdstalqutk62cnzpm3thvyy9mypg';

const t: Targets = {
  gno: { chainId: 'onyx-1', transfer: TRANSFER, transferAddress: TRANSFER_ADDR, faucetToken: { path: SGT_REALM, key: SGT } },
  eth: { chainId: '11155111', ics20: ICS20, faucetToken: SPT },
};
const none: Targets = { gno: { chainId: 'onyx-1', transfer: TRANSFER }, eth: { chainId: '11155111', ics20: ICS20 } };
const transfer = (denom: string, amount = '1000', receiver = ME) => ({ kind: 'ics20Transfer', denom, amount, receiver, sourceClient: 'spectre-1', timeoutTimestamp: '1797175171', memo: '' });
const TRANSFER_ARGS = (denom: string, amount = '1000') => ['call', '-pkgpath', TRANSFER, '-func', 'Transfer', '-args', denom, '-args', amount, '-args', ME, '-args', 'spectre-1', '-args', '1797175171', '-args', ''];

describe('signer plan: faucet claims', () => {
  it("gno: one MsgCall of the profile's GRC20 realm Faucet", () => {
    expect(plan({ chainId: 'onyx-1', intent: { kind: 'faucet', chain: 'gno', token: SGT_REALM } }, t)).toEqual({ chain: 'gno', txs: [['call', '-pkgpath', SGT_REALM, '-func', 'Faucet']] });
  });

  it("Ethereum: the profile's faucet token's faucet() (any address case)", () => {
    expect(plan({ chainId: '11155111', intent: { kind: 'faucet', chain: 'eth', token: SPT.toUpperCase().replace('0X', '0x') } }, t)).toEqual({
      chain: 'eth',
      txs: [{ address: SPT, abi: 'erc20', functionName: 'faucet', args: [] }],
    });
  });

  it('refuses any other token, a profile without one, a claim for the other chain, and other chain ids', () => {
    for (const [body, targets, m] of [
      [{ chainId: 'onyx-1', intent: { kind: 'faucet', chain: 'gno', token: 'gno.land/r/evil/faucet' } }, t, "profile's gno faucet token"],
      [{ chainId: 'onyx-1', intent: { kind: 'faucet', chain: 'gno', token: SGT } }, t, "profile's gno faucet token"], // the key is no realm
      [{ chainId: 'onyx-1', intent: { kind: 'faucet', chain: 'gno', token: SGT_REALM } }, none, '(none)'],
      [{ chainId: '11155111', intent: { kind: 'faucet', chain: 'eth', token: ICS20 } }, t, "profile's Ethereum faucet token"],
      [{ chainId: '11155111', intent: { kind: 'faucet', chain: 'eth', token: 'not-an-address' } }, t, "profile's Ethereum faucet token"],
      [{ chainId: '11155111', intent: { kind: 'faucet', chain: 'eth', token: SPT } }, none, '(none)'],
      [{ chainId: '11155111', intent: { kind: 'faucet', chain: 'gno', token: SGT_REALM } }, t, 'a faucet claim for gno sent to eth'],
      [{ chainId: 'gnoland1', intent: { kind: 'faucet', chain: 'gno', token: SGT_REALM } }, t, 'refusing to sign'],
      [{ chainId: '1', intent: { kind: 'faucet', chain: 'eth', token: SPT } }, t, 'refusing to sign'],
      [{ chainId: 11155111, intent: { kind: 'faucet', chain: 'eth', token: SPT } }, t, 'refusing to sign'], // a number is not the id
    ] as const) expect(() => plan(body as never, targets), JSON.stringify(body)).toThrow(m);
  });
});

describe('signer plan: transfers', () => {
  it("a GRC20 (its registry key): the realm's Approve of the transfer realm, then Transfer, no coins", () => {
    expect(plan({ chainId: 'onyx-1', intent: transfer(SGT) }, t)).toEqual({
      chain: 'gno',
      txs: [['call', '-pkgpath', SGT_REALM, '-func', 'Approve', '-args', TRANSFER_ADDR, '-args', '1000'], TRANSFER_ARGS(SGT)],
    });
  });

  it('ugnot and vouchers are as before', () => {
    expect(plan({ chainId: 'onyx-1', intent: transfer('ugnot') }, t)).toEqual({ chain: 'gno', txs: [[...TRANSFER_ARGS('ugnot'), '-send', '1000ugnot']] });
    const v = `ibc/${'AB'.repeat(32)}`;
    expect(plan({ chainId: 'onyx-1', intent: transfer(v) }, none)).toEqual({ chain: 'gno', txs: [TRANSFER_ARGS(v)] });
    const eth = plan({ chainId: '11155111', intent: transfer(SPT, '1000', G_ME) }, t);
    expect(eth.chain === 'eth' && eth.txs.map((x) => x.functionName)).toEqual(['approve', 'sendTransfer']);
  });

  it('refuses another GRC20, the bare realm path, a GRC20 without the transfer address or config, and over int64', () => {
    const noAddr = { ...t, gno: { ...t.gno, transferAddress: undefined } };
    for (const [denom, targets, amount, m] of [
      ['gno.land/r/evil/token.SGT', t, '1000', 'denom must be'],
      [SGT_REALM, t, '1000', 'denom must be'],
      [SGT, none, '1000', 'denom must be'],
      [SGT, noAddr, '1000', 'gno.realms.transfer_address'],
      [SGT, t, (2n ** 63n).toString(), 'int64'],
    ] as const) expect(() => plan({ chainId: 'onyx-1', intent: transfer(denom, amount) }, targets), denom).toThrow(m);
  });
});

describe('profileTokens', () => {
  const p = (gno: Record<string, any>, ethereum: Record<string, any>) => ({ gno: { realms: {}, ...gno } as Record<string, any>, ethereum });
  const full = p(
    { faucet_token: { path: SGT_REALM, key: SGT, symbol: 'SGT', decimals: 6 }, realms: { transfer_address: TRANSFER_ADDR } },
    { faucet_token: { address: SPT, symbol: 'SPT', decimals: 18 } },
  );

  it('all absent: none (the app runs without faucet tokens)', () => {
    expect(profileTokens(p({}, {}))).toEqual({});
    expect(profileTokens({ gno: {}, ethereum: {} })).toEqual({});
  });

  it('reads all three', () => {
    expect(profileTokens(full)).toEqual({
      eth: { address: SPT, symbol: 'SPT', decimals: 18 },
      gno: { path: SGT_REALM, key: SGT, symbol: 'SGT', decimals: 6 },
      transferAddress: TRANSFER_ADDR,
    });
  });

  it('reads a faucet token under a registered-name namespace (nym-…, with a hyphen)', () => {
    const path = 'gno.land/r/nym-trustless001/spectre/faucetgrc20';
    expect(profileTokens(p({ faucet_token: { ...full.gno.faucet_token, path, key: `${path}.SGT` } }, {})).gno?.path).toBe(path);
  });

  it('refuses a malformed entry, naming it', () => {
    const g = full.gno.faucet_token, e = full.ethereum.faucet_token;
    for (const [bad, m] of [
      [p({ faucet_token: { ...g, key: SGT_REALM } }, {}), 'gno.faucet_token.key'],
      [p({ faucet_token: { ...g, key: `${SGT_REALM}.SPT` } }, {}), 'gno.faucet_token.key'],
      [p({ faucet_token: { ...g, path: 'gno.land/r/x")+evil("' , key: 'gno.land/r/x")+evil(".SGT' } }, {}), 'gno.faucet_token.path'],
      [p({ faucet_token: { ...g, path: 'gno.land/p/nt/grc20/v0', key: 'gno.land/p/nt/grc20/v0.SGT' } }, {}), 'gno.faucet_token.path'],
      [p({ faucet_token: { ...g, decimals: 6.5 } }, {}), 'gno.faucet_token.decimals'],
      [p({ faucet_token: { ...g, symbol: '' } }, {}), 'gno.faucet_token.symbol'],
      [p({}, { faucet_token: { ...e, address: '0x1234' } }), 'ethereum.faucet_token.address'],
      [p({}, { faucet_token: { ...e, decimals: -1 } }), 'ethereum.faucet_token.decimals'],
      [p({ realms: { transfer_address: 'g1short' } }, {}), 'gno.realms.transfer_address'],
    ] as const) expect(() => profileTokens(bad), m).toThrow(m);
  });
});
