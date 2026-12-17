# Spectre on gno

A trust-minimised IBC v2 bridge between gno.land and Ethereum: each chain runs a light client of the other, and zero-knowledge proofs stand in where a chain cannot check the other's signatures itself.

## Language

### Light clients

**SpectreClient**:
The light client of a gno chain on Ethereum; it accepts a gno header once a Groth16 proof shows that validators holding more than 2/3 of the voting power signed it.
_Avoid_: gno light client, GnoLightClient (allinbits' secp256k1 client)

**Ethereum client**:
The light client of Ethereum on gno; it follows the sync committee through committee-keys and step proofs.
_Avoid_: ETH LC, beacon client

**Committee-keys proof**:
A proof, made once per sync period, binding the sync committee's key bytes to a fingerprint.
_Avoid_: rotate proof

**Step proof**:
A proof that more than 2/3 of a fingerprinted sync committee signed a signing root.

**Fingerprint**:
A field-native commitment to a sync committee's keys, the public input that ties step proofs to one committee.

**Bucket**:
The fixed signer count N a Groth16 signature circuit is compiled for; a proof uses the smallest bucket that holds its signers.

### Chains

**tm2**:
Tendermint2, gno.land's consensus engine; its validators sign with ed25519 and its headers are amino-encoded.
_Avoid_: CometBFT, Tendermint (when meaning gno's engine)

**Router realm**:
The gno realm implementing IBC v2's ICS26 router.
_Avoid_: IBC core, ibc module

### Operations

**Network profile**:
The one file per network (devnet, testnet) that names its chain ids, endpoints, gno namespace, package and realm paths, contract addresses, client ids and the paths of its keys and setup cache, never a secret; `SPECTRE_NETWORK` picks the active one.
_Avoid_: deployment record (its predecessor), config

**gno namespace**:
The path segment the gno packages are deployed under: none on the devnet (`gno.land/{p,r}/spectre/…`), the deployer's address on Onyx (`gno.land/{p,r}/<address>/spectre/…`).
