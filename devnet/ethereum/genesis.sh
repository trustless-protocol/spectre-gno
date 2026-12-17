#!/usr/bin/env bash
# Copied from tmp-examples chains/ethereum (commit 97536bce); one addition: extra-alloc.json.
# Builds the EL + CL genesis and the validator keystores of devnet DEVNET (alpha or bravo,
# default alpha)
# from chains/ethereum/network/$DEVNET/ into chains/ethereum/out-$DEVNET/.
#
# Validator keys come from the devnet's mnemonic (the generator's built-in one for alpha,
# EL_AND_CL_MNEMONIC in network/bravo/values.env for bravo), so the validator set,
# genesis_validators_root and therefore the sync-committee signing domain are identical
# on every rebuild of one devnet (only genesis_time changes) and differ between the two.
#
# Everything is built in out-$DEVNET.partial/ and moved to out-$DEVNET/ only after every
# step and check has passed, so an interrupted or failed run never leaves an output that
# a retry would reuse. No-op when it exists; `make devnet-down` removes it.
set -euo pipefail
cd "$(dirname "$0")"

GEN=ethpandaops/ethereum-genesis-generator:6.0.5@sha256:aef9e9d7163f5207290c8dea2ded12e12896cff33decdaa86efa7a4d2a2f92ee
VAL=protolambda/eth2-val-tools@sha256:97b3a82f3b69babe7096188ec991bccd83139b4ce42a2f63625116b771e0bdcd

devnet=${DEVNET:-alpha}
[[ $devnet == alpha || $devnet == bravo ]] || { echo "genesis: DEVNET must be alpha or bravo, got $devnet" >&2; exit 2; }
out=out-$devnet net=network/$devnet
if [ -d "$out" ]; then
  echo "genesis: chains/ethereum/$out already exists, reusing it"
  exit 0
fi
# A previous run killed before `own` leaves root-owned files the caller cannot
# delete, so stale partial output is removed from inside a container.
docker run --rm -v "$PWD:/w" --entrypoint rm "$GEN" -rf /w/$out.partial
mkdir "$out.partial"
TS=$(date +%s)
# Containers write as root; make the output editable and removable by the caller.
own() { docker run --rm -v "$PWD/$out.partial:/data" --entrypoint chmod "$GEN" -R a+rwX /data; }

# 1. EL genesis, mnemonics and the generator's CL config (state rebuilt below).
docker run --rm -e GENESIS_TIMESTAMP="$TS" -v "$PWD/$net/values.env:/config/values.env:ro" \
  -v "$PWD/$out.partial:/data" "$GEN" all >/dev/null 2>&1
own
# Spectre on gno: system contracts the generator does not add (devnet.sh's Gloas opt-in), merged
# before the CL genesis state commits to the EL genesis block.
if [ -f "$net/extra-alloc.json" ]; then
  jq --slurpfile a "$net/extra-alloc.json" '.alloc += $a[0]' "$out.partial/metadata/genesis.json" >"$out.partial/genesis.tmp"
  mv "$out.partial/genesis.tmp" "$out.partial/metadata/genesis.json"
fi

# 2. The committed config.yaml must be exactly what the generator derived from
#    values.env (fork epochs, timing), plus the SYNC_COMMITTEE_SIZE override.
strip() { grep -v -e '^MIN_GENESIS_TIME:' -e '^# .*UTC$' -e '^# Set by chains/ethereum/genesis.sh' -e '^$'; }
if ! diff <(strip <"$out.partial"/metadata/config.yaml) <(sed '/^# TMP devnet override/,$d' $net/config.yaml | strip); then
  echo "genesis: generated config.yaml differs from chains/ethereum/$net/config.yaml (see diff above)" >&2
  exit 1
fi
sed "s/^MIN_GENESIS_TIME: .*/MIN_GENESIS_TIME: $TS/" $net/config.yaml >"$out.partial"/metadata/config.yaml

# 3. Rebuild the CL genesis state with the size-4 sync committee.
docker run --rm -v "$PWD/$out.partial:/data" --entrypoint eth-genesis-state-generator "$GEN" beaconchain -q \
  --eth1-config /data/metadata/genesis.json --config /data/metadata/config.yaml \
  --mnemonics /data/metadata/mnemonics.yaml --state-output /data/metadata/genesis.ssz \
  --json-output /data/parsed/parsedConsensusGenesis.json

# 4. Keystores for all 64 validators (one validator client holds them all).
MN=$(grep -oP 'mnemonic: "\K[^"]+' "$out.partial"/metadata/mnemonics.yaml | head -1)
docker run --rm -v "$PWD/$out.partial:/data" "$VAL" keystores --insecure --out-loc /data/keys \
  --source-mnemonic "$MN" --source-min 0 --source-max 64 >/dev/null
own

jq -e '(.current_sync_committee.pubkeys | length) == 4 and (.validators | length) == 64' \
  "$out.partial"/parsed/parsedConsensusGenesis.json >/dev/null || {
  echo "genesis: expected 4 sync-committee members and 64 validators" >&2
  exit 1
}
mv "$out.partial" "$out"
jq -c '{genesis_time, genesis_validators_root}' "$out"/parsed/parsedConsensusGenesis.json
