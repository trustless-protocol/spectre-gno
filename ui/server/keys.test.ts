import { describe, expect, it } from 'vitest';
import { decryptKeystore, signingKeys, type SignerProfile } from './keys.ts';

const profile = (network: string, gno: string, eth: number, marks: { gno?: string[]; eth?: string[] } = {}): SignerProfile => ({
  network,
  gno: { chain_id: gno, keys: ['deployer', 'relayer', 'user', 'tester'].map((name) => ({ name, test_user: marks.gno?.includes(name) })) },
  ethereum: { chain_id: eth, keys: ['deployer', 'relayer', 'user', 'tester'].map((name) => ({ name, test_user: marks.eth?.includes(name) })) },
});
const ON = { ALLOW_TESTNET_LOCAL_SIGNER: '1' };

describe('signer key gating', () => {
  it('devnet: signs as user, no flag needed', () => {
    expect(signingKeys(profile('devnet', 'spectre-gno-devnet', 3151908), {})).toEqual({ gno: 'user', eth: 'user' });
  });

  it('testnet without the flag: signs nothing', () => {
    const p = profile('testnet', 'onyx-1', 11155111, { gno: ['tester'], eth: ['tester'] });
    expect(signingKeys(p, {})).toBeNull();
    expect(signingKeys(p, { ALLOW_TESTNET_LOCAL_SIGNER: 'true' })).toBeNull();
    expect(signingKeys(p, { ALLOW_TESTNET_LOCAL_SIGNER: '0' })).toBeNull();
  });

  it('testnet with the flag: only the keys marked test_user', () => {
    expect(signingKeys(profile('testnet', 'onyx-1', 11155111, { gno: ['tester'], eth: ['user'] }), ON)).toEqual({ gno: 'tester', eth: 'user' });
  });

  it('testnet with the flag refuses no test user, or more than one', () => {
    expect(() => signingKeys(profile('testnet', 'onyx-1', 11155111, { eth: ['tester'] }), ON)).toThrow('exactly one gno key marked "test_user": true in the profile, found 0');
    expect(() => signingKeys(profile('testnet', 'onyx-1', 11155111, { gno: ['tester'], eth: ['tester', 'deployer'] }), ON)).toThrow('exactly one ethereum key');
    // A key named user is no test user unless marked.
    expect(() => signingKeys(profile('testnet', 'onyx-1', 11155111), ON)).toThrow('found 0');
  });

  it('mainnet (gnoland-1 / Sepolia) with the flag: the test users', () => {
    expect(signingKeys(profile('mainnet', 'gnoland-1', 11155111, { gno: ['user'], eth: ['user'] }), ON)).toEqual({ gno: 'user', eth: 'user' });
    expect(signingKeys(profile('mainnet', 'gnoland-1', 11155111, { gno: ['user'], eth: ['user'] }), {})).toBeNull();
  });

  it('refuses any other network or chain id, flag or not', () => {
    for (const [p, env] of [
      [profile('mainnet', 'gnoland1', 1), ON],
      [profile('testnet', 'gnoland1', 11155111, { gno: ['tester'], eth: ['tester'] }), ON],
      [profile('testnet', 'onyx-1', 1, { gno: ['tester'], eth: ['tester'] }), ON],
      [profile('devnet', 'onyx-1', 11155111), {}],
      [profile('devnet', 'spectre-gno-devnet', 11155111), {}],
      [profile('__proto__', 'spectre-gno-devnet', 3151908), {}],
    ] as const)
      expect(() => signingKeys(p, env), `${p.network} ${p.gno.chain_id} ${p.ethereum.chain_id}`).toThrow('the signer knows only');
  });
});

// Written by `cast wallet new <dir> --unsafe-password 'correct horse'` (foundry 1.8.5); the key is
// what `cast wallet decrypt-keystore` printed for it. A throwaway key, never funded.
const KEYSTORE = JSON.stringify({
  crypto: {
    cipher: 'aes-128-ctr', cipherparams: { iv: 'd927ea4a23225435f14d1a5ade93971e' },
    ciphertext: '8ac24ac003f0d90f4ff764b53783a67dace4abd1d19ca2a3acc8f9f0a1a35d59',
    kdf: 'scrypt', kdfparams: { dklen: 32, n: 8192, p: 1, r: 8, salt: 'bb26710f6e8c82aaa16591c0d44d05a1003c708eb3493254cf47d5a0ccc3a047' },
    mac: 'e0970bca8d349f1114e2316ed63f808f69a7ab69a86e3e0186056f06e9577b0c',
  },
  id: 'ebb8477b-7085-414e-88a0-051b7a6fbdab', version: 3,
});

describe('keystore', () => {
  it('decrypts a cast keystore', () => {
    expect(decryptKeystore(KEYSTORE, 'correct horse')).toBe('0x23ca7f9d81a7911e5fe113cb6a33c30260f300fa01ec1782caddfe5158f7847b');
  });

  it('refuses a wrong password, a tampered ciphertext, another kdf', () => {
    expect(() => decryptKeystore(KEYSTORE, 'correct horse ')).toThrow('MAC mismatch');
    const k = JSON.parse(KEYSTORE);
    expect(() => decryptKeystore(JSON.stringify({ ...k, crypto: { ...k.crypto, ciphertext: `9${k.crypto.ciphertext.slice(1)}` } }), 'correct horse')).toThrow('MAC mismatch');
    expect(() => decryptKeystore(JSON.stringify({ ...k, crypto: { ...k.crypto, kdf: 'pbkdf2' } }), 'correct horse')).toThrow('only version 3, scrypt');
    expect(() => decryptKeystore(JSON.stringify({ ...k, version: 1 }), 'correct horse')).toThrow('only version 3');
  });
});
