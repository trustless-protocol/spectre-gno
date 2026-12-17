// What the signer server signs for a request, and the faucet tokens from the profile. Pure (no keys,
// no I/O), so the tests drive it with any request and profile.
import { getAddress, isAddress, type Address } from 'viem';

export class BadRequest extends Error {}
export const need = (ok: unknown, m: string) => {
  if (!ok) throw new BadRequest(m);
};
export const isGnoAddress = (a: unknown): a is string => typeof a === 'string' && /^g1[02-9ac-hj-np-z]{38}$/.test(a);
const str = (v: unknown, name: string, max = 256): string => {
  need(typeof v === 'string' && v.length <= max, `${name} must be a string of at most ${max} characters`);
  return v as string;
};
const uint = (v: unknown, name: string): bigint => {
  need(typeof v === 'string' && /^\d{1,78}$/.test(v), `${name} must be a decimal string`);
  return BigInt(v as string);
};
const GNO_MAX = 2n ** 63n - 1n;

/** What the signer may sign for: its network's chain ids, and contracts, realms and faucet tokens from the profile. */
export interface Targets {
  gno: { chainId: string; transfer: string; transferAddress?: string; faucetToken?: { path: string; key: string } };
  eth: { chainId: string; ics20: Address; faucetToken?: Address };
}

/** The transactions for one request, sent in order; the last carries the intent (a transfer's packet). */
export type Plan =
  | { chain: 'gno'; txs: string[][] } // gnokey `maketx` arguments
  | { chain: 'eth'; txs: { address: Address; abi: 'erc20' | 'ics20'; functionName: string; args: unknown[] }[] };

/**
 * The request `{chainId, intent}` (bigints as decimal strings) as transactions, or a BadRequest.
 * Refuses any chain id but the network's, a faucet claim of any token but the profile's faucet token
 * on that chain, and on gno any denom but ugnot, a voucher `ibc/<HASH>` or the profile's GRC20 key.
 */
export function plan(body: { chainId?: unknown; intent?: Record<string, unknown> }, t: Targets): Plan {
  const chain = body.chainId === t.gno.chainId ? 'gno' : body.chainId === t.eth.chainId ? 'eth' : null;
  if (!chain) throw new BadRequest(`chain ${String(body.chainId)} is not this network's (${t.gno.chainId}, ${t.eth.chainId}); refusing to sign`);
  const i = body.intent ?? {};

  if (i.kind === 'faucet') {
    need(i.chain === chain, `a faucet claim for ${String(i.chain)} sent to ${chain}`);
    if (chain === 'gno') {
      const token = t.gno.faucetToken;
      need(token && i.token === token.path, `token must be the profile's gno faucet token (${token?.path ?? 'none'})`);
      return { chain, txs: [['call', '-pkgpath', token!.path, '-func', 'Faucet']] };
    }
    const token = t.eth.faucetToken;
    need(token && typeof i.token === 'string' && isAddress(i.token) && getAddress(i.token) === token, `token must be the profile's Ethereum faucet token (${token ?? 'none'})`);
    return { chain, txs: [{ address: token!, abi: 'erc20', functionName: 'faucet', args: [] }] };
  }

  need(i.kind === 'ics20Transfer', `unknown intent kind ${String(i.kind)}`);
  const amount = uint(i.amount, 'amount'), timeout = uint(i.timeoutTimestamp, 'timeoutTimestamp');
  const denom = str(i.denom, 'denom'), receiver = str(i.receiver, 'receiver'), sourceClient = str(i.sourceClient, 'sourceClient', 64), memo = str(i.memo, 'memo');
  need(amount > 0n, 'amount must be more than 0');
  need(receiver.length > 0, 'receiver is empty');
  need(/^[a-z0-9-]+$/.test(sourceClient), 'sourceClient must be a client id');

  if (chain === 'gno') {
    need(amount <= GNO_MAX && timeout <= GNO_MAX, 'gno takes at most int64');
    const grc20 = t.gno.faucetToken && denom === t.gno.faucetToken.key ? t.gno.faucetToken : null;
    need(denom === 'ugnot' || /^ibc\/[0-9A-F]{64}$/.test(denom) || grc20, `denom must be ugnot, ibc/<HASH> or the profile's GRC20 key (${t.gno.faucetToken?.key ?? 'none'})`);
    const transfer = ['call', '-pkgpath', t.gno.transfer, '-func', 'Transfer'];
    for (const a of [denom, amount, receiver, sourceClient, timeout, memo]) transfer.push('-args', String(a));
    if (denom === 'ugnot') transfer.push('-send', `${amount}ugnot`);
    if (!grc20) return { chain, txs: [transfer] };
    // The transfer realm pulls a GRC20 with TransferFrom: approve it first (two transactions, as approve + sendTransfer on Ethereum).
    need(t.gno.transferAddress, 'the profile has no gno.realms.transfer_address: cannot approve a GRC20');
    return { chain, txs: [['call', '-pkgpath', grc20.path, '-func', 'Approve', '-args', t.gno.transferAddress!, '-args', String(amount)], transfer] };
  }

  need(isAddress(denom), 'denom must be an ERC20 address');
  need(timeout < 2n ** 64n, 'timeoutTimestamp must fit uint64');
  return {
    chain,
    txs: [
      { address: denom as Address, abi: 'erc20', functionName: 'approve', args: [t.eth.ics20, amount] },
      { address: t.eth.ics20, abi: 'ics20', functionName: 'sendTransfer', args: [{ denom: denom as Address, amount, receiver, sourceClient, destPort: 'transfer', timeoutTimestamp: timeout, memo }] },
    ],
  };
}

