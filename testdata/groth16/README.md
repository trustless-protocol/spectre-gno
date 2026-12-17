# Groth16 verifiers and proof fixtures (Ethereum → gno)

Committee size 4 (devnet). Sepolia's 512-member committee has its own setup in `v2/`.

Exported from decentrio/tmp-circuits `1c24ee2f2c828524e7bd445bf247d37857635b6e`
(`ethereum/`, committee size 4, gnark `decentrio/gnark v0.16.4-decentrio-fork.3`) by
`scripts/gen-eth-groth16.sh`, each verifier and its proof from ONE Groth16 setup.

| File | What |
| --- | --- |
| `Ethereum*Verifier.sol` | gnark's exported Solidity verifier of `committeekeys`, `step`, `stepfast` |
| `ethereum_*_size4_proof.json` | real Solidity-target proof over `testdata/ethereum/devnet_n4/bls_devnet_n4_same_period.json`, its public inputs, and a default-options proof (negative case) |
| `vk.sha256` | SHA-256 of the cached verifying keys these files come from |

Setup cache: `<workspace>/spectre-gno-t04/.groth16-cache`
(gitignored; `<circuit>-<constraint-system hash>.pk/.vk`). The Ethereum → gno prover must
prove with these proving keys (`GROTH16_CACHE_DIR`), or `gno/p/spectre/ethgroth16` rejects
its proofs. Dev keys from a per-run setup, not a ceremony: never for production.

Regenerate (all files together, then the gno files and the gas goldens):

```sh
./scripts/gen-eth-groth16.sh            # setup (cached) + export, under the prove flock
python3 scripts/gen-eth-groth16-gno.py  # vk.gno, fixtures_test.gno, gas filetests
gno test -update-golden-tests ./gno/p/spectre/ethgroth16
```
