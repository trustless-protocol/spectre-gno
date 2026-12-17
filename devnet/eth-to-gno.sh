#!/usr/bin/env bash
# Ethereum -> gno transfer path on the shared devnet (ticket 11). Run after devnet/devnet.sh up and
# devnet/gno-to-eth.sh setup (it deploys the gno realms):
#
#   devnet/eth-to-gno.sh setup   idempotent: the Ethereum client of gno (the profile's
#                                gno.realms.ethclient, type spectre) created from a live checkpoint and its counterparty
#                                SpectreClient on Ethereum (via gno-to-eth.sh setup), the router
#                                allow-list (only `relayer` relays for the client), the relayer
#                                config; records gno.clients.ethereum and ethereum.clients.gno
#   devnet/eth-to-gno.sh start   start relayer-ethgno (in-process prover, each proof under PROVE_LOCK)
#                                under the devnet.sh supervisor (restart on exit; log
#                                ~/.spectre-gno-devnet/logs/eth-to-gno.log)
#   devnet/eth-to-gno.sh stop    stop it
#   devnet/eth-to-gno.sh running exit 0 when it is supervised
#
# The recorded client is reused while it lags the chain by at most MAX_LAG sync committee periods
# (default 12). Otherwise setup creates a new client pair: on this devnet a period is 6.4 min, and
# catching up costs one rotation per period (two Groth16 proofs of ~1 s, one gno tx); the relay loop
# climbs at most 16 hops per pass.
#
# Environment:
#   PROVE_LOCK         flock file taken around each Groth16 proof (machine-wide serialization)
#   GROTH16_CACHE_DIR  ticket 04's setup cache (pinned keys; nothing is ever set up here; default
#                      the profile's setup_cache.eth_groth16)
#   TMP_CIRCUITS_ETHEREUM  build relayer-ethgno against this tmp-circuits ethereum module instead
#                      of tmp-examples' (committee 4): the CommitteeSize = 512 copy for Sepolia
#                      (testdata/groth16/v2/README.md), with GROTH16_CACHE_DIR its 512 cache
#                      (default the profile's setup_cache.tmp_circuits_ethereum)
#   ETHCLIENT_REALM    the Ethereum client realm (default the profile's gno.realms.ethclient: the
#                      devnet's .../r/spectre/ethclient, committee 4; testnet's .../ethclient/v2, 512)
#   MAX_LAG            see above
#   NEW_PAIR=1         create a new client pair even when the recorded one is usable (the old pair
#                      is abandoned, not closed): e.g. to change the SpectreClient's clock drift
#   GENESIS_WAIT       seconds to wait for a first checkpoint on a fresh chain (default 1800)
# The relayer is built from the SPECTRE_REPO working tree (relayer/ethzk/cmd/relayer-ethgno).
#
# Profile values (devnet/README.md): gno.relayer.{gas_limit, gas_fee, update_interval_seconds} size
# the relayer's gno txs (gas_fee: the fee at gas_limit, scaled down to each tx's simulated gas);
# ethereum.ws_rpc is the subscriber's websocket (default ethereum.rpc); ethereum.beacon_rpc_check, when
# set, is a second beacon API the new client's checkpoint is checked against before it is created.
# gno txs go through gno-to-eth.sh's gnokey_tx: simulated first, password from gno.gnokey_password_file.
source "$(dirname "$0")/gno-to-eth.sh"

