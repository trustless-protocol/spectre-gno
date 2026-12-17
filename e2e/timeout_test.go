package e2e

import (
	"encoding/json"
	"fmt"
	"math/big"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

// timeoutIn is how far ahead the test packets time out: long enough to be sent, short enough
// to expire while the relayer that would deliver them is stopped.
const timeoutIn = 45 * time.Second

// TestTimeoutRefund sends one transfer each way while the relayer that would deliver it is
// stopped, and checks that the packet is timed out on its sender chain and the sender refunded.
// A timeout is proven by the OTHER direction's relayer, the one that proves the receiving chain to
// the sender chain: gno -> Ethereum packets by relayer-ethgno (Ethereum's non-membership of the
// receipt, through the Ethereum client on gno), Ethereum -> gno packets by the gno -> Ethereum
// relayer (gno's non-membership, through the SpectreClient). Each direction checks, after the
// commitment is cleared: a timeout event on the sender chain, no receipt and no voucher on the
// receiving chain, escrow back where it was and the sender refunded.
func TestTimeoutRefund(t *testing.T) {
	devnetOnly(t)
	const g2e, e2g = "../devnet/gno-to-eth.sh", "../devnet/eth-to-gno.sh"
	for _, script := range []string{g2e, e2g} {
		run(t, script, "setup")
	}
	if err := loadRecord(); err != nil {
		t.Fatal(err)
	}
	// Each part needs one relayer up and the other down; the test leaves both as it found them.
	orig := map[string]bool{}
	set := func(script string, on bool) {
		running := exec.Command(script, "running").Run() == nil
		if _, ok := orig[script]; !ok {
			orig[script] = running
		}
		if running != on {
			run(t, script, map[bool]string{true: "start", false: "stop"}[on])
		}
	}
	t.Cleanup(func() {
		for script, on := range orig {
			set(script, on)
		}
	})

	gnoClient, ethClient := record.Gno.Clients["ethereum"], record.Ethereum.Clients["gno"]
	if gnoClient == "" || ethClient == "" {
		t.Fatalf("no client pair in the record (gno %q, ethereum %q)", gnoClient, ethClient)
	}
	gnoUser, ethUser := record.GnoKey(t, "user").Address, record.EthKey(t, "user")
	const amount = 1000

	t.Run("gno to ethereum", func(t *testing.T) {
		set(g2e, false)
		set(e2g, true) // started before the send: its scan of gno's sends starts at its own start
		denom := "transfer/" + ethClient + "/ugnot"
		escrowBefore, voucherBefore := escrowed(t, gnoClient), voucherBalance(t, denom, ethUser.Address)
		from := gnoHeight(t)
		seq := gnoTransferUntil(t, "ugnot", amount, ethUser.Address, gnoClient, time.Now().Add(timeoutIn).Unix())
		sent := time.Now()
		afterSend := gnoBalance(t, gnoUser)
		if got := escrowed(t, gnoClient); got != escrowBefore+amount || !gnoCommitted(t, gnoClient, seq) {
			t.Fatalf("after the send: escrow %d (want %d), commitment %v", got, escrowBefore+amount, gnoCommitted(t, gnoClient, seq))
		}
		t.Logf("gno seq %d over %s, times out in %s; gno -> ethereum relayer stopped", seq, gnoClient, timeoutIn)

		waitCleared(t, "gno commitment", 15*time.Minute, func() bool { return gnoCommitted(t, gnoClient, seq) })
		t.Logf("commitment cleared %s after the send", time.Since(sent).Round(time.Second))
		h, gas := findGnoTimeout(t, from, gnoClient, seq)
		t.Logf("gno timeout tx at height %d, gas %s", h, gas)
		if ethStored(t, ics24Key(ethClient, 2, seq)) {
			t.Errorf("ethereum holds a receipt of gno seq %d", seq)
		}
		if got := voucherBalance(t, denom, ethUser.Address); got.Cmp(voucherBefore) != 0 {
			t.Errorf("ethereum voucher %s, want %s (nothing minted)", got, voucherBefore)
		}
		if got := escrowed(t, gnoClient); got != escrowBefore {
			t.Errorf("gno escrow %d, want %d", got, escrowBefore)
		}
		if got := gnoBalance(t, gnoUser); got != afterSend+amount { // user sent nothing since: the refund exactly
			t.Errorf("gno sender %d ugnot, want %d + %d refunded", got, afterSend, amount)
		}
	})

	t.Run("ethereum to gno", func(t *testing.T) {
		set(e2g, false)
		set(g2e, true)
		erc20 := strings.ToLower(record.Ethereum.Contracts["erc20"])
		ics20 := record.Ethereum.Contracts["ics20Transfer"]
		escrow := func() *big.Int {
			return erc20Balance(t, erc20, strings.Fields(cast(t, "call", ics20, "getEscrow(string)(address)", ethClient))[0])
		}
		gnoVoucher := qevalString(t, fmt.Sprintf("%s.IBCDenom(%q)", record.Gno.Realms["transfer"], "transfer/"+gnoClient+"/"+erc20))
		fundERC20(t, erc20, ethUser, amount)
		userBefore, escrowBefore, voucherBefore := erc20Balance(t, erc20, ethUser.Address), escrow(), grc20Balance(t, gnoVoucher, gnoUser)
		from := ethHeight(t)
		cast(t, "send", erc20, "approve(address,uint256)", ics20, strconv.Itoa(amount), "--private-key", ethUser.PrivateKey)
		seq := ethTransferUntil(t, erc20, amount, gnoUser, ethClient, time.Now().Add(timeoutIn).Unix())
		sent := time.Now()
		if got := escrow(); got.Cmp(new(big.Int).Add(escrowBefore, big.NewInt(amount))) != 0 || !ethCommitted(t, ethClient, seq) {
			t.Fatalf("after the send: escrow %s (want %s + %d), commitment %v", got, escrowBefore, amount, ethCommitted(t, ethClient, seq))
		}
		t.Logf("ethereum seq %d over %s, times out in %s; ethereum -> gno relayer stopped", seq, ethClient, timeoutIn)

		waitCleared(t, "ethereum commitment", 10*time.Minute, func() bool { return ethCommitted(t, ethClient, seq) })
		t.Logf("commitment cleared %s after the send", time.Since(sent).Round(time.Second))
		tx, gas := findEthTimeout(t, from, ethClient, seq)
		t.Logf("ethereum timeout tx %s, gas %s", tx, gas)
		if gnoStored(t, ics24Key(gnoClient, 2, seq)) {
			t.Errorf("gno holds a receipt of ethereum seq %d", seq)
		}
		if got := grc20Balance(t, gnoVoucher, gnoUser); got != voucherBefore {
			t.Errorf("gno voucher %d, want %d (nothing minted)", got, voucherBefore)
		}
		if got := escrow(); got.Cmp(escrowBefore) != 0 {
			t.Errorf("ethereum escrow %s, want %s", got, escrowBefore)
		}
		if got := erc20Balance(t, erc20, ethUser.Address); got.Cmp(userBefore) != 0 {
			t.Errorf("ethereum sender %s, want %s (refunded)", got, userBefore)
		}
	})
}

// waitCleared polls until held reports false.
func waitCleared(t *testing.T, what string, limit time.Duration, held func() bool) {
	t.Helper()
	for deadline := time.Now().Add(limit); held(); time.Sleep(5 * time.Second) {
		if time.Now().After(deadline) {
			t.Fatalf("%s not cleared after %s; see ~/.spectre-gno-devnet/logs", what, limit)
		}
	}
}

// findGnoTimeout returns the height and gas of the gno transaction whose router timeout_packet
// event names seq of gnoClient, scanning from height from.
func findGnoTimeout(t *testing.T, from int64, gnoClient string, seq uint64) (int64, string) {
	t.Helper()
	for h := from; h <= gnoHeight(t); h++ {
		var br struct {
			Result struct {
				Results struct {
					DeliverTx []struct {
						ResponseBase struct {
							Error  json.RawMessage
							Events []gnoEvent
						}
						GasUsed string
					} `json:"deliver_tx"`
				}
			}
		}
		getJSON(t, fmt.Sprintf("%s/block_results?height=%d", record.Gno.RPC, h), &br)
		for _, tx := range br.Result.Results.DeliverTx {
			for _, e := range tx.ResponseBase.Events {
				if e.PkgPath == record.Gno.Realms["router"] && e.Type == "timeout_packet" &&
					e.attr("packet_source_client") == gnoClient && e.attr("packet_sequence") == strconv.FormatUint(seq, 10) {
					return h, tx.GasUsed
				}
			}
		}
	}
	t.Fatalf("no timeout_packet of %s seq %d on gno since height %d", gnoClient, seq, from)
	return 0, ""
}

// findEthTimeout returns the transaction and gas of the router's TimeoutPacket log of seq of
// ethClient since block from.
func findEthTimeout(t *testing.T, from int64, ethClient string, seq uint64) (string, *big.Int) {
	t.Helper()
	topic := cast(t, "keccak", "TimeoutPacket(string,uint256,(uint64,string,string,uint64,(string,string,string,string,bytes)[]))")
	var logs []struct {
		TransactionHash string
		Topics          []string
	}
	ethCall(t, "eth_getLogs", &logs, map[string]any{"fromBlock": fmt.Sprintf("0x%x", from), "toBlock": "latest",
		"address": record.Ethereum.Contracts["ics26Router"], "topics": []any{topic, cast(t, "keccak", ethClient), fmt.Sprintf("0x%064x", seq)}})
	if len(logs) != 1 {
		t.Fatalf("%d TimeoutPacket logs of seq %d since block %d, want 1", len(logs), seq, from)
	}
	var receipt struct{ GasUsed string }
	ethCall(t, "eth_getTransactionReceipt", &receipt, logs[0].TransactionHash)
	return logs[0].TransactionHash, hexInt(t, receipt.GasUsed)
}
