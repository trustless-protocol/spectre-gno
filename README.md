# Spectre on gno

**Quick start:** `make up` (15–17 min from nothing, seconds when already up), then open
http://127.0.0.1:37173. `make status` shows each component's health, `make down` stops everything
and deletes the chains. Needs the sibling checkouts and tools under [Run it](#run-it), and about
8 GB of free memory ([Resources](#resources)). What you can do there: [Use the app](#use-the-app).

An IBC v2 ICS20 bridge between **gno.land** and **Ethereum**, built on decentrio's
[Spectre](https://github.com/decentrio/spectre). Each chain runs a light client of the other, and
zero-knowledge proofs stand in wherever a chain cannot check the other's signatures itself:

- **gno → Ethereum:** Spectre's `SpectreClient` on Ethereum accepts a gno (tm2) header once a
  Groth16 proof shows that validators holding more than 2/3 of the voting power signed it.
  Spectre's ed25519 signature circuit is unchanged (tm2 vote sign-bytes equal CometBFT's), so
  gno validators keep their keys. Packet commitments are proven against the header's app hash
  with ICS23 proofs in gno's bptree format.
- **Ethereum → gno:** the Ethereum client realm on gno follows the sync committee with Groth16
  **committee-keys** and **step** proofs (gno has no BLS12-381 native, ADR 0001), checked with
  gno's `bn254` natives, and proves packet commitments with Merkle-Patricia storage proofs
  against a finalized execution state root.
- **IBC v2 on gno:** our own Router realm (IBC core v2) and ICS20 transfer realm, behaving like
  Spectre on AtomOne (ibc-go v10 messages, events, ICS24 keys and commitments; ADR 0002).
  Ethereum runs Spectre's ICS26 router and ICS20 app unchanged.

Status: devnet MVP. A token crosses in both directions on local devnets (4 ed25519 gno
validators, a 4-member Ethereum sync committee), acknowledgements return to the sender, vouchers
go back home, and a failed receive or an expired packet refunds the sender. Read [`docs/security.md`](docs/security.md)
before trusting it with anything: it lists what protects the bridge, what does not, the
devnet-only parts and every deviation from Spectre on AtomOne.

It also runs on the public testnets, **Onyx (gno) ⇄ Sepolia (Ethereum)**, with Sepolia's real
512-member sync committee and Onyx's validator set: [Use the public bridge](#use-the-public-bridge).

## Use the app

The app at http://127.0.0.1:37173 signs as two devnet test accounts; no wallet extension is needed:

| Chain | Account | Address | Key |
|---|---|---|---|
| gno (`spectre-gno-devnet`) | `user` | `g1d598tyfatprdstalqutk62cnzpm3thvyy9mypg` | HD index 2 of gnoland's well-known test1 mnemonic |
| Ethereum (`3151908`) | `user` | `0xfCd9569Ab54097047D3b512510674826aaf444d6` | premine account 1 of the devnet mnemonic |

Both keys (and each chain's `deployer`, which funds the faucets) are named by the devnet's network
profile `~/.spectre-gno-devnet/profile.json` (gnokey home, key files under `keys/`;
[format](devnet/README.md#network-profile-profilejson-version-2)) and stay in the local signer
server; the browser never sees them. They are public test keys: never send them anything of value.

What it shows (details in [`ui/README.md`](ui/README.md)):

- **Demo path:** a stepper at the top: get test tokens → send GNOT to Ethereum → watch it settle →
  send the test ERC20 (TERC) to gno → send a voucher back. Each step is ticked from chain state, so
  it survives a reload. The whole path takes about 6 min.
- **Balances and faucets:** ugnot, the GRC20 faucet token SGT and the TERC/SPT vouchers on gno; TERC,
  the ERC20 faucet token SPT and the GNOT/SGT vouchers on Ethereum, in human units. Faucets: 10 GNOT
  on gno and 5 TERC on Ethereum (from the deployers), and the token faucets (10 SGT, 10 SPT, once per
  hour per address, signed by the test account).
- **Send:** direction, token (the chain's own token goes out, a voucher goes back to its origin),
  amount, receiver (defaults to the test account on the other chain). Bad amounts (too many decimals,
  above the balance, above gno's int64 base units, i.e. ~9.22 TERC per transfer) and receivers that
  are not addresses on the other chain are refused before sending.
- **Transfers:** every transfer of the two test accounts, found on chain, each with Sent →
  Received → Acknowledged (or "Refunded (error ack)" / "Refunded (timeout)"), the block, time and tx
  hash of each step, and the expected wait: gno → Ethereum about 15 s to received, then 2½–3 min
  until the acknowledgement is back on gno; Ethereum → gno about 2½–3 min to received (Ethereum
  finality), then about 20 s.
- **About:** what each direction proves and why the bridge also relies on permissioned relaying.

**Wallets.** Each chain's signing sits behind one interface (`ui/src/chain/types.ts`):
`Wallet { address(), chainId(), signAndSend(intent, onConfirm) }`, where an intent is a chain-neutral
"ICS20 transfer of X to Y over client Z". The screens, the `Backend`, the chain readers and the
tracker use only that interface. On the devnet both chains use `LocalKeyWallet`, which posts the
intent to the signer server (`ui/server/signer.ts`); on the testnet the default is `MetaMaskWallet`
(`approve` + `sendTransfer` through an EIP-1193 viem wallet client) and `AdenaWallet` (the transfer
realm's `Transfer` MsgCall through Adena's injected provider; a GRC20 adds its `Approve` in the same
approval), all in `ui/src/chain/wallets.ts` and
chosen by `VITE_ETH_WALLET` / `VITE_GNO_WALLET`.

**Known limits** (more in [`docs/security.md`](docs/security.md)):

- Local devnets only: a committee of 4 and a gno validator bucket of 4, single-party Groth16 setups,
  public test keys, a signer server anyone on the machine can use.
- ugnot, GRC20s registered in grc20reg and ERC20s; vouchers go back only to their origin (no
  forwarding).
- The app always sets the timeout to now + 1 h, so its refunds after a timeout are not shown live
  (covered by `TestTimeoutRefund` and recorded chain facts).
- `make down`, and `make up` after a reboot, recreate the chains: old balances and transfers are
  gone.
- The history scan reads every block from the first one on a fresh browser profile (seconds on the
  devnet; a long-lived chain would want an indexer).

## Use the public bridge

The bridge between **Onyx** (`onyx-1`, gno v1.9.0-rc.2) and **Sepolia** (11155111) is deployed and
relayed by the operators (addresses in [`networks/testnet.json`](networks/testnet.json)). The app
runs locally against the public chains and you sign with your own wallets: **MetaMask** on Sepolia,
**Adena** on Onyx (the app asks each to switch network, or to add Onyx, when it is elsewhere).

```sh
cd ui && npm ci
SPECTRE_NETWORK=testnet npm run signer   # config and an RPC passthrough from networks/testnet.json; holds no key, signs nothing
npm run dev                              # http://127.0.0.1:37173, in a browser with MetaMask and Adena
```

**Test tokens.** Each chain card has two faucets:

- *Gas:* GNOT on Onyx from the [Gno Faucet Hub](https://faucet.gno.land) and Sepolia ETH from a
  Sepolia faucet ([Google Cloud's](https://cloud.google.com/application/web3/faucet/ethereum/sepolia)).
  These buttons are links: the app holds no funded key on testnet.
- *Tokens to bridge:* **Faucet: SGT** (Onyx) and **Faucet: SPT** (Sepolia) sign a claim with your
  wallet (you pay its gas): 10 tokens per claim, one claim per hour per address, no owner and no
  other mint. Within the hour the claim is refused before any prompt and the card shows when the
  next one is allowed ("Already claimed: next claim at …"). You can also claim directly: `faucet()`
  on Etherscan's Write Contract, or `gnokey maketx call -pkgpath <SGT realm> -func Faucet`.

| Token | Chain | Address | Decimals |
|---|---|---|---|
| SPT "Spectre Test ERC20" | Sepolia | `0x02e3bb7b39f5689ee09985a102903d77f7a810bd` | 18 |
| SGT "Spectre Test GRC20" | Onyx | `gno.land/r/g1k0mme0wv97cu6l9p9l9wn7l2czqq8sxu7mdyea/v3/spectre/faucetgrc20`, grc20reg key `….faucetgrc20.SGT` | 6 |

**What crosses.** GNOT and any GRC20 registered in `gno.land/r/nt/grc20reg/v0` (SGT is) go Onyx →
Sepolia and arrive as an ERC20 voucher (Spectre's IBCERC20 for `transfer/gnoland-0/<ugnot or the
GRC20 key>`); any ERC20 (SPT) goes Sepolia → Onyx and arrives as a GRC20 voucher held by the
transfer realm (`ibc/<hash>`). A voucher goes back over the same pair and releases the original;
a failed receive or a timeout refunds the sender. Sending a GRC20 is one Adena approval with two
messages: the token's `Approve` of the transfer realm's address
(`g15ylrw6njran7a3j6rkur85catndz7f6qawh97g`) for the amount, then the transfer realm's `Transfer`.

- gno amounts are int64: one transfer carries at most ~9.22 SPT (18 decimals); the app refuses more.
- Wallets other than the app show the GNOT and SGT vouchers on Sepolia with IBCERC20's default 18
  decimals, i.e. 10¹² too small, and the denom path as name and symbol (no metadata is set; the SGT
  voucher is `0x2d704d2F214CBDb242D40A57182Bf6aB5E17907d`); the app shows them in 6.
- The app shows this deployment only (the `/v3` set, pair `spectre-0` ⇄ `gnoland-0`); tokens left on
  the retired sets are listed in [`docs/security.md` § Testnet](docs/security.md#testnet-onyx--sepolia).

**Expected waits** (one Sepolia finality, ~13–15 min, dominates everything towards Onyx):

| Transfer | Received | Acknowledged (settled at the sender) |
|---|---|---|
| GNOT or SGT Onyx → Sepolia | about 1 min (a voucher on Sepolia) | about 15 min (Sepolia finality before the ack reaches Onyx) |
| SPT (or a GNOT/SGT voucher back) Sepolia → Onyx | about 15 min | 1–2 min later |
| a faucet claim | Onyx a few seconds, Sepolia one slot (12 s) | — |

The app shows each step's transaction; on Sepolia its history lists a step once it is finalized
(~15 min after the transaction). Measured on 2026-12-16 (F07): the Go acceptance's nine transfers
(GNOT, SGT and SPT with their error cases, both voucher returns) were all settled 18 min after the
sends; the browser journey's three (SGT, SPT, the SGT voucher back) were acknowledged after 16.6–17.7
min.

**Explorers.** Every step links to its transaction and block: Onyx via gnoweb's indexer search,
`https://onyx.testnets.gno.land/$search&q=tx:<base64 hash, URL-encoded>` (or `q=block:<height>`),
Sepolia via Etherscan, `https://sepolia.etherscan.io/tx/<hash>`. The realms are readable at
`https://onyx.testnets.gno.land/r/g1k0mme0wv97cu6l9p9l9wn7l2czqq8sxu7mdyea/v3/spectre/transfer`
(and `…/router`, `…/faucetgrc20`), the contracts at
[ICS26Router](https://sepolia.etherscan.io/address/0xbf0e95054179d6b6bfc8b7faaedb870109d79cc5),
[ICS20Transfer](https://sepolia.etherscan.io/address/0x5abf52f20111e760ca917c92fb175439645a11b4) and
[SPT](https://sepolia.etherscan.io/address/0x02e3bb7b39f5689ee09985a102903d77f7a810bd).

**Limits.** A test deployment run by one party with single-party Groth16 setups and public RPCs;
the operators' admin keys can change or stop it, and a GRC20 is only as sound as its issuer: read
[`docs/security.md` § Testnet](docs/security.md#testnet-onyx--sepolia).
MetaMask and Adena were tested against recorded behaviour of their APIs; the automated testnet runs
(Go acceptance, Playwright journey) sign with the operators' test-user keys through the local signer
(`ALLOW_TESTNET_LOCAL_SIGNER=1`, [`ui/README.md`](ui/README.md)). Operating the relayers:
[`devnet/README.md` § Testnet operations](devnet/README.md#testnet-operations-onyx--sepolia).

## gno.land mainnet ⇄ Sepolia

**Unaudited, and real GNOT is at stake: send small amounts only.** A second public pair bridges
gno.land mainnet (`gnoland-1`) to Sepolia: GNOT you send is escrowed on gno.land against an ERC20
voucher on Sepolia, a testnet (risks: [`docs/security.md` § gno.land mainnet ⇄ Sepolia](docs/security.md#gnoland-mainnet--sepolia)).
It shares the testnet's Sepolia contracts and has its own client pair, keys and relayers
([`networks/mainnet.json`](networks/mainnet.json)).

```sh
cd ui && npm ci
SPECTRE_NETWORK=mainnet npm run signer   # config and RPC passthrough from networks/mainnet.json; signs nothing
npm run dev                              # http://127.0.0.1:37173: Adena on gnoland-1, MetaMask on Sepolia
```

| What | gnoland-1 | Sepolia |
|---|---|---|
| Namespace / router | `nym-trustless001` (a name registered to the deployer): `gno.land/{p,r}/nym-trustless001/spectre/…`, router `…/spectre/router` | ICS26Router `0xbf0e95054179d6b6bfc8b7faaedb870109d79cc5` (shared with the testnet) |
| Transfer | realm `gno.land/r/nym-trustless001/spectre/transfer`, address `g195h2cf2jdlsfya2ghey8pa0lfhhtv60whfrlqz` | ICS20Transfer `0x5abf52f20111e760ca917c92fb175439645a11b4` |
| Client used to send | `spectre-0` (tracks Sepolia) | `gnoland1-0` (tracks gnoland-1), SpectreClient `0x2A375E50CBDFe6E05A9448895fB25F0c316E8E1F` |
| Test token with a faucet | SGT, `gno.land/r/nym-trustless001/spectre/faucetgrc20`, key `….faucetgrc20.SGT` (no value) | SPT `0x02e3bb7b39f5689ee09985a102903d77f7a810bd` (no value) |
| Explorer | `https://gno.land` (`/$search&q=tx:<hash>`, the realms at `https://gno.land/r/nym-trustless001/spectre/transfer`) | `https://sepolia.etherscan.io` |

- No GNOT faucet on gnoland-1: the app shows none. SGT and SPT are the testnet's free test tokens.
- The app shows a warning banner on this network. Waits and limits are the testnet's (§ Use the public
  bridge): ~1 min to Sepolia, ~15 min back; gno amounts are int64.
- Operating it: [`devnet/README.md` § gno.land mainnet ⇄ Sepolia](devnet/README.md#gnoland-mainnet--sepolia-spectre_networkmainnet).

## Architecture

```mermaid
flowchart LR
  subgraph gno["gno.land (tm2, ed25519 validators)"]
    T["r/spectre/transfer<br/>ICS20: escrow ugnot, GRC20 vouchers"]
    R["r/spectre/router<br/>IBC core v2: commitments, receipts, acks in realm params"]
    EC["r/spectre/ethclient<br/>Ethereum client: committee-keys + step proofs (bn254), MPT proofs"]
    T --> R
    R --> EC
  end
  subgraph eth["Ethereum"]
    I20["ICS20Transfer<br/>escrow ERC20, IBCERC20 vouchers"]
    I26["ICS26Router<br/>relayer-gated"]
    SC["SpectreClient (tm2)<br/>Groth16 over ed25519 commit, bptree ICS23 proofs"]
    I20 --> I26
    I26 --> SC
  end
  subgraph relayers["Spectre relayer, gno adapters"]
    G2E["relayer start (gno->eth)<br/>gno source, tm2 Groth16 builder, EVM destination"]
    E2G["relayer-ethgno (eth->gno)<br/>EVM source, beacon builder, gno destination"]
    P1["proverd<br/>ed25519 circuit, bucket N=4"]
    P2["in-process prover<br/>tmp-circuits committeekeys/step, committee 4"]
    G2E --> P1
    E2G --> P2
  end
  R -- "send_packet, write_acknowledgement" --> G2E
  G2E -- "multicall(updateApplicationState, recvPacket / ackPacket)" --> I26
  I26 -- "SendPacket, WriteAcknowledgement (after finality)" --> E2G
  E2G -- "one tx: UpdateClient + RecvPacket / Acknowledgement" --> R
```

Each relayer process carries its own direction's packets and the acknowledgements of the other
direction, as Spectre runs one relay module per direction. A transfer gno → Ethereum is
delivered in about 30 s (a 15 s batch window, a ~7 s Groth16 proof, one 6 s slot); Ethereum →
gno waits for Ethereum finality (about 3 min on this devnet). See `GLOSSARY.md` for the terms.

| Where | What |
|---|---|
| `gno/p/spectre/ibc` | IBC v2 types, protobuf codec, ICS24 keys and commitments, light-client and app interfaces |
| `gno/r/spectre/router` | Router realm (IBC core v2) |
| `gno/r/spectre/transfer` | ICS20 realm (`Transfer`, ABI `FungibleTokenPacketData`) |
| `gno/p/spectre/ethgroth16` | Groth16 verifiers for tmp-circuits' step and committee-keys circuits |
| `gno/p/spectre/ethclient`, `gno/r/spectre/ethclient` | Ethereum client (client type `spectre`) |
| `gno/r/spectre/testing/{mocklc,mockapp}` | **devnet/test only**, never deploy on a real network |
| `devnet/` | devnet harness: `devnet.sh`, `gno-to-eth.sh`, `eth-to-gno.sh` ([README](devnet/README.md)) |
| `e2e/` | seam-1 Go tests against the running devnet |
| `tools/`, `scripts/`, `testdata/` | vector generators, fixture generators, captured fixtures |
| `networks/testnet.json` | the testnet network profile (endpoints, addresses, client ids, paths of secrets; no secret) |
| `docs/` | [security notes](docs/security.md), [ADRs](docs/adr/) |

The Solidity (`SpectreClient` for tm2), the relayer (gno adapters, `relayer-ethgno`) and the
prover driver live on branch `gno` of Spectre, checked out next to this repository as
`../fast-ibc-gno`.

## Run it

Sibling checkouts (the scripts find them by these paths, or by the variables):

| Path | Variable | What |
|---|---|---|
| `../fast-ibc-gno` (branch `gno`) | `SPECTRE_REPO` | Spectre: contracts, relayer |
| `../prover` | `PROVER_REPO` | decentrio/spectre-prover, keys in `bin/n4` |
| `../gno-v1.9.0` | `GNOROOT` | gno v1.9.0, what Onyx runs: `gnoland`, `gnokey`, `gnogenesis` and `gno` built into its own `bin/` (`devnet/README.md` § Requirements) |
| `../tmp-examples` | | Ethereum devnet source, tmp-circuits (linked by `relayer/ethzk`) |
| `../.spectre-gno-cache/eth-groth16` | `GROTH16_CACHE_DIR` | Groth16 setup cache of the step/committee-keys circuits (`scripts/gen-eth-groth16.sh` makes it once, ~5 min, 3.1 GB peak) |

Tools: Go, docker compose, Foundry (`forge`, `cast`; tested with 1.8.5), `bun`, `jq`, `curl`, Node (v26) and npm for the web app.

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
