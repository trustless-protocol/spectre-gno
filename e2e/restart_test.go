package e2e

import (
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// TestRelayerRestart (MVP ticket 03) checks that the relayers are durable: they run under the
// harness supervisor, which restarts a killed relayer, and they persist their scan cursors.
//
// It sends 1000 ugnot gno -> Ethereum and 1000 ERC20 Ethereum -> gno while the gno -> Ethereum
// relayer is stopped. That relayer stays down for more than its 100-block startup lookback, so on
// restart only its persisted cursor finds the gno send. The Ethereum -> gno relayer is SIGKILLed
// while its packet waits for Ethereum finality, the gno -> Ethereum relayer right after its
// restart while the gno send is queued; the supervisor restarts both. Then every packet must
// settle exactly once: both commitments cleared by their acknowledgements, receipts on both
// receiving chains, every balance moved by exactly the amount (no double mint).
func TestRelayerRestart(t *testing.T) {
	devnetOnly(t)
	t0 := time.Now()
	const g2e, e2g = "../devnet/gno-to-eth.sh", "../devnet/eth-to-gno.sh"
	for _, script := range []string{g2e, e2g} {
		run(t, script, "setup")
	}
	if err := loadRecord(); err != nil {
		t.Fatal(err)
	}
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
	// Restart both under this harness's supervisor (a relayer started by an older harness has none).
	set(g2e, false)
	set(e2g, false)
	set(e2g, true)
	set(g2e, true)
	// gno -> Ethereum persists its cursor before the outage: a first start has none to resume from.
	for h, deadline := gnoHeight(t), time.Now().Add(time.Minute); cursor(t, g2eCursors, "gno") <= uint64(h); time.Sleep(time.Second) {
		if time.Now().After(deadline) {
			t.Fatalf("gno -> ethereum persisted no cursor past height %d within a minute", h)
		}
	}
	set(g2e, false)

	gnoClient, ethClient := record.Gno.Clients["ethereum"], record.Ethereum.Clients["gno"]
	if gnoClient == "" || ethClient == "" {
		t.Fatalf("no client pair in the record (gno %q, ethereum %q)", gnoClient, ethClient)
	}
	ethUser := record.EthKey(t, "user")
	gnoUser := record.GnoKey(t, "user").Address
	erc20 := strings.ToLower(record.Ethereum.Contracts["erc20"])
	ics20 := record.Ethereum.Contracts["ics20Transfer"]
	ethVoucherDenom := "transfer/" + ethClient + "/ugnot"
	gnoVoucher := qevalString(t, fmt.Sprintf("%s.IBCDenom(%q)", record.Gno.Realms["transfer"], "transfer/"+gnoClient+"/"+erc20))
	ethEscrow := func() *big.Int {
		return erc20Balance(t, erc20, strings.Fields(cast(t, "call", ics20, "getEscrow(string)(address)", ethClient))[0])
	}
	fundERC20(t, erc20, ethUser, 10_000)
	type balances struct {
		gnoEscrow, gnoVoucher          int64
		ethUser, ethEscrow, ethVoucher *big.Int
	}
	snapshot := func() balances {
		return balances{escrowed(t, gnoClient), grc20Balance(t, gnoVoucher, gnoUser),
			erc20Balance(t, erc20, ethUser.Address), ethEscrow(), voucherBalance(t, ethVoucherDenom, ethUser.Address)}
	}
	show := func(b balances) string {
		return fmt.Sprintf("gno: escrow %d ugnot, user voucher %d; ethereum: user %s ERC20, escrow %s, user voucher %s",
			b.gnoEscrow, b.gnoVoucher, b.ethUser, b.ethEscrow, b.ethVoucher)
	}
	before := snapshot()
	t.Logf("before: %s", show(before))

	const amount = 1000
	seqGno := gnoTransfer(t, "ugnot", amount, ethUser.Address, gnoClient)
	sentAt := gnoHeight(t)
	cast(t, "send", erc20, "approve(address,uint256)", ics20, strconv.Itoa(amount), "--private-key", ethUser.PrivateKey)
	seqEth := ethTransfer(t, erc20, amount, gnoUser, ethClient)
	sends := time.Now()
	t.Logf("sent: gno seq %d (gno height <= %d) over %s, ethereum seq %d over %s", seqGno, sentAt, gnoClient, seqEth, ethClient)

	// relayer-ethgno sees the send within seconds (its recovery scan reruns every 2 s), then waits
	// minutes for Ethereum finality: kill it while the packet is queued in its memory.
	time.Sleep(20 * time.Second)
	killRelayer(t, "eth-to-gno", "eth-to-gno/relayer.pid")

	// Outlast the gno source's startup lookback (latest-100) before starting gno -> Ethereum.
	for gnoHeight(t) <= sentAt+110 {
		time.Sleep(5 * time.Second)
	}
	t.Logf("%6s  gno at height %d: starting gno -> ethereum", time.Since(sends).Round(time.Second), gnoHeight(t))
	set(g2e, true)
	// The send is queued for the 15 s batch window: kill it before it is relayed.
	time.Sleep(5 * time.Second)
	killRelayer(t, "gno-to-eth", "gno-to-eth/relayer.pid")

	seen := map[string]bool{}
	mark := func(name string, ok bool) bool {
		if ok && !seen[name] {
			seen[name] = true
			t.Logf("%6s  %s", time.Since(sends).Round(time.Second), name)
		}
		return ok
	}
	for deadline := time.Now().Add(15 * time.Minute); ; time.Sleep(5 * time.Second) {
		done := mark("gno -> ethereum: ack cleared the commitment on gno", !gnoCommitted(t, gnoClient, seqGno))
		done = mark("ethereum -> gno: ack cleared the commitment on ethereum", !ethCommitted(t, ethClient, seqEth)) && done
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("not settled after 15 min (reached: %v); see ~/.spectre-gno-devnet/logs", seen)
		}
	}

	if !ethStored(t, ics24Key(ethClient, 2, seqGno)) {
		t.Fatalf("no receipt of gno seq %d on ethereum", seqGno)
	}
	if !gnoStored(t, ics24Key(gnoClient, 2, seqEth)) {
		t.Fatalf("no receipt of ethereum seq %d on gno", seqEth)
	}
	after := snapshot()
	t.Logf("after:  %s", show(after))
	want := before
	want.gnoEscrow += amount
	want.gnoVoucher += amount
	want.ethUser = new(big.Int).Sub(before.ethUser, big.NewInt(amount))
	want.ethEscrow = new(big.Int).Add(before.ethEscrow, big.NewInt(amount))
	want.ethVoucher = new(big.Int).Add(before.ethVoucher, big.NewInt(amount))
	if after.gnoEscrow != want.gnoEscrow || after.gnoVoucher != want.gnoVoucher || after.ethUser.Cmp(want.ethUser) != 0 ||
		after.ethEscrow.Cmp(want.ethEscrow) != 0 || after.ethVoucher.Cmp(want.ethVoucher) != 0 {
		t.Fatalf("balances:\n got %s\nwant %s", show(after), show(want))
	}

	// The cursors are on disk, in Spectre's cursors.json format, one state directory per path.
	for _, c := range []struct{ glob, key string }{
		{g2eCursors, "gno"},
		{"eth-to-gno/.spectre-state/eth-to-gno-*/cursors.json", "eth_send"},
		{"eth-to-gno/.spectre-state/eth-to-gno-*/cursors.json", "gno_timeouts"},
	} {
		if v := cursor(t, c.glob, c.key); v == 0 {
			t.Errorf("no %s cursor in %s", c.key, c.glob)
		} else {
			t.Logf("cursor %s = %d (%s)", c.key, v, c.glob)
		}
	}
	t.Logf("settled exactly once; total %s (sends to settled %s)", time.Since(t0).Round(time.Second), time.Since(sends).Round(time.Second))
}

