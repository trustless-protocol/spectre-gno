# Spectre on gno

An IBC v2 bridge for ICS20 token transfers between **gno.land** and **Ethereum**, built on
decentrio's [Spectre](https://github.com/decentrio/spectre).

Each chain runs a light client of the other. Where a chain cannot check the other's signatures
itself, a Groth16 proof does it.

> **Unaudited.** It runs on public networks, including gno.land mainnet, but treat it as an
> experiment. Read [`docs/security.md`](docs/security.md) before sending anything of value.

## How it works

- **gno → Ethereum.** Spectre's `SpectreClient` accepts a gno header once a Groth16 proof shows
  that validators holding more than 2/3 of the voting power signed it. gno's vote sign-bytes are
  the same as CometBFT's, so Spectre's ed25519 circuit is reused as is. Packets are proven against
  the header's app hash with ICS23 proofs in gno's bptree format.
- **Ethereum → gno.** An Ethereum light-client realm follows the sync committee with Groth16
  proofs, checked with gno's `bn254` natives. gno has no BLS12-381 native, see
  [ADR 0001](docs/adr/0001-ethereum-client-on-gno-is-zk.md). Packets are proven with
  Merkle-Patricia storage proofs against a finalized state root.
- **IBC on gno.** A router realm (IBC core v2) and an ICS20 transfer realm that follow Spectre on
  AtomOne and ibc-go v10 ([ADR 0002](docs/adr/0002-own-ibc-core-following-spectre.md)). Ethereum
  runs Spectre's ICS26 router and ICS20 app unchanged.

```mermaid
flowchart LR
  subgraph gno["gno.land"]
    T["transfer realm<br/>ICS20"] --> R["router realm<br/>IBC core v2"] --> EC["ethclient realm<br/>Ethereum light client"]
  end
  subgraph eth["Ethereum"]
    I20["ICS20Transfer"] --> I26["ICS26Router"] --> SC["SpectreClient<br/>gno light client"]
  end
  subgraph rel["relayers"]
    G2E["gno → eth<br/>+ proverd (ed25519 circuit)"]
    E2G["eth → gno<br/>+ sync-committee prover"]
  end
  R -- packets --> G2E -- proofs + packets --> I26
  I26 -- packets --> E2G -- proofs + packets --> R
```

What crosses: GNOT, any GRC20 in `gno.land/r/nt/grc20reg/v0`, and any ERC20. A token arrives as a
voucher on the other chain and goes back to release the original. A failed receive or an expired
packet refunds the sender. Terms are in [`GLOSSARY.md`](GLOSSARY.md).

## Deployments

| | Testnet | gno.land mainnet |
|---|---|---|
| Chains | Onyx (`onyx-1`) ⇄ Sepolia | `gnoland-1` ⇄ Sepolia |
| Profile | [`networks/testnet.json`](networks/testnet.json) | [`networks/mainnet.json`](networks/mainnet.json) |
| gno transfer realm | `gno.land/r/g1k0mme0wv97cu6l9p9l9wn7l2czqq8sxu7mdyea/v3/spectre/transfer` | `gno.land/r/nym-trustless001/spectre/transfer` |
| Client pair (gno ⇄ Sepolia) | `spectre-0` ⇄ `gnoland-0` | `spectre-0` ⇄ `gnoland1-0` |
| Test tokens (free, no value) | SGT on Onyx, SPT on Sepolia | SGT on gnoland-1, SPT on Sepolia |

