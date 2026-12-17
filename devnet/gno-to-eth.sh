#!/usr/bin/env bash
# gno -> Ethereum transfer path on the shared devnet (ticket 10). Run after devnet/devnet.sh up:
#
#   devnet/gno-to-eth.sh setup   idempotent: the profile's gno packages (gno.packages, under
#                                gno.namespace), a gno-side client of Ethereum, Spectre's tm2
#                                SpectreClient modules and a SpectreClient for gno on Ethereum, the
#                                relayer config; records the ids and addresses in the network profile
#   devnet/gno-to-eth.sh deploy  idempotent: only the gno packages of setup (any network, e.g.
#                                SPECTRE_NETWORK=testnet for Onyx), each waited for until active
#   devnet/gno-to-eth.sh stage   dry run of the package deploy: stages the profile's gno packages as
#                                addpkg would upload them (no tests, sibling paths under the
#                                namespace) into STAGE_DIR (default a new temp dir) and prints each
#                                package path with its staged directory; sends nothing
#   devnet/gno-to-eth.sh start   start proverd and `relayer start`, each under the devnet.sh
#                                supervisor (restart on exit; logs in ~/.spectre-gno-devnet/logs)
#   devnet/gno-to-eth.sh stop    stop both
#   devnet/gno-to-eth.sh running exit 0 when both are supervised
#
# Environment:
#   GNO_CLIENT_ID  gno-side client the path sends from. Unset: the real Ethereum client of gno when
#                  eth-to-gno.sh created one (profile: gno.clients.ethereum), else a devnet-only
#                  `mocklc` client created once (profile: gno.clients.ethereum_mock). Set it to another
#                  client with a new ETH_CLIENT_ID to build another pair.
#   ETH_CLIENT_ID  SpectreClient id on Ethereum (default: the profile's ethereum.clients.gno, else
#                  gnoland-0; 8-64 chars, not client-/channel-)
#   PROVE_LOCK     flock file the relayer holds around each proof it asks proverd for
#                  (machine-wide Groth16 serialization, shared with eth-to-gno.sh's prover)
#   PROVER_PORT    proverd listen port (default: devnet 37072, testnet 37073, mainnet 37074; another
#                  network must set it; Windows reserves 50060-50159 under WSL mirrored networking)
#   GNO_TRUST_HEIGHT  gno height the SpectreClient is created from (default latest - 1); with a
#                  gno.indexer in the profile, its header is first checked against the indexer's
#   PROVER_BIN_DIR keys proverd serves, every n{N}/ bucket in it (default the profile's
#                  setup_cache.prover_bin, the devnet's $PROVER_REPO/bin: n4 only). A
#                  48-validator chain like Onyx needs n8/n16 (testnet ticket 02), whose verifiers must
#                  be registered with SignatureVerifier.setBucket; the relayer pins every bucket's vk.
#   GNO_NAMESPACE  overrides the profile's gno.namespace (e.g. for `stage` with a sample namespace)
# The relayer is built from the SPECTRE_REPO working tree, the Solidity modules from SPECTRE_REF.
source "$(dirname "$0")/devnet.sh"

