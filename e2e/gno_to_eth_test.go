package e2e

import (
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// ICS26Router.recvPacket(MsgRecvPacket{Packet, membershipMsg}), as in Spectre's ICS26Router ABI.
const recvPacketSig = "recvPacket(((uint64,string,string,uint64,(string,string,string,string,bytes)[]),bytes))"

// TestGnoToEthereumTransfer sends ugnot through gno.land/r/spectre/transfer and waits for
// Spectre's relayer (gno source, tm2 Groth16 builder, EVM destination) to deliver it: the
// ugnot is escrowed on gno and the receiver's IBCERC20 voucher balance on Ethereum grows.
// Replaying the delivered recvPacket is then a no-op on Ethereum.
//
// devnet/gno-to-eth.sh setup prepares the path (SPECTRE_REPO names the Spectre checkout the
// relayer is built from). The test starts proverd and the relayer with gno-to-eth.sh start
// when they are not running, and stops what it started (PROVE_LOCK is passed through).
func TestGnoToEthereumTransfer(t *testing.T) {
	devnetOnly(t)
	run(t, "../devnet/gno-to-eth.sh", "setup")
	if err := loadRecord(); err != nil {
		t.Fatal(err)
	}
	if exec.Command("../devnet/gno-to-eth.sh", "running").Run() != nil {
		run(t, "../devnet/gno-to-eth.sh", "start")
		t.Cleanup(func() { run(t, "../devnet/gno-to-eth.sh", "stop") })
	}

	gnoClient := envOr("GNO_CLIENT_ID", record.Gno.Clients["ethereum"])
	if gnoClient == "" {
		gnoClient = record.Gno.Clients["ethereum_mock"] // before eth-to-gno.sh created the real client
	}
	ethClient := envOr("ETH_CLIENT_ID", record.Ethereum.Clients["gno"])
	if gnoClient == "" || ethClient == "" {
		t.Fatalf("no gno -> ethereum client pair in the record (gno %q, ethereum %q)", gnoClient, ethClient)
	}
	sender := record.GnoKey(t, "user").Address
	receiver := record.EthKey(t, "user").Address
	// Spectre's ICS20 names the voucher of a foreign denom by its path on Ethereum.
	denom := "transfer/" + ethClient + "/ugnot"
	const amount = 1000 // ugnot; gno amounts are int64

	voucherBefore := voucherBalance(t, denom, receiver)
	escrowBefore := escrowed(t, gnoClient)
	senderBefore := gnoBalance(t, sender)
	ethStart := ethHeight(t)

	start := time.Now()
	seq := gnoTransfer(t, "ugnot", amount, receiver, gnoClient)
	t.Logf("gno Transfer: sequence %d over %s", seq, gnoClient)

	if got := escrowed(t, gnoClient); got != escrowBefore+amount {
		t.Errorf("escrow of %s = %d ugnot, want %d", gnoClient, got, escrowBefore+amount)
	}
	if got := gnoBalance(t, sender); got > senderBefore-amount {
		t.Errorf("sender balance %d ugnot, want at most %d (amount plus fees spent)", got, senderBefore-amount)
	}

	want := new(big.Int).Add(voucherBefore, big.NewInt(amount))
	for deadline := time.Now().Add(5 * time.Minute); ; time.Sleep(3 * time.Second) {
		got := voucherBalance(t, denom, receiver)
		if got.Cmp(want) == 0 {
			break
		}
		if got.Cmp(voucherBefore) != 0 {
			t.Fatalf("voucher balance %s, want %s", got, want)
		}
		if time.Now().After(deadline) {
			t.Fatalf("voucher balance still %s after 5 min; is the relayer running? (see ~/.spectre-gno-devnet/logs/gno-to-eth.log)", got)
		}
	}
	t.Logf("voucher %s of %s: %s -> %s, %s after the gno Transfer", denom, receiver, voucherBefore, want, time.Since(start).Round(time.Second))

	// Replay the delivered recvPacket from the relayer's transaction: Spectre's ICS26Router (like
	// ibc-go) accepts the proof, finds the receipt and emits Noop with no state change.
	tx, recv := findRecvPacket(t, ethStart, seq, gnoClient, ethClient)
	var relayed struct{ GasUsed string }
	ethCall(t, "eth_getTransactionReceipt", &relayed, tx)
	t.Logf("relay tx %s (update + recvPacket): gas %s", tx, hexInt(t, relayed.GasUsed))

	var receipt struct {
		Status  string
		GasUsed string `json:"gasUsed"`
		Logs    []struct{ Topics []string }
	}
	out := cast(t, "send", record.Ethereum.Contracts["ics26Router"], recv, "--json",
		"--private-key", record.EthKey(t, "deployer").PrivateKey)
	if err := json.Unmarshal([]byte(out), &receipt); err != nil {
		t.Fatalf("cast send: %v: %s", err, out)
	}
	noop := cast(t, "keccak", "Noop()")
	sawNoop := false
	for _, l := range receipt.Logs {
		sawNoop = sawNoop || (len(l.Topics) > 0 && l.Topics[0] == noop)
	}
	if receipt.Status != "0x1" || !sawNoop {
		t.Errorf("replayed recvPacket: status %s, Noop emitted %v; want a successful no-op", receipt.Status, sawNoop)
	}
	if got := voucherBalance(t, denom, receiver); got.Cmp(want) != 0 {
		t.Errorf("voucher balance after replay %s, want %s", got, want)
	}
	if got := escrowed(t, gnoClient); got != escrowBefore+amount {
		t.Errorf("escrow after replay %d ugnot, want %d", got, escrowBefore+amount)
	}
	t.Logf("replay: Noop, gas %s", hexInt(t, receipt.GasUsed))

	// The same proof with the packet's amount changed (1000 -> 1001 in the ABI payload) must not
	// verify: the commitment it proves is of the packet gno sent.
	word := func(n int64) string { return fmt.Sprintf("%064x", n) }
	if strings.Count(recv, word(amount)) != 1 {
		t.Fatalf("amount word appears %d times in the recvPacket call", strings.Count(recv, word(amount)))
	}
	forged := strings.Replace(recv, word(amount), word(amount+1), 1)
	out2, err := exec.Command("cast", "send", record.Ethereum.Contracts["ics26Router"], forged, "--json",
		"--private-key", record.EthKey(t, "deployer").PrivateKey, "--rpc-url", record.Ethereum.RPC).CombinedOutput()
	if err == nil || !strings.Contains(string(out2), "revert") {
		t.Errorf("recvPacket with a changed amount: want a revert, got err=%v: %s", err, out2)
	}
	if got := voucherBalance(t, denom, receiver); got.Cmp(want) != 0 {
		t.Errorf("voucher balance after the forged packet %s, want %s", got, want)
	}
	t.Logf("forged packet (amount %d): reverted", amount+1)
}

func envOr(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func run(t *testing.T, name string, args ...string) {
	t.Helper()
	c := exec.Command(name, args...)
	c.Stdout, c.Stderr = os.Stderr, os.Stderr
	if err := c.Run(); err != nil {
		t.Fatalf("%s %v: %v", name, args, err)
	}
}

// cast runs Foundry's cast (a harness requirement) against the Ethereum chain where the
// subcommand takes an RPC.
func cast(t *testing.T, args ...string) string {
	t.Helper()
	out, err := castRun(args...)
	if err != nil {
		t.Fatalf("cast %s: %v: %s", args[0], err, out)
	}
	return strings.TrimSpace(out)
}

// castRun runs cast; a read (call) that fails without a revert is retried up to 3 times, as public
// RPCs time out now and then. A send is never retried.
func castRun(args ...string) (string, error) {
	switch args[0] {
	case "call", "send":
		args = append(args, "--rpc-url", record.Ethereum.RPC)
	}
	for i := 1; ; i++ {
		out, err := exec.Command("cast", args...).CombinedOutput()
		if err == nil || args[0] != "call" || strings.Contains(string(out), "revert") || i == 3 {
			return string(out), err
		}
		time.Sleep(5 * time.Second)
	}
}

// castSend sends a transaction signed by k (gas estimated by the node) and returns cast's output,
// logging the tx and its gas unless the caller asked for --json (it logs them itself).
func castSend(t *testing.T, k EthKey, args ...string) string {
	t.Helper()
	out, err := castSendRun(t, k, args...)
	if err != nil {
		t.Fatalf("cast send %s: %v: %s", args[1], err, out)
	}
	if !strings.HasPrefix(out, "{") {
		t.Logf("ethereum %s by %s: tx %s, gas used %s", args[1], k.Name, txField(out, "transactionHash"), txField(out, "gasUsed"))
	}
	return strings.TrimSpace(out)
}

// castSendRun is castSend returning the failure. A send refused for its nonce (another wallet with
// the same key sent at the same time, e.g. a person trying the app as the test user) is retried once.
func castSendRun(t *testing.T, k EthKey, args ...string) (string, error) {
	t.Helper()
	args = append(append([]string{"send"}, args...), k.signer()...)
	out, err := castRun(args...)
	if err != nil && regexp.MustCompile(`nonce too low|replacement transaction underpriced`).MatchString(out) {
		t.Logf("cast send %s by %s: nonce taken by another wallet; retrying once", args[2], k.Name)
		time.Sleep(15 * time.Second)
		out, err = castRun(args...)
	}
	return out, err
}

// voucherBalance is owner's balance of the IBCERC20 Spectre's ICS20 minted for denom, 0 while
// the voucher does not exist (ibcERC20Contract reverts with ICS20DenomNotFound).
func voucherBalance(t *testing.T, denom, owner string) *big.Int {
	t.Helper()
	out, err := castRun("call", record.Ethereum.Contracts["ics20Transfer"], "ibcERC20Contract(string)(address)", denom)
	if err != nil {
		if strings.Contains(out, "ICS20DenomNotFound") || strings.Contains(out, "revert") {
			return new(big.Int)
		}
		t.Fatalf("ibcERC20Contract(%s): %v: %s", denom, err, out)
	}
	bal := strings.Fields(cast(t, "call", strings.TrimSpace(out), "balanceOf(address)(uint256)", owner))[0]
	n, ok := new(big.Int).SetString(bal, 10)
	if !ok {
		t.Fatalf("balanceOf: %q", bal)
	}
	return n
}

// escrowed is the ugnot the transfer realm holds for clientID.
func escrowed(t *testing.T, clientID string) int64 {
	t.Helper()
	out := string(gnoQuery(t, "vm/qeval", fmt.Sprintf("%s.Escrowed(%q)", record.Gno.Realms["transfer"], clientID)))
	m := regexp.MustCompile(`^\((-?\d+) int64\)`).FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("Escrowed(%s): %q", clientID, out)
	}
	n, _ := strconv.ParseInt(m[1], 10, 64)
	return n
}

// gnoTransfer calls Transfer of amount denom as "user" (sending the coins when denom is ugnot; a
// voucher is burned instead) and returns the packet sequence.
func gnoTransfer(t *testing.T, denom string, amount int64, receiver, sourceClient string) uint64 {
	t.Helper()
	return gnoTransferUntil(t, denom, amount, receiver, sourceClient, time.Now().Add(time.Hour).Unix())
}

// gnoTransferUntil is gnoTransfer with the packet's timeout (unix seconds, within the router's 24 h
// window).
func gnoTransferUntil(t *testing.T, denom string, amount int64, receiver, sourceClient string, timeout int64) uint64 {
	t.Helper()
	args := []string{"call", "-pkgpath", record.Gno.Realms["transfer"], "-func", "Transfer",
		"-args", denom, "-args", strconv.FormatInt(amount, 10), "-args", receiver, "-args", sourceClient,
		"-args", strconv.FormatInt(timeout, 10), "-args", ""}
	if denom == "ugnot" {
		args = append(args, "-send", fmt.Sprintf("%dugnot", amount))
	}
	out, err := gnoUserTx(t, args...)
	if err != nil {
		t.Fatalf("gnokey Transfer: %v: %s", err, out)
	}
	m := regexp.MustCompile(`(?m)^\((\d+) uint64\)$`).FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("gnokey Transfer returned no sequence: %s", out)
	}
	seq, _ := strconv.ParseUint(m[1], 10, 64)
	t.Logf("gno Transfer %d %s: seq %d, tx %s, gas used %s", amount, denom, seq, txField(out, "TX HASH"), txField(out, "GAS USED"))
	return seq
}

