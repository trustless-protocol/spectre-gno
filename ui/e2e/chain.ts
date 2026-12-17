// Independent chain reads for the Playwright tests: the active network profile and raw RPC, never
// the app's readers.
import type { Page } from '@playwright/test';
import { encodeFunctionData, decodeFunctionResult, keccak256, parseAbi, type Hex } from 'viem';
import { keyAddress, profile as record } from '../server/profile.ts';

export { record };
export const devnet = record.network === 'devnet';
export const gnoUser: string = keyAddress('gno', 'user');
export const ethUser: string = keyAddress('ethereum', 'user');
const { erc20, ics20Transfer } = record.ethereum.contracts;

/**
 * A JSON-RPC POST; retried on transport errors, 429, 5xx and a rate-limit error in the body (public testnet
 * endpoints; Onyx's per-IP limit refuses for about a minute), backing off 2 s to 32 s (~1 min). Reads only.
 */
async function post(url: string, body: unknown): Promise<{ result?: any; error?: unknown }> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json();
      if (i >= 5 || (r.status !== 429 && r.status < 500 && !/rate limit/i.test(JSON.stringify(j.error ?? '')))) return j;
    } catch (e) {
      if (i >= 5) throw e;
    }
    await new Promise((f) => setTimeout(f, 2000 * 2 ** i));
  }
}

export async function rpc(url: string, method: string, params: unknown) {
  const j = await post(url, { jsonrpc: '2.0', id: 1, method, params });
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

export async function gnoQuery(path: string, data = ''): Promise<string> {
  const r = (await rpc(record.gno.rpc, 'abci_query', { path, data: Buffer.from(data).toString('base64') })).response.ResponseBase;
  if (r.Error) throw new Error(`${path}: ${r.Log}`);
  return Buffer.from(r.Data ?? '', 'base64').toString();
}

const abi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function ibcERC20Contract(string) view returns (address)', 'function nextClaim(address) view returns (uint256)']);
async function ethCall(to: string, fn: 'balanceOf' | 'ibcERC20Contract' | 'nextClaim', arg: string): Promise<string | null> {
  const j = await post(record.ethereum.rpc, { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data: encodeFunctionData({ abi, functionName: fn, args: [arg as Hex] }) }, 'latest'] });
  if (j.error) return null; // ibcERC20Contract reverts while no voucher exists
  return String(decodeFunctionResult({ abi, functionName: fn, data: j.result }));
}

/** Raw balances on both chains, read straight from the nodes. */
export async function chainBalances(): Promise<Record<string, string>> {
  const bank = JSON.parse(await gnoQuery(`bank/balances/${gnoUser}`)) as string;
  // The realm computes the voucher denom of the ERC20 that arrived over the recorded client.
  const denom = /^\("(.*)" string\)$/.exec(await gnoQuery('vm/qeval', `${record.gno.realms.transfer}.IBCDenom("transfer/${record.gno.clients.ethereum}/${erc20.toLowerCase()}")`))![1];
  const voucherGno = /^\((\d+) int64\)$/.exec(await gnoQuery('vm/qeval', `${record.gno.realms.transfer}.BalanceOf("${denom}", "${gnoUser}")`))![1];
  const voucherEth = await ethCall(ics20Transfer, 'ibcERC20Contract', `transfer/${record.ethereum.clients.gno}/ugnot`);
  return {
    'gno-ugnot': /(\d+)ugnot/.exec(bank)?.[1] ?? '0',
    'gno-voucher-erc20': voucherGno,
    'eth-erc20': (await ethCall(erc20, 'balanceOf', ethUser))!,
    'eth-voucher-ugnot': voucherEth ? (await ethCall(voucherEth, 'balanceOf', ethUser))! : '0',
  };
}

export const shown = async (page: Page, id: string) => page.getByTestId(`balance-${id}`).getAttribute('data-raw');

export async function shownBalances(page: Page): Promise<Record<string, string | null>> {
  const ids = ['gno-ugnot', 'gno-voucher-erc20', 'eth-erc20', 'eth-voucher-ugnot'];
  return Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await shown(page, id)])));
}


const int64 = async (expr: string) => BigInt(/^\((-?\d+) int64\)/.exec(await gnoQuery('vm/qeval', expr))![1]);

