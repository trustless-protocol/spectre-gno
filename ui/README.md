# Bridge UI

The Spectre on gno bridge web app for the local devnets and the Onyx ⇄ Sepolia testnets. React 18 + TypeScript + Vite + viem +
TanStack Query, plain CSS (structure after decentrio/Dividend-Bridge-UI). It shows both test
accounts' balances with a faucet for each chain (MVP 05), and sends tokens both ways with a tracker
per packet: ugnot gno → Ethereum (MVP 06), the test ERC20 Ethereum → gno, and either voucher back to
its origin chain (MVP 07). The transfer history is found on chain, each step names its transaction,
an About panel says what each direction proves, and a stepper guides the demo path (MVP 08).

```sh
make up          # at the repository root: devnets, relayers, signer and this app's build on :37173
npm install
npm run signer   # local signer server, http://127.0.0.1:37180 (needs the devnet and its profile)
npm run dev      # the app, http://127.0.0.1:37173 (proxies /api and /rpc to the signer)
npm test         # unit tests (vitest): amounts/units, Backend with fakes, tracker and history on recorded devnet facts
npm run typecheck

npm run e2e:install   # once: Playwright's chromium, kept in node_modules
PROVE_LOCK=/tmp/…/prove.lock flock -o /tmp/…/e2e-v2.lock npm run e2e   # live, see "Tests"; uses the stack's app when `make up` serves it
```

Needs the shared devnet up with both paths set up (`devnet/devnet.sh up`, `devnet/gno-to-eth.sh
setup`, `devnet/eth-to-gno.sh setup`); it reads the active network profile (`server/profile.ts`:
`SPECTRE_NETWORK`, default devnet, i.e. `$SPECTRE_DEVNET_DIR/profile.json`, default
`~/.spectre-gno-devnet`; format in `devnet/README.md`), and so do the Playwright helpers. No relayer is needed for balances and the faucet. Ports (`SIGNER_PORT`,
`UI_PORT`) sit outside the ranges Windows reserves under WSL.

## Layers

```
screens (src/screens)  ──>  Backend  ──>  ChainReader (gno, Ethereum)   read-only
                                     └─>  Wallet (gno, Ethereum)        signs intents
```

Interfaces in `src/chain/types.ts`:

