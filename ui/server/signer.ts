// Local signer server for the bridge UI (spec "Architecture for replaceable wallets"): LocalKeyWallet's
// back end and the faucet. Run with `node server/signer.ts` (Node strips the types).
//
//   GET  /api/config        chain ids, contracts (incl. the ICS26 router), realms (incl. the router), clients, the accounts it signs for. No keys.
//   POST /api/sign          { chainId, intent } → signs the intent as the chain's `user` test account (intents.ts:
//                           transfers; GRC20 approve + transfer; claims of the profile's faucet tokens)
//   POST /api/faucet        { chain, address } → the deployer sends ugnot (gno) or mints the test ERC20 (Ethereum)
//   POST /rpc/gno, /rpc/eth JSON-RPC passthrough to the devnet nodes (geth sends no CORS headers)
//
// Keys: the Ethereum `user` and `deployer` private keys from the files the network profile names, and
// the gno `user` and `deployer` from a private copy of the profile's gnokey home (so gnokey never waits on
// the shared home's leveldb lock). They stay in this process; nothing it answers contains one.
// It signs only for the chains of keys.ts's CHAINS (checked against the profile and the nodes at start),
// binds 127.0.0.1, and answers only requests addressed to localhost (no DNS rebinding).
// Testnet (SPECTRE_NETWORK=testnet): it serves the config and the RPC passthrough and signs nothing
// (the app uses MetaMask and Adena), unless ALLOW_TESTNET_LOCAL_SIGNER=1, which lets it sign transfers
// with the one key per chain the profile marks "test_user": true. No deployer faucet on testnet (the
// faucet tokens' claims are intents, signed by the user's key).
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BaseError, createPublicClient, createWalletClient, defineChain, getAddress, http, isAddress, parseAbi,
  type Abi, type Address, type ContractFunctionName,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { erc20Abi, ics20Abi } from '../src/chain/abi.ts';
import type { AppConfig, TxConfirmation } from '../src/chain/types.ts';
import { BadRequest, isGnoAddress, need, plan, profileTokens, type Targets } from './intents.ts';
import { signingKeys } from './keys.ts';
import { ethPrivateKey, gnoPassword, keyAddress, profile as record, profilePath, resolvePath } from './profile.ts';
import { testnetConfig } from './testnet.ts';

const PORT = Number(process.env.SIGNER_PORT ?? 37180); // outside the ranges Windows reserves under WSL
const FAUCET = { gno: 10_000_000n, eth: 5n * 10n ** 18n }; // 10 GNOT; 5 test ERC20 (under gno's int64 cap of ~9.22)

const die = (m: string): never => {
  console.error(`signer: ${m}`);
  process.exit(1);
};
const orDie = <T>(f: () => T): T => {
  try {
    return f();
  } catch (e) {
    return die((e as Error).message);
  }
};
const gnoKey = (name: string): string => orDie(() => keyAddress('gno', name));
const ethKey = (name: string): PrivateKeyAccount => orDie(() => privateKeyToAccount(ethPrivateKey(name)));

/** The profile's chains, which signingKeys has checked against CHAINS; `keys` null: it signs nothing. */
const keys = orDie(() => signingKeys(record, process.env));
const devnet = record.network === 'devnet';
const GNO_CHAIN: string = record.gno.chain_id;
const ETH_CHAIN: number = record.ethereum.chain_id;

