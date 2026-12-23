# Devnet harness

One shared devnet per machine (spec § I5): a gno devnet with 4 ed25519 validators and the
Ethereum devnet from tmp-examples (minimal preset, sync committee of 4; reduced to geth, one
Teku beacon node and the Teku validator client), with Spectre's
Ethereum contracts deployed and one network profile (the devnet's) that every track reads.

Most people want `make up` at the repository root (`devnet/stack.sh`): it runs every step below,
starts the supervised daemons and serves the web app (top README). This page is what it composes.

```sh
devnet/devnet.sh up       # start or resume, deploy, write the devnet profile; exits once both chains produce blocks
devnet/devnet.sh status   # profile path, process/container state, heights; exit 1 if anything is down
devnet/devnet.sh down     # stop both chains and delete their state and the profile
cd e2e && go test ./...   # seam 1: boots the devnet (up), reads the profile, queries both chains
```

**Gloas (opt-in).** `ETH_GLOAS_FORK_EPOCH=26 devnet/devnet.sh up` (or `make up`) creates the
Ethereum devnet with its Gloas fork (Amsterdam on geth) at that epoch (an epoch is 48 s;
the client is created at slot 64 and `make up` is done around epoch 17, so 26, about 21 min after genesis,
leaves a few transfers before the fork). It applies to a new devnet only (`down` first): `up`
with the variable set refuses a devnet scheduled otherwise, and `status` prints the scheduled epoch.
Teku 26.9.1 and geth v1.17.7 support Gloas. The genesis generator 6.0.5 misses two things the harness
adds: `PAYLOAD_DUE_BPS: 5000` (Teku refuses the config without it) and the EIP-8282 builder deposit
and exit system contracts (`ethereum/gloas-alloc.json`, bytecode from geth v1.17.7; without them geth
cannot build an Amsterdam payload and every Gloas block is empty). Expect one hiccup at the fork:
the execution head apparently moved back once at the fork boundary, so a transaction sent then may be
dropped (one e2e run failed on that, see testnet ticket 01). `scripts/capture-ethclient-chain.py capture` reads the
Ethereum client's message chain from such a devnet into a gno test fixture.

`up` is idempotent and safe to run when the devnet is already up. It is shared: run `status`
first, never run `down` on a devnet someone else is using, and deploy your realms/contracts
under your own names.

To serialise runs with a lock, use `flock -o LOCK <cmd>`. Without `-o`, `flock` passes its lock
fd to the command, and every long-lived child (gno validators, proverd, relayers) would keep the
lock after the command exits. The scripts also close fds 3–9 for every daemon they start.

Requirements: gno **v1.9.0** (what Onyx runs) checked out at `../gno-v1.9.0` (`GNOROOT`) with
`gnoland`, `gnokey`, `gnogenesis` and `gno` built into its own `bin/`. The scripts (and the Go
e2e and the UI's signer, which take `PATH` from `devnet/devnet.sh`) put `$GNOROOT/bin` first on `PATH`, so `GNOROOT` alone picks the gno version (`up` refuses a
`gnoland`/`gnokey`/`gnogenesis` from anywhere else); nothing goes to `~/go/bin`:

```sh
git clone --depth 1 --branch v1.9.0 https://github.com/gnolang/gno.git ../gno-v1.9.0   # fc88fda0
cd ../gno-v1.9.0 && export GOBIN=$PWD/bin
make -C gno.land install.gnoland install.gnokey && make -C gnovm install
(cd contribs/gnogenesis && go install .)
```

Also docker compose, `jq`, `curl`, Foundry (`forge`, `cast`; tested with 1.8.5), `bun`, `go`,
`git`, and the sibling checkouts `../fast-ibc-gno` (Spectre, `SPECTRE_REPO`, ref
`SPECTRE_REF=gno`) and `../prover` (`PROVER_REPO`). v1.9 makes secp256k1 validator keys by default
and admits them in a new genesis; `up` makes ed25519 keys and limits the genesis to ed25519
(`consensus_params.Validator`, as on Onyx), the only kind Spectre's prover proves.

## Local stack: `make up` in detail

Moved from the top-level README. Sibling checkouts and tools: README § Develop.

### One command (`make up`, `make status`, `make down`)

`make` runs `devnet/stack.sh`, which composes the harness steps below:

| Target | Does |
|---|---|
| `make up` | `devnet.sh up`, `gno-to-eth.sh setup`, `eth-to-gno.sh setup`, `gno-to-eth.sh start` (proverd + relayer), `eth-to-gno.sh start`, then the web app: `npm ci` (first time), `npm run build` (when sources changed), the signer server and `vite preview` of the build, both under the same supervisor as the relayers. Ends with `make status` and the app URL |
| `make status` | chains (validators, heights, containers), the five supervised daemons, the app and the signer API; every probe has a connect timeout; exit 1 if anything is down |
| `make down` | stops the app, signer, relayers and proverd, then `devnet.sh down` (stops the gno validators and compose project `spectre-gno-eth` only, deletes both chains' state and the devnet profile) |

`up` on a running stack checks it and changes nothing (2–8 s: it waits until both chains have
advanced). From nothing it takes 15–17 min (measured 891 s, 892 s and 1019 s): a few minutes for the
devnets, ~10 min waiting for the fresh Ethereum chain's first usable checkpoint (sync committee
period 2) before the client pair exists, then the relayers and the app. Partial
stacks are completed: a stopped daemon is started again, and a relayer whose client pair setup had
to replace is restarted. After a reboot (gno validators gone, Teku's keystore `.lock` files left
behind, Ethereum not advancing, stale pid files) `up` finds the devnet stale and recreates it: a
devnet is stale when its state exists but a gno validator is not running or either chain does not
advance within 30 s. Pid files count only when their process is still the one started (a gnoland or
a supervisor loop), so a pid reused after a reboot is never taken for ours or killed.

`PROVE_LOCK` (default `/tmp/prove.lock`) serializes the Groth16 proofs. Logs: `~/.spectre-gno-devnet/logs/`
(`proverd`, `gno-to-eth`, `eth-to-gno`, `signer`, `app`). A recreated devnet starts with new chains:
reload the page; the app's transfer history is read from the chains (its local-storage scan cache is
dropped when a chain's first block differs).

| Port (127.0.0.1) | Service |
|---|---|
| 37173 | web app (`UI_PORT`), proxies `/api` and `/rpc` to the signer |
| 37180 | signer server (`SIGNER_PORT`) |
| 37072 | proverd (`PROVER_PORT`) |
| 27657–27660, 27670–27673 | gno RPC, p2p of val0–val3 |
| 28545, 25051 | Ethereum execution RPC, beacon API |

All outside the ranges Windows reserves under WSL mirrored networking (49727–49826, 50000–50359,
65044–65143 here; `netsh.exe int ipv4 show excludedportrange protocol=tcp`).

### Step by step

```sh
export GOMAXPROCS=4 GOFLAGS=-p=2 GOMEMLIMIT=3GiB   # the machine is shared; keep builds small
export PROVE_LOCK=/tmp/prove.lock                  # serializes Groth16 proofs machine-wide (flock)

devnet/devnet.sh up            # both devnets, Spectre's contracts, ~/.spectre-gno-devnet/profile.json (~4.5 min fresh, ~9 s if up)
devnet/gno-to-eth.sh setup     # gno realms, tm2 SpectreClient modules, relayer build
devnet/eth-to-gno.sh setup     # Ethereum client of gno + its SpectreClient counterparty (the client pair)
devnet/gno-to-eth.sh start     # proverd + gno->eth relayer, supervised (restart on exit)
devnet/eth-to-gno.sh start     # eth->gno relayer with its in-process prover, supervised
devnet/devnet.sh status        # chains + daemons; logs in ~/.spectre-gno-devnet/logs

# the acceptance test runs setup and start itself (and stops what it started)
cd e2e && go test -count=1 -v -run TestBridgeAcceptance -timeout 30m .
# timeouts: one transfer each way expires while its relayer is stopped and is refunded
cd e2e && go test -count=1 -v -run TestTimeoutRefund -timeout 30m .
# durable relayers: SIGKILL both relayers with packets in flight, each packet settles exactly once
cd e2e && go test -count=1 -v -run TestRelayerRestart -timeout 30m .
# faucet tokens (fresh accounts claim, a second claim is refused) and the GRC20 gno -> Ethereum, an
# error ack refunded, the voucher back
cd e2e && go test -count=1 -v -run 'TestFaucets|TestGRC20Transfer' -timeout 30m .
# the whole suite: devnet checks, each direction alone, the acceptance test, timeouts, restarts, GRC20
cd e2e && go test -count=1 -v -timeout 90m ./...
# seam 2, the browser: Playwright drives the app the stack serves (starts any relayer that is down)
cd ui && npm run e2e:install   # once: chromium (and NSS on Ubuntu) into ui/node_modules
cd ui && npm run e2e

devnet/gno-to-eth.sh stop; devnet/eth-to-gno.sh stop
devnet/devnet.sh down          # deletes both chains' state and the devnet profile
```

`TestBridgeAcceptance` sends ugnot gno → Ethereum and an ERC20 Ethereum → gno, plus one transfer
each way to a receiver that is not an address on the other chain; sends both vouchers back home
once they exist; and waits until every packet commitment is cleared on its sender chain. It then
checks that every balance is back where it started (escrows, vouchers, the ERC20 sender) and that
the returned ugnot reached its gno receiver. Ethereum finality dominates its runtime: 7.5–9 min on
a running devnet (about 1 min setup, 6–7.5 min from the sends until every acknowledgement is
back), about 17 min right after `devnet.sh up` (setup waits ~10 min for the fresh Ethereum chain to
reach sync committee period 2 before it can create the client pair). Run the e2e suites one at a time
(`flock -o <lock>` around each): they share the test accounts and the relayers. Fast loops:
`cd gno && gno test ./p/spectre/... ./r/spectre/...` (realms on captured fixtures) and, in
Spectre, `forge test --match-path 'test/light-clients/spectre/*'` and
`cd relayer && go test ./chain/gno/ ./cmd/...`.

### Runtimes

Measured in the MVP acceptance run (M09): `make down`, `make up` from nothing, then both seams once
each on that stack, relayers running under the stack's supervisor.

| Step | Time |
|---|---|
| `make down` | 7 s |
| `make up` from nothing | 891 s (~10 min of it waiting for Ethereum sync committee period 2) |
| Go e2e, whole suite (`go test ./...` in `e2e/`) | 1413 s (~24 min; `go test` reports it, includes the suite's `devnet.sh up` check) |
| `TestBridgeAcceptance` | 435 s (sends to every ack back: 6m32s) |
| `TestRelayerRestart` | 414 s (each SIGKILL restarted in 1.5 s; settled 5m45s after the sends) |
| `TestTimeoutRefund` | 315 s (gno → Ethereum 197 s, Ethereum → gno 102 s) |
| `TestEthereumToGnoTransfer` / `TestGnoToEthereumTransfer` | 198 s / 36 s |
| devnet checks (`TestGnoDevnet`, `TestEthereumDevnet`, `TestEthereumLightClient`) | 7 s |
| Playwright, whole suite (`npm run e2e` in `ui/`) | 14.9 min, 4 passed |
| `journey.spec.ts` (the guided demo path, history after reload and in a fresh profile) | 6.1 min |
| `eth-to-gno.spec.ts` (refusals, error ack refunded, both return trips) / `gno-to-eth.spec.ts` / `balances-faucet.spec.ts` | 6.2 min / 2.5 min / 11 s |
| unit: `npm test` (ui) / `gno test` (realms) / relayer `go test` / forge (Spectre light clients) | 1 s / 12 s / 143 s / 55 s (cached build) |

### Resources

| Component | Memory |
|---|---|
| 4 gnoland validators | ~3 GB together |
| Ethereum devnet (geth, one Teku beacon node, Teku validator client) | ~760 MiB |
| proverd (N=4 keys loaded; a proof ~7 s) | ~0.6–0.8 GB idle, 2.6 GB peak measured |
| relayer-ethgno (in-process step/committee-keys prover; a proof ~1–2 s) | 3.1 GB peak measured |
| signer server + `vite preview` (the app) | ~120 MiB each |
| setup cache on disk | ~1.4 GB (`../.spectre-gno-cache`) |

With `PROVE_LOCK` set only one Groth16 proof runs at a time; `gno-to-eth.sh start` and each
in-process proof also wait for 5 GB of available memory. Plan for about 8 GB free (beyond the
chains) while both relayers run. Never compile or prove the
circuits at committee or bucket size 64 or more on a laptop.

## State and ports

All state lives in `$SPECTRE_DEVNET_DIR` (default `~/.spectre-gno-devnet`):

| Path | What |
|---|---|
| `profile.json` | the devnet's network profile (below) |
| `keys/` | owner-only files of the Ethereum test keys the profile points to |
| `gno/genesis.json`, `gno/val{0..3}/` | gno genesis, node data dirs (`node.log`, `pid`, `secrets/`, `config/`) |
| `gno/gnokey/` | gnokey home with the test keys `deployer`, `relayer`, `user` (empty password) |
| `ethereum/` | copy of `devnet/ethereum` plus its generated genesis `out-alpha/` |
| `build/spectre/` | `git archive` of Spectre at `SPECTRE_REF` with npm deps and the N=4 verifier; kept by `down` |

All ports listen on 127.0.0.1:

| Port | Service |
|---|---|
| 27657–27660 | gno RPC of val0–val3 (27657 is the profile's `gno.rpc`) |
| 27670–27673 | gno p2p of val0–val3 |
| 28545 | Ethereum execution RPC (geth) |
| 25051 | Ethereum beacon REST API (Teku `teku0`, with the light-client endpoints) |

gno chain id `spectre-gno-devnet`, 1 s commit timeout, equal voting power 1 (3 of 4 signers are
more than 2/3). Ethereum chain id `3151908`, 6 s slots, compose project `spectre-gno-eth`.
Memory: the 4 gnoland processes use about 3 GB together, the Ethereum containers about 760 MiB.

## Network profile (`profile.json`, version 2)

One profile per network says where everything is: chain ids, endpoints, the gno namespace and
package list, realm paths, contract addresses, client ids, and the **paths** of the keys and the
setup cache. It never holds a secret. Every component reads the active one: the harness scripts
(and the relayer configs they write), the e2e Go tests, the signer server (and so the web app's
config) and the Playwright helpers. It replaces the deployment record (`deployment.json`, version 1).

**Choosing the profile.** `SPECTRE_NETWORK` (environment, or `make up SPECTRE_NETWORK=…`), default
`devnet`:

| Network | Profile | Written by |
|---|---|---|
| `devnet` | `$SPECTRE_DEVNET_DIR/profile.json` (default `~/.spectre-gno-devnet`) | `devnet.sh up`, then the path scripts' `setup`; deleted by `down` |
| `testnet` (Onyx ⇄ Sepolia) | `networks/testnet.json` in this repository (committed) | by hand for the static values; the testnet deploy commands (testnet tickets 04, 05, 07) fill in the rest |
| `mainnet` (gno.land mainnet `gnoland-1` ⇄ Sepolia) | `networks/mainnet.json` (committed) | as testnet; it reuses the testnet's Sepolia contracts (§ gno.land mainnet ⇄ Sepolia) |

`SPECTRE_PROFILE=<file>` names a profile file directly (the network is still `SPECTRE_NETWORK`).
The local stack (`make up|status|down`, `devnet.sh up|status|down`) runs with the devnet profile only.

```jsonc
{
  "version": 2,
  "network": "devnet",
  "gno": {
    "chain_id": "spectre-gno-devnet",
    "rpc": "http://127.0.0.1:27657",       // gnokey -remote: http:// becomes tcp://; Onyx: https://…:443
    "indexer": null,                       // tx-indexer GraphQL query URL (Onyx: https://indexer.onyx.testnets.gno.land/graphql/query; /graphql is its playground page); none on the devnet
    // testnet only, read by the web app (ui/server/testnet.ts; absent on the devnet):
    //   "explorer": "https://onyx.testnets.gno.land"   gnoweb: steps link to $search&q=tx:<hash> / block:<height>
    //   "faucet": "https://faucet.gno.land"            the faucet button becomes this link
    "namespace": "",                       // "" = gno.land/{p,r}/spectre/…; "<ns>" = gno.land/{p,r}/<ns>/spectre/… (<ns> may have sub-paths: "g1…/v2"); null = not chosen yet (deploy refuses)
    "packages": ["p/spectre/ibc", "r/spectre/router", "r/spectre/testing/mocklc", "r/spectre/transfer",
                 "p/spectre/ethgroth16", "p/spectre/ethclient", "r/spectre/ethclient", "r/spectre/faucetgrc20"],  // gno/ dirs, deploy order
    "realms": {},                          // role -> deployed path: router, transfer, mocklc, ethclient (testnet: mockgrc20)
    //   plus "transfer_address": the transfer realm's g1… address (the spender a GRC20 send approves; spec F4;
    //   gno-to-eth.sh derives it with gno's DerivePkgBech32Addr, devnet/pkgaddr)
    // optional (spec F4, read by the web app, ui/server/intents.ts; absent: no GRC20 faucet in the app;
    // gno-to-eth.sh writes it when gno.packages has r/spectre/faucetgrc20):
    //   "faucet_token": { "path": "<GRC20 realm>", "key": "<path>.<SYMBOL>" (grc20reg key = ICS20 denom), "symbol": "SGT", "decimals": 6 }
    "deployed": [],                        // every deployed package path, in deploy order (written with realms)
    "validators": [{ "name": "val0", "address": "g1…", "pub_key": "gpub1…", "power": 1, "rpc": "http://127.0.0.1:27657" }, …],  // devnet only
    "gnokey_home": "/home/…/.spectre-gno-devnet/gno/gnokey",
    "gnokey_password_file": null,          // null: empty password (devnet test keys); testnet: ~/.spectre-gno-testnet/gno.password
    "keys": [{ "name": "deployer", "address": "g1…" }, …],   // deployer, relayer, user: names in gnokey_home
    "clients": {},                         // name -> client id on gno, e.g. "ethereum": "spectre-1"
    // optional (testnet.sh funding/fund targets per key, GNOT; defaults 150/60/40): "funding": { "deployer": 35, "relayer": 20, "user": 5 }
    // optional: "relayer": { "gas_limit": 600000000, "gas_fee": "1200000ugnot", "update_interval_seconds": 1800 }
    //   relayer-ethgno's gno txs: gas cap, fee at that cap (each tx pays it scaled to its simulated gas),
    //   and how often it advances the Ethereum client without packets (unset/0: only packets do);
    //   defaults 300000000 / 10000000ugnot / 0 (the devnet's)
  },
  "ethereum": {
    "chain_id": 3151908,
    "rpc": "http://127.0.0.1:28545",
    "beacon_rpc": "http://127.0.0.1:25051",  // must serve the light-client endpoints
    // optional: "ws_rpc": websocket of the execution node (relayer-ethgno's subscriber; default rpc),
    //   "beacon_rpc_check": a second beacon API the Ethereum client's checkpoint is checked against
    //   before eth-to-gno.sh creates it (testnet: publicnode),
    //   "relayer": { "gas_limit": 16000000, "update_interval_seconds": 1800, "clock_drift": 120 }: the
    //   gno -> Ethereum relayer's ETH_GAS_LIMIT (a cap: the node runs each tx in a preflight eth_call and
    //   charges the gas used), how often it advances the SpectreClient without packets (unset/0: never)
    //   and the clock drift (s) a new SpectreClient is created with: the oldest header age an update
    //   may land at (ProofIsTooOld), fixed at creation; unset: Spectre's 30 s, too tight for Sepolia
    "sync_committee_size": 4,
    // optional (spec F4, read by the web app; absent: no ERC20 faucet in the app; devnet: E2ETestDeploy's faucetErc20):
    //   "faucet_token": { "address": "0x…", "symbol": "SPT", "decimals": 18 }
    // testnet only, read by the web app: "explorer": "https://sepolia.etherscan.io" (/tx/, /block/),
    //   "faucet": "<a Sepolia faucet page>", "first_block": <the ICS26Router's deploy block> (history scans start there; the Sepolia deploy writes it)
    "contracts": {   // E2ETestDeploy's output plus groth16VerifierN4 (and the path scripts' entries)
      "ics26Router": "0x…", "ics20Transfer": "0x…", "erc20": "0x…", "faucetErc20": "0x…",
      "signatureVerifier": "0x…", "groth16VerifierN4": "0x…",
      "membership": "0x…", "updateClient": "0x…", "misbehaviour": "0x…",
      "clientMigrationProposer": "0x…", "clientMigrationExecutor": "0x…"
    },  // testnet (TestnetDeploy): no membership/updateClient/misbehaviour (the tm2* entries are the modules),
        //   plus groth16VerifierN8, groth16VerifierN16, accessManager; erc20 is the faucet token SPT on testnet
    "spectre_commit": "adc51026…",  // fast-ibc-gno commit the contracts were built from
    "keys": [{ "name": "deployer", "address": "0x…", "private_key_file": "/home/…/.spectre-gno-devnet/keys/eth-deployer.key" }, …], // deployer, user
    // testnet: { "name", "address", "keystore": "~/.spectre-gno-testnet/eth/sepolia-<name>.json", "password_file": "~/.spectre-gno-testnet/eth.password" }; deployer, relayer, user
    "clients": {},  // name -> client id on Ethereum, e.g. "gno": "gnoland-1"
    // optional: "client_prefix": "gnoland1": the SpectreClient of gno client spectre-<n> is <prefix>-<n> (default gnoland);
    //   mainnet's, since the Sepolia router it shares with the testnet already has Onyx's gnoland-0
    // optional: "funding": { "deployer": 0.3, "relayer": 0.1, "user": 0.05 } (ETH; as gno.funding)
  },
  "setup_cache": {
    "eth_groth16": "/home/…/zk-bridge/.spectre-gno-cache/eth-groth16",  // relayer-ethgno's GROTH16_CACHE_DIR
    "tmp_circuits_ethereum": null,     // tmp-circuits ethereum module to build relayer-ethgno against (null: tmp-examples', committee 4)
    "prover_bin": "/home/…/zk-bridge/prover/bin"                       // proverd's PROVER_BIN_DIR (n{N}/ buckets)
  }
}
```

- **Paths.** Absolute, `~/…` (the home directory) or relative to the repository root, so a
  committed profile (testnet) works on another machine with the same layout. The devnet writes
  absolute paths.
- **Secrets** are files the profile points to, never values. Devnet: gnokey home with empty
  passwords, and one owner-only file per Ethereum key under `$SPECTRE_DEVNET_DIR/keys/` (all test
  keys, see below). Testnet: an encrypted gnokey home with `gnokey_password_file`, and Ethereum
  keystores (`keystore` + `password_file` in place of `private_key_file`), all written by
  `devnet/testnet.sh keys` (§ Testnet operations). The relayers read a keystore themselves:
  `eth_signer NAME cmd…` (devnet.sh) gives them `ETH_KEYSTORE` and `ETH_KEYSTORE_PASSWORD_FILE`
  (paths), relayer-ethgno gets the gnokey password file as `gno_key_password_file` in its config.
  bash `eth_key`, Go `EthKey` and TS `ethPrivateKey` decrypt a keystore when a raw key is needed
  (the password goes to `cast` in its environment, never as an argument).
- **Namespace and packages.** `gno-to-eth.sh setup` deploys `gno.packages` in order, each from a
  staged copy of `gno/<dir>`: no `_test.gno`/`_filetest.gno` files, and every
  `gno.land/{p,r}/spectre/` path in the code and `gnomod.toml` moved under the namespace
  (`gno.land/r/spectre/router` → `gno.land/r/<ns>/spectre/router`). Staging refuses a package that
  still names an unmoved path or names a sibling not deployed before it. The Ethereum client realm
  is chosen here: the devnet lists `r/spectre/ethclient` (committee 4, `p/spectre/ethgroth16`), the
  testnet `r/spectre/ethclient/v2` (committee 512, `p/spectre/ethgroth16/v2`), and never `mocklc`.
  The router's same-namespace rule keys on its own path, so the namespaced realms register as on the devnet.
  Dry run, no chain needed: `SPECTRE_NETWORK=testnet GNO_NAMESPACE=g1… devnet/gno-to-eth.sh stage`
  prints each package path with its staged directory (`STAGE_DIR`, default a temp dir) and runs
  `$GNOROOT/bin/gno lint` over the staged tree.
- `realms`, `clients` (both chains) and `contracts` are open maps: later tickets add entries
  and never change existing fields. Append with jq and an atomic rename, e.g.
  `jq '.gno.clients.ethereum = "spectre-1"' profile.json >profile.json.tmp && mv profile.json.tmp profile.json`.
  `up` keeps `gno.realms` and `gno.clients` when it rewrites the devnet profile.
- The devnet profile is rewritten only when the Ethereum contracts are missing (fresh devnet, or the
  router has no code). `down` also deletes a version-1 `deployment.json` left by an older checkout.
- Devnet keys: gno keys are HD indexes 0–2 of gnoland's well-known test1 mnemonic, each funded
  with 10 000 000 GNOT at genesis. Ethereum keys are premine accounts 0–1 of the devnet mnemonic.
  The Ethereum `deployer` holds every ICS26 role E2ETestDeploy grants (admin, relayer): relay to
  Ethereum with it.
- Environment variables still override single values (`PROVER_BIN_DIR`, `GROTH16_CACHE_DIR`,
  `TMP_CIRCUITS_ETHEREUM`, `ETHCLIENT_REALM`, `GNO_NAMESPACE`); without them the profile decides.

## Testnet operations (Onyx ⇄ Sepolia)

The testnet profile is `networks/testnet.json` (committed). Its secrets live in one owner-only
directory outside every repository, `~/.spectre-gno-testnet/` (`SPECTRE_TESTNET_SECRETS`; directory
700, files 600); the profile holds only addresses and paths.

```sh
devnet/testnet.sh keys                             # idempotent; never overwrites a key
devnet/testnet.sh funding                          # address, balance, target, missing per key (public data); exit 1 while short
SPECTRE_NETWORK=testnet devnet/gno-to-eth.sh deploy   # idempotent; the gno packages on Onyx
```

| File in `~/.spectre-gno-testnet/` | What |
|---|---|
| `gnokey/` | encrypted gnokey home: `deployer` (admin; its address is the gno namespace), `relayer`, `user` (automated tests) |
| `gno.password` | its password (random, 40 characters; one for the three keys) |
| `onyx-<key>.mnemonic` | each gno key's mnemonic: **back these up** |
| `eth/sepolia-<key>.json` | encrypted Ethereum keystores (JSON v3, `cast wallet new`): `deployer` (admin), `relayer`, `user` |
| `eth.password` | their password: back it up with the keystores |

- **Secrets** never appear in the profile, a log or a process argument: gnokey gets its password on
  stdin, `cast` through `CAST_PASSWORD` (environment) or `--password-file`.
- **`keys`** creates only what is missing (a mnemonic file without its key is recovered, not
  replaced), writes `gno.{gnokey_home,gnokey_password_file,keys}` and `ethereum.keys`, and sets
  `gno.namespace` to the Onyx deployer's address when it is still `null`.
- **`funding`** targets: Onyx deployer 150 GNOT (the deploy cost 24.75 GNOT, almost all storage
  deposit), relayer 60, user 40; Sepolia deployer 0.3 ETH, relayer 0.2, user 0.05. Sepolia ETH comes
  from a faucet; Onyx GNOT from another Onyx key (`gnokey maketx send`) or the Onyx faucet. The
  targets are the initial funding: after the deploy the deployer shows as short by what it spent.
- **`deploy`** (`gno-to-eth.sh deploy`, any network) stages `gno.packages` under `gno.namespace`
  (no test files, § Network profile), and for each package in order: skips it when `vm/qpaths`
  lists it, else sends `addpkg` unless `vm/qinertpaths` lists it (deployed, waiting for gpao),
  then waits until it is active (Onyx's gpao enables a package in 30–45 s; it fails after 15 min).
  Every gnokey transaction of the path scripts is simulated first and sent with 1.3× the simulated
  gas (at most 3B, Onyx's block limit) and the fee `auth/gasprice` asks for (Onyx: 1 ugnot per
  1000 gas) plus 10%. It records `gno.deployed` and `gno.realms`.
- **Check** (read-only): `gnokey query vm/qpaths -data gno.land/r/<ns>/spectre/router -remote
  https://rpc.onyx.testnets.gno.land:443` lists the realm when active; `vm/qeval` with
  `gno.land/r/<ns>/spectre/router.appRealms` shows the `transfer` port's realm and `….lightClients`
  the `spectre` client type's implementation (the Ethereum client realm).
- **Onyx runs gno v1.9.0** (`v1.9.0-rc.2`, the same commit `fc88fda0`; upgraded at height 1861500,
  2026-12-14 19:12 UTC; GovDAO proposal #52), and so does the devnet. gpao checks submissions with
  v1.9 rules and leaves a package that fails them parked, with no transaction and no public reason
  (v1.9 refuses e.g. a variable named `cur` or a parameter named `address`). **Pre-deploy check**,
  from `gno/`, must exit 0:

  ```sh
  ../../gno-v1.9.0/bin/gno lint -root-dir ../../gno-v1.9.0 ./...   # Onyx's rules = the devnet's
  ```

  `SPECTRE_NETWORK=testnet devnet/gno-to-eth.sh stage` lints the packages as staged under the
  namespace with the same toolchain. A parked package is replaced by resubmitting fixed bytes to
  the same path (same deployer).
- Do not reuse the trial namespace `g142eafq…xgty` (`~/.spectre-gno-onyx`): its packages are on
  Onyx with older code and are immutable.

### Clients and relayers (ticket 07)

```sh
SPECTRE_REPO=../fast-ibc-gno PROVE_LOCK=/tmp/prove.lock devnet/testnet.sh clients   # idempotent
SPECTRE_REPO=../fast-ibc-gno PROVE_LOCK=/tmp/prove.lock devnet/testnet.sh start     # proverd + both relayers, supervised
devnet/testnet.sh status            # exit 1 when a client lags > 2 h, a daemon is down or a packet is stuck
devnet/testnet.sh allowlist-check   # simulated UpdateClient by user (refused) and relayer (past the allow-list)
devnet/testnet.sh stop
```

- **State** (relayer configs, scan cursors, pid files, logs, binaries) is in
  `~/.spectre-gno-testnet-run` (`SPECTRE_STATE_DIR`), never in the devnet's directory; proverd listens
  on 37073 (the devnet's on 37072). Stop the devnet stack first (`make down`): at committee 512
  relayer-ethgno holds up to ~10.3 GB; it runs with `GOMEMLIMIT=11GiB` and waits for 11 GB
  (available plus what it holds) before each proof and each (re)start.
- **`clients`** = `eth-to-gno.sh setup`: `relayer-ethgno genesis` (two committee-keys proofs at 512)
  picks the checkpoint the latest period's predecessor update finalizes from `beacon_rpc`; it is
  refused unless `beacon_rpc_check` has it as a canonical block at that slot, at or below its
  finalized slot, and the consensus state's execution state root is that of the execution block
  `beacon_rpc_check` names for it (read from `ethereum.rpc`). The Onyx `deployer` (router admin)
  sends `CreateClient` and `RegisterCounterparty` (`spectre-N` ↔ `gnoland-N`) and sets the allow-list
  to `relayer` (`UpdateClientConfig`), so the relayer cannot reopen it. Then `gno-to-eth.sh setup`
  checks the Onyx header at `GNO_TRUST_HEIGHT` (default latest − 1) against `gno.indexer` (block
  hash, app hash, time, validator hashes, chain id; the relayer checks both validator sets against
  the header) and the Sepolia `deployer` creates the SpectreClient there (node-estimated deploy gas)
  and adds it to the router as `gnoland-N` with counterparty `spectre-N` and prefix
  `["main", "/pv/vm:<router>:"]`. A run that stops after the gno client resumes with the Ethereum side.
  `clients --new` (`NEW_PAIR=1`) makes a new pair (`spectre-N+1` ↔ `gnoland-N+1`) even when the
  recorded one is usable, e.g. to apply a new `ethereum.relayer.clock_drift` (fixed at creation); the
  old pair is left as it is. Stop the relayers first and `start` them after (new configs).
- **`start`**: the gno → Ethereum relayer signs with the Sepolia `relayer` keystore (the only
  `RELAYER_ROLE`), relayer-ethgno with the Onyx `relayer` key; both advance their client every
  `update_interval_seconds` while no packet does. Each relayer tx is logged with its gas
  (`gno dest: tx … gasUsed=`, `[SendEthTx] Tx … (gasUsed=…, <call>)`); `status` shows the last ones.
- **Acceptance on testnet** (ticket 08): with the relayers running and `status` healthy,
  `cd e2e && SPECTRE_NETWORK=testnet go test -count=1 -v -timeout 50m -run TestBridgeAcceptance .`
  (under `flock -o <e2e lock>`). It starts and stops nothing (it runs `status` first and fails if it
  exits 1; every other e2e test skips off the devnet). The test users first claim both faucet tokens
  (a claim refused because they claimed within the hour passes as such: the refusal must name the
  chain's next claim time and change nothing). Then it sends 1 GNOT and 1 SGT (after the user's
  `Approve` of the transfer realm) Onyx → Sepolia and 1 SPT Sepolia → Onyx, each with half as much to
  a bad receiver (error acks, refunds), returns the GNOT and SGT vouchers from Sepolia as soon as they
  land, signs with the test users' keystores (`cast --keystore --password-file`, Sepolia gas
  node-estimated; gnokey password on stdin, 50M gas / 0.1 GNOT per Onyx tx; a send that loses its
  nonce/sequence to another wallet of the same key is retried once) and waits up to 40 min (~20–25
  min: every leg that waits for Sepolia finality runs at once). It asserts exact balances, ugnot
  escrow, `EscrowedGRC20` and the realm's own SGT balance, the vouchers and the cleared commitments.
  The SPT voucher stays with the Onyx user (each run leaves 1 SPT escrowed on Sepolia and its voucher
  on Onyx). Its return, which needs a second finality wait after it lands, is opt-in:
  `SPECTRE_TESTNET_VOUCHER_RETURN=1 … go test -timeout 80m -run TestTestnetVoucherReturn .` sends one
  leftover voucher home (~20 min; without one it first sends 1 SPT over, ~40 min).
- **Browser journey on testnet** (ticket 11): `journey.spec.ts`'s testnet test drives the app with
  the local signer behind its testnet flag (the test users' keys), on ports 37373/37380 so it never
  meets a devnet app; it starts and stops no relayer (it runs `status` first):
  `cd ui && SPECTRE_NETWORK=testnet ALLOW_TESTNET_LOCAL_SIGNER=1 VITE_ETH_WALLET=local VITE_GNO_WALLET=local
  VITE_ALLOW_TESTNET_LOCAL_SIGNER=1 SIGNER_PORT=37380 UI_PORT=37373 flock -o <e2e lock> npm run e2e`
  (the devnet specs skip). It presses both token faucet buttons (claimed, or the wait state with the
  next claim time), sends 1 SGT and 1 SPT and returns the SGT voucher (0.1 GNOT fee per Onyx tx; a
  GRC20 send is two: Approve, Transfer); details in `ui/README.md` § Tests.

### Sepolia contracts, gas and test tokens

```sh
devnet/testnet.sh deploy-eth        # idempotent; Spectre's contracts on Sepolia, then verify-eth
devnet/testnet.sh verify-eth        # read-only checks of what the profile records; exit 1 on a mismatch
devnet/testnet.sh fund              # relayer and user topped up to their targets from the deployers (both chains)
devnet/testnet.sh faucet            # the test users claim 10 SPT (Sepolia) and 10 SGT (Onyx); once per hour
devnet/testnet.sh sweep             # dry run: what would go back to the sinks
devnet/testnet.sh sweep --execute   # sends it; --eth-sink ADDR / --gno-sink ADDR (default: the deployers)
devnet/testnet.sh retire NAMESPACE  # the recorded set moves to .retired; NAMESPACE (e.g. <deployer>/v3) for the next
```

**Full redeploy** (gno packages are immutable and the faucet GRC20 registers once per path, so a new
set needs new paths), with the relayers stopped, under the e2e lock: the pre-deploy lint above
(both versions); `stop`; `sweep`, then
`sweep --execute`; `retire <deployer address>/v<N>`; edit `gno.packages` if the set changes;
`gno-to-eth.sh deploy`; `deploy-eth`; `fund`; `clients --new`; `start`; `status`. The retired sets
stay in `.retired` (paths, contracts, clients and a note on what the sweep left behind).

A new pair starts with fresh relayer cursors. The cursor directories are named after the client
pair (and the config path), and new routers number their clients from 0 again, so the `/v3` pair
`spectre-0`/`gnoland-0` first inherited the cursors of the first set's abandoned pair of the same
names: the gno → Ethereum relayer resumed its scan at Onyx height 1878994, ~22k blocks back,
relayed nothing new and tripped Onyx's per-IP rate limit until the operators set its cursor by hand
(F07). Now, when `eth-to-gno.sh setup` creates a gno client it moves an existing
`eth-to-gno/.spectre-state/eth-to-gno-<gnoland-N>-<spectre-N>` aside (`….retired-<time>`; its scans
start at their lookbacks), and when `gno-to-eth.sh setup` creates a SpectreClient it moves that
path's `gno-to-eth-<digest>` directory aside and starts the gno scan at the client's trust height
(`GNO_TRUST_HEIGHT`, latest − 1 by default; the devnet, with no indexer, starts at the lookback).

- **`deploy-eth`** builds Spectre at `SPECTRE_REF` (`$SPECTRE_DEVNET_DIR/build/spectre-testnet`,
  apart from the devnet's build) and runs its `scripts/TestnetDeploy.s.sol` signed by the Sepolia
  `deployer` keystore (`forge --keystore --password-file`): ICS26 router and ICS20 behind proxies
  with one AccessManager, SignatureVerifier with buckets 4, 8 and 16 registered by `setBucket`, the
  tm2 SpectreClient modules (`tm2Membership`, `tm2UpdateClient`, `tm2Misbehaviour`, which
  `gno-to-eth.sh` then reuses), and the faucet ERC20 `SPT` (18 decimals, `faucet()` gives 10 per
  hour per address, no owner and no mint), recorded as both `contracts.faucetErc20` and
  `contracts.erc20` (the app's test ERC20) and as `ethereum.faucet_token`. The verifiers are exported (`devnet/export-verifier`) from the `n{4,8,16}/vk.bin` of
  `setup_cache.prover_bin`, the keys proverd loads, so they pair with its proofs. Only `relayer`
  gets `RELAYER_ROLE`; the deployer keeps the admin role and the customizer roles. It records
  `ethereum.contracts`, `ethereum.first_block` (the router proxy's deploy block, where the app's
  history scans start) and `ethereum.spectre_commit`, prints gas and fees, and skips everything
  when the recorded router has code. A failed run leaves its contracts unused; rerunning deploys
  anew (Sepolia gas is cheap). Needs 5 GB of free memory for the build; `BUILD_LOCK` serializes it.
- **`verify-eth`** checks: code at every contract; each verifier's runtime code equals the build of
  its export; `buckets(4|8|16)` are those verifiers and bucket 32 is empty; SignatureVerifier's
  owner is the deployer; `erc20` and `faucet_token` are the faucet token (SPT, 18 decimals, 10 per
  claim, 3600 s wait, no `owner()`); both tm2 modules embed the SignatureVerifier; router and
  ICS20 use the AccessManager; port `transfer` is the ICS20 app; `relayer` holds `RELAYER_ROLE` and
  may call `recvPacket`, the deployer and user may not; only the deployer holds the admin role.
- **`fund`** sends each key what it lacks of its `funding` target (Sepolia relayer 0.2, user 0.05
  ETH; Onyx relayer 60, user 40 GNOT), so a rerun sends nothing.
- **`faucet`**: the test user calls `faucet()` on `ethereum.faucet_token` and `Faucet` on
  `gno.faucet_token.path` (the GRC20 `SGT`, 6 decimals, registered in grc20reg as `<path>.SGT`); each
  refuses a second claim within the hour. gno counts amounts in int64, so one bridged transfer of
  SPT carries at most ~9.22 SPT.
- **`sweep`** moves, from `relayer` and `user` only (keys named in the profile): on Sepolia, their
  test ERC20s (`contracts.erc20`, `contracts.faucetErc20`) and vouchers of what gno sends
  (`ibcERC20Contract("transfer/<client>/<ugnot | faucet GRC20 key>")` for each `ethereum.clients`
  id) to the deployer, then all their ETH but the sweep transaction's fee (a legacy transfer at
  1.25× the gas price: the account ends at zero) to the Ethereum sink; on Onyx, their GRC20s
  (`realms.mockgrc20`, `faucet_token`) to the deployer, then all their GNOT but the simulated send's
  fee to the gno sink. The dry run reads balances and simulates the gno sends; nothing is signed for
  Sepolia. Not swept: gno-side vouchers of Ethereum tokens (ledgers inside the transfer realm, which
  only sends them over IBC), vouchers held by keys outside the profile, and the deployers' own funds.

## gno.land mainnet ⇄ Sepolia (`SPECTRE_NETWORK=mainnet`)

A third profile, `networks/mainnet.json`, bridges gno.land mainnet (`gnoland-1`, gno v1.9.0, RPC
`https://rpc.gno.land:443`, indexer `https://indexer.gno.land/graphql/query`, explorer
`https://gno.land`) to Sepolia. Every testnet command above runs with `SPECTRE_NETWORK=mainnet`.
**Real GNOT is at stake** ([`docs/security.md`](../docs/security.md#gnoland-mainnet--sepolia)). What differs:

- **Separate local state:** secrets in `~/.spectre-gno-mainnet/` (gnokey home, `gno.password`,
  `gnoland-1-<key>.mnemonic`, `eth/sepolia-relayer.json`, `eth.password`), run state (configs,
  cursors, logs, binaries) in `~/.spectre-gno-mainnet-run/`, proverd on 127.0.0.1:37074. Run one
  network's relayers per machine: relayer-ethgno peaks at ~11 GB.
- **Sepolia is shared with the testnet:** the `/v3` contracts (router, ICS20, verifiers, tm2
  modules, SPT) and the testnet's Sepolia `deployer` (admin) and `user` keystores in
  `~/.spectre-gno-testnet/eth/`. `keys` keeps a keystore the profile already records and creates
  only the missing Sepolia `relayer`: a key of its own, so its nonces never meet the testnet
  relayer's. `clients` first grants it `RELAYER_ROLE` (the deployer's `grantRole(1, relayer, 0)` on
  the AccessManager) when it lacks it. Never run `deploy-eth`, `retire` or `sweep` with the mainnet
  profile: the contracts and the Sepolia user are the testnet's (`sweep` would empty the shared user).
- **Client ids:** the gnoland-1 router numbers its clients from 0 (`spectre-0`), and
  `ethereum.client_prefix` (`gnoland1`) names its SpectreClient `gnoland1-0`: the shared router's
  `gnoland-0` is Onyx's.
- **Namespace:** the deployer's address (what `keys` records), or a registered name.
  `devnet/testnet.sh register nym-<name>` (before the first deploy) has the deployer register an
  open-tier name (`nym-[a-z]{5,13}[0-9]{3}`, free today) in `r/sys/namereg/v0` and sets
  `gno.namespace` once `r/sys/names` authorizes the deployer for it. gnoland-1 parks submissions as
  Onyx does (inert policy, gpao): lint with v1.9.0 first (§ Testnet operations).
- **Funding:** real GNOT; the profile's targets (`gno.funding`: deployer 60, relayer 30, user 10
  GNOT; `ethereum.funding`: relayer 0.1 ETH) replace the testnet's. gnoland-1 has no faucet, and the
  app shows none.
- **Acceptance:** `TestBridgeAcceptance` with `SPECTRE_NETWORK=mainnet` sends 0.1 GNOT (and 0.05 to a
  bad receiver) in place of 1 GNOT; SGT and SPT amounts are the testnet's.

## gno → Ethereum path (`devnet/gno-to-eth.sh`)

```sh
devnet/gno-to-eth.sh setup     # idempotent; ~45 s the first time, ~7 s after
devnet/gno-to-eth.sh start     # proverd ($PROVER_BIN_DIR, default bin/n4; 127.0.0.1:37072) and `relayer start`, supervised (below)
devnet/gno-to-eth.sh running   # exit 0 when both are supervised
devnet/gno-to-eth.sh stop
devnet/gno-to-eth.sh stage     # dry run of the package deploy (Network profile, above)
devnet/gno-to-eth.sh deploy    # only the gno packages, each waited for until active (Testnet operations, above)
```

`setup` deploys the profile's gno packages (`gno.packages` under `gno.namespace`, above; the devnet's are
`p/spectre/ibc`, `r/spectre/router`, `r/spectre/testing/mocklc`, `r/spectre/transfer`,
`p/spectre/ethgroth16`, `p/spectre/ethclient`, `r/spectre/ethclient`) when missing, creates a devnet-only `mocklc` client on gno whose counterparty
is `gnoland-0`, deploys Spectre's tm2 SpectreClient modules (from `SPECTRE_REF`), builds the relayer
from the `SPECTRE_REPO` working tree into `$SPECTRE_DEVNET_DIR/bin`, and creates the SpectreClient
for gno on Ethereum (`relayer create-client-gno`): client `gnoland-0` on the ICS26 router,
counterparty the gno client, merkle prefix `["main", "/pv/vm:gno.land/r/spectre/router:"]`. The
relayer config and pid files are in `$SPECTRE_DEVNET_DIR/gno-to-eth/`. proverd is started once
5 GB of memory is free (the supervisor checks before each start); the relayer takes `flock $PROVE_LOCK` (when set) around each
proof it asks for, so proverd holds no lock while idle. `GNO_CLIENT_ID` and
`ETH_CLIENT_ID` choose another client pair (e.g. the real Ethereum client of gno, with a new
Ethereum client id). Profile entries it adds: `gno.realms.{router,transfer,mocklc,ethclient}`,
`gno.clients.ethereum_mock`, `ethereum.clients.gno`, `ethereum.contracts.{tm2Membership,
tm2UpdateClient,tm2Misbehaviour,spectreClientGno}`. The `mocklc` client accepts any proof and
is used only until `eth-to-gno.sh setup` has created the real pair; after that both scripts default
to it (`gno.clients.ethereum` ↔ `ethereum.clients.gno`).

## Ethereum → gno path (`devnet/eth-to-gno.sh`)

```sh
devnet/eth-to-gno.sh setup     # idempotent; creates the real client pair when none is recorded or it lags > MAX_LAG periods
devnet/eth-to-gno.sh start     # relayer-ethgno (in-process Groth16 prover, PROVE_LOCK per proof), supervised (below)
devnet/eth-to-gno.sh running
devnet/eth-to-gno.sh stop
```

`setup` builds `relayer-ethgno`, creates the Ethereum client of gno (the profile's `gno.realms.ethclient`, on the devnet `gno.land/r/spectre/ethclient`,
type `spectre`) from a live checkpoint with two committee-keys proofs, and, through
`gno-to-eth.sh setup`, its counterparty SpectreClient on Ethereum (`gnoland-<n>` ↔ `spectre-<n>`).
On every run it makes sure the router's allow-list for that client holds only the `relayer` key
(`UpdateClientConfig`, sent by `deployer`, the router admin), so the router refuses client updates,
receives, acknowledgements and timeouts for it from any other account. The router realm is
immutable: a devnet whose router predates the allow-list (setup fails on `UpdateClientConfig`)
needs `devnet/devnet.sh down && devnet/devnet.sh up`.
Its proofs need ticket 04's setup cache (`GROTH16_CACHE_DIR`, default
`../.spectre-gno-cache/eth-groth16`; nothing is ever set up here).

With both relayers running, each process carries its direction's packets and the other direction's
acknowledgements: `gno-to-eth` relays gno's sends and gno's `write_acknowledgement`s to Ethereum,
`eth-to-gno` relays Ethereum's sends and Ethereum's `WriteAcknowledgement`s to gno. Timeouts go the
same way as acknowledgements: `eth-to-gno` times out gno's expired sends on gno, `gno-to-eth` times
out Ethereum's expired sends on Ethereum (each within ~30 s of the receiving chain proving a height
past the timeout; towards gno that waits for Ethereum finality, ~2–3 min).

## Supervision, logs and scan cursors

`start` runs each daemon (proverd, the gno → Ethereum `relayer`, `relayer-ethgno`) under a restart
loop, `devnet/devnet.sh supervise` (plain bash, one per daemon, in its own session; no daemon
framework). When a daemon exits for any reason the loop logs its exit status and starts it again
after a backoff of 1 s, doubling to 60 s, back to 1 s after a run of 5 min. `stop` kills the loop and
its daemon (one process group). Daemons and loops close fds 3–9, so neither holds a caller's lock.

```sh
devnet/devnet.sh status        # chains, then one line per daemon:
# proverd: running (pid 1234, up 610 s, 0 restart(s), supervisor 1230, log ~/.spectre-gno-devnet/logs/proverd.log)
# gno-to-eth: running (pid 1301, up 12 s, 1 restart(s), supervisor 1290, log …/logs/gno-to-eth.log)
# eth-to-gno: stopped
# signer: stopped
# app: stopped
```

`devnet/stack.sh` (`make up` at the root, see the top README) runs the web app's signer server and
`vite preview` under the same loop (`signer`, `app`; pid files `ui/{signer,app}.pid`), and `status`
lists them too. A pid file counts as running only while its process is still a supervisor loop (or,
for the gno validators' `gno/val*/pid`, a gnoland): after a reboot a reused pid is neither reported
as running nor killed by `stop`/`down`.

All logs, the supervisor's lines included, are in `$SPECTRE_DEVNET_DIR/logs/`: `proverd.log`,
`gno-to-eth.log`, `eth-to-gno.log` (and `signer.log`, `app.log`). The pid file (`<path>/relayer.pid`, `gno-to-eth/proverd.pid`)
holds the loop's pid; `<pid file>.child` holds the daemon's pid, start time and restart count.

Each relayer keeps its scan cursors in Spectre's recovery-cursor file (`cursors.json`, version 2,
`services.RecoveryStateStore`) under `.spectre-state/` next to its config, one directory per client
pair, locked by the running process: `gno-to-eth/.spectre-state/gno-to-eth-<digest>/` (key `gno`:
the gno source's scan of sends and acknowledgements) and
`eth-to-gno/.spectre-state/eth-to-gno-<ethereum client>-<gno client>/` (keys `eth_send`,
`eth_write_ack`: the EVM subscriber's; `gno_timeouts`: the scan of gno's sends for timeouts). A
cursor is clamped to the oldest packet still queued or in flight, so a restart rescans whatever only
reached memory. On start a scan resumes from its cursor when that is older than its startup lookback
(gno: latest − 100 or `start_height`; Ethereum: 256 blocks), else from the lookback; with no file
(first start) it behaves as before. Rescanned packets that already settled are dropped by the
relay's settlement check, and a replayed receive is a no-op on both routers. `devnet.sh down`
deletes the cursor directories with the chains.

Proving stays serialized by `PROVE_LOCK`, taken per proof by both relayers. One gap: a gno →
Ethereum relayer killed while proverd is proving for it leaves that one proof (~8–10 s) running in
proverd without the lock, so `relayer-ethgno` may prove at the same time once.

## What is deployed, and what is not yet

Ethereum: Spectre's `scripts/E2ETestDeploy.s.sol`, unchanged — ICS26 router (proxy) with the
ICS20 app on port `transfer`, `SignatureVerifier` with the N=4 Groth16 verifier registered for
bucket 4, the SpectreClient modules (`UpdateClient`, `Membership`, `Misbehaviour`), and a test
ERC20 (1 000 000 × 10^18 minted to the deployer). `Groth16Verifier_N4.sol` is exported from
`../prover/bin/n4/vk.bin` by `devnet/export-verifier` (no new trusted setup), so it pairs with
the keys proverd loads.

`up` does not deploy the gno realms or create clients: `devnet/gno-to-eth.sh setup` and
`devnet/eth-to-gno.sh setup` do (above).
