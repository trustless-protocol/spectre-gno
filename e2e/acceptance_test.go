package e2e

import (
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestBridgeAcceptance is seam 1 (spec § Testing Decisions). From the running devnet it sets up
// both paths with the idempotent harness scripts, runs both relayers (gno -> Ethereum relays gno's
// sends and gno's acknowledgements, Ethereum -> gno relays Ethereum's sends and Ethereum's
// acknowledgements) and checks, end to end with acknowledgements:
//
//   - gno -> Ethereum: ugnot escrowed on gno, voucher minted on Ethereum, the acknowledgement
//     clears the packet commitment on gno;
//   - Ethereum -> gno: the ERC20 escrowed on Ethereum, a GRC20 voucher minted on gno, the
//     acknowledgement clears the packet commitment on Ethereum;
//   - both vouchers sent back home: burned, the originals released, every balance restored;
//   - a receive failure on each chain (a receiver that is not an address there) gives an error
//     acknowledgement that refunds the sender.
//
// With SPECTRE_NETWORK=testnet (Onyx <-> Sepolia) it sets up and starts nothing: the supervised
// relayers (devnet/testnet.sh start) must already run and `devnet/testnet.sh status` be healthy. The
// test users first claim both faucet tokens (a claim refused because they claimed within the hour is
// accepted as such), then it sends 1 GNOT and 1 SGT (the faucet GRC20: escrowed per client on Onyx,
// an IBCERC20 voucher on Sepolia) Onyx -> Sepolia and 1 SPT (the faucet ERC20) Sepolia -> Onyx, each
// with a half amount to a bad receiver, and signs with the test users' keystores. Every leg that
// waits for Sepolia finality (~15-20 min) starts at once: the sends and both vouchers' returns from
// Sepolia (sent as soon as they land, ~1 min), so it settles in ~20-25 min (waits up to 40; run with
// -timeout 50m). The SPT voucher stays on Onyx: returning it needs a second finality wait after its
// arrival, which is the opt-in TestTestnetVoucherReturn (it returns such a leftover). The devnet runs
// the faucets and the GRC20 in TestFaucets and TestGRC20Transfer.
func TestBridgeAcceptance(t *testing.T) {
	t0 := time.Now()
	testnet := network() != "devnet"
	logs := "~/.spectre-gno-devnet/logs"
	// ugnot, ERC20 base units (gno amounts are int64), how long to wait for everything to settle and
	// how often to look.
	gnoAmount, gnoRefused, ethAmount, ethRefused := int64(1000), int64(777), int64(1000), int64(777)
	settle, poll := 20*time.Minute, 5*time.Second
	returnERC20 := !testnet // the gno voucher of the ERC20 goes home (devnet only; see above)
	grc20 := testnet        // the faucet claims and the GRC20 legs (testnet only; see above)
	if testnet {
		run(t, "../devnet/testnet.sh", "status")
		logs = "~/.spectre-gno-" + network() + "-run/logs"
		gnoAmount, gnoRefused, ethAmount, ethRefused = 1_000_000, 500_000, 1e18, 5e17 // 1 GNOT, 1 SPT and halves
		// gno.land mainnet: real GNOT, so 0.1 GNOT and half.
		if network() == "mainnet" {
			gnoAmount, gnoRefused = 100_000, 50_000
		}
		settle, poll = 40*time.Minute, 20*time.Second
	} else {
		scripts := []string{"../devnet/gno-to-eth.sh", "../devnet/eth-to-gno.sh"}
		// Both setups before any start: eth-to-gno's setup may create the client pair and rewrite
		// gno-to-eth's relayer config.
		for _, script := range scripts {
			run(t, script, "setup")
		}
		for _, script := range scripts {
			if exec.Command(script, "running").Run() != nil {
				run(t, script, "start")
				t.Cleanup(func() { run(t, script, "stop") })
			}
		}
		if err := loadRecord(); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("setup and both relayers up: %s", time.Since(t0).Round(time.Second))

	gnoClient, ethClient := record.Gno.Clients["ethereum"], record.Ethereum.Clients["gno"]
	if gnoClient == "" || ethClient == "" {
		t.Fatalf("no client pair in the record (gno %q, ethereum %q)", gnoClient, ethClient)
	}
	ethUser := record.EthKey(t, "user")
	gnoUser := record.GnoKey(t, "user").Address
	// Receives the returning ugnot. deployer sends nothing during the test, so its balance moves
	// by exactly that amount (user pays fees and storage deposits).
	gnoHome := record.GnoKey(t, "deployer").Address
	erc20 := strings.ToLower(record.Ethereum.Contracts["erc20"])
	ics20 := record.Ethereum.Contracts["ics20Transfer"]
	ethVoucherDenom := "transfer/" + ethClient + "/ugnot"
	gnoVoucher := erc20GnoVoucher(t, erc20, gnoClient)
	ethEscrow := func() *big.Int { return erc20Escrow(t, erc20, ethClient) }
	// The GRC20 faucet token: its registry key is the ICS20 denom, Spectre's ICS20 names its voucher
	// by the path, and the transfer realm escrows it at its own address (which the user approves).
	tok, transferAddr := record.Gno.FaucetToken, record.Gno.Realms["transfer_address"]
	sgtVoucherDenom := "transfer/" + ethClient + "/" + tok.Key
	sgtAmount, sgtRefused := int64(1_000_000), int64(500_000) // 1 SGT and 0.5
	if grc20 {
		if tok.Key == "" || tok.Key != tok.Path+"."+tok.Symbol {
			t.Fatalf("gno faucet token %+v: want key = <path>.<symbol>", tok)
		}
		if want := gnoPkgAddress(record.Gno.Realms["transfer"]); transferAddr != want {
			t.Fatalf("record's transfer_address %q, derived %s", transferAddr, want)
		}
		gnoClaimed := gnoClaim(t, func(args ...string) (string, error) { return gnoUserTx(t, args...) }, gnoUser)
		t.Logf("faucet claims accepted: gno %v, ethereum %v", gnoClaimed, ethClaim(t, ethUser))
		if have := grc20Of(t, tok.Path, gnoUser); have < sgtAmount+sgtRefused {
			t.Fatalf("gno user holds %d SGT units, needs %d: claim again after NextClaim", have, sgtAmount+sgtRefused)
		}
	}
	type balances struct {
		gnoEscrow, gnoVoucher, gnoHome int64
		ethUser, ethEscrow, ethVoucher *big.Int
		sgtUser, sgtEscrow, sgtRealm   int64 // the GRC20 on gno: user, EscrowedGRC20, the realm's own balance
		sgtVoucher                     *big.Int
	}
	snapshot := func() balances {
		b := balances{escrowed(t, gnoClient), grc20Balance(t, gnoVoucher, gnoUser), gnoBalance(t, gnoHome),
			erc20Balance(t, erc20, ethUser.Address), ethEscrow(), voucherBalance(t, ethVoucherDenom, ethUser.Address), 0, 0, 0, new(big.Int)}
		if grc20 {
			b.sgtUser, b.sgtRealm = grc20Of(t, tok.Path, gnoUser), grc20Of(t, tok.Path, transferAddr)
			b.sgtEscrow = qevalInt(t, fmt.Sprintf("%s.EscrowedGRC20(%q, %q)", record.Gno.Realms["transfer"], gnoClient, tok.Key), "int64")
			b.sgtVoucher = voucherBalance(t, sgtVoucherDenom, ethUser.Address)
		}
		return b
	}
	show := func(b balances) string {
		s := fmt.Sprintf("gno: escrow %d ugnot, user voucher %d, deployer %d ugnot; ethereum: user %s ERC20, escrow %s, user voucher %s",
			b.gnoEscrow, b.gnoVoucher, b.gnoHome, b.ethUser, b.ethEscrow, b.ethVoucher)
		if grc20 {
			s += fmt.Sprintf("; GRC20: gno user %d, EscrowedGRC20 %d, realm %d, ethereum user voucher %s", b.sgtUser, b.sgtEscrow, b.sgtRealm, b.sgtVoucher)
		}
		return s
	}
	fundERC20(t, erc20, ethUser, ethAmount+ethRefused)
	before := snapshot()
	t.Logf("before: %s", show(before))

	seqGnoOut := gnoTransfer(t, "ugnot", gnoAmount, ethUser.Address, gnoClient)
	seqGnoBad := gnoTransfer(t, "ugnot", gnoRefused, "not-an-eth-address", gnoClient)
	var seqSGTOut, seqSGTBad uint64
	if grc20 {
		out, err := gnoUserTx(t, "call", "-pkgpath", tok.Path, "-func", "Approve", "-args", transferAddr, "-args", strconv.FormatInt(sgtAmount+sgtRefused, 10))
		if err != nil {
			t.Fatalf("Approve: %v: %s", err, out)
		}
		t.Logf("gno Approve of the transfer realm for %d: tx %s, gas used %s", sgtAmount+sgtRefused, txField(out, "TX HASH"), txField(out, "GAS USED"))
		seqSGTOut = gnoTransfer(t, tok.Key, sgtAmount, ethUser.Address, gnoClient)
		seqSGTBad = gnoTransfer(t, tok.Key, sgtRefused, "not-an-eth-address", gnoClient)
	}
	castSend(t, ethUser, erc20, "approve(address,uint256)", ics20, strconv.FormatInt(ethAmount+ethRefused, 10))
	seqEthOut := ethTransfer(t, erc20, ethAmount, gnoUser, ethClient)
	seqEthBad := ethTransfer(t, erc20, ethRefused, "not-a-gno-address", ethClient)
	t.Logf("sent: gno seq %d (ok) and %d (bad receiver) over %s; ethereum seq %d (ok) and %d (bad receiver) over %s",
		seqGnoOut, seqGnoBad, gnoClient, seqEthOut, seqEthBad, ethClient)

	sent := before
	sent.gnoEscrow += gnoAmount + gnoRefused
	sent.ethUser = new(big.Int).Sub(before.ethUser, big.NewInt(ethAmount+ethRefused))
	sent.ethEscrow = new(big.Int).Add(before.ethEscrow, big.NewInt(ethAmount+ethRefused))
	gnoSeqs := []uint64{seqGnoOut, seqGnoBad}
	if grc20 {
		sent.sgtUser -= sgtAmount + sgtRefused
		sent.sgtEscrow += sgtAmount + sgtRefused
		sent.sgtRealm += sgtAmount + sgtRefused
		gnoSeqs = append(gnoSeqs, seqSGTOut, seqSGTBad)
		if got := qevalInt(t, fmt.Sprintf("%s.Allowance(%q, %q)", tok.Path, gnoUser, transferAddr), "int64"); got != 0 {
			t.Errorf("GRC20 allowance after the sends %d, want 0", got)
		}
	}
	// Nothing has come back yet: every receive on gno and every ack waits for Ethereum finality. The
	// vouchers on Ethereum may be minted already (gno -> Ethereum takes a block of each).
	got := snapshot()
	sent.ethVoucher, sent.sgtVoucher = got.ethVoucher, got.sgtVoucher
	if show(got) != show(sent) {
		t.Fatalf("after the sends:\n got %s\nwant %s", show(got), show(sent))
	}
	for _, s := range gnoSeqs {
		if !gnoCommitted(t, gnoClient, s) {
			t.Fatalf("no packet commitment for gno seq %d", s)
		}
	}
	for _, s := range []uint64{seqEthOut, seqEthBad} {
		if !ethCommitted(t, ethClient, s) {
			t.Fatalf("no packet commitment for ethereum seq %d", s)
		}
	}

	// Each milestone is logged once, with the time since the sends.
	sends := time.Now()
	seen := map[string]bool{}
	mark := func(name string, ok bool) bool {
		if ok && !seen[name] {
			seen[name] = true
			t.Logf("%6s  %s", time.Since(sends).Round(time.Second), name)
		}
		return ok
	}
	// sendHome sends amount of the Ethereum voucher of gno's denom back to gno's receiver.
	sendHome := func(denom string, amount int64, receiver string) uint64 {
		voucher := strings.TrimSpace(cast(t, "call", ics20, "ibcERC20Contract(string)(address)", denom))
		castSend(t, ethUser, voucher, "approve(address,uint256)", ics20, strconv.FormatInt(amount, 10))
		seq := ethTransfer(t, voucher, amount, receiver, ethClient)
		t.Logf("        return trip: voucher %s sent back to gno, ethereum seq %d", voucher, seq)
		return seq
	}
	var seqEthHome, seqGnoHome, seqSGTHome uint64 // the return trips, sent once the vouchers exist
	gnoVoucherIn := false
	for deadline := time.Now().Add(settle); ; time.Sleep(poll) {
		if seqEthHome == 0 && mark("gno -> ethereum: voucher minted on ethereum",
			voucherBalance(t, ethVoucherDenom, ethUser.Address).Cmp(new(big.Int).Add(before.ethVoucher, big.NewInt(gnoAmount))) == 0) {
			seqEthHome = sendHome(ethVoucherDenom, gnoAmount, gnoHome)
		}
		if grc20 && seqSGTHome == 0 && mark("gno -> ethereum (GRC20): voucher minted on ethereum",
			voucherBalance(t, sgtVoucherDenom, ethUser.Address).Cmp(new(big.Int).Add(before.sgtVoucher, big.NewInt(sgtAmount))) == 0) {
			seqSGTHome = sendHome(sgtVoucherDenom, sgtAmount, gnoUser)
		}
		if !gnoVoucherIn && mark("ethereum -> gno: voucher minted on gno",
			grc20Balance(t, gnoVoucher, gnoUser) == before.gnoVoucher+ethAmount) {
			gnoVoucherIn = true
			if returnERC20 {
				seqGnoHome = gnoTransfer(t, gnoVoucher, ethAmount, ethUser.Address, gnoClient)
				t.Logf("        return trip: voucher %s sent back to ethereum, gno seq %d", gnoVoucher, seqGnoHome)
			}
		}
		// A cleared commitment means the acknowledgement was relayed and applied on the sender
		// chain (refund included), so once all are cleared every balance is final.
		done := seqEthHome != 0 && gnoVoucherIn && (seqGnoHome != 0 || !returnERC20) && (seqSGTHome != 0 || !grc20)
		done = mark("gno -> ethereum: ack cleared the commitment on gno", !gnoCommitted(t, gnoClient, seqGnoOut)) && done
		done = mark("gno -> ethereum (bad receiver): error ack cleared the commitment on gno", !gnoCommitted(t, gnoClient, seqGnoBad)) && done
		if grc20 {
			done = mark("gno -> ethereum (GRC20): ack cleared the commitment on gno", !gnoCommitted(t, gnoClient, seqSGTOut)) && done
			done = mark("gno -> ethereum (GRC20, bad receiver): error ack cleared the commitment on gno", !gnoCommitted(t, gnoClient, seqSGTBad)) && done
		}
		done = mark("ethereum -> gno: ack cleared the commitment on ethereum", !ethCommitted(t, ethClient, seqEthOut)) && done
		done = mark("ethereum -> gno (bad receiver): error ack cleared the commitment on ethereum", !ethCommitted(t, ethClient, seqEthBad)) && done
		if seqEthHome != 0 {
			done = mark("return trip ethereum -> gno: ack cleared the commitment on ethereum", !ethCommitted(t, ethClient, seqEthHome)) && done
		}
		if seqSGTHome != 0 {
			done = mark("return trip ethereum -> gno (GRC20 voucher): ack cleared the commitment on ethereum", !ethCommitted(t, ethClient, seqSGTHome)) && done
		}
		if seqGnoHome != 0 {
			done = mark("return trip gno -> ethereum: ack cleared the commitment on gno", !gnoCommitted(t, gnoClient, seqGnoHome)) && done
		}
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("not settled after %s (reached: %v); see %s", settle, seen, logs)
		}
	}

	after := snapshot()
	t.Logf("after:  %s", show(after))
	// The GRC20 ends where it started: the refused half refunded from escrow, the voucher's return
	// released from it.
	want := before
	want.gnoHome += gnoAmount
	if !returnERC20 { // 1 SPT stays escrowed on Sepolia, its voucher with the Onyx user
		want.gnoVoucher += ethAmount
		want.ethUser = new(big.Int).Sub(want.ethUser, big.NewInt(ethAmount))
		want.ethEscrow = new(big.Int).Add(want.ethEscrow, big.NewInt(ethAmount))
	}
	if show(after) != show(want) {
		t.Fatalf("balances after the return trips and the refunds:\n got %s\nwant %s", show(after), show(want))
	}
	t.Logf("balances as expected; total %s (sends to settled %s)", time.Since(t0).Round(time.Second), time.Since(sends).Round(time.Second))
}

// TestTestnetVoucherReturn is the testnet's opt-in (SPECTRE_TESTNET_VOUCHER_RETURN=1) ERC20 voucher
// return that TestBridgeAcceptance leaves out there: 1 SPT's voucher from the Onyx user back to the
// Sepolia user. It sends the voucher a default run left on Onyx (each leaves 1 SPT); without one it
// first sends 1 SPT Sepolia -> Onyx and waits for it. The return's acknowledgement waits for
// Sepolia finality: ~20 min, ~40 with the send first (waits up to 70; run with -timeout 80m). The
// Sepolia user, the Sepolia escrow and the Onyx voucher end where they started, minus the leftover.
func TestTestnetVoucherReturn(t *testing.T) {
	if network() == "devnet" || os.Getenv("SPECTRE_TESTNET_VOUCHER_RETURN") != "1" {
		t.Skip("testnet only and opt-in (SPECTRE_TESTNET_VOUCHER_RETURN=1); TestBridgeAcceptance covers it on the devnet")
	}
	run(t, "../devnet/testnet.sh", "status")
	gnoClient, ethClient := record.Gno.Clients["ethereum"], record.Ethereum.Clients["gno"]
	ethUser := record.EthKey(t, "user")
	gnoUser := record.GnoKey(t, "user").Address
	erc20 := strings.ToLower(record.Ethereum.Contracts["erc20"])
	gnoVoucher := erc20GnoVoucher(t, erc20, gnoClient)
	amount := int64(1e18) // 1 SPT
	userBefore, escrowBefore, voucherBefore := erc20Balance(t, erc20, ethUser.Address), erc20Escrow(t, erc20, ethClient), grc20Balance(t, gnoVoucher, gnoUser)
	t.Logf("before: ethereum user %s, escrow %s; gno user voucher %d", userBefore, escrowBefore, voucherBefore)
	leftover := voucherBefore >= amount

	start := time.Now()
	reach := func(what string, limit time.Duration, ok func() bool) {
		for deadline := time.Now().Add(limit); !ok(); time.Sleep(20 * time.Second) {
			if time.Now().After(deadline) {
				t.Fatalf("%s: not after %s; see ~/.spectre-gno-%s-run/logs", what, limit, network())
			}
		}
		t.Logf("%6s  %s", time.Since(start).Round(time.Second), what)
	}
	var seq uint64 // the send that brings a voucher, when there is no leftover
	if !leftover {
		fundERC20(t, erc20, ethUser, amount)
		castSend(t, ethUser, erc20, "approve(address,uint256)", record.Ethereum.Contracts["ics20Transfer"], strconv.FormatInt(amount, 10))
		seq = ethTransfer(t, erc20, amount, gnoUser, ethClient)
		reach("ethereum -> gno: voucher minted on gno", 35*time.Minute, func() bool { return grc20Balance(t, gnoVoucher, gnoUser) == voucherBefore+amount })
	}
	seqHome := gnoTransfer(t, gnoVoucher, amount, ethUser.Address, gnoClient)
	if !leftover {
		reach("ethereum -> gno: ack cleared the commitment on ethereum", 10*time.Minute, func() bool { return !ethCommitted(t, ethClient, seq) })
	}
	reach("return trip gno -> ethereum: ack cleared the commitment on gno", 35*time.Minute, func() bool { return !gnoCommitted(t, gnoClient, seqHome) })

	want := [3]*big.Int{userBefore, escrowBefore, big.NewInt(voucherBefore)}
	if leftover { // the leftover's SPT is released to the user
		want = [3]*big.Int{new(big.Int).Add(userBefore, big.NewInt(amount)), new(big.Int).Sub(escrowBefore, big.NewInt(amount)), big.NewInt(voucherBefore - amount)}
	}
	got := [3]*big.Int{erc20Balance(t, erc20, ethUser.Address), erc20Escrow(t, erc20, ethClient), big.NewInt(grc20Balance(t, gnoVoucher, gnoUser))}
	for i, what := range []string{"ethereum user", "ethereum escrow", "gno user voucher"} {
		if got[i].Cmp(want[i]) != 0 {
			t.Errorf("%s %s, want %s", what, got[i], want[i])
		}
	}
	t.Logf("settled in %s (leftover voucher returned: %v)", time.Since(start).Round(time.Second), leftover)
}

// erc20GnoVoucher is the gno denom of the voucher of an Ethereum ERC20 received over gnoClient.
func erc20GnoVoucher(t *testing.T, erc20, gnoClient string) string {
	t.Helper()
	return qevalString(t, fmt.Sprintf("%s.IBCDenom(%q)", record.Gno.Realms["transfer"], "transfer/"+gnoClient+"/"+erc20))
}

// erc20Escrow is what Spectre's ICS20 escrows of an ERC20 for ethClient.
func erc20Escrow(t *testing.T, erc20, ethClient string) *big.Int {
	t.Helper()
	escrow := strings.Fields(cast(t, "call", record.Ethereum.Contracts["ics20Transfer"], "getEscrow(string)(address)", ethClient))[0]
	return erc20Balance(t, erc20, escrow)
}

// fundERC20 mints the devnet's test ERC20 (open mint) to owner when it holds less than need, as a
// fresh devnet gives it all to the deployer. On a testnet the owner must hold it already
// (devnet/testnet.sh faucet there: 10 per claim, hourly).
func fundERC20(t *testing.T, token string, owner EthKey, need int64) {
	t.Helper()
	if erc20Balance(t, token, owner.Address).Cmp(big.NewInt(need)) >= 0 {
		return
	}
	if network() != "devnet" {
		t.Fatalf("%s holds less than %d of %s; run devnet/testnet.sh faucet", owner.Address, need, token)
	}
	castSend(t, owner, token, "mint(address,uint256)", owner.Address, "1000000")
}

// ethTransfer calls ICS20Transfer.sendTransfer of amount token as Ethereum "user" (approved
// beforehand) and returns the packet sequence from the router's SendPacket log.
func ethTransfer(t *testing.T, token string, amount int64, receiver, client string) uint64 {
	t.Helper()
	return ethTransferUntil(t, token, amount, receiver, client, time.Now().Add(23*time.Hour).Unix()) // gno's router accepts at most 24 h ahead
}

// ethTransferUntil is ethTransfer with the packet's timeout (unix seconds).
func ethTransferUntil(t *testing.T, token string, amount int64, receiver, client string, timeout int64) uint64 {
	t.Helper()
	var receipt struct {
		Status          string
		TransactionHash string `json:"transactionHash"`
		GasUsed         string `json:"gasUsed"`
		Logs            []struct {
			Address string
			Topics  []string
		}
	}
	out := castSend(t, record.EthKey(t, "user"), record.Ethereum.Contracts["ics20Transfer"], "sendTransfer((address,uint256,string,string,string,uint64,string))",
		fmt.Sprintf(`(%s,%d,%s,%s,transfer,%d,"")`, token, amount, receiver, client, timeout), "--json")
	if err := json.Unmarshal([]byte(out), &receipt); err != nil {
		t.Fatalf("sendTransfer: %v: %s", err, out)
	}
	for _, l := range receipt.Logs { // the router's only log here: SendPacket(clientId indexed, sequence indexed, packet)
		if strings.EqualFold(l.Address, record.Ethereum.Contracts["ics26Router"]) && len(l.Topics) == 3 {
			seq := hexInt(t, l.Topics[2]).Uint64()
			t.Logf("ethereum sendTransfer %d %s: seq %d, tx %s, gas used %s", amount, token, seq, receipt.TransactionHash, hexInt(t, receipt.GasUsed))
			return seq
		}
	}
	t.Fatalf("sendTransfer emitted no SendPacket: %s", out)
	return 0
}

// ics24Commitment is the ICS24 v2 packet-commitment key clientId ‖ 0x01 ‖ u64be(sequence).
func ics24Commitment(clientID string, seq uint64) []byte { return ics24Key(clientID, 1, seq) }

// ics24Key is the ICS24 v2 key clientId ‖ type ‖ u64be(sequence): type 1 commitment, 2 receipt,
// 3 acknowledgement.
func ics24Key(clientID string, typ byte, seq uint64) []byte {
	return binary.BigEndian.AppendUint64(append([]byte(clientID), typ), seq)
}

// gnoCommitted reports whether the router realm holds a packet commitment, read from its params in
// the main store (spec § I2).
func gnoCommitted(t *testing.T, clientID string, seq uint64) bool {
	t.Helper()
	return gnoStored(t, ics24Commitment(clientID, seq))
}

// gnoStored reports whether the router realm holds a value at an ICS24 key.
func gnoStored(t *testing.T, ics24 []byte) bool {
	t.Helper()
	key := append([]byte("/pv/vm:"+record.Gno.Realms["router"]+":"), ics24...)
	var q struct {
		Result struct {
			Response struct {
				ResponseBase struct{ Error any }
				Value        []byte
			}
		}
	}
	getJSON(t, record.Gno.RPC+"/abci_query?path="+url.QueryEscape(`".store/main/key"`)+"&data=0x"+hex.EncodeToString(key), &q)
	if e := q.Result.Response.ResponseBase.Error; e != nil {
		t.Fatalf("abci_query %x: %v", key, e)
	}
	return len(q.Result.Response.Value) != 0
}

// ethCommitted reports whether Spectre's ICS26Router holds a packet commitment.
func ethCommitted(t *testing.T, clientID string, seq uint64) bool {
	t.Helper()
	return ethStored(t, ics24Commitment(clientID, seq))
}

// ethStored reports whether Spectre's ICS26Router holds a value at an ICS24 key (commitments,
// receipts and acknowledgements share its store).
func ethStored(t *testing.T, ics24 []byte) bool {
	t.Helper()
	path := cast(t, "keccak", "0x"+hex.EncodeToString(ics24))
	v := cast(t, "call", record.Ethereum.Contracts["ics26Router"], "getCommitment(bytes32)(bytes32)", path)
	return strings.Trim(strings.TrimPrefix(v, "0x"), "0") != ""
}