/** The faucet token of `chain` (profile `faucet_token`, spec F1/F2): the test user's balance and next claim time (unix seconds, 0: never claimed). */
export async function faucetToken(chain: 'gno' | 'eth'): Promise<{ balance: bigint; next: number }> {
  if (chain === 'gno') {
    const { path } = record.gno.faucet_token;
    return { balance: await int64(`${path}.BalanceOf("${gnoUser}")`), next: Number(await int64(`${path}.NextClaim("${gnoUser}")`)) };
  }
  const { address } = record.ethereum.faucet_token;
  return { balance: BigInt((await ethCall(address, 'balanceOf', ethUser))!), next: Number(await ethCall(address, 'nextClaim', ethUser)) };
}

/** The GRC20 faucet token across the bridge: the gno user's balance, the transfer realm's escrow of it for `client` (EscrowedGRC20), and the Ethereum user's voucher. */
export async function grc20(client: string): Promise<{ user: bigint; escrow: bigint; voucher: bigint }> {
  const { path, key } = record.gno.faucet_token;
  const voucher = await ethCall(ics20Transfer, 'ibcERC20Contract', `transfer/${record.ethereum.clients.gno}/${key}`);
  return {
    user: await int64(`${path}.BalanceOf("${gnoUser}")`),
    escrow: await int64(`${record.gno.realms.transfer}.EscrowedGRC20("${client}", "${key}")`),
    voucher: voucher ? BigInt((await ethCall(voucher, 'balanceOf', ethUser))!) : 0n,
  };
}

/** ugnot the transfer realm holds in escrow for packets sent over `client`. */
export const escrowed = async (client: string) => BigInt(/^\((\d+) int64\)/.exec(await gnoQuery('vm/qeval', `${record.gno.realms.transfer}.Escrowed("${client}")`))![1]);

/** The ICS24 v2 key `client ‖ kind ‖ u64be(seq)` (kind 1: packet commitment). */
function ics24(client: string, kind: number, seq: bigint): Buffer {
  const key = Buffer.concat([Buffer.from(client), Buffer.from([kind]), Buffer.alloc(8)]);
  key.writeBigUInt64BE(seq, key.length - 8);
  return key;
}

/** Whether the gno router still holds the packet commitment (raw main-store read of its params). */
export async function gnoCommitted(client: string, seq: bigint): Promise<boolean> {
  const key = Buffer.concat([Buffer.from(`/pv/vm:${record.gno.realms.router}:`), ics24(client, 1, seq)]);
  const r = (await rpc(record.gno.rpc, 'abci_query', { path: '.store/main/key', data: key.toString('base64') })).response;
  if (r.ResponseBase.Error) throw new Error(`store query: ${r.ResponseBase.Log}`);
  return r.Value !== null;
}

/** Whether Spectre's ICS26Router still holds the packet commitment (`getCommitment(keccak256(key))`, zero when absent). */
export async function ethCommitted(client: string, seq: bigint): Promise<boolean> {
  const data = encodeFunctionData({ abi: parseAbi(['function getCommitment(bytes32) view returns (bytes32)']), args: [keccak256(ics24(client, 1, seq))] });
  return !/^0x0+$/.test(await rpc(record.ethereum.rpc, 'eth_call', [{ to: record.ethereum.contracts.ics26Router, data }, 'latest']));
}

/** A gno transaction's height and router events, by gnokey's base64 hash (the node's `tx` RPC). */
export async function gnoTx(hash: string): Promise<{ height: number; events: { type: string; pkg_path: string; attrs: { key: string; value: string }[] }[] }> {
  const r = await rpc(record.gno.rpc, 'tx', { hash });
  return { height: Number(r.height), events: (r.tx_result.ResponseBase.Events ?? []).filter((e: { pkg_path?: string }) => e.pkg_path === record.gno.realms.router) };
}

/** An Ethereum transaction's block and the topics of the router's logs in it. */
export async function ethTx(hash: string): Promise<{ height: number; topics: string[][] }> {
  const r = await rpc(record.ethereum.rpc, 'eth_getTransactionReceipt', [hash]);
  const router = record.ethereum.contracts.ics26Router.toLowerCase();
  return { height: Number(r.blockNumber), topics: r.logs.filter((l: { address: string }) => l.address.toLowerCase() === router).map((l: { topics: string[] }) => l.topics) };
}
