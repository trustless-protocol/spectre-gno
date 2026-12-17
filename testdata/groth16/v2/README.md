# Groth16 verifiers and proof fixtures, sync committee 512 (Ethereum → gno, Sepolia)

The keys of `gno.land/p/spectre/ethgroth16/v2` (and of Spectre's `relayer/ethzk` when built at
committee size 512). The devnet keys (committee 4) are in `../` and `gno.land/p/spectre/ethgroth16`;
the two setups never mix: `gno.land/p/spectre/ethclient` refuses a client state whose
`sync_committee_size` is not its verifier's.

## Provenance

- decentrio/tmp-circuits `1c24ee2f2c828524e7bd445bf247d37857635b6e` (`ethereum/`, `docs/`,
  `testdata/ethereum/` via `git archive`), gnark `decentrio/gnark v0.16.4-decentrio-fork.3`, copied
  UNCOMMITTED to `<workspace>/.spectre-gno-cache/tmp-circuits-512` with two edits (tmp-circuits'
  Hard rule 1 forbids committing 512):
  - `ethereum/synccommittee/circuit.go`: `const CommitteeSize = 512` (the only circuit change);
  - `ethereum/test/devnetfixture/fixture.go`: `finalityBranchDepth = 9` (the capture loader, not a
    circuit: Gloas finality branches have 9 nodes; the loader only checks the length and node 0).
- Single-party setups run on the developer machine on 2026-12-14 (testnet ticket 06), one at a time
  with every stack stopped, `GOMAXPROCS=8`: dev keys, not a ceremony; never for mainnet.
- Setup cache: `<workspace>/.spectre-gno-cache/eth-groth16-512` (`<circuit>-<cs hash>.pk/.vk`,
  4.5 GB). `vk.sha256` here is what `relayer/ethzk` pins for size 512.

| Circuit | Constraints | Setup (wall) | Peak RSS | `.pk` | Prove (ethzk) |
| --- | --- | --- | --- | --- | --- |
| `stepfast` (51 absent slots) | 1,722,945 | 2 min 19 s | 4.2 GB | 813 MB | not used |
| `step` (170 absent slots) | 1,897,739 | 2 min 35 s | 4.6 GB | 882 MB | 6.3 s |
| `committeekeys` | 5,485,039 | 8 min 18 s | 10.4 GB (`GOMEMLIMIT=10GiB`) | 2.8 GB | 22.6 s |

Compile alone: committeekeys 29 s / 6.7 GB, step 8 s / 2.4 GB. A process that holds both circuits
(`relayer-ethgno`, `eth-gno-fixture`) peaks at about 10.3 GB.

## Files

| File | What |
| --- | --- |
| `Ethereum*Verifier.sol` | gnark's exported Solidity verifiers of the three setups |
| `capture_sepolia_n512_same_period.json` | the real Sepolia finality update of `../../eth-sepolia` in tmp-circuits' capture format (`tools/tmpcapture`) |
| `ethereum_*_size512_proof.json` | a real Solidity-target proof over that capture per circuit, its public inputs and a default-options proof (negative case), each verified off-chain by `exportproof` |
| `vk.sha256` | SHA-256 of the cached verifying keys |

## Regenerate

```sh
# 1. the copy (once): git archive tmp-circuits HEAD ethereum docs testdata/ethereum into
#    <workspace>/.spectre-gno-cache/tmp-circuits-512, then the two edits above
# 2. setups + exports (every stack stopped, under the prove flock; ~15 min, peak ~10.5 GB)
COMMITTEE_SIZE=512 PROVE_LOCK=$SCRATCH/prove.lock ./scripts/gen-eth-groth16.sh
python3 scripts/gen-eth-groth16-gno.py 512
gno test -update-golden-tests ./gno/p/spectre/ethgroth16/v2
```

The capture comes from `testdata/eth-sepolia/rpc.json`:
`(cd tools/tmpcapture && go run . ../../testdata/eth-sepolia/rpc.json) > testdata/groth16/v2/capture_sepolia_n512_same_period.json`.

## Sepolia fixture (`../../eth-sepolia`)

```sh
# Spectre relayer/ethzk built at 512 (go.work replacing tmp-circuits by the copy), ~13 min, peak 10.3 GB
GOWORK=<go.work> go build -o eth-gno-fixture-512 ./cmd/eth-gno-fixture
flock $SCRATCH/prove.lock ./eth-gno-fixture-512 --beacon https://lodestar-sepolia.chainsafe.io \
  --eth-rpc https://ethereum-sepolia-rpc.publicnode.com --router 0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e \
  --path 0x0000000000000000000000000000000000000000000000000000000000000000$(cast keccak eth | cut -c3-) \
  --slot 0x0 --steps 2 --cache-dir <workspace>/.spectre-gno-cache/eth-groth16-512 --out test/fixtures/gno/eth-sepolia
# copy fixture.json and rpc.json to testdata/eth-sepolia, then
python3 scripts/gen-ethclient-sepolia.py execution && python3 scripts/gen-ethclient-sepolia.py
gno test -update-golden-tests ./gno/p/spectre/ethclient
```