PATH_DIR=$DIR/eth-to-gno
CONFIG=$PATH_DIR/relayer.json
BEACON=$(rec .ethereum.beacon_rpc)
ROUTER_REALM=$(rec .gno.realms.router)
TRANSFER_REALM=$(rec .gno.realms.transfer)
ETHCLIENT_REALM=${ETHCLIENT_REALM:-$(rec .gno.realms.ethclient)}
GROTH16_CACHE_DIR=${GROTH16_CACHE_DIR:-$(rec_path .setup_cache.eth_groth16)}
TMP_CIRCUITS_ETHEREUM=${TMP_CIRCUITS_ETHEREUM:-$(rec_path .setup_cache.tmp_circuits_ethereum)}
MAX_LAG=${MAX_LAG:-12}
# The SpectreClient of gno client spectre-<n> is <prefix>-<n> on Ethereum: the profile's
# ethereum.client_prefix, default gnoland. Mainnet shares the testnet's Sepolia router, whose
# gnoland-0 is Onyx's, so its own pair is spectre-0 <-> gnoland1-0.
ETH_CLIENT_PREFIX=$(rec .ethereum.client_prefix)
ETH_CLIENT_PREFIX=${ETH_CLIENT_PREFIX:-gnoland}
# Committee 512 (Sepolia): a relayer-ethgno holding both circuits' keys peaks at ~10.3 GB (testnet
# ticket 06), so it gets that heap limit and waits for 11 GB (counting what it holds) before a proof
# and before each (re)start; committee 4 keeps the devnet's 3 GiB and 5 GB.
ETHGNO_MEMLIMIT=${GOMEMLIMIT:-3GiB} ETHGNO_FREE_GB=5
if (($(rec .ethereum.sync_committee_size) >= 512)); then ETHGNO_MEMLIMIT=11GiB ETHGNO_FREE_GB=11; fi
GAS_LIMIT=$(rec .gno.relayer.gas_limit)
GAS_LIMIT=${GAS_LIMIT:-300000000}
GAS_FEE=$(rec .gno.relayer.gas_fee)
GAS_FEE=${GAS_FEE:-10000000ugnot}

qeval_u64() { # qeval_u64 EXPR: the uint64 a qeval expression returns
  gnokey query vm/qeval -data "$1" -remote "$GNO_REMOTE" 2>/dev/null | sed -n 's/^data: (\([0-9]*\) uint64)$/\1/p'
}

relayer_build() {
  mkdir -p "$DIR/bin"
  local work=off # the module's own replace: tmp-examples' tmp-circuits
  if [ -n "${TMP_CIRCUITS_ETHEREUM:-}" ]; then
    work=$DIR/bin/ethzk.go.work
    printf 'go 1.26.8\n\nuse %s\n\nreplace github.com/decentrio/tmp-circuits/ethereum => %s\n' \
      "$(cd "$SPECTRE_REPO/relayer/ethzk" && pwd)" "$(cd "$TMP_CIRCUITS_ETHEREUM" && pwd)" >"$work"
  fi
  (cd "$SPECTRE_REPO/relayer/ethzk" && GOWORK=$work ${BUILD_LOCK:+flock "$BUILD_LOCK"} go build -o "$DIR/bin/relayer-ethgno.new" ./cmd/relayer-ethgno) &&
    mv "$DIR/bin/relayer-ethgno.new" "$DIR/bin/relayer-ethgno"
}

write_config() { # write_config FILE GNO_CLIENT ETH_CLIENT
  local db iv
  db=$(rec .ethereum.first_block) iv=$(rec .gno.relayer.update_interval_seconds)
  mkdir -p "$PATH_DIR"
  # eth_ws_url: the devnet's geth serves no websocket; the subscriber then finds the sends with
  # its recovery scans, which it reruns on every (failed) subscription attempt.
  jq -n --arg ethrpc "$ETH_RPC" --arg beacon "$BEACON" --arg router "$(rec .ethereum.contracts.ics26Router)" \
    --arg ec "$3" --arg gnorpc "$GNO_RPC" --arg chain "$GNO_CHAIN" --arg realm "$ROUTER_REALM" \
    --arg ecr "$ETHCLIENT_REALM" --arg gc "$2" --arg home "$GNOKEY_HOME" --argjson gas "$GAS_LIMIT" --arg fee "$GAS_FEE" \
    --arg ws "$(rec .ethereum.ws_rpc)" --arg pw "$GNO_PASSWORD_FILE" --argjson db "${db:-null}" --argjson iv "${iv:-null}" \
    '{batch: {batch_size: 10, batch_period_seconds: 5}, modules: [{name: "eth_to_gno", src_chain: "ethereum", dst_chain: "gno", config: ({
      eth_rpc_url: $ethrpc, eth_ws_url: (if $ws != "" then $ws else $ethrpc end), eth_beacon_api_url: $beacon,
      ics26_address: $router, ics26_client_id: $ec,
      tm_rpc_url: $gnorpc, gno_chain_id: $chain, router_realm: $realm, eth_client_realm: $ecr, gno_client_id: $gc,
      gno_key_home: $home, gno_key_name: "relayer", gas_fee: $fee, gas_limit: $gas}
      + if $pw != "" then {gno_key_password_file: $pw} else {} end
      + if $db then {router_deploy_block: $db} else {} end
      + if $iv then {update_interval_seconds: $iv} else {} end)}]}' >"$1.tmp"
  mv "$1.tmp" "$1"
}

