# Security notes

What protects a transfer over Spectre on gno, what does not, which parts exist only for the
devnet, how the public testnet deployment is trusted ([Testnet](#testnet-onyx--sepolia)), and where
this port deviates from Spectre on AtomOne (the behaviour it mirrors, ADR 0002). Status: devnet MVP
plus a testnet deployment, unaudited. Sources are the project's internal ticket notes (not
published; cited as T02…T12 for the protocol, M01…M09 for the MVP, N01…N11 for the testnet and
F01…F07 for the faucet tokens and GRC20 bridging) and the code paths named below.

## Two layers, each covering the other

A transfer is safe only while **both** of these hold, and each covers a failure of the other.

**Layer 1: proof soundness (on chain, anyone can check).** Each chain accepts the other's state
only through its light client:

- On Ethereum, `SpectreClient` accepts a gno header only with a Groth16 proof that validators of
  the pinned set holding more than 2/3 of the voting power signed exactly that header (tm2 header
  hash and validator-set hash recomputed on chain, T06). Packet commitments and acknowledgements
  are then checked with ICS23 proofs (bptree, then simple) against that header's app hash.
- On gno, the Ethereum client realm accepts a finalized beacon header only with a step proof that
  at least 2/3 of the sync committee registered for that period signed it, plus the finality and
  execution branches checked on chain. A new committee is registered only with a committee-keys
  proof whose keys hash to the committee root proven under an attested state (T05). Packet
  commitments are checked with account plus storage Merkle-Patricia proofs against the stored
  execution state root.

**Layer 2: the operator's permissioned relaying (off chain, one party).** Only the operator's
relayer may submit client updates and packets on Ethereum: `ICS26Router.recvPacket`, `ackPacket`,
`timeoutPacket` and the client-update entry points are `restricted` to `RELAYER_ROLE` through the
AccessManager (`contracts/core/ICS26Router.sol`, `scripts/deployments/DeployAccessManagerWithRoles.sol`),
and `SpectreClient` accepts updates only from its proof submitter, the router. On gno, the Router
realm keeps a per-client relayer allow-list like ibc-go v10's client config
(`MsgUpdateClientConfig`): when a client's list is non-empty, `UpdateClient`, `RecvPacket`,
`Acknowledgement` and `Timeout` for that client are refused from any other account
(`gno/r/spectre/router`, `UpdateClientConfig` / `AllowedRelayers`). The operator runs the
relayers from configured, trusted endpoints and creates every client from a checkpoint it chose.

**Why proofs alone are not enough.** A proof shows that a quorum of the keys the client trusts
signed something. It says nothing about whether those keys still have anything to lose:

- *Long-range:* validators that have left the gno set keep their old keys. Within the
  SpectreClient's trusting period (14 days in `devnet/gno-to-eth.sh`) more than 2/3 of an old pinned
  set can sign a header of an alternative history, and the proof is valid. On Ethereum,
  sync-committee members cannot be slashed for what their sync-committee signatures attest, so a
  colluding 2/3 of a committee produces a valid step proof over a fake header. The gno Ethereum
  client has no trusting period, expiry or freezing at all (T05).
- *Economic:* gno has no staking module and no slashing: its validators are chosen by governance,
  so nothing is forfeited by signing two histories. The Ethereum light-client committee carries no
  stake at risk either. The proofs give soundness relative to "2/3 of these keys are honest", never
  an economic bound.
- *Setup:* the Groth16 keys are trusted setups. The N=4 ed25519 keys (`../prover/bin/n4`) and the
  step / committee-keys keys (ticket 04's cache) are single-party setups (`prover/gnark/setup.go`:
  "fine for dev/test artifacts, NOT for production keys"). Whoever ran them can forge proofs.

**Why the operator alone is not enough.** A compromised or malicious relayer still cannot forge
state: every header needs a valid proof over a real quorum and every packet a valid membership
proof, so the worst it can do is stop relaying (liveness), relay late, or replay packets that are
then NOOPs. Together: an attacker must both hold a signing quorum (or the setup's toxic waste) and
control the relayer. Neither layer is a reason to drop the other.

**The gno allow-list is opt-in per client (M01).** Before it, anyone could relay to gno, so layer 2
existed only on Ethereum; with a non-empty list it holds in both directions. An empty list (the
default, as in ibc-go) still lets anyone relay for that client. The list is set by the router admin
(the account that deployed the router realm, captured at deploy time) or by the client's
`CreateClient` signer, as ibc-go allows its authority or the client creator. The devnet harness sets
the list of the real Ethereum client to the `relayer` key (`devnet/eth-to-gno.sh setup`, sent by
`deployer`); the devnet-only `mocklc` client stays open.

*Creator caveat:* there is no `MsgDeleteClientCreator`, so the creator can always rewrite or clear
its client's list. On the devnet the creator of the real client is the `relayer` key itself, so
whoever holds the relayer key can also reopen the client to everyone. On a real network, create
clients from a key other than the relayer's, set the list right after creating each client, and
keep the admin and creator keys at least as safe as the relayer key: either can reopen the client.

## Liveness: timeouts and durable relayers

Neither changes what a proof can prove; both decide whether a sender gets its tokens back.

**Timeouts (M02).** Every send carries a timeout in unix seconds (the app uses now + 1 h; the gno
router accepts at most 24 h ahead, Spectre's ICS26 at most 1 day). A packet still unreceived when the
receiving chain's proven time passes its timeout is relayed as a timeout and refunded: gno's
transfer realm returns the escrowed ugnot or re-mints the burned voucher, Spectre's ICS20 does the
same on Ethereum. A timeout is proven by the opposite direction's relayer, the one that proves the
receiving chain to the sender chain (`eth-to-gno` times out gno's sends, `gno-to-eth` Ethereum's),
within ~30 s of a proven height past the timeout; towards gno that waits for Ethereum finality
(~2–3 min). Fail-closed rule: a timeout is listed only when the receiving chain's receipt is absent
at a height whose time is at or past the timeout; a receipt read that fails leaves the packet out
of that pass (it is never taken for "not received"), and both routers verify the non-membership
proof on chain before refunding, so a wrong relayer decision costs liveness, never a double spend.
If the opposite relayer is down, the refund waits for it.

**Durable relayers (M03, M04).** Each relayer persists its scan cursors in Spectre's
`cursors.json` (`.spectre-state/` next to its config), clamped to the oldest packet still queued or
in flight, so a restart rescans what only reached memory. A rescan relays nothing twice: the relay
module drops settled packets and a replayed receive is a NOOP on both routers. proverd and both
relayers run under `devnet.sh supervise` (a plain bash restart loop with backoff), started by
`make up`. Limits:

- The first start of a relayer has no cursor and scans only its startup lookback (gno: latest − 100
  blocks; Ethereum: 256 blocks): an older send needs an operator to set the cursor.
- *Prove-lock gap on SIGKILL:* `PROVE_LOCK` serializes the two provers, but a gno → Ethereum relayer
  killed while proverd proves for it releases the lock while proverd finishes that proof (~8–10 s),
  so `relayer-ethgno` may prove at the same time once (≈ 6 GB together). Closing it means taking the
  lock inside proverd per job (prover repository, out of scope).
- Only proverd, the relayers, the signer server and the app are supervised; the gno validators and
  the Ethereum containers are not. Logs are not rotated. After a reboot `make up` recreates the
  chains (balances and packets of the old chains are gone).

## The web app's signer (devnet only)

The bridge app (`ui/`) never holds a key: the browser sends chain-neutral intents to the local
signer server (`ui/server/signer.ts`), which holds the devnet `user` and `deployer` keys of both
chains. It binds 127.0.0.1, answers only requests addressed to localhost, refuses to start unless
both nodes report the devnet chain ids, and signs only for `spectre-gno-devnet` and `3151908`. Its
faucet sends from the deployer to any address on those devnets, unauthenticated. Anything else on
the machine can therefore sign as the test accounts: never point it at keys that hold value. On
the testnet users sign with MetaMask and Adena behind the same `Wallet` interface (README); there
the signer serves only the config and an RPC passthrough (§ Testnet).

## Trust assumptions per direction

### gno → Ethereum (SpectreClient on Ethereum)

| Assumption | Notes |
|---|---|
| More than 2/3 of the voting power of the pinned gno validator set is honest | the Groth16 circuit and the on-chain quorum check enforce the signatures, not honesty |
| The client's genesis header is the real chain | `relayer create-client-gno` takes it from one RPC with no witnesses (`shortcut:` in `relayer/chain/gno/genesis.go`) |
| The N=4 (and N=8, N=16) Groth16 setups were not subverted | single-party setups; `Groth16Verifier_N4.sol` exported from `bin/n4/vk.bin` (T01, T06); N8/N16 from one `build-prover-artifacts` run each, keys outside the repo (testnet ticket 02) |
| At most 16 signers are needed | the relayer sends the fewest signers over 2/3 of the pinned power; bucket 4 covers the devnet, Onyx (48 validators) needs 5 signers (bucket 8) at 518 total power and 9 (bucket 16) at its current 778. More concentrated-at-the-bottom sets need bucket 32+, which this laptop cannot set up |
| tm2 encoding on chain matches tm2 | header hash (16 amino leaves), validator-set hash and bptree proof spec, tested on live captures (T06, T07) |
| The operator relays, and holds `RELAYER_ROLE` | liveness of deliveries, acknowledgements and timeouts (timeouts of Ethereum's sends are proven by this path, of gno's sends by the other) |

### Ethereum → gno (Ethereum client realm on gno)

| Assumption | Notes |
|---|---|
| At least 2/3 of each period's sync committee is honest | the step circuit allows at most ⌊N/3⌋ absent (1 of 4 on the devnet; mainnet committees are 512) |
| The creation checkpoint is the real chain | `relayer-ethgno genesis` reads it from the configured beacon node; both committees given at creation are checked with committee-keys proofs, the checkpoint itself is trusted (as on AtomOne) |
| The step and committee-keys setups were not subverted | single-party setups in `../.spectre-gno-cache/eth-groth16`; VK hashes pinned in `testdata/groth16/` and in `relayer/ethzk` (T04, T09) |
| Nobody else relays | the router's allow-list for the client (set by the harness to `relayer`; empty means open) |
| The beacon node answers slot → block number honestly | used only to pick proof heights (from Gloas on, through the execution node: the payload bid's parent block); a wrong answer yields a proof the client rejects (T11) |
| A Gloas update's execution state is the block its header names | a Gloas light client header proves only the execution block hash; the state root and timestamp come from the RLP execution header beside it, accepted only if keccak256 of it is that hash (as AtomOne) |
| The client keeps up | no expiry: a client lagging more than `MAX_LAG` periods is replaced by the harness, not by the protocol (T11) |

## Devnet-only components

Never deploy or rely on these outside a local devnet:

- **`gno.land/r/spectre/testing/mocklc`**: a light client that accepts every proof except the
  literal `"bad"`. A client of this type lets anyone forge packets. The harness creates one
  (`gno.clients.ethereum_mock`) only until the real pair exists.
- **`gno.land/r/spectre/testing/mockapp`**: a test app bound to port `mockapp`, used by the router
  tests.
- The Groth16 keys above (single-party setups), the devnet keys the devnet profile
  `~/.spectre-gno-devnet/profile.json` points to (gnokey home, `keys/`), the test ERC20 with an open `mint`, Spectre's
  `E2ETestDeploy` (it grants the deployer every role), gnoland's `--skip-genesis-sig-verification`
  in `devnet/devnet.sh`, and the fixed trusting/unbonding periods in `devnet/gno-to-eth.sh`.
- The relayers as configured by the harness: plain-bash supervision (`devnet.sh supervise`), the
  in-process prover (see shortcuts).

## Testnet (Onyx ⇄ Sepolia)

The public deployment (testnet spec N04–N08, redeployed in F06 for the faucet tokens and GRC20
bridging): the gno packages on Onyx (`onyx-1`, gno **v1.9.0-rc.2**) under the address namespace
`gno.land/{p,r}/g1k0mme0wv97cu6l9p9l9wn7l2czqq8sxu7mdyea/v3/spectre/...`, Spectre's contracts on
Sepolia (11155111; router `0xbf0e…9cc5`, ICS20 `0x5abf…11b4`), the live client pair Onyx
`spectre-0` ⇄ Sepolia `gnoland-0` (SpectreClient `0x5E83…ffeC`; the new routers number their
clients from 0 again), relayers run by the operators. Addresses: `networks/testnet.json`; the
earlier sets are its `.retired` entries (below). It is a test deployment run by one party:
everything below can be changed or stopped by the operators, and the tokens are test tokens.

**Keys and where they live** (paths only; no secret is in a repository, profile, log or process
argument: gnokey gets its password on stdin, `cast`/`forge` and the relayers a keystore path and a
password-file path):

| Key | File | Role |
|---|---|---|
| Onyx `deployer` `g1k0mme0…dyea` | `~/.spectre-gno-testnet/gnokey/` (encrypted gnokey home), password `~/.spectre-gno-testnet/gno.password`, mnemonic `onyx-deployer.mnemonic` | owns the namespace (only it can add packages there, sub-paths such as `/v3` included; deployed packages are immutable), router admin, creator of the Onyx clients; owner of the retired mock GRC20 `SMT` |
| Onyx `relayer` `g173m38d…h7xm` | same gnokey home, `onyx-relayer.mnemonic` | the only allow-listed relayer of `spectre-0` (and of the retired sets' clients) |
| Onyx `user` `g13j966y…h6h` | same gnokey home, `onyx-user.mnemonic` | test user of the automated tests (`"test_user": true`) |
| Sepolia `deployer` `0x05b4…9B38` | `~/.spectre-gno-testnet/eth/sepolia-deployer.json` (JSON v3 keystore), password `~/.spectre-gno-testnet/eth.password` | AccessManager admin, ID/ERC20 customizer and delegate-sender roles, SignatureVerifier owner, creator of the SpectreClients; owner of the retired `STT` |
| Sepolia `relayer` `0xaCE5…0DBB` | `eth/sepolia-relayer.json` | the only `RELAYER_ROLE` holder |
| Sepolia `user` `0xCf3b…a504` | `eth/sepolia-user.json` | test user of the automated tests |

The directory is 700, the files 600, outside every repository; runtime state (relayer configs with
those paths, scan cursors, logs, binaries) is in `~/.spectre-gno-testnet-run`. The trial
namespace's key (`~/.spectre-gno-onyx`, `g142eafq…xgty`) is not used by the bridge.

**Who can change what.**

- *Onyx router admin* (the Onyx deployer, captured when the router was deployed): sets any
  client's relayer allow-list (`UpdateClientConfig`), so it can open a client to every relayer or
  replace ours. Light-client types and ports were registered at deploy time by the namespace's own
  realms; nothing else in the router has an admin. Anyone can create a client of their own (as in
  ibc-go), which does not touch ours; only a client's creator registers its counterparty, once.
- *Allow-list:* `spectre-0` accepts `UpdateClient`, `RecvPacket`, `Acknowledgement` and `Timeout`
  only from the Onyx relayer (`devnet/testnet.sh allowlist-check`: the user is refused).
- *Sepolia AccessManager admin* (the Sepolia deployer, no delay): upgrades ICS26Router and
  ICS20Transfer (UUPS) and the voucher/escrow beacons at once, so it controls every escrowed token;
  grants and revokes every role, `RELAYER_ROLE` included. Spectre's delayed `UPGRADER_ROLE`
  (`accessManagerSetProductionUpgradeRoles`) is not applied on testnet. As SignatureVerifier owner
  it can replace the Groth16 verifier of a bucket (`setBucket`), i.e. what the SpectreClient
  accepts as a quorum proof. As ID customizer it names clients when adding them.
- *Faucet tokens* (F02): `SPT` on Sepolia (`0x02e3…10bd`, plain contract, no proxy) and `SGT` on
  Onyx (`r/<ns>/v3/spectre/faucetgrc20`, immutable package) have **no owner and no admin**: anyone
  mints 10 per claim, once per hour per address (block time on each chain), and nobody else mints.
  New addresses are free, so the supply is unbounded and the tokens have no value; the hourly wait
  is a courtesy limit, not a supply cap. The retired owner-mint mocks `STT`
  (`0x9850…7d2a`) and `SMT` stay with the deployers, unused.

**GRC20 escrow** (F03, `gno/r/spectre/transfer`):

- *Which tokens:* besides ugnot and its own vouchers, the transfer realm accepts a denom only if
  `gno.land/r/nt/grc20reg/v0` holds it. The registry keys a token by `<registering realm's
  path>.<SYMBOL>` and takes only a `p/nt/grc20/v0` Token created by that realm, so a key names one
  realm's token and no realm can register under another's path; an unregistered key, a bare realm
  path or another symbol of the same realm is refused (unit tests, F03).
- *What runs:* the registry hands out the Token object, and the realm moves it through the standard
  `p/nt/grc20/v0` teller code (`TransferFrom` into escrow, `Transfer` out). No token-realm code runs
  inside the bridge's call (no callback, no reentrancy), and a pull moves exactly the amount or fails.
- *What is not checked:* the registry is open to every realm, and a token is only as sound as its
  issuer. The issuing realm holds the token's private ledger and can mint, burn or move any
  balance, the transfer realm's escrow included, which would leave that token's Ethereum vouchers
  unbacked. The bridge does not vet tokens (Spectre's ICS20 on Ethereum takes any ERC20 the same
  way). SGT's realm exposes nothing beyond `Faucet` and the standard user calls.
- *Per-client escrow:* escrow is counted per (source client, key), as ibc-go escrows per channel. A
  returning voucher is paid only from the escrow of the client it came back over; an error
  acknowledgement or a timeout refunds the sender from the same escrow; a release beyond it is an
  error acknowledgement with no state change. `EscrowedGRC20(client, key)` reads it; the realm's
  token balance is the sum over clients plus whatever was sent to its address directly (stranded:
  the realm has no withdrawal).
- *Allowance:* the user approves the transfer realm's address (`gno.realms.transfer_address`,
  derived from its path; the e2e derives it again) and then calls `Transfer`, which must be a direct
  user call (MsgCall). A realm cannot call it, so only the owner of an allowance can make the bridge
  spend it; an allowance left over (approved more than sent) stays usable by its owner only.
- *Ethereum side:* unchanged Spectre ICS20, which creates an IBCERC20 voucher for
  `transfer/<gnoland-N>/<key>` (amounts 1:1 in base units). IBCERC20 reports 18 decimals unless the
  ERC20 customizer (the Sepolia deployer) sets metadata, which the operators did not do: wallets
  other than the app show GNOT and SGT vouchers (6 decimals) 10¹² too small, named by their denom
  path (checked on the SGT voucher `0x2d70…907d`).

**Onyx runs gno v1.9.0-rc.2 (= v1.9.0), and so does the devnet since F08** (F06, F08). Onyx upgraded at height 1861500
(2026-12-14). Its package approver (gpao) checks submissions with v1.9 rules and leaves a package
that fails them *parked*: no transaction, no error, no public reason. Our `ethclient` stayed parked
twice (v1.9 refuses a variable named `cur` and shadowing the builtin `address`) until it was fixed. **Before deploying
to Onyx, lint the whole `gno/` tree with the chain's gno version** (`<workspace>/gno-v1.9.0/bin/gno lint -root-dir
<workspace>/gno-v1.9.0 ./...`, the devnet's own toolchain; `devnet/gno-to-eth.sh stage` lints the staged packages with it).
The devnet's genesis admits ed25519 validator keys only, as Onyx: v1.9's default also admits secp256k1, which Spectre cannot prove.

**The client-creator caveat is closed on testnet.** The router admin (Onyx deployer) creates the
Ethereum client and sets its allow-list (N07), so the relayer key, which sends every relay tx, can
neither reopen the list nor register a counterparty. The admin and creator are one key: keep it
offline-safe; whoever holds it can reopen the client.

**Single-party Groth16 setups.** All proving keys were set up by the operators on one machine; no
ceremony. Whoever kept the setup randomness can forge proofs for that circuit, i.e. forge any
header the client accepts:

- Ethereum → gno: `committeekeys`, `step`, `stepfast` at Sepolia's committee of 512 (N06, cache
  `<workspace>/.spectre-gno-cache/eth-groth16-512`, VK hashes `testdata/groth16/v2/vk.sha256`, keys
  embedded in `gno.land/p/<ns>/spectre/ethgroth16/v2`); the client refuses a client state whose
  committee size is not its verifier's, so devnet keys never verify testnet updates.
- gno → Ethereum: ed25519 buckets 4 (`prover/bin/n4`), 8 and 16 (N02, `setup_cache.prover_bin`,
  provenance with sha256 of every artifact); the Sepolia verifiers are exports of those `vk.bin`
  files (`devnet/testnet.sh verify-eth` checks the deployed bytecode). Onyx needs bucket 8 today
  (8 signers clear 2/3); a set needing more than 16 signers stops the gno → Ethereum path.

**Trust in public RPCs.** The relayers, the client creation and the app read the chains through
public endpoints named in the profile: Sepolia execution and websocket RPC and a second beacon API
from publicnode, the beacon light-client API from Lodestar (ChainSafe; publicnode serves none), and
Onyx's RPC and tx-indexer, both run by one operator (Onyx's). They cannot forge state the
clients accept (every update needs a valid proof, every packet a membership proof), but:

- *Trust roots:* each client's starting point was read from them. The Sepolia checkpoint came from
  Lodestar and was cross-checked against publicnode's beacon API and its execution state root; the
  Onyx header and validator set came from the Onyx RPC and were cross-checked against the Onyx
  indexer, which has the same operator, so that check guards against transport errors, not against
  that operator (N07). The commit signatures at the trust height were not verified separately.
- *Liveness:* an endpoint that is down, slow or rate-limiting stalls the relayers (they retry) and
  the app's balances and history; Sepolia `eth_getLogs` and Onyx `status` timeouts were seen. Onyx's
  RPC limits requests per IP (seen from 2026-12-16): a relayer catching up on old blocks, or app
  pages plus the relayers on one machine, are refused for about a minute at a time (F07); the
  relayers share that limit with everything else on the operators' machine.
- *Display:* the app shows what those endpoints answer (balances, history, steps); a lying endpoint
  can mislead the page, not the chains.
- The SpectreClient on Sepolia rejects headers older than its clock drift, 120 s on the live
  `gnoland-0` (the first set's original `gnoland-0` kept 30 s, too tight for Sepolia, N08).

**Devnet-only parts excluded on testnet.** `mocklc` and `mockapp` are not in the testnet package
list and were never deployed to Onyx (the harness creates no mock client off the devnet). Sepolia
uses `TestnetDeploy` instead of `E2ETestDeploy`: only the relayer holds `RELAYER_ROLE`, the test
ERC20 is the ownerless faucet token, nothing minted at deploy. The signer server refuses the testnet's chain ids unless
started with `ALLOW_TESTNET_LOCAL_SIGNER=1`; without it it signs nothing and has no faucet (users
sign with MetaMask and Adena; the faucet buttons link to the official faucets), with it (automated
tests only) it signs transfers with the one key per chain the profile marks `"test_user": true` and
never loads a deployer key; its token faucet buttons sign the same public claim anyone can make.
The retired SMT realm (`r/<ns>/spectre/testing/mockgrc20`, first set) is a test token by design.

**Retired sets and leftovers on the chains** (`networks/testnet.json` `.retired`, F06).

- *First set* (namespace `g1k0mme…dyea`, packages directly under it; Sepolia router `0x206b…f099`,
  ICS20 `0xa2e4…2c94`): its pairs `spectre-0`/`gnoland-0` (30 s drift, abandoned 2026-12-15) and
  `spectre-1`/`gnoland-1` (SpectreClient `0xc262…a198`) have no relayer since 2026-12-16; nothing was
  in flight. Swept by `devnet/testnet.sh sweep --execute`; **abandoned test tokens** it could not
  return: 3 STT escrowed on the old Sepolia ICS20 (escrow of `gnoland-1`) whose vouchers
  `ibc/3AA6188F…A247` sit with the Onyx user, and **2.5 GNOT escrowed on the old Onyx transfer
  realm** (`spectre-1`) whose vouchers `0x3f18…6172` are held by
  `0x97b1863e137d8b78c7308dd82503450de2b2142c` (not a profile key; likely a manual MetaMask test).
  Returning either needs the old relayers: not worth it. 97 STT and 1000 SMT stay with the deployers.
- *`/v2` set* (`g1k0mme…dyea/v2`): `ibc`, `router`, `transfer`, `ethgroth16/v2` live but never used;
  `p/…/v2/spectre/ethclient` still parked by gpao (if it is ever enabled, its storage deposit is
  charged to the deployer). No client, no funds.
- `0x47bdab2d11b78ecc92c14a7205049386b9b7e38b` on Sepolia: the SignatureVerifier of the first
  deploy attempt, whose creation ran out of gas (tx `0xf2284697…1703`): no code there, nothing
  points at it.
- Each default acceptance run (`TestBridgeAcceptance` on testnet) and each testnet browser journey
  leaves 1 SPT escrowed on Sepolia and its voucher with the Onyx user (the GNOT and SGT vouchers go
  home); `TestTestnetVoucherReturn` sends one home per run. After F07: 3 SPT so, plus 1 SGT escrowed
  on Onyx (`spectre-0`) whose voucher the Sepolia user holds (a journey attempt that stopped before
  sending it back).
- The trial namespace `g142eafq…xgty` on Onyx (older, immutable copies of the packages) and its key
  with ~22.5 GNOT.
- `devnet/testnet.sh sweep` (dry run; `--execute` sends) returns the relayer's and test user's ETH,
  GNOT, SPT, SGT and their Sepolia vouchers to the deployers; gno-side SPT vouchers come back only
  through a return transfer, and the deployers keep their own funds.

## gno.land mainnet ⇄ Sepolia

The third profile (`networks/mainnet.json`, ticket `spectre-gno-mainnet/01`): the gno set on gno.land
mainnet (`gnoland-1`, gno v1.9.0) under `gno.land/{p,r}/nym-trustless001/spectre/...`, the client pair gnoland-1
`spectre-0` ⇄ Sepolia `gnoland1-0`, and the **testnet's Sepolia contracts** (router `0xbf0e…9cc5`,
ICS20 `0x5abf…11b4`, verifiers, tm2 modules, SPT), which the two pairs share. Relayers run by the
operators on one machine. **It is unaudited, and real GNOT is at stake: keep amounts small.**

- **Real GNOT is escrowed against Sepolia vouchers.** GNOT (or any registered GRC20) sent from
  gnoland-1 stays in the transfer realm's escrow on gnoland-1 for `gnoland1-0`, and an IBCERC20
  voucher is minted on Sepolia, a testnet whose ETH is free. Whoever holds the voucher, or can make
  the gnoland-1 side believe a Sepolia packet, releases that GNOT. So the escrow is exactly as safe
  as each of these:
  - *the Sepolia AccessManager admin* (the testnet's Sepolia `deployer`, a keystore in
    `~/.spectre-gno-testnet/`, shared by both pairs): it can upgrade ICS26Router and ICS20Transfer
    with no delay, so it can write any packet commitment on Sepolia, which the Ethereum client
    realm on gnoland-1 then proves and the transfer realm honours, and so empty the escrow. It also
    grants `RELAYER_ROLE` and replaces bucket verifiers;
  - *the gnoland-1 router admin* (the gnoland-1 `deployer`): it sets the allow-list of `spectre-0`;
  - *Sepolia's finality*: the Ethereum client realm follows Sepolia's sync committee. A testnet's
    validators carry no economic stake comparable to mainnet's;
  - *the circuits and their setups*: single-party Groth16 setups by the operators (no ceremony),
    committee 512 for Sepolia and buckets 4/8/16 for gnoland-1's 17 validators (7 of the top
    validators' signatures exceed 2/3 of the power; bucket 16 when one of them misses);
  - *the code*: no audit of the realms, the light clients, the relayers or Spectre's contracts.
- **Allow-lists:** `spectre-0` on gnoland-1 accepts relaying only from the gnoland-1 `relayer`
  (`SPECTRE_NETWORK=mainnet devnet/testnet.sh allowlist-check`: the user is refused). On Sepolia,
  `RELAYER_ROLE` is held by the testnet relayer and the mainnet relayer `0xD77A…DC69`: each could relay
  either pair's packets (still only with valid proofs), and the role is per router, not per client.
- **Namespace:** `nym-trustless001`, an open-tier name the deployer registered in `r/sys/namereg/v0`
  (`r/sys/names` lets only the address that name resolves to deploy under it). The name is the
  deployer's for as long as `r/sys/users` maps it there; deployed packages are immutable either way.
- **Keys.** gnoland-1 `deployer` (namespace owner, router admin, creator of `spectre-0`), `relayer`
  and `user` (test user) are in `~/.spectre-gno-mainnet/` (encrypted gnokey home, `gno.password`,
  `gnoland-1-<key>.mnemonic`), with the Sepolia relayer keystore `eth/sepolia-relayer.json` and
  `eth.password`; directory 700, files 600, never in a repository, log or argument. The Sepolia
  deployer and user are the testnet's keystores. Run state is in `~/.spectre-gno-mainnet-run/`.
- **Test tokens on a real chain:** SGT (`r/nym-trustless001/spectre/faucetgrc20`) is the same public faucet
  token as on Onyx: anyone mints it, it has no value. SPT vouchers (`ibc/…`) on gnoland-1 are as
  worthless as SPT. Their presence on gnoland-1 says nothing about value.
- **Liveness:** if the relayers stop, a gnoland-1 send times out after the app's 1 h and is refunded
  once a relayer delivers the timeout. Sends are refunded, never lost, while the clients stay within
  their 14-day trusting period.
- Never run `sweep`, `deploy-eth` or `retire` with the mainnet profile: the Sepolia user and the
  contracts belong to the testnet too.

## Deviations from Spectre on AtomOne

Behaviour: Spectre on AtomOne (ibc-go v10 core v2 with Spectre's native `spectre` module) and its
relayer. Where this port differs:

**Router realm (T02, T11)**

- The relayer allow-list (ibc-go v10 `MsgUpdateClientConfig`) takes a comma-separated address
  string (MsgCall cannot carry a list), and the authority is the router's deployer, fixed at deploy
  time, instead of the governance module. There is no `MsgDeleteClientCreator`: a client's
  creator can always change its list. The caller checked is the realm calling the router, so
  relaying through another realm or a MsgRun script is refused for a listed client. No ibc-go
  `message` event, no async acknowledgements, no client upgrade, recovery or misbehaviour
  messages.
- A failed receive cannot roll back app state (gno has no cache context): apps must not mutate on
  failure; a panic in a callback aborts the whole transaction.
- Light-client types and ports are registered at deploy time by realms in the router's namespace
  (`gno.land/r/spectre/...`) instead of being compiled into the chain. Client ids are
  `{type}-{N}` from one global counter.
- Provable state lives in realm params at `"/pv/vm:<router>:" ‖ ICS24 key` in the main store, so
  the counterparty merkle prefix is `["main", "/pv/vm:gno.land/r/spectre/router:"]` and proofs are
  bptree + simple instead of IAVL + simple.
- Replay of a received sequence returns NOOP before the proof is checked (as ibc-go); Spectre's
  Solidity router checks the proof first, then emits `Noop`.

**ICS20 realm (T03)**

- Amounts are int64 (gno coins and GRC20 balances): a larger incoming uint256 gets the error
  acknowledgement; with an 18-decimal ERC20 one transfer caps at about 9.22 tokens.
- One native denom (ugnot), plus GRC20s registered in `grc20reg` (F03, an addition: AtomOne has no
  GRC20s), both escrowed per source client. Vouchers go back only over the client they came from
  (no forwarding); no denom metadata, vouchers are not registered in `grc20reg`, no voucher
  transfers between gno users.
- Only the canonical success acknowledgement `{"result":"AQ=="}` counts as success (ibc-go accepts
  any JSON success ack); denom parsing is reduced to Spectre's Solidity prefix rule.
- No rate limits, no pause, no forwarding or callback memos.

**Ethereum client (T05, T09; replaces AtomOne's native BLS module, ADR 0001)**

- Groth16 committee-keys and step proofs instead of BLS; committees are registered per period
  (TMP), not current/next in the consensus state; ≥ 2/3 participation is the circuit's rule, not
  `min_sync_committee_participants`. No sync aggregate in the header; the header is flat (TMP
  `ZkUpdate` order) and the attested header is a bare beacon header.
- Creation carries both committees in full with committee-keys proofs, verified on creation
  (AtomOne trusts summarized committees).
- A rotation for an already registered period is rejected, even with the same committee (AtomOne
  accepts a matching one).
- No misbehaviour, freezing, expiry or trusting period (`Status` is always `Active`); no "current
  slot from block time" check on the signature slot.
- No pruning of consensus states; headers from Electra on (Electra, Fulu, Gloas; testnet ticket
  01 added Gloas with AtomOne's rules: gindices 735/2946, block hash at 2856 or padded 812, RLP
  execution header); only the non-fast step circuit; the period-0 committee cannot be fetched.
- Metered entirely by the gno VM (about 8–13M gas per update), unlike AtomOne's unmetered BLS and
  MPT code.

**SpectreClient and Solidity (T06)**

- The header type is the tm2 header (16 amino leaves, zigzag integers, bech32 proposer), the
  validator-set hash is tm2's, and `verifyMembership` uses `[bptreeSpec, tendermintSpec]`; on this
  branch the client is tm2-only (CometBFT headers no longer hash). Circuit, verifying keys, public
  inputs and quorum rules are unchanged.
- Precommit mapping: missing → ABSENT, precommit for another block → NIL, only COMMIT slots are
  proven.
- `Groth16Verifier_N4.sol` is tracked in git (upstream ignores it). Misbehaviour on tm2 headers is
  not exercised with a real proof.

**Relayer (T07, T08, T10, T11, T12)**

- Two processes, one per direction (`relayer start` for gno → Ethereum, `relayer-ethgno` for
  Ethereum → gno), each relaying its direction's packets and the other direction's
  acknowledgements; AtomOne's relayer serves both directions from one process.
- The gno source polls `block_results` every second (tm2 has no event subscription or tx search)
  and only trusts events emitted by the configured router realm. The ABI encoding of updates
  happens in Spectre's unchanged EVM destination, as on the Cosmos path.
- The gno destination signs with gnoclient, simulates and adds 20% gas (capped), reads receipts
  and commitments straight from the main store (qeval cannot call crossing functions), and sends
  the client update and packets in one multi-message transaction.
- Proof height towards gno is the beacon slot of the finalized header, mapped to its execution
  block through the beacon API. The gno Ethereum client has no expiry, so there is no
  expiry-driven refresh.
- Timeouts: each gno path proves one chain to the other, which is what the OPPOSITE direction's
  timeouts need, so `gno-to-eth` times out Ethereum's sends (gno's non-membership of the receipt,
  through the SpectreClient) and `eth-to-gno` times out gno's sends (Ethereum's non-membership,
  through the Ethereum client on gno). Each module's source lists the counterparty's sends that
  expired unreceived (`relayer/chain/gno/timeout.go`) and the relay module's packet flush relays
  them every 30 s, folded with the client update. Spectre's Cosmos timeout scanners
  (`services/timeout_scan.go`) are not used: they read a Cosmos endpoint and a pending tracker the
  same process fills, while here one process sees a send and the other proves its timeout. A
  timeout is listed only for a send whose timeout is at or before the time of the proven height on
  the receiving chain, and whose receipt that chain does not hold; a failed receipt read leaves the
  packet out (never "not received"), and both routers verify the non-membership proof on chain.
- Neither gno path has the Cosmos paths' other extras: pending tracker, drop ledger, ack watch,
  flush of the path's own sends, pinned-set rotation, status endpoint, signer locks. They do persist
  their scan cursors in Spectre's `cursors.json` (MVP ticket 03).
- The step and committee-keys prover runs inside `relayer-ethgno` (AtomOne's relayer calls
  `proverd` over gRPC for its only circuit). The gno → Ethereum relayer takes the machine-wide
  `PROVE_LOCK` around each proof it asks proverd for (`relayer/cmd/gno_provelock.go`).
- The devnet's geth has no websocket, so the Ethereum subscriber finds events with its recovery
  scans (rerun every ~2 s), and asks the gno destination for receipts and commitments instead of a
  Cosmos endpoint.

## Known shortcuts

Every `shortcut:` comment in both repositories (re-checked for M09: `grep -rn "shortcut:"` over this
repository outside `node_modules`, and over Spectre's files changed on branch `gno` since `adc51026`),
plus the one known limit kept only in ticket notes (consensus-state pruning):

| Where | Limit, and when to fix it |
|---|---|
| `gno/r/spectre/transfer/transfer.gno` (Transfer) | vouchers only go back to their source; add forwarding with multi-hop routes |
| `gno/r/spectre/transfer/transfer.gno` (receive) | ugnot and GRC20s are the only tokens that can return home; add escrowed vouchers with forwarding |
| `gno/p/spectre/ethclient` (T05 notes) | consensus states are never pruned (one per update); add AtomOne-style pruning before a long-running network |
| `relayer/chain/gno/destination.go` | simulated gas is capped at `gas_limit`; a bigger batch fails out of gas; raise the limit |
| `relayer/chain/gno/genesis.go` | the SpectreClient genesis header comes from one RPC, no witnesses or pinned hash |
| `relayer/chain/gno/ethbuilder.go` | the period-0 committee is not available; read it from a period-0 bootstrap if ever needed |
| `relayer/cmd/gno.go` | gno → Ethereum path without the Cosmos path's extras (list above); add them before running unattended |
| `relayer/cmd/ethgno/ethgno.go` | Ethereum → gno path without the eth → cosmos extras |
| `devnet/devnet.sh` (`supervise`) | a gno → Ethereum relayer killed mid-proof leaves proverd finishing that proof (~8–10 s) outside `PROVE_LOCK`, so the two provers can overlap once; take the lock inside proverd per job to close it |
| `relayer/chain/gno/timeout.go` (`TimeoutSource`) | Ethereum's outstanding sends are probed in the newest 200 sequences only (no rotating cursor); add one before a pair has more than 200 sends in flight |
| `relayer/ethzk/cmd/relayer-ethgno/main.go` | in-process prover (~3 GB while proving); move it behind a service like proverd before production |
| `relayer/cmd/gno_provelock.go` | a proof wait abandoned mid-proof keeps `PROVE_LOCK` until the process's next proof ends; move the lock into the prover service if relayers share one |
| `ui/src/chain/ethReader.ts` (`packetEvents`) | on the devnet the app's Ethereum history scan reads to the head, so a reorg past a cached block would keep a stale log (one proposer there); the testnet reads to the finalized block (N10) |
