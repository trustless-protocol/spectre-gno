#!/usr/bin/env bash
# Testnet (Onyx <-> Sepolia) keys and funding (testnet ticket 04). Profile: networks/testnet.json.
#
#   devnet/testnet.sh keys     idempotent, never overwrites a key: creates the missing keys deployer,
#                              relayer and user on both chains under $SPECTRE_TESTNET_SECRETS
#                              (default ~/.spectre-gno-testnet, owner-only) and records their
#                              addresses and file paths (never a secret) in the profile; the gno
#                              namespace becomes the Onyx deployer's address when unset
#   devnet/testnet.sh funding  each key's address, balance, target and what is missing (public data
#                              only); exit 1 while anything is missing
#   devnet/testnet.sh deploy-eth  idempotent (ticket 05): Spectre's TestnetDeploy on Sepolia, signed by
#                              the deployer (admin): ICS26 router, ICS20, SignatureVerifier with the
#                              Groth16 verifiers of buckets 4/8/16 exported from the vk.bin files
#                              proverd loads (setup_cache.prover_bin), tm2 SpectreClient modules, faucet
#                              ERC20 (SPT, no owner); relayer role for `relayer` only; records
#                              ethereum.contracts, faucet_token, first_block (router deploy block), spectre_commit;
#                              then verify-eth
#   devnet/testnet.sh verify-eth  read-only: code, verifier bytecode, buckets, owners and roles on
#                              Sepolia; exit 1 on any mismatch
#   devnet/testnet.sh fund     tops the relayer and user up to their target from the deployer (both chains)
#   devnet/testnet.sh faucet   the test user claims both faucet tokens once (10 SPT, 10 SGT; hourly)
#   devnet/testnet.sh retire NAMESPACE  moves the recorded deployment to .retired and sets the new gno
#                              namespace (e.g. <deployer>/v3) for a full redeploy
#   devnet/testnet.sh register NAME  before the first deploy: the deployer registers NAME (open tier
#                              nym-<5-13 letters><3 digits>, r/sys/namereg/v0) and NAME becomes gno.namespace
#                              once r/sys/names authorizes the deployer for it
#   devnet/testnet.sh clients  idempotent (ticket 07): the client pair (eth-to-gno.sh setup): the
#                              Ethereum client on Onyx from a Sepolia checkpoint cross-checked with
#                              ethereum.beacon_rpc_check, created by the router admin (deployer) with
#                              the allow-list = the Onyx relayer; the SpectreClient on Sepolia from an
#                              Onyx header cross-checked with gno.indexer, added to the router by the
#                              Sepolia deployer; both relayer configs. `clients --new` creates a new
#                              pair (new ids) even when the recorded one is usable
#   devnet/testnet.sh start    proverd (buckets of setup_cache.prover_bin) and both relayers under the
#                              supervisor (state, logs, binaries in ~/.spectre-gno-testnet-run)
#   devnet/testnet.sh stop     stops them
#   devnet/testnet.sh status   each client's height against its source chain, the relayers, their
#                              last transactions with gas, and every packet still committed (stuck
#                              when it was already 30 min ago); exit 1 if something is behind or stuck
#   devnet/testnet.sh allowlist-check  simulates an UpdateClient on Onyx by `user` (not allow-listed)
#                              and by `relayer`; exit 1 unless the router refuses only `user` (sends nothing)
#   devnet/testnet.sh sweep [--execute] [--eth-sink ADDR] [--gno-sink ADDR]
#                              returns what the relayer and user hold to one sink per chain (default
#                              the deployer): mock tokens and Ethereum vouchers to the deployer, then
#                              all native gas but the sweep tx's own fee to the sink. Dry run by
#                              default (prints each move); --execute sends
#
# Then: SPECTRE_NETWORK=testnet devnet/gno-to-eth.sh deploy (the gno packages on Onyx).
#
# Secrets layout (directory 700, files 600):
#   gnokey/                       encrypted gnokey home (keys deployer, relayer, user)
#   gno.password                  its password (one for the three keys; random, 40 chars)
#   onyx-<key>.mnemonic           each gno key's mnemonic, for backup
#   eth/sepolia-<key>.json        encrypted Ethereum keystores (JSON v3)
#   eth.password                  their password
# Passwords reach the tools on stdin, through a file path or in the environment, never as a process argument.
export SPECTRE_NETWORK=${SPECTRE_NETWORK:-testnet} # the path scripts testnet.sh runs read it too
source "$(dirname "$0")/devnet.sh"

SECRETS=${SPECTRE_TESTNET_SECRETS:-$HOME/.spectre-gno-$SPECTRE_NETWORK}
KEYS=(deployer relayer user)
declare -A GNOT_TARGET=([deployer]=150 [relayer]=60 [user]=40) # deploy ~30 GNOT; relaying; tests
declare -A ETH_TARGET=([deployer]=0.3 [relayer]=0.2 [user]=0.05)
# The profile's own targets (gno.funding / ethereum.funding: {"<key>": amount}) replace these defaults.
for k in "${KEYS[@]}"; do
  GNOT_TARGET[$k]=$(t=$(rec ".gno.funding.$k") && echo "${t:-${GNOT_TARGET[$k]}}")
  ETH_TARGET[$k]=$(t=$(rec ".ethereum.funding.$k") && echo "${t:-${ETH_TARGET[$k]}}")