# Sync committee periods between the client's highest registered committee and the latest
# finality's signature slot; empty when the client does not exist.
client_lag() {
  local registered sig per
  registered=$(qeval_u64 "$ETHCLIENT_REALM.LatestCommitteePeriod(\"$1\")")
  [ -n "$registered" ] && ((registered > 0)) || return 0
  sig=$(curl -sf "$BEACON/eth/v1/beacon/light_client/finality_update" | jq -r .data.signature_slot)
  per=$(curl -sf "$BEACON/eth/v1/config/spec" | jq -r '(.data.SLOTS_PER_EPOCH|tonumber) * (.data.EPOCHS_PER_SYNC_COMMITTEE_PERIOD|tonumber)')
  echo $((sig / per - registered))
}

eth_counterparty() { # eth_counterparty ETH_CLIENT: its counterparty client id on Ethereum
  cast call "$(rec .ethereum.contracts.ics26Router)" 'getCounterparty(string)((string,bytes[]))' "$1" \
    --rpc-url "$ETH_RPC" 2>/dev/null | sed -n 's/^("\([^"]*\)".*/\1/p'
}

# eth_checkpoint_crosscheck GENESIS_JSON: the checkpoint genesis read from ethereum.beacon_rpc is a
# finalized canonical block of the second beacon API ethereum.beacon_rpc_check too, and the consensus
# state's execution state root is that of the execution block this second API names for it (as the
# execution RPC reports it). Skipped, with a line, when the profile names no second beacon API.
eth_checkpoint_crosscheck() {
  local b2 root slot hdr fin hash sr cons
  b2=$(rec .ethereum.beacon_rpc_check)
  if [ -z "$b2" ]; then log "no ethereum.beacon_rpc_check: checkpoint not cross-checked"; return; fi
  root=$(jq -er .checkpoint_root <<<"$1") slot=$(jq -er .checkpoint_slot <<<"$1") || die "genesis: no checkpoint"
  hdr=$(curl -sf -m 30 --retry 3 "$b2/eth/v1/beacon/headers/$root") || die "$b2 has no beacon block $root"
  [ "$(jq -r '"\(.data.root) \(.data.canonical) \(.data.header.message.slot)"' <<<"$hdr")" = "$root true $slot" ] ||
    die "checkpoint $root (slot $slot) is not a canonical block at that slot on $b2: $(jq -c .data <<<"$hdr")"
  fin=$(curl -sf -m 30 --retry 3 "$b2/eth/v1/beacon/headers/finalized" | jq -er '.data.header.message.slot | tonumber') ||
    die "$b2: no finalized header"
  ((fin >= slot)) || die "checkpoint slot $slot is past $b2's finalized slot $fin"
  # Gloas: the state root is that of the execution block the payload bid builds on; before: the payload's.
  hash=$(curl -sf -m 30 --retry 3 "$b2/eth/v2/beacon/blocks/$root" | jq -er '.data.message.body |
    .signed_execution_payload_bid.message.parent_block_hash // .execution_payload.block_hash') ||
    die "$b2: no execution block hash for $root"
  sr=$(curl -sf -m 30 --retry 3 -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getBlockByHash\",\"params\":[\"$hash\",false]}" "$ETH_RPC" |
    jq -er '.result.stateRoot') || die "$ETH_RPC: no execution block $hash"
  # ConsensusState field 2 (state_root, 32 bytes): tag 0x12, length 0x20.
  cons=$(jq -er .consensus_state <<<"$1" | base64 -d | xxd -p | tr -d '\n')
  [[ $cons == *"1220${sr#0x}"* ]] || die "the consensus state's execution state root is not $sr (block $hash)"
  log "ethereum: checkpoint $root (slot $slot) cross-checked with $b2 (finalized $fin) and $ETH_RPC (block $hash, state root $sr)"
}

# A new Ethereum client on gno (created by the router admin, the deployer, so the relayer cannot
# reopen its allow-list), from the checkpoint relayer-ethgno genesis picks; recorded at once, so a
# failure after it resumes with eth_side.
create_gno_client() {
  local g cs cons id ec
  write_config "$PATH_DIR/genesis.json" "spectre-0" "gnoland-0" # genesis reads only the Ethereum endpoints
  log "gno: building the Ethereum client genesis (2 committee-keys proofs${PROVE_LOCK:+, under $PROVE_LOCK})"
  # A fresh chain has no checkpoint yet: genesis needs finality in sync committee period >= 2
  # (~13 min after Ethereum genesis on this devnet). Retry only that, up to GENESIS_WAIT seconds.
  local deadline=$((SECONDS + ${GENESIS_WAIT:-1800}))
  until g=$(GROTH16_CACHE_DIR=$GROTH16_CACHE_DIR GOMEMLIMIT=$ETHGNO_MEMLIMIT PROVE_MIN_FREE_GB=$ETHGNO_FREE_GB "$DIR/bin/relayer-ethgno" genesis --config "$PATH_DIR/genesis.json" \
    2>"$PATH_DIR/genesis.err"); do
    grep -qE 'wait for period|no light client update|finality' "$PATH_DIR/genesis.err" && ((SECONDS < deadline)) ||
      die "relayer-ethgno genesis failed: $(grep -v '^{' "$PATH_DIR/genesis.err" | tail -3)"
    log "no Ethereum checkpoint yet ($(grep -v '^{' "$PATH_DIR/genesis.err" | tail -1)); retrying in 30 s"
    sleep 30
  done
  cs=$(jq -er .client_state <<<"$g") && cons=$(jq -er .consensus_state <<<"$g") || die "genesis: $g"
  eth_checkpoint_crosscheck "$g"
  id=$(gnokey_tx deployer call -pkgpath "$ROUTER_REALM" -func CreateClient -args spectre -args "$cs" -args "$cons" |
    sed -n 's/^("\(.*\)" string)$/\1/p')
  [ -n "$id" ] || die "gno: CreateClient returned no client id"
  ec=$ETH_CLIENT_PREFIX-${id#spectre-}
  # Merkle prefix [""] (protobuf repeated bytes: 0x0a00): Spectre's ICS26Router commitments.
  gnokey_tx deployer call -pkgpath "$ROUTER_REALM" -func RegisterCounterparty -args "$id" -args CgA= -args "$ec" >/dev/null
  log "gno: created Ethereum client $id at slot $(jq -r .checkpoint_slot <<<"$g"), counterparty $ec"
  rec_set .gno.clients.ethereum "$id"
  # Named as relayer/cmd/ethgno/ethgno.go names it; its scans start at their lookbacks.
  new_pair_state "$PATH_DIR/.spectre-state/eth-to-gno-$ec-$id"
}

# eth_side GNO_CLIENT: its counterparty SpectreClient on Ethereum, <prefix>-<n> for spectre-<n>.
eth_side() {
  GNO_CLIENT_ID=$1 ETH_CLIENT_ID=$ETH_CLIENT_PREFIX-${1#spectre-} "$REPO/devnet/gno-to-eth.sh" setup >&2 ||
    die "gno-to-eth.sh setup for $1 / $ETH_CLIENT_PREFIX-${1#spectre-} failed"
}

# Router allow-list (ibc-go v10 client config): only the devnet relayer may update the client and
# relay its packets. Set by the router admin, the deployer.
allow_relayer() { # allow_relayer GNO_CLIENT
  local r
  r=$(rec '.gno.keys[] | select(.name == "relayer") | .address')
  [ -n "$r" ] || die "no relayer key in $PROFILE"
  [ "$(gnokey query vm/qeval -data "$ROUTER_REALM.AllowedRelayers(\"$1\")" -remote "$GNO_REMOTE" 2>/dev/null |
    sed -n 's/^data: ("\(.*\)" string)$/\1/p')" = "$r" ] && return
  gnokey_tx deployer call -pkgpath "$ROUTER_REALM" -func UpdateClientConfig -args "$1" -args "$r" >/dev/null
  log "gno: client $1 accepts relaying only from relayer $r"
}

cmd_setup() {
  need gnokey jq cast go curl xxd
  [ "$SPECTRE_NETWORK" != devnet ] || cmd_status >/dev/null || die "devnet is not up: devnet/devnet.sh up"
  local p
  [ -n "$ROUTER_REALM" ] && [ -n "$TRANSFER_REALM" ] && [ -n "$ETHCLIENT_REALM" ] ||
    die "$PROFILE names no router, transfer or ethclient realm: run devnet/gno-to-eth.sh setup"
  for p in "$ROUTER_REALM" "$TRANSFER_REALM" "$ETHCLIENT_REALM"; do
    gnokey query vm/qfile -data "$p" -remote "$GNO_REMOTE" >/dev/null 2>&1 || die "$p is not deployed: run devnet/gno-to-eth.sh setup"
  done
  relayer_build
  local gc ec lag
  gc=$(rec .gno.clients.ethereum)
  ec=$(rec .ethereum.clients.gno)
  lag=""
  [ -z "$gc" ] || lag=$(client_lag "$gc")
  if [ -n "${NEW_PAIR:-}" ] || [ -z "$lag" ] || ((lag > MAX_LAG)); then
    [ -z "$gc" ] || log "client $gc lags ${lag:-?} period(s) (max $MAX_LAG${NEW_PAIR:+, NEW_PAIR set}): creating a new pair"
    create_gno_client
    gc=$(rec .gno.clients.ethereum)
  fi
  if [ "$(eth_counterparty "$ec")" != "$gc" ]; then
    eth_side "$gc"
    ec=$(rec .ethereum.clients.gno)
  fi
  allow_relayer "$gc"
  write_config "$CONFIG" "$gc" "$ec"
  log "ethereum -> gno ready: ethereum client $ec -> gno client $gc; relayer config $CONFIG"
}

cmd_start() {
  [ -f "$CONFIG" ] || die "no $CONFIG: run setup first"
  daemon_alive "$PATH_DIR/relayer.pid" && return
  local from logf=$LOG_DIR/eth-to-gno.log
  mkdir -p "$LOG_DIR"
  touch "$logf"
  from=$(($(wc -c <"$logf") + 1))
  log "starting relayer-ethgno (log $logf)"
  local min=
  ((ETHGNO_FREE_GB <= 5)) || min=$ETHGNO_FREE_GB # the devnet's relayer starts without waiting, as before
  GROTH16_CACHE_DIR=$GROTH16_CACHE_DIR PROVE_LOCK=${PROVE_LOCK:-} GOMAXPROCS=${GOMAXPROCS:-4} GOMEMLIMIT=$ETHGNO_MEMLIMIT \
    PROVE_MIN_FREE_GB=$ETHGNO_FREE_GB SUPERVISE_MIN_FREE_GB=$min daemon_start eth-to-gno "$PATH_DIR/relayer.pid" "$DIR/bin/relayer-ethgno" start --config "$CONFIG"
  local deadline=$((SECONDS + 60))
  until tail -c +"$from" "$logf" | grep -q "Relayer started: relaying eth->gno"; do
    daemon_alive "$PATH_DIR/relayer.pid" || die "relayer-ethgno's supervisor exited (see $logf)"
    ((SECONDS < deadline)) || die "relayer-ethgno not started after 60 s (see $logf)"
    sleep 1
  done
}

cmd_stop() { daemon_stop relayer-ethgno "$PATH_DIR/relayer.pid"; }

cmd_running() { daemon_alive "$PATH_DIR/relayer.pid"; }

case "${1:-}" in
  setup) cmd_setup ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  running) cmd_running ;;
  *) echo "usage: $0 setup|start|stop|running" >&2; exit 2 ;;
esac
