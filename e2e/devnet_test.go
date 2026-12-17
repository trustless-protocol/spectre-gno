package e2e

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"math/bits"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Genesis balance devnet/devnet.sh gives every gno test key.
const gnoGenesisBalance = 10_000_000_000_000

func gnoHeight(t *testing.T) int64 {
	var s struct {
		Result struct {
			NodeInfo struct{ Network string } `json:"node_info"`
			SyncInfo struct {
				Height string `json:"latest_block_height"`
			} `json:"sync_info"`
		}
	}
	getJSON(t, record.Gno.RPC+"/status", &s)
	if s.Result.NodeInfo.Network != record.Gno.ChainID {
		t.Fatalf("gno chain id %q, record says %q", s.Result.NodeInfo.Network, record.Gno.ChainID)
	}
	h, err := strconv.ParseInt(s.Result.SyncInfo.Height, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func ethHeight(t *testing.T) int64 {
	var h string
	ethCall(t, "eth_blockNumber", &h)
	return hexInt(t, h).Int64()
}

func hexInt(t *testing.T, s string) *big.Int {
	t.Helper()
	n, ok := new(big.Int).SetString(strings.TrimPrefix(s, "0x"), 16)
	if !ok {
		t.Fatalf("not a hex quantity: %q", s)
	}
	return n
}

// waitHigher fails unless height() moves past its first value within timeout.
func waitHigher(t *testing.T, name string, height func(*testing.T) int64, timeout time.Duration) {
	first := height(t)
	for deadline := time.Now().Add(timeout); time.Now().Before(deadline); time.Sleep(time.Second) {
		if h := height(t); h > first {
			t.Logf("%s height %d -> %d", name, first, h)
			return
		}
	}
	t.Fatalf("%s stuck at height %d", name, first)
}

func TestGnoDevnet(t *testing.T) {
	devnetOnly(t)
	waitHigher(t, "gno", gnoHeight, 30*time.Second)

	var v struct {
		Result struct {
			Validators []struct {
				Address string
				PubKey  struct {
					Type string `json:"@type"`
				} `json:"pub_key"`
			}
		}
	}
	getJSON(t, record.Gno.RPC+"/validators", &v)
	if len(v.Result.Validators) != 4 || len(record.Gno.Validators) != 4 {
		t.Fatalf("got %d validators on chain and %d in the record, want 4", len(v.Result.Validators), len(record.Gno.Validators))
	}
	inRecord := map[string]bool{}
	for _, rv := range record.Gno.Validators {
		inRecord[rv.Address] = true
	}
	for _, cv := range v.Result.Validators {
		if cv.PubKey.Type != "/tm.PubKeyEd25519" || !inRecord[cv.Address] {
			t.Errorf("validator %s (%s) is not an ed25519 validator of the record", cv.Address, cv.PubKey.Type)
		}
	}

	// "user" spends in the transfer tests, so it only has to be funded up to its genesis balance.
	addr := record.GnoKey(t, "user").Address
	if b := gnoBalance(t, addr); b <= 0 || b > gnoGenesisBalance {
		t.Errorf("balance of user %s = %d ugnot, want in (0, %d]", addr, b, gnoGenesisBalance)
	}
}

// gnoBalance is addr's ugnot balance.
func gnoBalance(t *testing.T, addr string) int64 {
	t.Helper()
	data := gnoQuery(t, "bank/balances/"+addr, "")
	var balance string
	if err := json.Unmarshal(data, &balance); err != nil {
		t.Fatalf("balance of %s: %v", addr, err)
	}
	if balance == "" {
		return 0
	}
	n, err := strconv.ParseInt(strings.TrimSuffix(balance, "ugnot"), 10, 64)
	if err != nil {
		t.Fatalf("balance of %s: %q is not an ugnot amount", addr, balance)
	}
	return n
}

// gnoQuery runs an abci_query on the gno RPC and returns the response data.
func gnoQuery(t *testing.T, path, data string) []byte {
	t.Helper()
	var q struct {
		Result struct {
			Response struct {
				ResponseBase struct {
					Error any
					Data  []byte // base64 in JSON
				}
			}
		}
	}
	u := record.Gno.RPC + "/abci_query?path=" + url.QueryEscape(fmt.Sprintf("%q", path))
	if data != "" {
		u += "&data=0x" + hex.EncodeToString([]byte(data))
	}
	getJSON(t, u, &q)
	if e := q.Result.Response.ResponseBase.Error; e != nil {
		t.Fatalf("abci_query %s %s: %v", path, data, e)
	}
	return q.Result.Response.ResponseBase.Data
}

func TestEthereumDevnet(t *testing.T) {
	devnetOnly(t)
	var chainID string
	ethCall(t, "eth_chainId", &chainID)
	if hexInt(t, chainID).Int64() != record.Ethereum.ChainID {
		t.Fatalf("ethereum chain id %s, record says %d", chainID, record.Ethereum.ChainID)
	}
	waitHigher(t, "ethereum", ethHeight, 30*time.Second)

	var sc struct {
		Data struct{ Validators []string }
	}
	getJSON(t, record.Ethereum.BeaconRPC+"/eth/v1/beacon/states/head/sync_committees", &sc)
	if len(sc.Data.Validators) != 4 {
		t.Errorf("sync committee has %d members, want 4", len(sc.Data.Validators))
	}

	var bal string
	ethCall(t, "eth_getBalance", &bal, record.EthKey(t, "user").Address, "latest")
	if hexInt(t, bal).Sign() <= 0 {
		t.Errorf("ethereum user is not funded: %s", bal)
	}

	for _, name := range []string{"ics26Router", "ics20Transfer", "signatureVerifier", "groth16VerifierN4", "updateClient", "membership", "misbehaviour"} {
		var code string
		ethCall(t, "eth_getCode", &code, record.Ethereum.Contracts[name], "latest")
		if len(code) <= 2 {
			t.Errorf("no code for %s at %q", name, record.Ethereum.Contracts[name])
		}
	}

	// E2ETestDeploy mints 1_000_000 * 10^18 test ERC20 to the deployer (its E2E faucet).
	deployer := record.EthKey(t, "deployer").Address
	data := "0x70a08231" + strings.Repeat("0", 24) + strings.ToLower(strings.TrimPrefix(deployer, "0x")) // balanceOf(address)
	var out string
	ethCall(t, "eth_call", &out, map[string]string{"to": record.Ethereum.Contracts["erc20"], "data": data}, "latest")
	want := new(big.Int).Mul(big.NewInt(1_000_000), new(big.Int).Exp(big.NewInt(10), big.NewInt(18), nil))
	if got := hexInt(t, out); got.Cmp(want) != 0 {
		t.Errorf("ERC20 balance of deployer = %s, want %s", got, want)
	}
}

// TestEthereumLightClient waits for the beacon node's light-client finality update (the input
// of the Ethereum client on gno) and checks it carries a 4-bit sync aggregate signed by at least
// 3 of the 4 members, the participation the step circuit requires (3 * participation >= 2 * 4).
func TestEthereumLightClient(t *testing.T) {
	devnetOnly(t)
	url := record.Ethereum.BeaconRPC + "/eth/v1/beacon/light_client/finality_update"
	var u struct {
		Data struct {
			FinalizedHeader struct {
				Beacon struct{ Slot string }
			} `json:"finalized_header"`
			SyncAggregate struct {
				Bits string `json:"sync_committee_bits"`
			} `json:"sync_aggregate"`
		}
	}
	// A fresh devnet finalizes after about 3 epochs of 8 slots of 6 s.
	for deadline := time.Now().Add(6 * time.Minute); ; time.Sleep(6 * time.Second) {
		resp, err := client.Get(url)
		if err != nil {
			t.Fatal(err)
		}
		ok := resp.StatusCode == http.StatusOK && json.NewDecoder(resp.Body).Decode(&u) == nil
		resp.Body.Close()
		if ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("GET %s: no finality update (last status %s)", url, resp.Status)
		}
	}
	if slot, _ := strconv.ParseUint(u.Data.FinalizedHeader.Beacon.Slot, 10, 64); slot == 0 {
		t.Errorf("finalized slot %q, want > 0", u.Data.FinalizedHeader.Beacon.Slot)
	}
	agg := hexInt(t, u.Data.SyncAggregate.Bits).Uint64()
	if len(u.Data.SyncAggregate.Bits) != len("0x00") || agg > 0x0f {
		t.Fatalf("sync_committee_bits %s is not a 4-member bitvector", u.Data.SyncAggregate.Bits)
	}
	if n := bits.OnesCount64(agg); n < 3 {
		t.Errorf("sync aggregate has %d of 4 signers, want >= 3", n)
	}
}