done
GNO_NAME=$(rec .gno.chain_id) && GNO_NAME=${GNO_NAME/#onyx-1/onyx} # the chain in file names and tables

home_path() { echo "${1/#$HOME\//\~/}"; } # the profile's form of a path: ~/... under the home directory

gno_addr() { gnokey list -home "$SECRETS/gnokey" 2>/dev/null | sed -n "s/^[0-9]*\. $1 (local) - addr: \(g1[0-9a-z]*\) .*/\1/p"; }

cmd_keys() {
  need gnokey cast jq
  umask 077
  mkdir -p "$SECRETS/gnokey" "$SECRETS/eth"
  chmod 700 "$SECRETS" "$SECRETS/gnokey" "$SECRETS/eth"
  local f name addr mn ks out gkeys='[]' ekeys='[]'
  for f in gno.password eth.password; do
    # `|| :`: tr ends on SIGPIPE once head has its 40 characters
    [ -s "$SECRETS/$f" ] || { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom || :; } | head -c 40 >"$SECRETS/$f"
  done
  for name in "${KEYS[@]}"; do
    addr=$(gno_addr "$name")
    if [ -z "$addr" ]; then
      mn=$SECRETS/$GNO_NAME-$name.mnemonic
      [ -s "$mn" ] || gnokey generate >"$mn" # kept if a run stopped before the key was added
      log "gno: adding key $name (mnemonic in $mn)"
      out=$(printf '%s\n%s\n%s\n' "$(<"$mn")" "$(<"$SECRETS/gno.password")" "$(<"$SECRETS/gno.password")" |
        gnokey add -recover -insecure-password-stdin -quiet -home "$SECRETS/gnokey" "$name" 2>&1) ||
        die "gnokey add $name: $out"
      addr=$(gno_addr "$name")
      [ -n "$addr" ] || die "gnokey add $name failed"
    fi
    gkeys=$(jq -c --arg n "$name" --arg a "$addr" '. + [{name: $n, address: $a}]' <<<"$gkeys")

    # A keystore the profile already records is kept wherever it is (mainnet shares the testnet's
    # Sepolia deployer and user); a missing one is created here.
    ks=$(rec_path "(.ethereum.keys[]? | select(.name == \"$name\") | .keystore)")
    pw=$(rec_path "(.ethereum.keys[]? | select(.name == \"$name\") | .password_file)")
    if [ ! -f "$ks" ] || [ ! -f "$pw" ]; then
      ks=$SECRETS/eth/sepolia-$name.json pw=$SECRETS/eth.password
    fi
    if [ ! -f "$ks" ]; then
      log "ethereum: creating keystore $ks"
      out=$(CAST_PASSWORD=$(<"$pw") cast wallet new "$SECRETS/eth" "sepolia-$name.json" 2>&1) ||
        die "cast wallet new: $out"
    fi
    addr=$(cast wallet address --keystore "$ks" --password-file "$pw")
    ekeys=$(jq -c --arg n "$name" --arg a "$addr" --arg k "$(home_path "$ks")" --arg p "$(home_path "$pw")" \
      '. + [{name: $n, address: $a, keystore: $k, password_file: $p}]' <<<"$ekeys")
  done
  chmod 600 "$SECRETS"/*.password "$SECRETS"/*.mnemonic "$SECRETS"/eth/*.json 2>/dev/null || : # eth/ may be empty
  # keep(OLD): the keys' existing "test_user": true marks (the local signer's testnet flag needs them)
  jq --arg home "$(home_path "$SECRETS/gnokey")" --arg pw "$(home_path "$SECRETS/gno.password")" \
    --argjson gk "$gkeys" --argjson ek "$ekeys" \
    'def keep($old): [.[] | . as $k | . + ([$old[] | select(.name == $k.name and .test_user == true) | {test_user}] | add // {})];
     .gno.gnokey_home = $home | .gno.gnokey_password_file = $pw |
     . as $p | .gno.keys = ($gk | keep($p.gno.keys // [])) | .ethereum.keys = ($ek | keep($p.ethereum.keys // [])) |
     .gno.namespace //= $gk[0].address' "$PROFILE" >"$PROFILE.tmp" && mv "$PROFILE.tmp" "$PROFILE"
  log "keys recorded in $PROFILE (namespace $(rec .gno.namespace)); next: devnet/testnet.sh funding"
}

cmd_funding() {
  need gnokey cast jq awk
  local name addr bal missing=0
  printf '%-8s %-9s %-42s %12s %8s %8s\n' chain key address balance target missing
  for name in "${KEYS[@]}"; do
    addr=$(rec ".gno.keys[] | select(.name == \"$name\") | .address")
    [ -n "$addr" ] || die "no gno key $name in $PROFILE: devnet/testnet.sh keys"
    bal=$(gnokey query "bank/balances/$addr" -remote "$(rec .gno.rpc)" | sed -n 's/^data: "\([0-9]*\)ugnot"$/\1/p')
    awk -v c="$GNO_NAME" -v n="$name" -v a="$addr" -v b="${bal:-0}" -v t="${GNOT_TARGET[$name]}" 'BEGIN {
      b /= 1e6; m = t - b; if (m < 0) m = 0
      printf "%-8s %-9s %-42s %12.3f %8s %8.3f GNOT\n", c, n, a, b, t, m; exit (m > 0) }' || missing=1
  done
  for name in "${KEYS[@]}"; do
    addr=$(rec ".ethereum.keys[] | select(.name == \"$name\") | .address")
    [ -n "$addr" ] || die "no Ethereum key $name in $PROFILE: devnet/testnet.sh keys"
    bal=$(cast balance "$addr" --ether --rpc-url "$(rec .ethereum.rpc)")
    awk -v n="$name" -v a="$addr" -v b="$bal" -v t="${ETH_TARGET[$name]}" 'BEGIN {
      m = t - b; if (m < 0) m = 0
      printf "%-8s %-9s %-42s %12.4f %8s %8.4f ETH\n", "sepolia", n, a, b, t, m; exit (m > 0) }' || missing=1
  done
  if ((missing)); then
    echo "fund the missing amounts: $GNO_NAME GNOT from another $GNO_NAME key (gnokey maketx send) or a faucet;"
    echo "Sepolia ETH from a Sepolia faucet (e.g. https://cloud.google.com/application/web3/faucet/ethereum/sepolia)"
    return 1
  fi
  echo "all keys funded"
}

# ---------- Sepolia contracts, gas and mock tokens (ticket 05) ----------
# These use gno-to-eth.sh's helpers (sourced below): has_code, gno_realms, gno_query, gnokey_tx.

key_field() { rec "$1.keys[] | select(.name == \"$2\") | .$3"; } # key_field .gno|.ethereum NAME FIELD
eth_addr() { key_field .ethereum "$1" address; }
eth_wallet() { # eth_wallet NAME: cast/forge flags signing with NAME's keystore (paths only, never the password)
  local ks pw
  ks=$(rec_path "(.ethereum.keys[] | select(.name == \"$1\") | .keystore)")
  pw=$(rec_path "(.ethereum.keys[] | select(.name == \"$1\") | .password_file)")
  [ -f "$ks" ] && [ -f "$pw" ] || die "no keystore and password file for Ethereum key $1 in $PROFILE"
  echo "--keystore $ks --password-file $pw"
}
ethcall() { cast call --rpc-url "$ETH_RPC" "$@" | sed 's/ .*//'; } # first word: drops cast's " [1e20]"

# eth_send KEY cast-send-args...: one transaction signed by KEY; fails on a revert; logs gas and fee.
eth_send() {
  local key=$1 r
  shift
  # shellcheck disable=SC2046 # eth_wallet's flags hold paths without spaces
  r=$(cast send --json --rpc-url "$ETH_RPC" $(eth_wallet "$key") "$@") || die "cast send by $key $*: failed"
  jq -e '.status == "0x1"' >/dev/null <<<"$r" || die "cast send by $key $*: reverted (tx $(jq -r .transactionHash <<<"$r"))"
  log "ethereum: tx by $key $(jq -r .transactionHash <<<"$r"), block $(($(jq -r .blockNumber <<<"$r"))), gas $(($(jq -r .gasUsed <<<"$r"))), fee $(($(jq -r '.gasUsed' <<<"$r") * $(jq -r .effectiveGasPrice <<<"$r"))) wei"
}

# testnet_build: the Spectre export (spectre_build) with the verifiers of buckets 4, 8 and 16
# exported from the vk.bin files proverd loads, so the deployed verifiers pair with its keys.
testnet_build() {
  local b pb n
  b=$(spectre_build)
  pb=$(rec_path .setup_cache.prover_bin)
  for n in 4 8 16; do
    [ -f "$pb/n$n/vk.bin" ] || die "no $pb/n$n/vk.bin (setup_cache.prover_bin)"
    (cd "$PROVER_REPO" && go run "$REPO/devnet/export-verifier/main.go" "$pb/n$n/vk.bin" "$n") >"$b/contracts/verifiers/Groth16Verifier_N$n.sol.new"
    mv "$b/contracts/verifiers/Groth16Verifier_N$n.sol.new" "$b/contracts/verifiers/Groth16Verifier_N$n.sol"
  done
  echo "$b"
}

cmd_deploy_eth() {
  need forge cast jq go
  local router b out json bf first addr before after gas=0 fee=0 gu gp n=0 avail
  router=$(rec .ethereum.contracts.ics26Router)
  if has_code "$router"; then
    log "ethereum: router $router is deployed; nothing to send"
  else
    [ -z "$router" ] || die "ethereum.contracts.ics26Router $router has no code on $ETH_RPC: empty ethereum.contracts to redeploy"
    avail=$(awk '/^MemAvailable/ {print int($2 / 1048576)}' /proc/meminfo)
    ((avail >= 5)) || die "only ${avail} GB of memory available; the Spectre build wants 5"
    b=$(testnet_build)
    addr=$(eth_addr deployer)
    before=$(cast balance "$addr" --rpc-url "$ETH_RPC")
    out=$(mktemp)
    log "ethereum: deploying Spectre $(cat "$b/.commit") to chain $(rec .ethereum.chain_id) as $addr (the first run compiles for several minutes)"
    # --skip-simulation: the node estimates each transaction's gas when it is sent. Forge's local EVM
    # prices contract creation ~5x below Sepolia since Glamsterdam (state-creation gas), so its
    # simulated limits run out of gas there.
    # shellcheck disable=SC2046
    if ! (cd "$b" && RELAYER_ADDRESS=$(eth_addr relayer) ${BUILD_LOCK:+flock "$BUILD_LOCK"} forge script \
      scripts/TestnetDeploy.s.sol:TestnetDeploy --rpc-url "$ETH_RPC" --broadcast --slow --skip-simulation --skip test --threads 4 \
      --sender "$addr" $(eth_wallet deployer)) >"$out" 2>&1; then
      cat "$out" >&2
      die "forge script failed (output above, kept at $out); contracts it created stay unused, a rerun deploys anew"
    fi
    json=$(sed -n 's/^0: string "\(.*\)".*/\1/p' "$out" | sed 's/\\"/"/g')
    jq -e 'has("ics26Router")' >/dev/null <<<"$json" || die "no deployment JSON in forge output ($out)"
    bf=$b/broadcast/TestnetDeploy.s.sol/$(rec .ethereum.chain_id)/run-latest.json
    jq -e '([.receipts[] | select(.status != "0x1")] | length) == 0 and (.transactions | length) == (.receipts | length)' \
      "$bf" >/dev/null || die "failed or unmined deploy transactions in $bf"
    first=$(jq -r --arg r "$(jq -r .ics26Router <<<"$json")" \
      '.receipts[] | select((.contractAddress // "" | ascii_downcase) == ($r | ascii_downcase)) | .blockNumber' "$bf")
    [ -n "$first" ] || die "no receipt in $bf creates the router"
    while read -r gu gp; do
      gas=$((gas + gu)) fee=$((fee + gu * gp)) n=$((n + 1))
    done < <(jq -r '.receipts[] | "\(.gasUsed) \(.effectiveGasPrice)"' "$bf" | xargs -n1 printf '%d\n' | paste - -)
    jq --argjson c "$json" --argjson fb "$((first))" --arg commit "$(cat "$b/.commit")" \
      '.ethereum.contracts += $c | .ethereum.first_block = $fb | .ethereum.spectre_commit = $commit |
       .ethereum.faucet_token = {address: $c.faucetErc20, symbol: "SPT", decimals: 18}' \
      "$PROFILE" >"$PROFILE.tmp" && mv "$PROFILE.tmp" "$PROFILE"
    after=$(cast balance "$addr" --rpc-url "$ETH_RPC")
    log "ethereum: $n transactions, gas $gas, fees $fee wei ($(cast from-wei "$fee") ETH); router deployed in block $((first)); deployer $(cast from-wei "$before") -> $(cast from-wei "$after") ETH"
    rm -f "$out"
  fi
  cmd_verify_eth
}

cmd_verify_eth() {
  need cast forge jq
  local bad=0 name a b sv am router ics20 dep rel usr sel code n
  ck() { # ck WHAT GOT WANT (case-insensitive: addresses)
    if [ "${2,,}" = "${3,,}" ]; then echo "ok    $1"; else echo "FAIL  $1: got $2, want $3"; bad=1; fi
  }
  c() { rec ".ethereum.contracts.$1"; }
  for name in signatureVerifier groth16VerifierN4 groth16VerifierN8 groth16VerifierN16 tm2Membership tm2UpdateClient \
    tm2Misbehaviour clientMigrationProposer clientMigrationExecutor accessManager ics26Router ics20Transfer faucetErc20; do
    a=$(c "$name")
    if has_code "$a"; then ck "code: $name $a" yes yes; else ck "code: $name '$a'" none code; fi
  done
  [ -n "$(rec .ethereum.first_block)" ] && ck "ethereum.first_block $(rec .ethereum.first_block)" set set || ck ethereum.first_block null set
  dep=$(eth_addr deployer) rel=$(eth_addr relayer) usr=$(eth_addr user)
  sv=$(c signatureVerifier) am=$(c accessManager) router=$(c ics26Router) ics20=$(c ics20Transfer)
  ck "SignatureVerifier owner is the deployer" "$(ethcall "$sv" 'OWNER()(address)')" "$dep"
  for n in 4 8 16; do ck "bucket $n registered" "$(ethcall "$sv" 'buckets(uint16)(address)' "$n")" "$(c "groth16VerifierN$n")"; done
  ck "bucket 32 not registered" "$(ethcall "$sv" 'buckets(uint16)(address)' 32)" 0x0000000000000000000000000000000000000000
  # The verifiers on chain are the build of the exports of proverd's vk.bin files (no immutables:
  # runtime code equals the compiled deployedBytecode).
  b=$(testnet_build)
  for n in 4 8 16; do
    ck "verifier N$n code = export of $(rec .setup_cache.prover_bin)/n$n/vk.bin (sha256 $(sha256sum "$(rec_path .setup_cache.prover_bin)/n$n/vk.bin" | cut -c1-16)…)" \
      "$(cast code "$(c "groth16VerifierN$n")" --rpc-url "$ETH_RPC" | sha256sum)" \
      "$(cd "$b" && ${BUILD_LOCK:+flock "$BUILD_LOCK"} forge inspect --threads 4 "Groth16Verifier_N$n" deployedBytecode | sha256sum)"
  done
  for name in tm2UpdateClient tm2Misbehaviour; do
    code=$(cast code "$(c "$name")" --rpc-url "$ETH_RPC")
    [[ ${code,,} == *"$(tr 'A-F' 'a-f' <<<"${sv#0x}")"* ]] && ck "$name uses the SignatureVerifier" yes yes || ck "$name uses the SignatureVerifier" no yes
  done
  ck "router authority is the AccessManager" "$(ethcall "$router" 'authority()(address)')" "$am"
  ck "ICS20 authority is the AccessManager" "$(ethcall "$ics20" 'authority()(address)')" "$am"
  ck "router port transfer is the ICS20 app" "$(ethcall "$router" 'getIBCApp(string)(address)' transfer)" "$ics20"
  ck "deployer holds ADMIN_ROLE" "$(ethcall "$am" 'hasRole(uint64,address)(bool,uint32)' 0 "$dep" | head -1)" true
  ck "relayer lacks ADMIN_ROLE" "$(ethcall "$am" 'hasRole(uint64,address)(bool,uint32)' 0 "$rel" | head -1)" false
  ck "relayer holds RELAYER_ROLE" "$(ethcall "$am" 'hasRole(uint64,address)(bool,uint32)' 1 "$rel" | head -1)" true
  ck "deployer lacks RELAYER_ROLE" "$(ethcall "$am" 'hasRole(uint64,address)(bool,uint32)' 1 "$dep" | head -1)" false
  ck "user lacks RELAYER_ROLE" "$(ethcall "$am" 'hasRole(uint64,address)(bool,uint32)' 1 "$usr" | head -1)" false
  sel=$(cd "$b" && forge inspect ICS26Router methodIdentifiers --json | jq -er 'to_entries[] | select(.key | startswith("recvPacket(")) | "0x" + .value')
  ck "relayer may call recvPacket" "$(ethcall "$am" 'canCall(address,address,bytes4)(bool,uint32)' "$rel" "$router" "$sel" | head -1)" true
  ck "user may not call recvPacket" "$(ethcall "$am" 'canCall(address,address,bytes4)(bool,uint32)' "$usr" "$router" "$sel" | head -1)" false
  a=$(c faucetErc20)
  ck "test ERC20 is the faucet token" "$(c erc20)" "$a"
  ck "ethereum.faucet_token is the faucet token" "$(rec .ethereum.faucet_token.address)" "$a"
  ck "faucet token symbol" "$(ethcall "$a" 'symbol()(string)')" '"SPT"'
  ck "faucet token decimals" "$(ethcall "$a" 'decimals()(uint8)')" 18
  ck "faucet amount 10 SPT" "$(ethcall "$a" 'FAUCET_AMOUNT()(uint256)')" 10000000000000000000
  ck "faucet wait 3600 s" "$(ethcall "$a" 'FAUCET_WAIT()(uint256)')" 3600
  ck "faucet token has no owner" "$(cast call --rpc-url "$ETH_RPC" "$a" 'owner()(address)' 2>/dev/null || echo none)" none
  ((bad == 0)) || die "verify-eth: mismatches above"
  log "verify-eth: all checks passed"
}

# gno_ugnot ADDR: the GNOT balance of ADDR in ugnot (empty for an account the chain has never seen).
gno_ugnot() { gno_query "bank/balances/$1" | grep -oE '(^|[^0-9a-z])[0-9]+ugnot' | tr -dc 0-9 || true; }

# Gas for the relayer and test user, from the deployer, up to their ETH_TARGET and GNOT_TARGET.
cmd_fund() {
  need cast gnokey jq curl xxd
  local name addr bal want
  for name in relayer user; do
    addr=$(eth_addr "$name")
    bal=$(cast balance "$addr" --rpc-url "$ETH_RPC") want=$(cast to-wei "${ETH_TARGET[$name]}")
    if ((bal >= want)); then
      log "ethereum: $name holds $(cast from-wei "$bal") ETH, target ${ETH_TARGET[$name]}: nothing to send"
      continue
    fi
    log "ethereum: deployer sends $(cast from-wei $((want - bal))) ETH to $name $addr"
    eth_send deployer "$addr" --value $((want - bal))
  done
  for name in relayer user; do
    addr=$(key_field .gno "$name" address) bal=$(gno_ugnot "$addr") want=$((GNOT_TARGET[$name] * 1000000))
    if ((${bal:-0} >= want)); then
      log "gno: $name holds ${bal}ugnot, target ${GNOT_TARGET[$name]} GNOT: nothing to send"
      continue
    fi
    log "gno: deployer sends $((want - ${bal:-0}))ugnot to $name $addr"
    gnokey_tx deployer send -send "$((want - ${bal:-0}))ugnot" -to "$addr" >/dev/null
  done
}

# gno_balance REALM ADDR: the mock GRC20 balance of ADDR.
gno_balance() { gno_query vm/qeval "$1.BalanceOf(\"$2\")" | sed -n 's/^(\([0-9]*\) int64)$/\1/p'; }

# The test user claims both faucet tokens once (10 SPT on Sepolia, 10 SGT on Onyx); each token refuses
# a second claim within the hour (FaucetWait / "faucet: wait until <unix>").
cmd_faucet() {
  need cast gnokey jq curl xxd
  local tok realm usr before
  tok=$(rec .ethereum.faucet_token.address) realm=$(rec .gno.faucet_token.path)
  [ -n "$tok" ] && [ -n "$realm" ] || die "no ethereum.faucet_token or gno.faucet_token in $PROFILE: deploy-eth and gno-to-eth.sh deploy first"
  usr=$(eth_addr user) before=$(ethcall "$tok" 'balanceOf(address)(uint256)' "$usr")
  eth_send user "$tok" 'faucet()'
  log "ethereum: user $usr: $(cast from-wei "$before") -> $(cast from-wei "$(ethcall "$tok" 'balanceOf(address)(uint256)' "$usr")") SPT; next claim at $(ethcall "$tok" 'nextClaim(address)(uint256)' "$usr")"
  usr=$(key_field .gno user address) before=$(gno_balance "$realm" "$usr")
  gnokey_tx user call -pkgpath "$realm" -func Faucet >/dev/null
  log "gno: user $usr: $before -> $(gno_balance "$realm" "$usr") units (6 decimals) of SGT; next claim at $(gno_query vm/qeval "$realm.NextClaim(\"$usr\")")"
}

# retire NAMESPACE: the recorded deployment (gno packages, realms, clients, faucet tokens, Sepolia
# contracts and clients) moves to .retired, and gno.namespace becomes NAMESPACE (gno packages are
# immutable and a GRC20 registers once per path, so a new set needs new paths); deploy, deploy-eth,
# fund and clients then build the new set. Sweep the old set first: sweep reads only the current one.
cmd_retire() {
  local ns=${1:-} log
  [[ $ns =~ ^[a-z][a-z0-9_-]*(/[a-z][a-z0-9_-]*)*$ ]] || die "retire: give the new gno namespace, e.g. $(rec .gno.namespace | cut -d/ -f1)/v3"
  [ "$ns" != "$(rec .gno.namespace)" ] || die "retire: $ns is the current namespace; packages there are immutable"
  for log in gno-to-eth/proverd gno-to-eth/relayer eth-to-gno/relayer; do
    ! daemon_alive "$DIR/$log.pid" || die "retire: the relayers still run: devnet/testnet.sh stop"
  done
  jq --arg ns "$ns" --arg at "$(date -u +%FT%TZ)" '
    .retired = (.retired // []) + [{retired_at: $at,
      gno: (.gno | {namespace, packages, deployed, realms, clients, faucet_token} | with_entries(select(.value != null))),
      ethereum: (.ethereum | {first_block, spectre_commit, contracts, clients, faucet_token} | with_entries(select(.value != null)))}]
    | .gno.namespace = $ns | .gno.deployed = [] | .gno.realms = {} | .gno.clients = {} | del(.gno.faucet_token)
    | .ethereum.contracts = {} | .ethereum.clients = {} | .ethereum.first_block = null | del(.ethereum.faucet_token)' \
    "$PROFILE" >"$PROFILE.tmp" && mv "$PROFILE.tmp" "$PROFILE"
  log "retired the recorded deployment (.retired in $PROFILE); new namespace $ns"
}

# register NAME: a registered name as the gno namespace (gno.land/{p,r}/NAME/...), in place of the
# deployer's address. r/sys/names admits a deploy there when r/sys/users resolves NAME to the deployer.
cmd_register() {
  local name=${1:-} addr price q
  [[ $name =~ ^nym-[a-z]{5,13}[0-9]{3}$ ]] || die "register: give an open-tier name nym-<5-13 letters><3 digits>, e.g. nym-trustless001"
  [ -z "$(rec '.gno.deployed[0]')" ] || die "register: packages are already deployed under $(rec .gno.namespace)"
  addr=$(key_field .gno deployer address)
  q="gno.land/r/sys/names.IsAuthorizedAddressForNamespace(address(\"$addr\"), \"$name\")"
  if [ "$(gno_query vm/qeval "$q")" != "(true bool)" ]; then
    price=$(gno_query vm/qeval gno.land/r/sys/namereg/v0.registerPrice | sed -n 's/^(\([0-9]*\) int64)$/\1/p')
    [ -n "$price" ] || die "register: cannot read r/sys/namereg/v0's price"
    log "gno: deployer $addr registers $name (price ${price}ugnot)"
    local send=() # Register wants exactly its price sent along
    ((price == 0)) || send=(-send "${price}ugnot")
    gnokey_tx deployer call -pkgpath gno.land/r/sys/namereg/v0 -func Register -args "$name" "${send[@]}" >/dev/null
    [ "$(gno_query vm/qeval "$q")" = "(true bool)" ] || die "register: r/sys/names does not authorize $addr for $name"
  fi
  rec_set .gno.namespace "$name"
  log "gno namespace: $name (deployer $addr authorized)"
}

cmd_sweep() {
  need cast bc gnokey jq curl xxd
  local execute=0 eth_sink gno_sink eth_admin gno_admin name addr tok toks=() client v bal gp gl value realm price wanted fee
  eth_sink=$(eth_addr deployer) gno_sink=$(key_field .gno deployer address)
  while (($#)); do
    case $1 in
      --execute) execute=1 ;;
      --eth-sink) eth_sink=${2:-}; shift ;;
      --gno-sink) gno_sink=${2:-}; shift ;;
      *) die "sweep: unknown argument $1" ;;
    esac
    shift
  done
  [[ $eth_sink =~ ^0x[0-9a-fA-F]{40}$ ]] || die "sweep: --eth-sink must be an Ethereum address"
  [[ $gno_sink =~ ^g1[02-9ac-hj-np-z]{38}$ ]] || die "sweep: --gno-sink must be a gno address"
  eth_admin=$(eth_addr deployer) gno_admin=$(key_field .gno deployer address)
  ((execute)) && log "sweep: sending" || log "sweep: dry run (--execute sends)"
  echo "sinks: sepolia $eth_sink, $GNO_NAME $gno_sink; mock tokens and vouchers go to the deployer (sepolia $eth_admin, $GNO_NAME $gno_admin)"

  # Sepolia: the test ERC20s and the vouchers of what gno sends (ugnot, the faucet GRC20), one per client.
  for tok in $(rec '[.ethereum.contracts.erc20, .ethereum.contracts.faucetErc20] | map(select(.) | ascii_downcase) | unique[]'); do
    toks+=("$tok")
  done
  for client in $(rec '.ethereum.clients[]?'); do
    for v in ugnot $(rec '.gno.faucet_token.key // empty'); do
      v=$(ethcall "$(rec .ethereum.contracts.ics20Transfer)" 'ibcERC20Contract(string)(address)' "transfer/$client/$v" 2>/dev/null) &&
        toks+=("$v")
    done
  done
  for name in relayer user; do
    addr=$(eth_addr "$name")
    [ "${addr,,}" != "${eth_sink,,}" ] || continue
    for tok in "${toks[@]}"; do
      bal=$(ethcall "$tok" 'balanceOf(address)(uint256)' "$addr")
      [ "$bal" != 0 ] || continue
      echo "sepolia  $name: $bal base units of token $tok -> $eth_admin"
      ((execute)) && eth_send "$name" "$tok" 'transfer(address,uint256)' "$eth_admin" "$bal"
    done
    bal=$(cast balance "$addr" --rpc-url "$ETH_RPC")
    # A legacy tx pays exactly gas used x gas price: the sender keeps nothing.
    if [ "$bal" = 0 ]; then
      echo "sepolia  $name: 0 ETH: nothing to sweep"
      continue
    fi
    # Estimated, not 21000: Sepolia (Glamsterdam) charges 15000 to an existing account and ~207k to
    # a new one. The estimate needs only the 1 wei of value, not the fee.
    gp=$(($(cast gas-price --rpc-url "$ETH_RPC") * 5 / 4))
    gl=$(cast estimate --rpc-url "$ETH_RPC" --from "$addr" "$eth_sink" --value 1)
    value=$(bc <<<"$bal - $gl * $gp")
    if [ "$(bc <<<"$value <= 0")" = 1 ]; then
      echo "sepolia  $name: $(cast from-wei "$bal") ETH, less than the fee ($gl gas x $gp wei): nothing to sweep"
      continue
    fi
    echo "sepolia  $name: $(cast from-wei "$value") ETH -> $eth_sink (holds $(cast from-wei "$bal"); fee $gl gas x $gp wei)"
    ((execute)) && eth_send "$name" "$eth_sink" --value "$value" --legacy --gas-price "$gp" --gas-limit "$gl"
  done

  # Onyx: the GRC20s (mock, faucet) to the deployer, then GNOT to the sink.
  for name in relayer user; do
    addr=$(key_field .gno "$name" address)
    [ "$addr" != "$gno_sink" ] || continue
    for realm in $(rec '.gno.realms.mockgrc20 // empty, .gno.faucet_token.path // empty'); do
      bal=$(gno_balance "$realm" "$addr")
      if ((bal > 0)); then
        echo "$GNO_NAME     $name: $bal units of $realm -> $gno_admin"
        ((execute)) && gnokey_tx "$name" call -pkgpath "$realm" -func Transfer -args "$gno_admin" -args "$bal" >/dev/null
      fi
    done
    bal=$(gno_ugnot "$addr")
    if ((${bal:-0} == 0)); then # an empty account cannot even simulate the send
      echo "$GNO_NAME     $name: 0 ugnot: nothing to sweep"
      continue
    fi
    price=$(gno_price "$name" send -send 1ugnot -to "$gno_sink")
    read -r wanted fee <<<"$price"
    value=$((${bal:-0} - fee))
    if ((value <= 0)); then
      echo "$GNO_NAME     $name: ${bal:-0} ugnot, less than the fee ($fee ugnot): nothing to sweep"
      continue
    fi
    echo "$GNO_NAME     $name: $value ugnot -> $gno_sink (holds ${bal}; fee $fee ugnot for $wanted gas)"
    ((execute)) && gnokey_send "$name" "$wanted" "$fee" send -send "${value}ugnot" -to "$gno_sink" >/dev/null
  done
  return 0
}

# ---------- Clients, relayers and their health (ticket 07) ----------

# ethclient_u64 GETTER CLIENT: a uint64 getter of the Ethereum client realm on gno.
ethclient_u64() { gno_query vm/qeval "$(rec .gno.realms.ethclient).$1(\"$2\")" | sed -n 's/^(\([0-9]*\) uint64)$/\1/p'; }

# gno_commitment CLIENT SEQ [HEIGHT]: the router's packet commitment (hex; empty when none) at HEIGHT (default latest).
gno_commitment() {
  local key
  key=$( (printf '/pv/vm:%s:%s\x01' "$(rec .gno.realms.router)" "$1" && printf '%016x' "$2" | xxd -r -p) | xxd -p | tr -d '\n')
  curl -sf -m 20 "$GNO_RPC/abci_query?path=%22.store/main/key%22&data=0x$key${3:+&height=$3}" |
    jq -er '.result.response | if .ResponseBase.Error then error(.ResponseBase.Log) else .Value // "" end' | base64 -d | xxd -p | tr -d '\n'
}

cmd_testnet_status() {
  need cast jq curl xxd
  local ok=0 gc ec sc spec per secs fin slot reg gh h snap line seq n blk eh sent topic stuck=0 log
  gc=$(rec .gno.clients.ethereum) ec=$(rec .ethereum.clients.gno) sc=$(rec .ethereum.contracts.spectreClientGno)
  [ -n "$gc" ] && [ -n "$ec" ] && [ -n "$sc" ] || die "no client pair in $PROFILE: devnet/testnet.sh clients"
  spec=$(curl -sf -m 20 "$(rec .ethereum.beacon_rpc)/eth/v1/config/spec") || die "beacon API unreachable"
  per=$(jq -r '(.data.SLOTS_PER_EPOCH|tonumber) * (.data.EPOCHS_PER_SYNC_COMMITTEE_PERIOD|tonumber)' <<<"$spec")
  secs=$(jq -r '.data.SECONDS_PER_SLOT|tonumber' <<<"$spec")

  slot=$(ethclient_u64 LatestSlot "$gc") reg=$(ethclient_u64 LatestCommitteePeriod "$gc")
  fin=$(curl -sf -m 20 "$(rec .ethereum.beacon_rpc)/eth/v1/beacon/headers/finalized" | jq -er '.data.header.message.slot | tonumber')
  echo "$GNO_NAME ethereum client $gc: slot $slot (period $((slot / per)), committees registered to $reg); sepolia finalized slot $fin (period $((fin / per))), client $(((fin - slot) * secs / 60)) min behind"
  echo "        next sync committee period $((fin / per + 1)) starts at slot $(((fin / per + 1) * per)), in ~$((((fin / per + 1) * per - fin) * secs / 3600)) h"
  # 2 h: the periodic update (gno.relayer.update_interval_seconds) plus finality's ~13 min.
  (((fin - slot) * secs <= 7200)) || { echo "        BEHIND by more than 2 h"; ok=1; }

  gh=$(curl -sf -m 20 "$GNO_RPC/status" | jq -er '.result.sync_info.latest_block_height | tonumber')
  h=$(cast abi-decode 'f()((string,(uint8,uint8),(uint64,uint64),uint32,uint32,bool,uint32))' \
    "$(cast call --rpc-url "$ETH_RPC" "$sc" 'getClientState()(bytes)')" | sed -n 's/.*), ([0-9]*, \([0-9]*\).*/\1/p')
  snap=$(cast call --rpc-url "$ETH_RPC" "$sc" 'getPinnedSnapshot()(uint64,uint128)' | head -1 | sed 's/ .*//')
  echo "sepolia spectre client $ec ($sc): $GNO_NAME height $h, pinned validator set of height $snap; $GNO_NAME at $gh, client $(((gh - h) * 37 / 600)) min behind (~3.7 s blocks)"
  (((gh - h) * 37 / 10 <= 7200)) || { echo "        BEHIND by more than 2 h"; ok=1; }

  daemons_status | grep -E '^(proverd|gno-to-eth|eth-to-gno):' | sed 's/^/relayer /' || true
  for log in gno-to-eth/proverd gno-to-eth/relayer eth-to-gno/relayer; do daemon_alive "$DIR/$log.pid" || ok=1; done
  echo "last relayer transactions (gas):"
  grep -h 'SendEthTx\] Tx .* confirmed' "$LOG_DIR/gno-to-eth.log" 2>/dev/null | tail -5 | sed -E 's/.*"ts":([0-9]+)[^"]*.*"msg":"\[SendEthTx\] ([^"]*)".*/  sepolia @\1 \2/' || true
  grep -h 'gno dest: tx ' "$LOG_DIR/eth-to-gno.log" 2>/dev/null | tail -5 | sed "s/^/  $GNO_NAME /" || true

  # Packets still committed on their source chain; stuck when already committed 30 min ago.
  n=$(gno_query vm/qeval "$(rec .gno.realms.router).nextSeqSend[\"$gc\"]" | sed -n 's/^(\([0-9]*\) uint64)$/\1/p')
  for ((seq = (${n:-1} > 50 ? n - 50 : 1); seq < ${n:-1}; seq++)); do
    [ -n "$(gno_commitment "$gc" "$seq")" ] || continue
    if [ -n "$(gno_commitment "$gc" "$seq" "$((gh - 500))")" ]; then
      echo "STUCK   $GNO_NAME send $gc/$seq: committed for more than 30 min"; stuck=1
    else
      echo "pending $GNO_NAME send $gc/$seq"
    fi
  done
  topic=$(cast keccak 'SendPacket(string,uint256,(uint64,string,string,uint64,(string,string,string,string,bytes)[]))')
  eh=$(cast block-number --rpc-url "$ETH_RPC")
  for ((blk = $(rec .ethereum.first_block); blk <= eh; blk += 50000)); do
    sent+=$(cast logs --json --rpc-url "$ETH_RPC" --address "$(rec .ethereum.contracts.ics26Router)" \
      --from-block "$blk" --to-block "$((blk + 49999 < eh ? blk + 49999 : eh))" \
      "$topic" "$(cast keccak "$ec")" |
      jq -r '.[] | "\(.topics[2]) \(.blockNumber)"')$'\n'
  done
  while read -r seq blk; do
    [ -n "$seq" ] || continue
    seq=$((seq)) blk=$((blk))
    [ "$(cast call --rpc-url "$ETH_RPC" "$(rec .ethereum.contracts.ics26Router)" 'getCommitment(bytes32)(bytes32)' \
      "$(cast keccak "$(cast concat-hex "$(cast from-utf8 "$ec")" 0x01 "$(printf '0x%016x' "$seq")")")")" != \
      0x0000000000000000000000000000000000000000000000000000000000000000 ] || continue
    if (((eh - blk) * 12 > 1800 + 1200)); then # + Sepolia finality (~20 min)
      echo "STUCK   sepolia send $ec/$seq: committed since block $blk ($(((eh - blk) * 12 / 60)) min)"; stuck=1
    else
      echo "pending sepolia send $ec/$seq (block $blk)"
    fi
  done <<<"$sent"
  ((stuck == 0)) && echo "no stuck packet" || ok=1
  return $ok
}

# The Sepolia relayer holds RELAYER_ROLE (id 1) in the AccessManager, granted by the deployer (the
# admin) when missing: mainnet's own relayer on the testnet's router. A no-op where deploy-eth granted it.
eth_relayer_role() {
  local am rel
  am=$(rec .ethereum.contracts.accessManager) rel=$(eth_addr relayer)
  [ "$(ethcall "$am" 'hasRole(uint64,address)(bool,uint32)' 1 "$rel" | head -1)" != true ] || return 0
  log "ethereum: deployer grants RELAYER_ROLE to relayer $rel"
  eth_send deployer "$am" 'grantRole(uint64,address,uint32)' 1 "$rel" 0
  [ "$(ethcall "$am" 'hasRole(uint64,address)(bool,uint32)' 1 "$rel" | head -1)" = true ] || die "relayer $rel still lacks RELAYER_ROLE"
}

# A relay attempt by a key outside the allow-list is refused: UpdateClient simulated (never sent) by
# `user`, then by `relayer` (which must get past the allow-list and fail later, on the junk message).
cmd_allowlist_check() {
  need gnokey jq
  local gc out bad=0
  gc=$(rec .gno.clients.ethereum)
  [ -n "$gc" ] || die "no gno.clients.ethereum in $PROFILE"
  echo "allowed relayers of $gc: $(gno_query vm/qeval "$(rec .gno.realms.router).AllowedRelayers(\"$gc\")")"
  for key in user relayer; do
    out=$(gno_password | gnokey maketx call -pkgpath "$(rec .gno.realms.router)" -func UpdateClient -args "$gc" -args AA== \
      -gas-wanted 50000000 -gas-fee 1ugnot -simulate only -broadcast -chainid "$GNO_CHAIN" -remote "$GNO_REMOTE" \
      -home "$GNOKEY_HOME" -insecure-password-stdin "$key" 2>&1) || true
    if grep -q "is not allowed for client $gc" <<<"$out"; then
      echo "$key ($(key_field .gno "$key" address)): refused by the allow-list"
      [ "$key" = user ] || bad=1
    else
      echo "$key ($(key_field .gno "$key" address)): past the allow-list, then: $(sed -n 's/^Data: //p' <<<"$out" | head -1)"
      [ "$key" = relayer ] || bad=1
    fi
  done
  ((bad == 0)) || die "allow-list check failed"
}

case "${1:-}" in keys | funding | "") ;; *) source "$(dirname "$0")/gno-to-eth.sh" ;; esac
case "${1:-}" in
  keys) cmd_keys ;;
  funding) cmd_funding ;;
  deploy-eth) cmd_deploy_eth ;;
  verify-eth) cmd_verify_eth ;;
  fund) cmd_fund ;;
  faucet) cmd_faucet ;;
  retire) cmd_retire "${2:-}" ;;
  register) cmd_register "${2:-}" ;;
  sweep) shift; cmd_sweep "$@" ;;
  clients) [ "${2:-}" != --new ] || export NEW_PAIR=1; eth_relayer_role && "$REPO/devnet/eth-to-gno.sh" setup ;;
  start) "$REPO/devnet/gno-to-eth.sh" start && "$REPO/devnet/eth-to-gno.sh" start ;;
  stop) "$REPO/devnet/eth-to-gno.sh" stop && "$REPO/devnet/gno-to-eth.sh" stop ;;
  status) cmd_testnet_status ;;
  allowlist-check) cmd_allowlist_check ;;
  *) echo "usage: $0 keys|funding|deploy-eth|verify-eth|fund|faucet|retire NAMESPACE|register NAME|clients [--new]|start|stop|status|allowlist-check|sweep [--execute] [--eth-sink ADDR] [--gno-sink ADDR]" >&2; exit 2 ;;
esac