| Interface | Methods | Now | Later |
|---|---|---|---|
| `Wallet` | `address()`, `chainId()`, `signAndSend(intent, onConfirm?)` → tx hash; `onConfirm({hash, height})` once in a block; rejects (never confirms) when refused or reverted | `LocalKeyWallet` (both chains), `MetaMaskWallet` (Sepolia: EIP-1193 via a viem walletClient), `AdenaWallet` (Onyx: Adena's injected provider), all in `src/chain/wallets.ts` | |
| `Intent` | `ics20Transfer {denom, amount, receiver, sourceClient, timeoutTimestamp, memo}`; bigints, base units, unix seconds. `faucet {chain, token}` (spec F4) | gno: MsgCall `Transfer` (with `-send` for ugnot; a GRC20, denom = its registry key `<realm>.<SYMBOL>`, is the realm's `Approve(transfer realm address, amount)` first); Ethereum: `approve` then `sendTransfer`, one intent. `faucet`: Ethereum `faucet()` of the token, gno MsgCall `Faucet` of the realm | |
| `ChainReader` | `balances(owner)` → `TokenBalance[]`; packet facts: `sentPacket(tx)` → `PacketRef`, `hasCommitment(sourceClient, seq)`, `incoming(destClient, seq)` → `{receipt, ack: success\|error\|null}`; history: `instance()` (first block's hash), `packetEvents(from)` → the router's `PacketEvent`s (send, recv, ack, timeout with tx, height, block time, ICS20 data) up to the head | `GnoReader` (`abci_query` bank balance, qeval `transfer.BalanceOf`; router params from the main store, `tx` for `send_packet`; `blockchain`/`block_results`/`block` for events), `EthReader` (viem: ERC20, `ibcERC20Contract` voucher; `ICS26Router.getCommitment`, the `SendPacket` log; `getLogs` of the router's four packet events) | escrow |
| `Backend` | `accounts()`, `balances()`, `faucet(chain)` (devnet deployer), `claim(chain)` (the faucet token, signed by the wallet; refused with `FaucetWaitError` and the next claim time within the wait, read via `ChainReader.nextClaim`), `send(chain, intent, onConfirm?)`, `sentPacket(chain, tx)`, `track(packet)` → `{stage, committed, incoming}`, `history()` → `HistoryEntry[]` | `ChainBackend` (`src/backend.ts`) | |

Wallet choice is configuration, read once in `createWallets` (`src/main.tsx`): the default follows
the profile's network (`/api/config` `network`): devnet `local`, testnet `metamask` and `adena`.
`VITE_ETH_WALLET=local|metamask` and `VITE_GNO_WALLET=local|adena` override it; `local` off the
devnet also needs `VITE_ALLOW_TESTNET_LOCAL_SIGNER=1` and a signer server started with
`ALLOW_TESTNET_LOCAL_SIGNER=1`. Screens, Backend and readers do not change when it does; above them
`src/screens/NetworkWarning.tsx` warns, per extension wallet, when it sits on another network, with
a button that asks it to switch.

## Local signer server (`server/signer.ts`)

A Node process (`node server/signer.ts`, types stripped by Node) that holds the devnet test keys:
the Ethereum `user` and `deployer` keys from the key files the profile names, and the gno `user` and
`deployer` from a private copy of the profile's gnokey home. Realm paths (so the gno namespace),
contract addresses and client ids in `/api/config` come from the profile too. Keys never leave it.

| Endpoint | Does |
|---|---|
| `GET /api/config` | chain ids, ICS20/ERC20 addresses and ERC20 metadata, transfer realm, client ids, the accounts it signs for, faucet amounts. No keys |
| `POST /api/sign` | `{chainId, intent}` (bigints as decimal strings): signs as the chain's `user`, answers `{hash, height}` once included (`server/intents.ts` `plan`: a GRC20 transfer is two gnokey calls, Approve then Transfer; a `faucet` intent only for the profile's `faucet_token` on that chain) |
| `POST /api/faucet` | `{chain: gno\|eth, address}`: the deployer sends 10 GNOT (gno) or mints 5 test ERC20 (Ethereum) to any devnet address |
| `POST /rpc/gno`, `/rpc/eth` | JSON-RPC passthrough to the devnet nodes (geth sends no CORS headers) |

It signs only for the chain ids of its network (`server/keys.ts` `CHAINS`: devnet
`spectre-gno-devnet` / `3151908`, testnet `onyx-1` / `11155111`): the profile must name that pair, the
nodes must report it at start, and `/api/sign` refuses any other `chainId`. It binds 127.0.0.1,
answers only requests addressed to localhost, and sends one transaction at a time per account.

On testnet (`SPECTRE_NETWORK=testnet`) it serves `/api/config` and the RPC passthrough and **signs
nothing** (`local: null`; `/api/sign` refuses; no faucet), since the user's MetaMask and Adena sign.
`ALLOW_TESTNET_LOCAL_SIGNER=1` (for the automated tests) lets it sign transfers with the one key per
chain that the profile marks `"test_user": true` (`gno.keys[]`, `ethereum.keys[]`); it refuses to
start if there is not exactly one per chain, and still signs only for `onyx-1` / `11155111`. The
gno key comes from the profile's gnokey home with `gnokey_password_file`, the Ethereum key from
`private_key_file` or a v3 keystore (`keystore` + `password_file`, scrypt, as geth and `cast wallet`
write it). The deployer key is never loaded on testnet.

## Testnet wallets (MetaMask on Sepolia, Adena on Onyx)

```sh
SPECTRE_NETWORK=testnet npm run signer   # config + RPC passthrough from networks/testnet.json; signs nothing
npm run dev                              # http://127.0.0.1:37173: MetaMask and Adena by default on testnet
```

The testnet profile must be complete (tickets 04, 05, 07: realms, contracts, clients). Open the page
in a browser with both extensions; each asks once per page load to connect (a refusal sticks until
reload, so polling never re-prompts).

- **MetaMask** (`MetaMaskWallet`, viem walletClient over `window.ethereum`): connect with
  `eth_requestAccounts`, then `eth_accounts` and `eth_chainId`. Before signing, on another chain it
  asks `wallet_switchEthereumChain` to Sepolia (`0xaa36a7`), adding it with `wallet_addEthereumChain`
  on 4902, and refuses if the wallet is still elsewhere. A transfer is LocalKeyWallet's Ethereum
  path: `approve(ICS20Transfer, amount)` then `sendTransfer`, each simulated (`eth_call`), sent and
  waited for; `onConfirm` after the sendTransfer receipt; a reverted receipt rejects. A refusal
  (EIP-1193 code 4001) is "Rejected in MetaMask". Get Sepolia ETH and the test ERC20 elsewhere: the
  testnet has no built-in faucet.
- **Adena** (`AdenaWallet`, `window.adena`): `AddEstablish('Spectre on gno')` (also fine:
  `ALREADY_CONNECTED`), `GetAccount` for address and chain id. Before signing, on another network it
  asks `SwitchNetwork('onyx-1')`, on `UNADDED_NETWORK` first `AddNetwork({chainId: 'onyx-1',
  chainName: 'Onyx testnet', rpcUrl: <profile gno.rpc>})`, and refuses if Adena is still elsewhere.
  A transfer is one `DoContract` with a `/vm.m_call` of the transfer realm's `Transfer` (path from the
  profile, so under the namespace), `send: "<amount>ugnot"` for ugnot (empty for a voucher), and
  `commit: true`, so Adena answers once the tx is in a block. A GRC20 send is the token realm's
  `Approve(<gno.realms.transfer_address>, amount)` and the `Transfer` as two messages of one
  `DoContract`, so one approval: Adena validates and signs every message of the request as one
  document (onbloc/adena-wallet @ `02b38c62` and @ `ee9dd38d`: `inject/executor/executor.ts`
  `validateMessages` loops over all; `services/transaction/transaction.ts` `createDocument` maps
  them all into `msgs`). A faucet claim is one MsgCall of the realm's `Faucet` (without it Adena broadcasts sync and
  returns no height). The hash Adena returns (upper-case hex, tm2-js-client 4.0.0) becomes gnokey's
  base64 form, which the tracker reads. A `*_REJECTED` answer is "Rejected in Adena"; a
  `TRANSACTION_FAILED` answer or a check/deliver error rejects.
- Each warns at the top of the page when the wallet sits on another network ("MetaMask is on network
  1, not Sepolia (11155111)…") with a "Switch to Sepolia" / "Switch to Onyx" button.
- The automated tests use the local signer instead: `ALLOW_TESTNET_LOCAL_SIGNER=1
  SPECTRE_NETWORK=testnet npm run signer` and `VITE_ETH_WALLET=local VITE_GNO_WALLET=local
  VITE_ALLOW_TESTNET_LOCAL_SIGNER=1 npm run dev`, with the test-user keys marked in the profile.

## Faucet tokens (spec F1, F2, F4)

With `ethereum.faucet_token` / `gno.faucet_token` in the profile (`/api/config` `eth.faucetToken`,
`gno.faucetToken`, `gno.transferAddress`; each optional, the app runs without them), each chain
card gets a `Faucet: <SYMBOL>` button (`faucet-token-{gno,eth}`; `-done` on success, `-wait` with
`data-next` = unix seconds when refused) that signs the `faucet` intent with the chain's wallet. It
reads the token's next claim time first (Ethereum `nextClaim`, gno qeval `NextClaim`) and refuses
without a prompt within the wait; a claim that fails and is then within the wait shows the time too.
The gas faucets stay as they were (testnet links, devnet deployer). The gno list shows the GRC20
(`grc20`, qeval `<realm>.BalanceOf`, denom = its registry key) and, if the faucet ERC20 is not
`contracts.erc20`, its voucher; Ethereum shows that ERC20 (`faucet-erc20`) and the GRC20's IBCERC20
(`voucher-grc20`, `transfer/<gno client>/<registry key>`, the GRC20's decimals).

## Send (`src/screens/Send.tsx`)

A direction switch (gno → Ethereum, Ethereum → gno) and a token list made of the source wallet's
balances: the chain's own token goes out (ugnot; the test ERC20), a voucher goes back to its origin
(gno `ibc/…` of the ERC20; Ethereum's IBCERC20 of ugnot, listed once it exists). The receiver
defaults to the wallet on the other chain. Refused before sending, with the reason: an amount that
is not a positive number with at most the token's decimals, above gno's int64 base units (every
transfer has a gno side, so this caps an 18-decimal ERC20 at ~9.22 per transfer), or above the
balance; a receiver that is not an Ethereum address (viem `isAddress`) or not a gno address (bech32,
prefix `g`, 20 bytes, checksum: `isGnoAddress`). One `ics20Transfer` intent over the source chain's
client, timeout now + 1 h; on Ethereum the wallet sends `approve` then `sendTransfer` for it.

## Tracker (`src/tracker.ts`)

A transfer is one IBC v2 packet. After the wallet confirms the send, `sentPacket` reads the packet
(source/destination client, sequence, timeout) from the router's own event in that transaction (gno
`tx` → `send_packet` with `pkg_path` = the router; Ethereum receipt → the router's `SendPacket`
log), and the row shows at once. The state is always read from the chains, every 3 s (15 s on testnet) until
terminal:

| Source commitment | Destination receipt / ack | Stage |
|---|---|---|
| present | none | `sent` |
| present | receipt, ack (success or error) | `received` |
| cleared | receipt, success ack | `acknowledged` |
| cleared | receipt, error ack | `errorAcknowledged` (refunded) |
| cleared | none | `timedOut` (refunded) |

Keys (ICS24 v2): commitment `client ‖ 0x01 ‖ u64be(seq)` on the source, receipt `‖ 0x02 ‖` and ack
`‖ 0x03 ‖` under the destination client. gno: the router's params in the main store,
`"/pv/vm:<router>:" ‖ key` (`abci_query .store/main/key`, absent = `Value: null`); Ethereum:
`ICS26Router.getCommitment(keccak256(key))` (absent = zero). An error ack is the ack commitment
`sha256(0x02 ‖ sha256(sha256("UNIVERSAL_ERROR_ACKNOWLEDGEMENT")))` (`0xe2fb30df…`); any other is a
success. The source is read before the destination: a commitment cleared by an ack implies the
receipt is already there, so the reverse order could mistake a fresh ack for a timeout. A cleared
commitment with a receipt but no ack cannot happen (no async acks) and is reported as an error.

A refunded row says why (not received before its timeout / the receive failed on the destination)
and that the amount went back to the sender, which the balances above show. A packet still `sent`
after its timeout shows "Timeout passed, refund pending" (`refundPending`): it can no longer be
received, and the opposite direction's relayer is proving the timeout.

Expected waits (devnet, measured by MVP 07's recorder): gno → Ethereum about 15 s to received (14 s
measured), then about 2½–3 min for the ack to reach gno (Ethereum finality; +2m31s/+2m49s);
Ethereum → gno about 2½–3 min to received (+2m35s/+2m41s), then about 20 s (15–25 s).
Testnet (`EXPECTED_WAIT.testnet`; measured in testnet tickets 08 and 11: received on Sepolia within
1 min, acks and receives on Onyx 15–17 min after the sends): Onyx → Sepolia about 1–2 min to
received, then about 15 min for the ack (Sepolia finality, two epochs ≈ 13 min); Sepolia → Onyx
about 15 min to received, then about 1–2 min.

## History (`src/history.ts`)

The Transfers list is every transfer of the two test accounts found on chain, so it is the same
after a reload, in a fresh browser profile, or after a transfer sent from elsewhere with those
keys. `Backend.history()` scans each router's packet events (`ChainReader.packetEvents`) and keeps
the sends whose ICS20 sender is the account (`findHistory`); each gets its receive on the other
chain and its ack or timeout on the source, matched by source client, destination client and
sequence. Each step shows its chain, block (height), transaction hash with a copy button, and block
time, linked by `stepLinks` (`src/screens/Transfers.tsx`). Devnet: gno steps link to the node's RPC
(`<rpc>/tx?hash=0x…`, `<rpc>/block?height=…`; no explorer there), Ethereum steps are text only.
Testnet: gno steps link to gnoweb's indexer search on Onyx (`https://onyx.testnets.gno.land/$search&q=tx:<base64 hash, URL-encoded>`
and `…&q=block:<height>`; gnoweb's `tx:`/`block:` lookups, gno ADR pr6231; checked on the router's
deploy tx), Sepolia steps to Etherscan (`https://sepolia.etherscan.io/tx/<hash>`, `/block/<n>`).

On testnet the page gets `AppConfig.testnet` (`server/testnet.ts`, from the profile's
`gno.indexer`, `gno.explorer`, `gno.faucet`, `ethereum.explorer`, `ethereum.faucet`,
`ethereum.first_block`; null on the devnet), and the faucet buttons become links to the official
faucets (Gno Faucet Hub, a Sepolia faucet listed on ethereum.org): the app holds no funded key there.

- gno has no event search (tm2 RPC has no `tx_search`): `blockchain` gives block metas 20 at a
  time; `block_results` of blocks with transactions gives the router's `send_packet`,
  `recv_packet`, `acknowledge_packet`, `timeout_packet` (`pkg_path` = the router; failed txs
  skipped); `block` gives the tx bytes for the hash (base64 of sha256, gnokey's form). The ICS20
  data is the first payload of `encoded_packet_hex` (protobuf Packet field 5 → Payload field 5,
  ABI-encoded FungibleTokenPacketData).
- gno on testnet: Onyx's tx-indexer (GraphQL, `AppConfig.testnet.gnoIndexer`, called from the
  browser: it allows any origin). `latestBlockHeight` first, then `getTransactions` with an event
  whose `pkg_path` is the router in blocks `from`..that head (the filter matches transactions: other
  realms' events in them are dropped, so are failed txs), then `getBlocks` for the times of the
  blocks with packet events. The same event → `PacketEvent` mapping as the block scan; any GraphQL
  error is refused (a partial `MAX_ELEMENTS_REACHED` answer too: over 10,000 router txs per scan).
- Ethereum: `eth_getLogs` of the router's `SendPacket`, `WriteAcknowledgement` (= received),
  `AckPacket`, `TimeoutPacket` in ranges of 10,000 blocks (publicnode's Sepolia RPC allows 50,000),
  keeping only the router's logs in the range asked, and the block of each for its time. Testnet:
  from `ethereum.first_block` (the router's deploy block) to the **finalized** block, so a reorg
  never leaves a stale log in the cache (steps on Sepolia show once finalized, ≈15 min). Devnet: to
  the head (one proposer; finalized would show settled steps ~2½ min late).
- Local storage only caches the scan (`spectre-gno.scan.gno|eth`: the chain instance = first
  block's hash, the last height read, the events): the next scan reads only new blocks; a recreated
  devnet (another first block) starts over. A fresh profile scans from block 1 (a few seconds on the
  devnet). Polled every 5 s (15 s on testnet; balances every 4 s, 15 s on testnet).

## Demo path and About (`src/screens/Guide.tsx`)

A stepper at the top: get test tokens (both faucets) → send GNOT to Ethereum → watch it settle →
send the test ERC20 to gno → send a voucher back. Each step is done when the chains say so (both
balances non-zero; the history has such a send; its ack arrived), so it survives a reload; the first
open step is highlighted with what to do. The About panel states what each direction proves
(gno → Ethereum: Groth16 over the tm2 commit's ed25519 precommits verified by SpectreClient, then
ICS23 bptree membership; Ethereum → gno: Groth16 committee-keys and step proofs of the sync committee
verified with gno's bn254 natives, then MPT account and storage proofs) and the two security layers
(ZK soundness and permissioned relaying; devnet-only keys, committee of 4).

## Tests

- `npm test`: vitest. Faucet tokens and GRC20: `wallets.test.ts` (MetaMask `faucet()` calldata,
  FaucetWait revert in simulation, rejection, revert; Adena `Faucet`, the realm's wait panic,
  rejection, the GRC20 Approve + Transfer in one DoContract, refusals without the transfer address),
  `tokens.test.ts` (readers with and without the tokens: exact qeval expressions and `cast` calldata),
  `backend.test.ts` (`claim`: confirmation only after inclusion, wait refusals before and after the
  wallet, rejection, missing config), `server/intents.test.ts` (the signer's plan and refusals, the
  profile's token entries). `src/chain/wallets.test.ts`: both extension wallets against fake providers
  answering as MetaMask (EIP-1193 codes 4001/4902, receipts) and Adena (its sdk's response types and
  codes; a DoContract answer built from a real devnet Transfer, which the real GnoReader then reads):
  connect, wrong chain → switch/add, refusal when the wallet stays elsewhere, sign/send with exact
  calldata (from `cast calldata`) or MsgCall, user rejection, revert/failure, `onConfirm` only
  after inclusion; and the config-driven wallet choice. `server/keys.test.ts`: the signer's network
  and `ALLOW_TESTNET_LOCAL_SIGNER` gating, the keystore decryption (a `cast wallet` keystore).
  `history.test.ts`: the scan cache (incremental, restart on another chain
  instance), `findHistory` matching, the gno payload decoding, and both readers' `packetEvents`
  replayed from a recorded tape of MVP 08's journey (`src/fixtures/history-scan.json`; re-record
  with `RECORD_FROM=<gno height> RECORD_FROM_ETH=<Ethereum block> RECORD_HISTORY=1 npx vitest run
  src/history.record.test.ts`, read-only, and update `JOURNEY` in the test).
  `testnet.test.ts`: real Onyx tx-indexer and Sepolia answers (`src/fixtures/testnet-history.json`;
  our router has no packets yet, so it follows a busy Onyx realm, `…/vael`, whose transactions also
  carry grc20's events, and a busy Sepolia contract, WETH, none of whose logs are the router's events):
  no packet found, exactly the recorded ranges asked (first block → finalized in 10,000-block
  ranges, indexer head first); rejections: another realm's `send_packet`, a failed tx, the router's
  event without its packet or with a malformed one, an indexer error (a real one) or partial answer,
  a tx outside the range, a log from another contract or past finalized. The MVP 08 journey's real
  devnet events served in the indexer's shape and on the finalized path give exactly the devnet
  scan's events and history. Also the explorer links, waits and `testnetConfig`. Re-record (read-only)
  with `SPECTRE_NETWORK=testnet RECORD_TESTNET=1 [RECORD_GNO_REALM=<realm>] [RECORD_ETH_ROUTER=<address>]
  [RECORD_ETH_FIRST=<block>] npx vitest run src/history.record.test.ts` (defaults: the profile's
  router, ICS26Router and first block).
  `tracker.test.ts` replays real devnet answers (`src/fixtures/*.json`) to
  the real readers through `src/tape.ts` (JSON-RPC "tapes"), every stage in both directions. Record
  new ones with `RECORD_FROM=<gno height> RECORD_FROM_ETH=<Ethereum block> [RECORD_COUNT=<n>]
  RECORD_FACTS=1 npx vitest run src/tracker.record.test.ts` (read-only): it follows both routers'
  sends from there (and any that appear while it runs), and appends a case to
  `src/fixtures/tracker-facts.json` at every stage change until all (at least n) are terminal. The
  test states each case's expected stage itself, from the raw values.
- `npm run e2e` (Playwright, live; under `flock -o <e2e-v2.lock>`, with `PROVE_LOCK` set):
  `balances-faucet.spec.ts` (balances, both faucets); `grc20.spec.ts` (both token faucet buttons: a
  claim of 10 SGT / 10 SPT, then the refused second claim showing the chain's next claim time; or only
  the refusal when the test user claimed within the hour; then 1.5 SGT gno → Ethereum to
  `acknowledged`, the voucher back, every GRC20 balance and the escrow back where they started);
  `gno-to-eth.spec.ts` and `eth-to-gno.spec.ts`
  start the relayers that are not running (`e2e/relayers.ts`: `devnet/gno-to-eth.sh start`,
  `devnet/eth-to-gno.sh start`; each direction's acks come back through the other) and stop only
  those afterwards. `gno-to-eth.spec.ts` rejects three bad inputs,
  sends 0.0012 GNOT to the Ethereum test account, and waits for `acknowledged` (2.5 min in the M09 acceptance run), checking
  the gno escrow +1200 (sender down by at least 1200 + fee: storage deposits vary), the Ethereum
  voucher +1200 (also on the page), the gno commitment cleared, and the stage after a reload.
  `eth-to-gno.spec.ts` rejects five bad inputs on the Ethereum side (int64 + 1, 19 decimals,
  `1e-3`, an Ethereum address, a gno address with a broken checksum), then round 1: 0.0015 TERC
  Ethereum → gno, 0.0007 TERC whose receiver the test forges at `/api/sign` to
  `not-a-gno-address` (the app refuses it; gno error-acks), 2 GNOT gno → Ethereum; all settle
  (acknowledged / error acknowledged, refunded), the Ethereum commitments clear, TERC is down only
  by 0.0015 (the 0.0007 refunded), the vouchers are up. Round 2 sends both vouchers back; every
  balance is back where it started (gno ugnot: minus two fees and storage deposits), gno escrow too,
  and the page shows the chains' values. `journey.spec.ts` follows the demo path (About panel,
  both faucets, 1 GNOT gno → Ethereum, 0.002 TERC Ethereum → gno, the GNOT voucher back, the stepper
  marking each step), checks the balance changes, then reloads and opens a fresh browser context:
  the three transfers are listed from chain as acknowledged, and every step's tx hash and height are
  confirmed by raw RPC (gno `tx`, Ethereum receipt with the router's event for that sequence).
  Chain reads for expectations are raw RPC (`e2e/chain.ts`, reads retried on transport errors, 429
  and 5xx), never the app's readers.
- **On testnet** (`SPECTRE_NETWORK=testnet`; the devnet specs and the devnet journey skip, the
  devnet's run the other way round): `journey.spec.ts`'s testnet test, against Onyx and Sepolia with
  the local signer behind its flag and the operators' relayers (never started or stopped: it runs
  `devnet/testnet.sh status` first and fails if it exits 1):

  ```sh
  SPECTRE_NETWORK=testnet ALLOW_TESTNET_LOCAL_SIGNER=1 VITE_ETH_WALLET=local VITE_GNO_WALLET=local \
    VITE_ALLOW_TESTNET_LOCAL_SIGNER=1 SIGNER_PORT=37380 UI_PORT=37373 flock -o <e2e lock> npm run e2e
  ```

  Ports 37373/37380, so it never tests a devnet app on 37173. It checks the About panel's testnet
  text, that both gas faucet buttons are links to the official faucets (Gno Faucet Hub, Google
  Cloud's Sepolia faucet), presses both token faucet buttons (`faucet-token-gno`/`-eth`: claimed, +10
  SGT / +10 SPT, or, when the test user claimed within the hour, the wait state with `data-next` =
  the chain's next claim and nothing minted), sends 1 SGT Onyx → Sepolia (the signer's Approve, then
  Transfer) and 1 SPT Sepolia → Onyx right away and the SGT voucher back as soon as it lands (~1 min),
  waits for all three to reach `acknowledged`, checks the SPT and voucher moves exactly, the SGT user
  balance, `EscrowedGRC20` and Sepolia voucher back where they started, the GNOT fees (two 0.1 GNOT
  Onyx fees plus storage deposits), the page against raw reads, then the history after a reload and
  in a fresh context (Onyx's indexer, Sepolia's finalized logs: "1 SGT", "1 SPT", "1 SGT voucher"),
  each step's tx and height by raw RPC and its links to gnoweb's search on Onyx and
  sepolia.etherscan.io. Rows are matched by client id too (`data-client` on each row). The gno signer
  pays 50M gas / 0.1 GNOT per tx on testnet (1 GNOT on the devnet); the app polls every 15 s on
  testnet (Onyx limits requests per IP) and the test's raw reads back off up to ~1 min on a rate
  limit. Runtime 18.2 min (F07, 2026-12-16): sends at 0.3/0.8 min, the SGT voucher on Sepolia at
  1.2 min and sent back at 2.0 min, all three acknowledged at 16.6–17.7 min, the history after a
  reload and in a fresh context right after.
