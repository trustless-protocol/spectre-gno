# The Ethereum light client on gno verifies Groth16 proofs, not BLS

Spectre on AtomOne verifies Ethereum's sync-committee BLS signatures natively, but gno (master, Onyx, gnoland-1) has no BLS12-381 native: it exists only in the open gnolang/gno#6375. We verify the committee in ZK instead, with decentrio/tmp-circuits' `committeekeys` (once per sync period) and `step` (per update) proofs checked by gno's `bn254` natives, porting `light-clients/evm/src/EthereumZkLightClient.sol`. This runs on today's gno networks and scales to the full 512-member committee.

**Status:** accepted (2026-12-12).

## Considered options

- **Native BLS** (as Spectre on AtomOne and allinbits/gno-eth-ibc do): only on a gno build carrying #6375. **Revisit if gno ships a BLS12-381 native/precompile**: the native client is simpler and needs no prover.
- **Attestors (ed25519 k-of-n):** least code, but trusted signers; rejected for the protocol, acceptable only as a fallback.
- **Pure-Gno BLS pairing:** estimated 0.5–5B gas against a 3B block limit; infeasible.