type Meta = { symbol: string; decimals: number };

/**
 * The profile's faucet tokens (spec F4: `ethereum.faucet_token {address, symbol, decimals}`,
 * `gno.faucet_token {path, key, symbol, decimals}`, key = `<path>.<symbol>` as grc20reg keys it) and
 * `gno.realms.transfer_address`. Each is optional
 * (absent: the app has no such faucet or GRC20); a malformed one throws with its name.
 */
export function profileTokens(p: { gno: Record<string, any>; ethereum: Record<string, any> }): {
  eth?: Meta & { address: Address };
  gno?: Meta & { path: string; key: string };
  transferAddress?: string;
} {
  const bad = (name: string) => new Error(`the profile's ${name} is malformed`);
  const meta = (v: Record<string, unknown>, name: string): Meta => {
    if (typeof v.symbol !== 'string' || !/^[A-Za-z0-9]{1,16}$/.test(v.symbol)) throw bad(`${name}.symbol`);
    if (!Number.isInteger(v.decimals) || (v.decimals as number) < 0 || (v.decimals as number) > 36) throw bad(`${name}.decimals`);
    return { symbol: v.symbol, decimals: v.decimals as number };
  };
  const e = p.ethereum.faucet_token, g = p.gno.faucet_token, a = p.gno.realms?.transfer_address;
  const out: ReturnType<typeof profileTokens> = {};
  if (e != null) {
    if (typeof e.address !== 'string' || !isAddress(e.address, { strict: false })) throw bad('ethereum.faucet_token.address');
    out.eth = { address: getAddress(e.address), ...meta(e, 'ethereum.faucet_token') };
  }
  if (g != null) {
    // The path goes into qeval expressions (`<path>.BalanceOf(…)`): a realm path and nothing else.
    if (typeof g.path !== 'string' || !/^gno\.land\/r(\/[a-z0-9_-]+)+$/.test(g.path)) throw bad('gno.faucet_token.path');
    const m = meta(g, 'gno.faucet_token');
    // grc20reg keys a token by fqname.Construct(realm path, symbol) (spec F2).
    if (g.key !== `${g.path}.${m.symbol}`) throw bad('gno.faucet_token.key (must be <path>.<symbol>)');
    out.gno = { path: g.path, key: g.key, ...m };
  }
  if (a != null) {
    if (!isGnoAddress(a)) throw bad('gno.realms.transfer_address');
    out.transferAddress = a;
  }
  return out;
}