PATH_DIR=$DIR/gno-to-eth
CONFIG=$PATH_DIR/relayer.json
ETH_CLIENT_ID=${ETH_CLIENT_ID:-$(rec .ethereum.clients.gno)}
ETH_CLIENT_ID=${ETH_CLIENT_ID:-gnoland-0}
declare -A PROVER_PORTS=([devnet]=37072 [testnet]=37073 [mainnet]=37074) # one proverd per network on a machine
PROVER_PORT=${PROVER_PORT:-${PROVER_PORTS[$SPECTRE_NETWORK]:-}}
[ -n "$PROVER_PORT" ] || die "no proverd port for network $SPECTRE_NETWORK: set PROVER_PORT"
PROVER_BIN_DIR=${PROVER_BIN_DIR:-$(rec_path .setup_cache.prover_bin)}
# "" (devnet): gno.land/{p,r}/spectre/...; null in the profile (not yet chosen) is refused.
GNO_NAMESPACE=${GNO_NAMESPACE-$(rec '.gno.namespace | if . == null then "(unset)" else . end')}
# A namespace is a g1 address or a name registered to the deployer in r/sys/users (e.g. nym-trustless001).
[[ $GNO_NAMESPACE =~ ^([a-z][a-z0-9_-]*(/[a-z][a-z0-9_-]*)*)?$ ]] ||
  die "gno namespace must be empty or a gno namespace (g1... or a registered name, optionally with sub-paths: g1.../v2), got '$GNO_NAMESPACE' (gno.namespace in $PROFILE, or GNO_NAMESPACE)"