// --- Ethereum ---
const ethRpc: string = record.ethereum.rpc;
const chain = defineChain({ id: ETH_CHAIN, name: `Ethereum ${record.network}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [ethRpc] } } });
const pub = createPublicClient({ chain, transport: http(ethRpc) });
const ethUser = keys && ethKey(keys.eth), ethDeployer = devnet ? ethKey('deployer') : null;
const contracts = orDie(() => ({
  ics20: getAddress(record.ethereum.contracts.ics20Transfer), erc20: getAddress(record.ethereum.contracts.erc20), ics26: getAddress(record.ethereum.contracts.ics26Router),
}));
const tokens = orDie(() => profileTokens(record));
const targets: Targets = {
  gno: { chainId: GNO_CHAIN, transfer: record.gno.realms.transfer, transferAddress: tokens.transferAddress, faucetToken: tokens.gno },
  eth: { chainId: String(ETH_CHAIN), ics20: contracts.ics20, faucetToken: tokens.eth?.address },
};

/** Simulates, signs as `account`, sends and waits for the receipt; a revert is an error. */
async function ethTx<const abi extends Abi>(account: PrivateKeyAccount, address: Address, abi: abi, functionName: ContractFunctionName<abi, 'nonpayable'>, args: readonly unknown[]): Promise<TxConfirmation> {
  const w = createWalletClient({ account, chain, transport: http(ethRpc) });
  // viem's generic types do not narrow a runtime function name; the ABI check happens in simulate.
  const { request } = await pub.simulateContract({ account, address, abi, functionName, args } as never);
  const hash = await w.writeContract(request as never);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`transaction ${hash} reverted`);
  return { hash, height: Number(r.blockNumber) };
}

// --- gno ---
const gnoRpc: string = record.gno.rpc;
const gnoHome = mkdtempSync(join(tmpdir(), 'spectre-ui-gnokey-'));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => process.exit(0));
process.on('exit', () => rmSync(gnoHome, { recursive: true, force: true }));
if (keys) cpSync(resolvePath(record.gno.gnokey_home), gnoHome, { recursive: true });
const gnoUser = keys && gnoKey(keys.gno);
const gnoPass = keys ? orDie(gnoPassword) : '';

// gnokey is the devnet scripts' gno toolchain: devnet/devnet.sh puts $GNOROOT/bin first on PATH.
const gnoEnv = { ...process.env, PATH: orDie(() => execFileSync('bash', ['-c', 'source "$1" && echo "$PATH"', 'bash', join(import.meta.dirname, '../../devnet/devnet.sh')], { encoding: 'utf8' }).trim()) };

// A Transfer simulates at ~22M gas; Onyx charges 1 ugnot per 1000 gas, so testnet pays 0.1 GNOT, not the devnet's 1 GNOT.
const GNO_GAS = devnet ? ['-gas-wanted', '200000000', '-gas-fee', '1000000ugnot'] : ['-gas-wanted', '50000000', '-gas-fee', '100000ugnot'];

/** `gnokey maketx <args>` signed by key `name` (the profile's password file, or empty), broadcast; resolves once committed. */
function gnokey(name: string, args: string[]): Promise<TxConfirmation> {
  return new Promise((resolve, reject) => {
    const p = execFile('gnokey', ['maketx', ...args, ...GNO_GAS, '-broadcast',
      '-chainid', GNO_CHAIN, '-remote', gnoRpc.replace(/^http:/, 'tcp:'), '-home', gnoHome, '-insecure-password-stdin', name],
    { timeout: 60_000, env: gnoEnv }, (err, stdout, stderr) => {
      const out = `${stdout}${stderr}`;
      const hash = /^TX HASH:\s+(\S+)$/m.exec(out)?.[1], height = /^HEIGHT:\s+(\d+)$/m.exec(out)?.[1];
      if (err || !hash || !height || height === '0') return reject(new Error(`gnokey: ${out.trim().split('\n').slice(-3).join(' ') || err?.message}`));
      resolve({ hash, height: Number(height) });
    });
    p.stdin?.end(`${gnoPass}\n`);
  });
}

// One transaction at a time per signing account, so account sequences / nonces never race.
const queues = new Map<string, Promise<unknown>>();
function serial<T>(who: string, f: () => Promise<T>): Promise<T> {
  const next = (queues.get(who) ?? Promise.resolve()).catch(() => {}).then(f);
  queues.set(who, next);
  return next;
}

// --- requests ---
async function sign(body: { chainId?: unknown; intent?: Record<string, unknown> }): Promise<TxConfirmation> {
  if (!keys || !gnoUser || !ethUser) throw new BadRequest(`this server signs nothing on ${record.network} (ALLOW_TESTNET_LOCAL_SIGNER is not 1); use MetaMask and Adena`);
  const p = plan(body, targets);
  // Each transaction waits for the one before (an approve is mined before the transfer); the last one's confirmation is the answer.
  if (p.chain === 'gno')
    return serial(gnoUser, async () => {
      let c!: TxConfirmation;
      for (const args of p.txs) c = await gnokey(keys.gno, args);
      return c;
    });
  return serial(ethUser.address, async () => {
    let c!: TxConfirmation;
    for (const t of p.txs) c = await ethTx(ethUser, t.address, t.abi === 'ics20' ? ics20Abi : erc20Abi, t.functionName as never, t.args);
    return c;
  });
}

async function faucet(body: { chain?: unknown; address?: unknown }): Promise<TxConfirmation> {
  if (!ethDeployer) throw new BadRequest(`no faucet on ${record.network}: use the chains' public faucets`);
  if (body.chain === 'gno') {
    need(isGnoAddress(body.address), 'address must be a g1… address');
    return serial(gnoKey('deployer'), () => gnokey('deployer', ['send', '-send', `${FAUCET.gno}ugnot`, '-to', body.address as string]));
  }
  if (body.chain === 'eth') {
    need(isAddress(body.address as string), 'address must be a 0x… address');
    return serial(ethDeployer.address, () => ethTx(ethDeployer, contracts.erc20, erc20Abi, 'mint', [body.address, FAUCET.eth]));
  }
  throw new BadRequest('chain must be gno or eth');
}

// --- startup checks: the nodes must be the chains the profile names ---
const liveEth = await pub.getChainId().catch((e) => die(`Ethereum RPC ${ethRpc}: ${e.message}`));
if (liveEth !== ETH_CHAIN) die(`Ethereum RPC ${ethRpc} is chain ${liveEth}, not ${ETH_CHAIN}`);
const status = await fetch(`${gnoRpc}/status`).then((r) => r.json()).catch((e) => die(`gno RPC ${gnoRpc}: ${e.message}`));
if (status.result?.node_info?.network !== GNO_CHAIN) die(`gno RPC ${gnoRpc} is chain ${status.result?.node_info?.network}, not ${GNO_CHAIN}`);

const meta = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
const [symbol, decimals] = await Promise.all([
  pub.readContract({ address: contracts.erc20, abi: meta, functionName: 'symbol' }),
  pub.readContract({ address: contracts.erc20, abi: meta, functionName: 'decimals' }),
]);
const config: AppConfig = {
  network: record.network,
  gno: {
    chainId: GNO_CHAIN, rpc: gnoRpc, transferRealm: record.gno.realms.transfer, router: record.gno.realms.router, clientId: record.gno.clients.ethereum,
    transferAddress: tokens.transferAddress, faucetToken: tokens.gno,
  },
  eth: { chainId: String(ETH_CHAIN), ics20Transfer: contracts.ics20, ics26Router: contracts.ics26, erc20: { address: contracts.erc20, symbol, decimals }, clientId: record.ethereum.clients.gno, faucetToken: tokens.eth },
  local: gnoUser && ethUser ? { gno: gnoUser, eth: ethUser.address } : null,
  faucet: { gno: FAUCET.gno.toString(), eth: FAUCET.eth.toString() },
  testnet: orDie(() => testnetConfig(record)),
};
for (const [k, v] of Object.entries({ transferRealm: config.gno.transferRealm, router: config.gno.router, 'gno.clients.ethereum': config.gno.clientId, 'ethereum.clients.gno': config.eth.clientId }))
  if (!v) die(`the profile ${profilePath} has no ${k}: run devnet/gno-to-eth.sh setup and devnet/eth-to-gno.sh setup`);

const RPC: Record<string, string> = { '/rpc/gno': gnoRpc, '/rpc/eth': ethRpc };
const ROUTES: Record<string, (body: never) => Promise<TxConfirmation>> = { '/api/sign': sign, '/api/faucet': faucet };

function send(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
}
async function read(req: IncomingMessage): Promise<string> {
  let s = '';
  for await (const c of req) {
    s += c;
    if (s.length > 1 << 20) throw new BadRequest('body too large');
  }
  return s;
}
const reason = (e: unknown) => (e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : String(e));

createServer(async (req, res) => {
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) return send(res, 403, { error: 'localhost only' });
  const url = (req.url ?? '').split('?')[0];
  try {
    if (req.method === 'GET' && url === '/api/config') return send(res, 200, config);
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    const body = await read(req);
    if (RPC[url]) {
      const r = await fetch(RPC[url], { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      return res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text());
    }
    if (!ROUTES[url]) return send(res, 404, { error: 'not found' });
    const parsed = (() => {
      try {
        return JSON.parse(body);
      } catch {
        throw new BadRequest('body must be JSON');
      }
    })();
    need(parsed && typeof parsed === 'object', 'body must be a JSON object');
    const c = await ROUTES[url](parsed as never);
    console.log(`signer: ${url} ${JSON.stringify(parsed)} → ${c.hash} @ ${c.height}`);
    send(res, 200, c);
  } catch (e) {
    console.error(`signer: ${url}: ${reason(e)}`);
    send(res, e instanceof BadRequest ? 400 : 502, { error: reason(e) });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`signer: listening on http://127.0.0.1:${PORT}, ${record.network}, ${ethUser ? `signing as gno ${gnoUser}, Ethereum ${ethUser.address}` : 'signing nothing'}`));