Both pairs share the Sepolia contracts: ICS26Router
[`0xbf0e…9cc5`](https://sepolia.etherscan.io/address/0xbf0e95054179d6b6bfc8b7faaedb870109d79cc5),
ICS20Transfer [`0x5abf…11b4`](https://sepolia.etherscan.io/address/0x5abf52f20111e760ca917c92fb175439645a11b4)
and SPT [`0x02e3…10bd`](https://sepolia.etherscan.io/address/0x02e3bb7b39f5689ee09985a102903d77f7a810bd).
Every other address is in the profiles.

On mainnet, the GNOT you send stays locked on gno.land against a voucher on Sepolia, a testnet.
Send small amounts.

## Try it

### On a public network

You need MetaMask (Sepolia) and Adena (Onyx or gnoland-1).

```sh
cd ui && npm ci
SPECTRE_NETWORK=testnet npm run signer   # or mainnet; serves config and an RPC passthrough, holds no key
npm run dev                              # http://127.0.0.1:37173
```

- **Test tokens:** the faucet buttons give 10 SGT or 10 SPT per claim, one claim per hour. Gas
  comes from the [Gno Faucet Hub](https://faucet.gno.land) (Onyx) and any Sepolia faucet.
  gnoland-1 has no GNOT faucet.
- **Waits:** gno → Sepolia is received in about 1 min and settled in about 15 min. Sepolia → gno is
  received in about 15 min. Sepolia finality dominates both.
- **Limits:** gno amounts are int64, so one transfer carries at most ~9.22 of an 18-decimal ERC20.
  Wallets other than the app show the GNOT and SGT vouchers on Sepolia 10¹² too small, because the
  vouchers carry no metadata.

### On local devnets

```sh
make up       # both devnets, contracts, realms, relayers and the app; 15–17 min from nothing
make status   # health of every component
make down     # stop everything and delete the chains
```

Then open http://127.0.0.1:37173. The app signs with two public devnet test accounts, so no wallet
extension is needed. It walks you through test tokens, a transfer each way and a voucher going
back, in about 6 min. Each step links to its transactions.

| Chain | Test account |
|---|---|
| gno (`spectre-gno-devnet`) | `g1d598tyfatprdstalqutk62cnzpm3thvyy9mypg` |
| Ethereum (`3151908`) | `0xfCd9569Ab54097047D3b512510674826aaf444d6` |

`make up` needs about 8 GB of free memory and the checkouts below.

## Develop

Sibling checkouts, found by path or by the variable:

| Path | Variable | What |
|---|---|---|
| `../fast-ibc-gno` | `SPECTRE_REPO` | Spectre, branch `gno`: Solidity, relayers |
| `../prover` | `PROVER_REPO` | decentrio/spectre-prover |
| `../gno-v1.9.0` | `GNOROOT` | gno v1.9.0 (the version Onyx and gnoland-1 run), built into its `bin/` |
| `../tmp-examples` | | Ethereum devnet and tmp-circuits |
| `../.spectre-gno-cache/eth-groth16` | `GROTH16_CACHE_DIR` | Groth16 setup, made once by `scripts/gen-eth-groth16.sh` |

Tools: Go, Docker Compose, Foundry, bun, jq, curl, Node and npm.

```sh
cd gno && gno test ./p/spectre/... ./r/spectre/...   # realms, on captured fixtures (seconds)
cd e2e && go test -count=1 -v -timeout 90m ./...      # Go suite against the running devnet
cd ui && npm test && npm run e2e                      # app unit tests, then the browser tests
```

| Path | What |
|---|---|
| `gno/p/spectre/ibc`, `gno/r/spectre/router` | IBC core v2 |
| `gno/r/spectre/transfer` | ICS20 |
| `gno/p/spectre/ethclient`, `gno/r/spectre/ethclient`, `gno/p/spectre/ethgroth16` | Ethereum light client and its Groth16 verifiers |
| `gno/r/spectre/faucetgrc20` | the SGT test token |
| `gno/r/spectre/testing` | test-only mocks, never deploy |
| `devnet/` | scripts that build, deploy and run everything |
| `e2e/`, `ui/` | Go end-to-end tests; the web app and its Playwright tests |
| `networks/` | public network profiles (no secrets) |

## Further reading

- [`devnet/README.md`](devnet/README.md): the local stack step by step, ports, runtimes, memory,
  and operating the public relayers.
- [`ui/README.md`](ui/README.md): wallets, the transfer tracker and the history.
- [`docs/security.md`](docs/security.md): what protects a transfer, what does not, and every known
  limit.
- [`docs/adr/`](docs/adr/): design decisions.
