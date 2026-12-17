#!/usr/bin/env bash
# The whole stack in one command (`make up|status|down` at the repository root):
#
#   devnet/stack.sh up      both devnets, both transfer paths (setup), proverd and both relayers, the
#                           signer server and the web app (production build, `vite preview`), all
#                           supervised; prints the app URL and each component's health. A no-op on a
#                           running stack. Recreates the devnets when their state is stale (after a
#                           reboot: gno validators down, a chain not advancing).
#   devnet/stack.sh status  each component's health (exit 1 if anything is down)
#   devnet/stack.sh down    stops everything up started and deletes the chains (devnet.sh down)
#
# Environment: PROVE_LOCK (default /tmp/prove.lock), UI_PORT (37173), SIGNER_PORT (37180), and the
# devnet scripts' variables (SPECTRE_NETWORK, SPECTRE_DEVNET_DIR, SPECTRE_REPO, ...). The stack is the
# local devnets': it runs with the devnet profile only (SPECTRE_NETWORK unset or devnet).
source "$(dirname "$0")/devnet.sh"

UI=$REPO/ui
export UI_PORT=${UI_PORT:-37173} SIGNER_PORT=${SIGNER_PORT:-37180} PROVE_LOCK=${PROVE_LOCK:-/tmp/prove.lock}
APP=http://127.0.0.1:$UI_PORT

# Under WSL mirrored networking a connect to a closed loopback port hangs instead of being refused.
http_ok() { curl -sf -o /dev/null --connect-timeout 2 -m 5 "$1"; }

# Both chains produce blocks: each height rises within 30 s (Ethereum: 6 s slots).
advancing() {
  local g e deadline=$((SECONDS + 30))
  g=$(gno_height 2>/dev/null) && e=$(eth_height 2>/dev/null) || return 1
  until (($(gno_height 2>/dev/null || echo 0) > g)) && (($(eth_height 2>/dev/null || echo 0) > e)); do
    ((SECONDS < deadline)) || return 1
    sleep 2
  done
}

# Devnet state exists but cannot be resumed as is: a gno validator is down (a reboot kills them;
# Teku then also finds its keystore .lock files) or a chain does not advance.
stale() {
  [ -f "$DIR/gno/genesis.json" ] || [ -d "$DIR/ethereum" ] || return 1
  local i
  for i in $(seq 0 $((GNO_VALIDATORS - 1))); do gno_pid_alive "$DIR/gno/val$i" || return 0; done
  ! advancing
}

relayer_configs() { cksum "$DIR"/{gno-to-eth,eth-to-gno}/relayer.json 2>/dev/null || true; }

stop_daemons() {
  daemon_stop app "$DIR/ui/app.pid"
  daemon_stop signer "$DIR/ui/signer.pid"
  "$REPO/devnet/eth-to-gno.sh" stop
  "$REPO/devnet/gno-to-eth.sh" stop
}

ui_start() {
  (
    cd "$UI"
    [ -d node_modules ] || npm ci >&2
    if [ ! -f dist/index.html ] || [ -n "$(find src index.html vite.config.ts package.json -newer dist/index.html | head -1)" ]; then
      npm run build >&2
    fi
    daemon_start signer "$DIR/ui/signer.pid" node server/signer.ts
    daemon_start app "$DIR/ui/app.pid" node node_modules/vite/bin/vite.js preview
  )
  local deadline=$((SECONDS + 120))
  until http_ok "$APP/api/config"; do # the app's proxy to the signer: both are up
    ((SECONDS < deadline)) || die "app not ready after 120 s (see $LOG_DIR/signer.log, $LOG_DIR/app.log)"
    sleep 2
  done
}

cmd_stack_status() {
  local ok=0
  cmd_status || ok=1
  if http_ok "$APP/"; then echo "app $APP: ok"; else echo "app $APP: unreachable"; ok=1; fi
  if http_ok "http://127.0.0.1:$SIGNER_PORT/api/config"; then echo "signer api: ok"; else echo "signer api: unreachable"; ok=1; fi
  local d
  for d in "${DAEMONS[@]}"; do daemon_alive "$DIR/${d#*:}.pid" || ok=1; done
  return $ok
}

cmd_stack_up() {
  mkdir -p "$DIR"
  exec 8>"$DIR/.stack.lock"
  flock -n 8 || die "another stack.sh holds $DIR/.stack.lock"
  local started=$SECONDS
  if stale; then
    log "devnet state is stale (validator down or a chain not advancing): recreating it"
    stop_daemons
    "$REPO/devnet/devnet.sh" down
  fi
  local d all=1
  for d in "${DAEMONS[@]}"; do daemon_alive "$DIR/${d#*:}.pid" || all=0; done
  if ((all)) && [ -f "$PROFILE" ] && http_ok "$APP/api/config"; then
    log "stack already up"
  else
    "$REPO/devnet/devnet.sh" up
    local before
    before=$(relayer_configs)
    "$REPO/devnet/gno-to-eth.sh" setup
    "$REPO/devnet/eth-to-gno.sh" setup
    # A new client pair (setup found the old one too far behind): restart what read the old one.
    [ "$before" = "$(relayer_configs)" ] || stop_daemons
    "$REPO/devnet/gno-to-eth.sh" start
    "$REPO/devnet/eth-to-gno.sh" start
    ui_start
    log "stack up in $((SECONDS - started)) s"
  fi
  cmd_stack_status || true
  echo "app: $APP"
}

cmd_stack_down() {
  mkdir -p "$DIR"
  exec 8>"$DIR/.stack.lock"
  flock -n 8 || die "another stack.sh holds $DIR/.stack.lock"
  stop_daemons
  "$REPO/devnet/devnet.sh" down
}

[ "$SPECTRE_NETWORK" = devnet ] || die "the stack runs the local devnets; SPECTRE_NETWORK is $SPECTRE_NETWORK"
case "${1:-}" in
  up) cmd_stack_up ;;
  status) cmd_stack_status ;;
  down) cmd_stack_down ;;
  *) echo "usage: $0 up|status|down" >&2; exit 2 ;;
esac