// gnoUserTx runs `gnokey maketx ARGS` signed by the profile's "user" and returns its output (a failed
// tx is an error). Gas: the devnet's generous fixed amount; elsewhere ~2x a GRC20 Transfer's ~27M at
// 2 ugnot/1000 gas (Onyx asks 1; gno charges the whole fee). A tx refused for its sequence (another
// wallet with the same key sent in the same block, e.g. a person trying the app as the test user) or
// by the RPC's per-IP rate limit (nothing reached the chain) is retried once.
func gnoUserTx(t *testing.T, args ...string) (string, error) {
	t.Helper()
	gas := []string{"-gas-wanted", "200000000", "-gas-fee", "10000000ugnot"}
	if network() != "devnet" {
		gas = []string{"-gas-wanted", "50000000", "-gas-fee", "100000ugnot"}
	}
	args = append(append(append([]string{"maketx"}, args...), gas...), "-broadcast", "-chainid", record.Gno.ChainID,
		"-remote", strings.Replace(record.Gno.RPC, "http://", "tcp://", 1), "-home", profilePath(record.Gno.GnokeyHome), "-insecure-password-stdin", "user")
	for i := 0; ; i++ {
		c := exec.Command("gnokey", args...)
		c.Stdin = strings.NewReader(gnoPassword(t))
		out, err := c.CombinedOutput()
		clash, limited := strings.Contains(string(out), "verify correct account, sequence"), strings.Contains(string(out), "rate limit")
		if err == nil || i == 1 || !clash && !limited {
			return string(out), err
		}
		t.Logf("gnokey maketx %s: refused (sequence taken by another wallet: %v, rate limited: %v); retrying once", strings.Join(args[1:5], " "), clash, limited)
		time.Sleep(10 * time.Second)
		if limited {
			time.Sleep(60 * time.Second)
		}
	}
}