GNO_CHAIN=$(rec .gno.chain_id)
GNO_RPC=$(rec .gno.rpc)
GNO_REMOTE=${GNO_RPC/#http:/tcp:} # gnokey: tcp://host:port or https://host:443
GNOKEY_HOME=$(rec_path .gno.gnokey_home)
GNO_PASSWORD_FILE=$(rec_path .gno.gnokey_password_file) # empty: the devnet keys' empty password
GNO_GAS_CAP=3000000000 # Onyx's block gas limit
ETH_RPC=$(rec .ethereum.rpc)
ROUTER_REALM=$(gno_path r/spectre/router "$GNO_NAMESPACE")
TRUSTING_PERIOD=1209600  # 14 days
UNBONDING_PERIOD=1814400 # 21 days; gno has no staking module to read it from

has_code() { [ -n "$1" ] && (($(cast codesize "$1" --rpc-url "$ETH_RPC") > 0)); }

# gno_query PATH [DATA]: the data of an ABCI query (e.g. vm/qpaths PREFIX); fails if the node errs.
gno_query() {
  curl -sf -m 20 "$GNO_RPC/abci_query?path=%22$1%22&data=0x$(printf %s "${2:-}" | xxd -p | tr -d '\n')" |
    jq -er '.result.response.ResponseBase | if .Error then error(.Log) else .Data // "" | @base64d end'
}

# gno_password: the gnokey password line for stdin (printf is a builtin: never a process argument).
gno_password() { printf '%s\n' "$([ -z "$GNO_PASSWORD_FILE" ] || cat "$GNO_PASSWORD_FILE")"; }

# gno_price KEY maketx-args...: simulates the tx and prints "<gas wanted> <fee in ugnot>": 1.3x the
# simulated gas (at most GNO_GAS_CAP) and the fee the chain's auth/gasprice asks for that much gas
# (+10% for price moves).
gno_price() {
  local key=$1 out used wanted gp fee
  shift
  out=$(gno_password | gnokey maketx "$@" -gas-wanted "$GNO_GAS_CAP" -gas-fee 1ugnot -simulate only -broadcast \
    -chainid "$GNO_CHAIN" -remote "$GNO_REMOTE" -home "$GNOKEY_HOME" -insecure-password-stdin "$key" 2>&1) ||
    die "gnokey maketx $* (simulation): $out"
  used=$(sed -n 's/^GAS USED: *\([0-9]*\)$/\1/p' <<<"$out")
  [ -n "$used" ] || die "gnokey maketx $* (simulation): no GAS USED in: $out"
  wanted=$((used * 13 / 10))
  ((wanted <= GNO_GAS_CAP)) || wanted=$GNO_GAS_CAP
  gp=$(gno_query auth/gasprice) # {"gas": "1000", "price": "1ugnot"}
  fee=$(jq -er '(.price | capture("^(?<a>[0-9]+)ugnot$").a | tonumber) as $p | (.gas | tonumber) as $g |
    if $g > 0 then ((($ARGS.named.w / $g | floor) + 1) * $p * 11 / 10 | ceil) else error("no gas price") end' \
    --argjson w "$wanted" <<<"$gp") || die "auth/gasprice: unexpected answer $gp"
  echo "$wanted $fee"
}

# gnokey_send KEY WANTED FEE maketx-args...: sends the tx with that gas and fee; prints gnokey's
# output; fails on a failed tx.
gnokey_send() {
  local key=$1 wanted=$2 fee=$3 out
  shift 3
  out=$(gno_password | gnokey maketx "$@" -gas-wanted "$wanted" -gas-fee "${fee}ugnot" -broadcast \
    -chainid "$GNO_CHAIN" -remote "$GNO_REMOTE" -home "$GNOKEY_HOME" -insecure-password-stdin "$key" 2>&1) ||
    die "gnokey maketx $*: $out"
  log "gno: tx by $key: gas used $(sed -n 's/^GAS USED: *//p' <<<"$out") (wanted $wanted), fee ${fee}ugnot, tx $(sed -n 's/^TX HASH: *//p' <<<"$out")"
  echo "$out"
}

# gnokey_tx KEY maketx-args...: gno_price, then gnokey_send.
gnokey_tx() {
  local price
  price=$(gno_price "$@")
  gnokey_send "$1" ${price} "${@:2}"
}

# gno_packages: the profile's gno.packages (gno/ source dirs, in deploy order).
gno_packages() {
  local pkgs
  pkgs=$(rec '.gno.packages[]?')
  [ -n "$pkgs" ] || die "no gno.packages in $PROFILE"
  echo "$pkgs"
}

# gno_stage REL DEST [DEPLOYED...]: DEST becomes what addpkg uploads for gno/REL: its files without
# tests (addpkg would upload, and charge gas for, the fixtures too), with every gno.land/{p,r}/spectre/
# path moved under the namespace. Every sibling path the staged code names must be in DEPLOYED.
gno_stage() {
  local rel=$1 dest=$2 ref
  shift 2
  [ -f "$REPO/gno/$rel/gnomod.toml" ] || die "no gno package gno/$rel"
  rm -rf "$dest" && mkdir -p "$dest"
  find "$REPO/gno/$rel" -maxdepth 1 -type f ! -name '*_test.gno' ! -name '*_filetest.gno' -exec cp {} "$dest" \;
  if [ -n "$GNO_NAMESPACE" ]; then
    sed -i -E "s#gno\.land/([pr])/spectre/#gno.land/\1/$GNO_NAMESPACE/spectre/#g" "$dest"/*
    ! grep -rqE 'gno\.land/[pr]/spectre/' "$dest" || die "staged $rel still names gno.land/{p,r}/spectre/"
  fi
  grep -qx "module = \"$(gno_path "$rel" "$GNO_NAMESPACE")\"" "$dest/gnomod.toml" || die "staged $rel: gnomod.toml names another module"
  for ref in $(grep -ohE "\"$(gno_path '[pr]/spectre/' "$GNO_NAMESPACE")[^\"]*\"" "$dest"/*.gno | tr -d '"' | sort -u); do
    [[ " $* " == *" $ref "* ]] || die "staged $rel names $ref, which is not deployed before it (gno.packages order)"
  done
}

# gno_stage_all DIR: stages every profile package into DIR/<rel>, in order; prints "<path> <staged dir>" each.
gno_stage_all() {
  local rel path deployed=() pkgs
  pkgs=$(gno_packages) # not in the for list: a failure there would not stop the script
  for rel in $pkgs; do
    path=$(gno_path "$rel" "$GNO_NAMESPACE")
    gno_stage "$rel" "$1/$rel" "${deployed[@]}"
    deployed+=("$path")
    echo "$path $1/$rel"
  done
}

# gno_pkg_address PATH: the realm's address, by gno's own derivation (gnolang.DerivePkgBech32Addr).
gno_pkg_address() { (cd "$GNOROOT" && go run "$REPO/devnet/pkgaddr/main.go" "$1"); }

# gno_active PATH / gno_inert PATH: the package is enabled / deployed but parked until gpao enables it
# (Onyx's code-submission policy; the devnet enables at once).
gno_active() { gno_query vm/qpaths "$1" | grep -xF "$1" >/dev/null; }
gno_inert() { gno_query vm/qinertpaths "$1" | grep -xF "$1" >/dev/null; }

# gno_realms: the profile's packages, deployed by "deployer" in order (each realm registers itself
# with the router) and each waited for until active before the next, then their paths recorded
# (gno.deployed) and the realm paths by role.
gno_realms() {
  local stage rows path dir rel pkgs t0 addr paths=()
  pkgs=$(gno_packages)
  stage=$(mktemp -d)
  rows=$(gno_stage_all "$stage") # all staged (and checked) before the first tx
  while read -r path dir; do
    paths+=("$path")
    gno_active "$path" && continue
    if ! gno_inert "$path"; then
      log "gno: deploying $path"
      gnokey_tx deployer addpkg -pkgdir "$dir" -pkgpath "$path" -max-deposit 100000000ugnot >/dev/null
    fi
    t0=$SECONDS
    until gno_active "$path"; do
      ((SECONDS - t0 < 900)) || die "gno: $path still not active 15 min after its deploy (gpao has not enabled it)"
      sleep 10
    done
    log "gno: $path active after $((SECONDS - t0)) s"
  done <<<"$rows"
  rm -rf "$stage"
  jq ".gno.deployed = \$ARGS.positional" "$PROFILE" --args "${paths[@]}" >"$PROFILE.tmp" && mv "$PROFILE.tmp" "$PROFILE"
  for rel in $pkgs; do
    case $rel in
      r/spectre/router) rec_set .gno.realms.router "$(gno_path "$rel" "$GNO_NAMESPACE")" ;;
      r/spectre/transfer)
        path=$(gno_path "$rel" "$GNO_NAMESPACE")
        rec_set .gno.realms.transfer "$path"
        addr=$(gno_pkg_address "$path") # an assignment: a failed derivation stops the script
        rec_set .gno.realms.transfer_address "$addr" # the spender a GRC20 send approves
        ;;
      r/spectre/faucetgrc20) # symbol and decimals fixed in the realm (spec F2); key: grc20reg's <path>.<SYMBOL>
        path=$(gno_path "$rel" "$GNO_NAMESPACE")
        jq --arg p "$path" '.gno.faucet_token = {path: $p, key: "\($p).SGT", symbol: "SGT", decimals: 6}' "$PROFILE" >"$PROFILE.tmp" &&
          mv "$PROFILE.tmp" "$PROFILE"
        ;;
      r/spectre/testing/mocklc) rec_set .gno.realms.mocklc "$(gno_path "$rel" "$GNO_NAMESPACE")" ;;
      r/spectre/ethclient | r/spectre/ethclient/v*) rec_set .gno.realms.ethclient "$(gno_path "$rel" "$GNO_NAMESPACE")" ;;
      r/spectre/testing/mockgrc20) rec_set .gno.realms.mockgrc20 "$(gno_path "$rel" "$GNO_NAMESPACE")" ;;
    esac
  done
}

# Dry run of gno_realms' staging (no chain needed), then `gno lint` of the staged tree: the moved
# imports must resolve among the staged packages and the examples.
cmd_stage() {
  local stage=${STAGE_DIR:-$(mktemp -d)}
  gno_stage_all "$stage"
  cp "$REPO/gno/gnowork.toml" "$stage/"
  (cd "$stage" && "$GNOROOT/bin/gno" lint -root-dir "$GNOROOT" ./...) || die "gno lint of the staged packages in $stage failed"
  log "staged under namespace '${GNO_NAMESPACE}' in $stage; gno lint ok"
}

# The gno-side client the transfers leave from. mocklc (devnet only: accepts any proof) stands in
# for the Ethereum client of gno, which this direction never asks to verify anything.
gno_client() {
  if [ -n "${GNO_CLIENT_ID:-}" ]; then echo "$GNO_CLIENT_ID"; return; fi
  local id
  id=$(rec .gno.clients.ethereum)
  if [ -n "$id" ]; then echo "$id"; return; fi
  [ "$SPECTRE_NETWORK" = devnet ] || die "no gno.clients.ethereum in $PROFILE: devnet/eth-to-gno.sh setup creates the client pair"
  id=$(rec .gno.clients.ethereum_mock)
  if [ -z "$id" ]; then
    # clientState = u64be(height 1) || u64be(timestamp 1 ns), base64 as MsgCall wants.
    id=$(gnokey_tx relayer call -pkgpath "$ROUTER_REALM" -func CreateClient \
      -args mocklc -args AAAAAAAAAAEAAAAAAAAAAQ== -args "" | sed -n 's/^("\(.*\)" string)$/\1/p')
    [ -n "$id" ] || die "gno: CreateClient returned no client id"
    # Merkle prefix [""] (protobuf repeated bytes: 0x0a00), counterparty = the SpectreClient id.
    gnokey_tx relayer call -pkgpath "$ROUTER_REALM" -func RegisterCounterparty \
      -args "$id" -args CgA= -args "$ETH_CLIENT_ID" >/dev/null
    rec_set .gno.clients.ethereum_mock "$id"
    log "gno: created client $id (mocklc), counterparty $ETH_CLIENT_ID"
  fi
  echo "$id"
}

# Spectre's SpectreClient modules with the tm2 header and bptree proof spec. The devnet's
# E2ETestDeploy modules may predate them (spectre_commit adc51026), so the path has its own.
eth_modules() {
  local b key sv name ctor addr
  sv=$(rec .ethereum.contracts.signatureVerifier)
  for name in Membership UpdateClient Misbehaviour; do
    has_code "$(rec ".ethereum.contracts.tm2$name")" && continue
    [ -n "${b:-}" ] || b=$(spectre_build)
    [ -n "${key:-}" ] || key=$(eth_key deployer)
    ctor=()
    [ "$name" = Membership ] || ctor=(--constructor-args "$sv")
    log "ethereum: deploying tm2 $name"
    addr=$(cd "$b" && ${BUILD_LOCK:+flock "$BUILD_LOCK"} forge create \
      "contracts/light-clients/spectre/modules/$name.sol:$name" --threads 4 --broadcast \
      --rpc-url "$ETH_RPC" --private-key "$key" "${ctor[@]}" 2>&1 | sed -n 's/^Deployed to: \(0x[0-9a-fA-F]*\)$/\1/p')
    has_code "$addr" || die "forge create $name failed"
    rec_set ".ethereum.contracts.tm2$name" "$addr"
  done
}

relayer_build() {
  mkdir -p "$DIR/bin"
  (cd "$SPECTRE_REPO/relayer" && go build -o "$DIR/bin/relayer.new" ./cmd) && mv "$DIR/bin/relayer.new" "$DIR/bin/relayer"
}

write_config() { # write_config GNO_CLIENT SPECTRE_CLIENT
  local db iv cd
  db=$(rec .ethereum.first_block) iv=$(rec .ethereum.relayer.update_interval_seconds)
  cd=$(rec .ethereum.relayer.clock_drift) # the SpectreClient's, fixed at creation (default 30 s)
  mkdir -p "$PATH_DIR"
  jq -n --arg gnorpc "$GNO_RPC" --arg realm "$ROUTER_REALM" --arg gc "$1" --arg ec "$ETH_CLIENT_ID" \
    --arg ethrpc "$ETH_RPC" --arg router "$(rec .ethereum.contracts.ics26Router)" --arg sc "$2" \
    --arg sv "$(rec .ethereum.contracts.signatureVerifier)" --arg m "$(rec .ethereum.contracts.tm2Membership)" \
    --arg mb "$(rec .ethereum.contracts.tm2Misbehaviour)" --arg u "$(rec .ethereum.contracts.tm2UpdateClient)" \
    --argjson tp "$TRUSTING_PERIOD" --argjson up "$UNBONDING_PERIOD" --argjson db "${db:-null}" --argjson iv "${iv:-null}" \
    --argjson cd "${cd:-null}" \
    '{modules: [{name: "gno_to_eth", src_chain: "gno", dst_chain: "ethereum", config: ({
      tm_rpc_url: $gnorpc, router_realm: $realm, gno_client_id: $gc, ics26_client_id: $ec,
      eth_rpc_url: $ethrpc, ics26_address: $router, spectre_client: $sc, signature_verifier: $sv,
      membership: $m, misbehaviour: $mb, update_client: $u, trusting_period: $tp, unbonding_period: $up}
      + if $db then {router_deploy_block: $db} else {} end
      + if $iv then {update_interval_seconds: $iv} else {} end
      + if $cd then {clock_drift: $cd} else {} end)}]}' \
    >"$CONFIG.tmp"
  mv "$CONFIG.tmp" "$CONFIG"
}

# gno_header_crosscheck H: the RPC's header at H (its commit) and the gno.indexer's block H agree on
# the block hash and every header field the SpectreClient trusts. The relayer itself checks the
# validator sets at H and H+1 against the header's hashes.
gno_header_crosscheck() {
  local h=$1 rpc idx q
  rpc=$(curl -sf -m 20 --retry 3 "$GNO_RPC/commit?height=$h" | jq -ec '.result.signed_header |
    {hash: .commit.block_id.hash, height: (.header.height | tonumber), app_hash: .header.app_hash, time: .header.time,
     validators_hash: .header.validators_hash, next_validators_hash: .header.next_validators_hash, chain_id: .header.chain_id}') ||
    die "gno: no commit at height $h from $GNO_RPC"
  q="{ getBlocks(where: {height: {eq: $h}}) { hash height app_hash time validators_hash next_validators_hash chain_id } }"
  idx=$(curl -sf -m 20 --retry 3 -H 'content-type: application/json' -d "$(jq -nc --arg q "$q" '{query: $q}')" "$(rec .gno.indexer)" |
    jq -ec '.data.getBlocks | if length == 1 then .[0] else error("want one block") end') ||
    die "gno: the indexer has no block $h"
  # Times compare as instants: the indexer drops trailing zeros of the nanoseconds (.053585150Z vs .05358515Z).
  local norm='.time |= (sub("(?<f>\\.[0-9]*[1-9])0+Z$"; "\(.f)Z") | sub("\\.0+Z$"; "Z"))'
  [ "$(jq -S "$norm" <<<"$rpc")" = "$(jq -S "$norm" <<<"$idx")" ] ||
    die "gno: header $h differs between $GNO_RPC ($rpc) and the indexer ($idx)"
  log "gno: header $h cross-checked with the indexer: hash $(jq -r .hash <<<"$rpc"), app hash $(jq -r .app_hash <<<"$rpc"), validators $(jq -r .validators_hash <<<"$rpc")"
}

# relay_state_dir CONFIG KIND ICS26_CLIENT GNO_CLIENT: the relayer's cursor directory for that relay
# path, as Spectre's relayer/cmd/build_source.go relayStateDir names it (the first 8 bytes of a
# SHA-256 over the length-framed canonical config path, kind and both client ids).
relay_state_dir() {
  local cfg f
  cfg=$(realpath "$1")
  f=$(for f in "$cfg" "$2" "$3" "$4"; do printf '%016x' "$(printf %s "$f" | wc -c)"; printf %s "$f" | xxd -p; done |
    tr -d '\n' | xxd -r -p | sha256sum)
  echo "$(dirname "$cfg")/.spectre-state/$2-${f:0:16}"
}

# new_pair_state DIR [KEY HEIGHT]: a new client pair starts with no inherited cursors. New routers
# number their clients from 0 again, so a pair can carry the ids, and so the cursor directory, of an
# earlier deployment's pair (F07: the /v3 pair resumed the first set's gno scan ~24k blocks back).
# DIR moves aside; given KEY and HEIGHT, the scan KEY starts at HEIGHT (else at the lookback).
new_pair_state() {
  if [ -e "$1" ]; then
    mv -T "$1" "$1.retired-$(date -u +%Y%m%dT%H%M%SZ)" || die "cannot move $1 aside" # -T: never into an earlier one
    log "moved the earlier pair's relayer cursors aside: $1.retired-*"
  fi
  [ -n "${3:-}" ] || return 0
  (umask 077 && mkdir -p "$1" && printf '{"version":2,"cursors":{"%s":%d}}\n' "$2" "$3" >"$1/cursors.json")
  log "relayer cursor $2 of $(basename "$1") starts at height $3"
}

# The SpectreClient for gno on Ethereum, added to the ICS26 router as ETH_CLIENT_ID with
# counterparty GNO_CLIENT and merkle prefix ["main", "/pv/vm:<router realm>:"].
eth_client() {
  local gc=$1 sc cp out
  sc=$(rec .ethereum.contracts.spectreClientGno)
  if [ "$(rec .ethereum.clients.gno)" = "$ETH_CLIENT_ID" ] && has_code "$sc"; then
    cp=$(cast call "$(rec .ethereum.contracts.ics26Router)" 'getCounterparty(string)((string,bytes[]))' "$ETH_CLIENT_ID" \
      --rpc-url "$ETH_RPC" | sed -n 's/^("\([^"]*\)".*/\1/p')
    [ "$cp" = "$gc" ] || die "ethereum client $ETH_CLIENT_ID has counterparty $cp, not $gc: choose another ETH_CLIENT_ID"
    write_config "$gc" "$sc"
    return
  fi
  write_config "$gc" ""
  local h=${GNO_TRUST_HEIGHT:-}
  if [ -n "$(rec .gno.indexer)" ]; then
    [ -n "$h" ] || h=$(($(curl -sf -m 20 "$GNO_RPC/status" | jq -er .result.sync_info.latest_block_height) - 1))
    gno_header_crosscheck "$h"
  fi
  log "ethereum: creating SpectreClient $ETH_CLIENT_ID for gno (counterparty $gc${h:+, gno height $h})"
  # Signed by the Ethereum deployer: the router admin, which alone may name the client (id customizer role).
  out=$(eth_signer deployer "$DIR/bin/relayer" create-client-gno --config "$CONFIG" ${h:+--height "$h"} | tail -1)
  sc=$(jq -er .spectre_client <<<"$out") || die "create-client-gno: $out"
  rec_set .ethereum.contracts.spectreClientGno "$sc"
  rec_set .ethereum.clients.gno "$ETH_CLIENT_ID"
  write_config "$gc" "$sc"
  # The gno scan starts at the trust height: nothing of this pair lies below it.
  new_pair_state "$(relay_state_dir "$CONFIG" gno-to-eth "$ETH_CLIENT_ID" "$gc")" gno "$h"
}

# Only the gno packages: the deploy for a network whose other setup steps are not scripted here (testnet).
cmd_deploy() {
  need gnokey jq curl xxd
  gno_realms
  log "gno packages active under namespace '$GNO_NAMESPACE'; paths in $PROFILE"
}

cmd_setup() {
  need gnokey jq cast forge go
  [ "$SPECTRE_NETWORK" != devnet ] || cmd_status >/dev/null || die "devnet is not up: devnet/devnet.sh up"
  gno_realms
  local gc
  gc=$(gno_client)
  eth_modules
  relayer_build
  eth_client "$gc"
  log "gno -> ethereum ready: gno client $gc -> ethereum client $ETH_CLIENT_ID; relayer config $CONFIG"
}

cmd_start() {
  [ -f "$CONFIG" ] || die "no $CONFIG: run setup first"
  if ! daemon_alive "$PATH_DIR/proverd.pid"; then
    (cd "$PROVER_REPO" && go build -o "$DIR/bin/proverd" ./cmd/proverd)
    log "starting proverd on 127.0.0.1:$PROVER_PORT (log $LOG_DIR/proverd.log)"
    # No lock for its lifetime: the relayer takes PROVE_LOCK around each proof (cmd/gno_provelock.go).
    # Groth16 proving needs ~2 GB: the supervisor waits for 5 GB available before each start.
    PROVER_BIN_DIR=$PROVER_BIN_DIR PROVER_AUTO_SETUP=0 PROVER_LISTEN=127.0.0.1:$PROVER_PORT SUPERVISE_MIN_FREE_GB=5 \
      daemon_start proverd "$PATH_DIR/proverd.pid" "$DIR/bin/proverd"
  fi
  local deadline=$((SECONDS + 900))
  until (exec 3<>"/dev/tcp/127.0.0.1/$PROVER_PORT") 2>/dev/null; do
    daemon_alive "$PATH_DIR/proverd.pid" || die "proverd's supervisor exited (see $LOG_DIR/proverd.log)"
    ((SECONDS < deadline)) || die "proverd not listening after 900 s (see $LOG_DIR/proverd.log)"
    sleep 2
  done
  if ! daemon_alive "$PATH_DIR/relayer.pid"; then
    log "starting relayer (log $LOG_DIR/gno-to-eth.log)"
    # Pin the prover to the verifying keys the deployed verifiers were exported from (N=4: bin/n4).
    local pins=() vk
    for vk in "$PROVER_BIN_DIR"/n*/vk.bin; do
      pins+=("$(basename "$(dirname "$vk")" | tr -d n)=$(sha256sum "$vk" | cut -d' ' -f1)")
    done
    # The profile's `relayer` key relays where it has one (the only RELAYER_ROLE holder on testnet);
    # the devnet relays with its deployer. ethereum.relayer.gas_limit: each tx's cap (the node runs
    # it in a preflight eth_call first and charges only the gas used).
    local signer=deployer gl
    [ -z "$(rec '.ethereum.keys[] | select(.name == "relayer") | .name')" ] || signer=relayer
    gl=$(rec .ethereum.relayer.gas_limit)
    ETH_GAS_LIMIT=$gl PROVER_ADDR=127.0.0.1:$PROVER_PORT PROVE_LOCK=${PROVE_LOCK:-} \
      PROVER_VK_SHA256=$(IFS=,; echo "${pins[*]}") \
      eth_signer "$signer" daemon_start gno-to-eth "$PATH_DIR/relayer.pid" "$DIR/bin/relayer" start --config "$CONFIG"
  fi
}

cmd_stop() {
  daemon_stop gno-to-eth "$PATH_DIR/relayer.pid"
  daemon_stop proverd "$PATH_DIR/proverd.pid"
}

# Exit 0 when both proverd and the relayer are supervised.
cmd_running() { daemon_alive "$PATH_DIR/proverd.pid" && daemon_alive "$PATH_DIR/relayer.pid"; }

# Sourced by devnet/testnet.sh for its gno and Ethereum helpers.
[[ "${BASH_SOURCE[0]}" != "$0" ]] && return 0

case "${1:-}" in
  setup) cmd_setup ;;
  deploy) cmd_deploy ;;
  stage) cmd_stage ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  running) cmd_running ;;
  *) echo "usage: $0 setup|deploy|stage|start|stop|running" >&2; exit 2 ;;
esac