// g2eCursors is the gno -> Ethereum relayer's cursor file (one state directory per client pair).
const g2eCursors = "gno-to-eth/.spectre-state/gno-to-eth-*/cursors.json"

func devnetDir() string {
	if d := os.Getenv("SPECTRE_DEVNET_DIR"); d != "" {
		return d
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".spectre-gno-devnet")
}

// supervised is the daemon pid and restart count the supervisor wrote for a pid file.
func supervised(t *testing.T, pidfile string) (pid, restarts int) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(devnetDir(), pidfile+".child"))
	if err != nil {
		t.Fatalf("not supervised: %v", err)
	}
	f := strings.Fields(string(b))
	if len(f) != 3 {
		t.Fatalf("%s.child: %q", pidfile, b)
	}
	pid, _ = strconv.Atoi(f[0])
	restarts, _ = strconv.Atoi(f[2])
	return pid, restarts
}

// killRelayer SIGKILLs a supervised daemon and waits until the supervisor has restarted it.
func killRelayer(t *testing.T, name, pidfile string) {
	t.Helper()
	pid, restarts := supervised(t, pidfile)
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatalf("kill %s (pid %d): %v", name, pid, err)
	}
	killed := time.Now()
	for deadline := time.Now().Add(time.Minute); ; time.Sleep(500 * time.Millisecond) {
		if p, r := supervised(t, pidfile); p != pid && r == restarts+1 && syscall.Kill(p, 0) == nil {
			t.Logf("SIGKILLed %s (pid %d); the supervisor restarted it as pid %d after %s", name, pid, p, time.Since(killed).Round(100*time.Millisecond))
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s not restarted within a minute of SIGKILL", name)
		}
	}
}

// cursor reads one stream's cursor from the cursors.json matching glob under the devnet dir.
func cursor(t *testing.T, glob, key string) uint64 {
	t.Helper()
	files, _ := filepath.Glob(filepath.Join(devnetDir(), glob))
	var best uint64
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		var c struct{ Cursors map[string]uint64 }
		if err := json.Unmarshal(b, &c); err != nil {
			t.Fatalf("%s: %v", f, err)
		}
		best = max(best, c.Cursors[key])
	}
	return best
}