// findRecvPacket returns the relayer's transaction since block from and the recvPacket call in it
// that delivered packet seq from gnoClient to ethClient.
func findRecvPacket(t *testing.T, from int64, seq uint64, gnoClient, ethClient string) (tx, call string) {
	t.Helper()
	var logs []struct{ TransactionHash string }
	ethCall(t, "eth_getLogs", &logs, map[string]string{
		"fromBlock": fmt.Sprintf("0x%x", from), "toBlock": "latest", "address": record.Ethereum.Contracts["ics26Router"]})
	selector := cast(t, "sig", recvPacketSig)
	packet := fmt.Sprintf(`(%d, "%s", "%s",`, seq, gnoClient, ethClient)
	seen := map[string]bool{}
	for _, l := range logs {
		if seen[l.TransactionHash] {
			continue
		}
		seen[l.TransactionHash] = true
		var txn struct{ Input string }
		ethCall(t, "eth_getTransactionByHash", &txn, l.TransactionHash)
		calls := []string{txn.Input}
		if strings.HasPrefix(txn.Input, cast(t, "sig", "multicall(bytes[])")) {
			list := strings.Trim(cast(t, "calldata-decode", "multicall(bytes[])", txn.Input), "[]")
			calls = strings.Split(list, ", ")
		}
		for _, c := range calls {
			if strings.HasPrefix(c, selector) && strings.Contains(cast(t, "calldata-decode", recvPacketSig, c), packet) {
				return l.TransactionHash, c
			}
		}
	}
	t.Fatalf("no recvPacket of %s on Ethereum since block %d", packet, from)
	return "", ""
}
