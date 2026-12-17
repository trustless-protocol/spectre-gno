// Which keys the signer server may sign with, and Ethereum keystore decryption. Pure (no profile
// read at import), so the tests drive it with any profile.
import { createDecipheriv, scryptSync, timingSafeEqual } from 'node:crypto';
import { keccak256 } from 'viem';

/** The only chains the signer server signs for, per network: a profile cannot point it elsewhere. */
export const CHAINS: Record<string, { gno: string; eth: number }> = {
  devnet: { gno: 'spectre-gno-devnet', eth: 3151908 },
  testnet: { gno: 'onyx-1', eth: 11155111 },
  mainnet: { gno: 'gnoland-1', eth: 11155111 },
};

interface Key { name: string; test_user?: boolean }
export interface SignerProfile {
  network: string;
  gno: { chain_id: string; keys: Key[] };
  ethereum: { chain_id: number; keys: Key[] };
}

/**
 * The profile key names the signer server signs transfers with, or null when it signs nothing.
 * devnet: `user`. testnet: only with ALLOW_TESTNET_LOCAL_SIGNER=1, and then the one key per chain
 * the profile marks `"test_user": true`. Throws for a network or chain id outside CHAINS.
 */
export function signingKeys(p: SignerProfile, env: Record<string, string | undefined>): { gno: string; eth: string } | null {
  const want = Object.hasOwn(CHAINS, p.network) ? CHAINS[p.network] : undefined;
  if (!want || p.gno.chain_id !== want.gno || p.ethereum.chain_id !== want.eth)
    throw new Error(`network ${p.network} with chains ${p.gno.chain_id} / ${p.ethereum.chain_id}: the signer knows only ${Object.entries(CHAINS).map(([n, c]) => `${n} (${c.gno} / ${c.eth})`).join(', ')}`);
  if (p.network === 'devnet') return { gno: 'user', eth: 'user' };
  if (env.ALLOW_TESTNET_LOCAL_SIGNER !== '1') return null;
  const testUser = (chain: 'gno' | 'ethereum') => {
    const ks = p[chain].keys.filter((k) => k.test_user === true);
    if (ks.length !== 1) throw new Error(`ALLOW_TESTNET_LOCAL_SIGNER=1 needs exactly one ${chain} key marked "test_user": true in the profile, found ${ks.length}`);
    return ks[0].name;
  };
  return { gno: testUser('gno'), eth: testUser('ethereum') };
}

/** The private key in a Web3 Secret Storage v3 keystore (scrypt, aes-128-ctr: what geth and `cast wallet` write). */
export function decryptKeystore(json: string, password: string): `0x${string}` {
  const { version, crypto: c } = JSON.parse(json);
  if (version !== 3 || c?.kdf !== 'scrypt' || c?.cipher !== 'aes-128-ctr') throw new Error(`keystore: only version 3, scrypt, aes-128-ctr are supported`);
  const { n, r, p, dklen, salt } = c.kdfparams;
  const dk = scryptSync(password.normalize('NFKC'), Buffer.from(salt, 'hex'), dklen, { N: n, r, p, maxmem: 128 * n * r * (p + 1) + (1 << 20) });
  const ct = Buffer.from(c.ciphertext, 'hex');
  const mac = Buffer.from(keccak256(Buffer.concat([dk.subarray(16, 32), ct])).slice(2), 'hex');
  if (!timingSafeEqual(mac, Buffer.from(c.mac, 'hex'))) throw new Error('keystore: wrong password (MAC mismatch)');
  const d = createDecipheriv('aes-128-ctr', dk.subarray(0, 16), Buffer.from(c.cipherparams.iv, 'hex'));
  return `0x${Buffer.concat([d.update(ct), d.final()]).toString('hex')}`;
}
