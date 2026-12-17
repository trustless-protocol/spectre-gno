#!/usr/bin/env bash
# Exports the Solidity verifier and a real proof fixture of tmp-circuits' Ethereum
# circuits from ONE Groth16 setup cache, into this repo.
# Mirrors tmp-circuits' scripts/generate-ethereum-verifier.sh, which writes into its own
# tree. The gno verifying keys are generated from these outputs by gen-eth-groth16-gno.py.
# Keep GROTH16_CACHE_DIR: the relayer's prover must prove with the same keys.
#
#   COMMITTEE_SIZE=4 (default): tmp-circuits as committed, devnet_n4 capture,
#     testdata/groth16 -> gno.land/p/spectre/ethgroth16
#   COMMITTEE_SIZE=512: an UNCOMMITTED copy of tmp-circuits with CommitteeSize = 512
#     (TMP_CIRCUITS_DIR, see testdata/groth16/v2/README.md), the Sepolia capture,
#     testdata/groth16/v2 -> gno.land/p/spectre/ethgroth16/v2. Run with every stack stopped:
#     the committeekeys setup peaks at about 9 GB.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
size="${COMMITTEE_SIZE:-4}"
case "${size}" in
  4) circuits_dir="${TMP_CIRCUITS_DIR:-${repo_root}/../tmp-examples/lib/tmp-circuits}"
     out_dir="${repo_root}/testdata/groth16"
     cache="${repo_root}/../.spectre-gno-cache/eth-groth16"
     capture="" min_gb=5 memlimit=3GiB ;;
  512) circuits_dir="${TMP_CIRCUITS_DIR:-${repo_root}/../.spectre-gno-cache/tmp-circuits-512}"
     out_dir="${repo_root}/testdata/groth16/v2"
     cache="${repo_root}/../.spectre-gno-cache/eth-groth16-512"
     capture="${out_dir}/capture_sepolia_n512_same_period.json" min_gb=12 memlimit=10GiB ;;
  *) echo "COMMITTEE_SIZE must be 4 or 512" >&2; exit 1 ;;
esac
grep -q "^const CommitteeSize = ${size}$" "${circuits_dir}/ethereum/synccommittee/circuit.go" ||
  { echo "${circuits_dir} is not compiled at committee size ${size}" >&2; exit 1; }
export GROTH16_CACHE_DIR="${GROTH16_CACHE_DIR:-${cache}}"
lock="${PROVE_LOCK:-/tmp/prove.lock}"
mkdir -p "${out_dir}" "${GROTH16_CACHE_DIR}"
# Resource limits; refuse to start under min_gb available.
export GOMAXPROCS="${GOMAXPROCS:-4}" GOFLAGS="${GOFLAGS:--p=2}" GOMEMLIMIT="${GOMEMLIMIT:-${memlimit}}"
avail_gb=$(free -g | awk '/^Mem:/ {print $7}')
if [ "${avail_gb}" -lt "${min_gb}" ]; then echo "only ${avail_gb} GB available, need ${min_gb}" >&2; exit 1; fi

cd "${circuits_dir}/ethereum"
for c in ${@:-committeekeys step stepfast}; do
  case "${c}" in
    committeekeys) contract=EthereumCommitteeKeysVerifier ;;
    step) contract=EthereumStepVerifier ;;
    stepfast) contract=EthereumStepFastVerifier ;;
    *) echo "unknown circuit ${c}" >&2; exit 1 ;;
  esac
  # Setup and proving are serialized machine-wide.
  RUN_GROTH16=1 flock "${lock}" go run ./cmd/exportverifier --circuit "${c}" \
    --cache-dir "${GROTH16_CACHE_DIR}" --out "${out_dir}/${contract}.sol"
  RUN_GROTH16=1 flock "${lock}" go run ./cmd/exportproof --circuit "${c}" ${capture:+--capture "${capture}"} \
    --cache-dir "${GROTH16_CACHE_DIR}" --out "${out_dir}/ethereum_${c}_size${size}_proof.json"
  echo "wrote ${contract}.sol and ethereum_${c}_size${size}_proof.json"
done
(cd "${GROTH16_CACHE_DIR}" && sha256sum ./*.vk) > "${out_dir}/vk.sha256"
