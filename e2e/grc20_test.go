package e2e

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math/big"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestFaucets claims from both faucet tokens (spec F1, F2) with fresh accounts, so every run claims
// whatever an earlier run did: each claim mints exactly the faucet amount and sets the next claim to
// the claim's block time plus the wait; a second claim right after is refused with that time and
// changes nothing.
func TestFaucets(t *testing.T) {
	devnetOnly(t)
	g, e := record.Gno.FaucetToken, record.Ethereum.FaucetToken
	if g.Path == "" || e.Address == "" {
		t.Fatalf("no faucet tokens in the record (gno %+v, ethereum %+v)", g, e)
	}

	t.Run("gno", func(t *testing.T) {
		home, addr := freshGnoKey(t)
		if got := qevalString(t, g.Path+".Token.GetSymbol()"); got != g.Symbol {
			t.Errorf("symbol %q, record says %q", got, g.Symbol)
		}
		if got := qevalInt(t, g.Path+".Token.GetDecimals()", "int"); got != int64(g.Decimals) {
			t.Errorf("decimals %d, record says %d", got, g.Decimals)
		}
		amount, wait := qevalInt(t, g.Path+".FaucetAmount()", "int64"), qevalInt(t, g.Path+".FaucetWait()", "int64")
		if amount != 10_000_000 || wait != 3600 {
			t.Fatalf("FaucetAmount %d, FaucetWait %d; want 10_000_000 (10 SGT) and 3600", amount, wait)
		}
		tx := func(args ...string) (string, error) { return gnokeyTx(home, "fresh", args...) }
		if !gnoClaim(t, tx, addr) {
			t.Fatal("a fresh account's first claim was refused")
		}
		if gnoClaim(t, tx, addr) {
			t.Error("a second claim within the hour was accepted")
		}
	})

	t.Run("ethereum", func(t *testing.T) {
		k := freshEthKey(t)
		if got := cast(t, "call", e.Address, "symbol()(string)"); got != strconv.Quote(e.Symbol) {
			t.Errorf("symbol %s, record says %q", got, e.Symbol)
		}
		if got := cast(t, "call", e.Address, "decimals()(uint8)"); got != strconv.Itoa(e.Decimals) {
			t.Errorf("decimals %s, record says %d", got, e.Decimals)
		}
		if !ethClaim(t, k) {
			t.Fatal("a fresh account's first claim was refused")
		}
		if ethClaim(t, k) {
			t.Error("a second claim within the hour was accepted")
		}
	})
}

// gnoClaim has addr (signing with tx) claim the GRC20 faucet token and reports whether the claim was
// accepted: it then minted exactly FaucetAmount and set NextClaim to the claim block's time +
// FaucetWait. A refused claim (addr claimed within the wait) must name NextClaim ("faucet: wait until
// <unix>") and change nothing.
func gnoClaim(t *testing.T, tx func(args ...string) (string, error), addr string) bool {
	t.Helper()
	realm := record.Gno.FaucetToken.Path
	amount, wait := qevalInt(t, realm+".FaucetAmount()", "int64"), qevalInt(t, realm+".FaucetWait()", "int64")
	nextClaim := func() int64 { return qevalInt(t, fmt.Sprintf("%s.NextClaim(%q)", realm, addr), "int64") }
	before, nextBefore := grc20Of(t, realm, addr), nextClaim()
	out, err := tx("call", "-pkgpath", realm, "-func", "Faucet")
	if err != nil {
		if want := fmt.Sprintf("faucet: wait until %d", nextBefore); !strings.Contains(out, want) {
			t.Fatalf("Faucet by %s: want a claim or %q, got %v: %s", addr, want, err, out)
		}
		if got := grc20Of(t, realm, addr); got != before {
			t.Errorf("balance after the refused claim %d, want %d", got, before)
		}
		t.Logf("gno Faucet by %s refused: claimed within the hour, next claim at %d", addr, nextBefore)
		return false
	}
	next := gnoBlockTime(t, txField(out, "HEIGHT")) + wait
	t.Logf("gno Faucet by %s: tx %s, gas used %s, next claim at %d", addr, txField(out, "TX HASH"), txField(out, "GAS USED"), next)
	if got := grc20Of(t, realm, addr); got != before+amount {
		t.Errorf("balance after the claim %d, want %d + %d", got, before, amount)
	}
	if got := nextClaim(); got != next {
		t.Errorf("NextClaim %d, want the claim's block time + %d = %d", got, wait, next)
	}
	return true
}

// ethClaim has k claim the ERC20 faucet token and reports whether the claim was accepted: it then
// minted exactly 10 SPT and set nextClaim to the claim block's time + 3600. A refused claim (k claimed
// within the hour) must revert in the node's gas estimate with FaucetWait(nextClaim) and change
// nothing.
func ethClaim(t *testing.T, k EthKey) bool {
	t.Helper()
	tok := record.Ethereum.FaucetToken.Address
	nextClaim := func() int64 {
		n, err := strconv.ParseInt(strings.Fields(cast(t, "call", tok, "nextClaim(address)(uint256)", k.Address))[0], 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	before, nextBefore := erc20Balance(t, tok, k.Address), nextClaim()
	out, err := castSendRun(t, k, tok, "faucet()", "--json")
	if err != nil {
		if want := cast(t, "sig", "FaucetWait(uint256)") + fmt.Sprintf("%064x", nextBefore); !strings.Contains(out, want) {
			t.Fatalf("faucet() by %s: want a claim or a revert with %s, got %v: %s", k.Address, want, err, out)
		}
		if got := erc20Balance(t, tok, k.Address); got.Cmp(before) != 0 {
			t.Errorf("balance after the refused claim %s, want %s", got, before)
		}
		t.Logf("ethereum faucet() by %s refused: claimed within the hour, next claim at %d", k.Address, nextBefore)
		return false
	}
	var receipt struct {
		Status          string `json:"status"`
		BlockNumber     string `json:"blockNumber"`
		GasUsed         string `json:"gasUsed"`
		TransactionHash string `json:"transactionHash"`
	}
	if err := json.Unmarshal([]byte(out), &receipt); err != nil || receipt.Status != "0x1" {
		t.Fatalf("faucet(): %v: %s", err, out)
	}
	var block struct{ Timestamp string }
	ethCall(t, "eth_getBlockByNumber", &block, receipt.BlockNumber, false)
	next := hexInt(t, block.Timestamp).Int64() + 3600
	t.Logf("ethereum faucet() by %s: tx %s, gas used %s, next claim at %d", k.Address, receipt.TransactionHash, hexInt(t, receipt.GasUsed), next)
	want := new(big.Int).Add(before, new(big.Int).Exp(big.NewInt(10), big.NewInt(19), nil)) // + 10 SPT
	if got := erc20Balance(t, tok, k.Address); got.Cmp(want) != 0 {
		t.Errorf("balance after the claim %s, want %s", got, want)
	}
	if got := nextClaim(); got != next {
		t.Errorf("nextClaim %d, want the claim's block time + 3600 = %d", got, next)
	}
	return true
}

// TestGRC20Transfer bridges the GRC20 faucet token (spec F3) with both relayers running: gno "user"
// approves the transfer realm and sends one amount to Ethereum (escrowed per client on gno, an
// IBCERC20 voucher minted on Ethereum, acknowledged) and one to a receiver Ethereum refuses (error
// acknowledgement, refunded from escrow); the voucher then goes back to gno (burned on Ethereum,
// released from escrow on gno). Escrow is read with EscrowedGRC20 and, independently, as the token
// balance of the realm's address (gno's own derivation of it) that the profile records and
// this test derives again.
func TestGRC20Transfer(t *testing.T) {
	devnetOnly(t)
	startPaths(t)
	tok, transferAddr := record.Gno.FaucetToken, record.Gno.Realms["transfer_address"]
	if tok.Key == "" || tok.Key != tok.Path+"."+tok.Symbol {
		t.Fatalf("gno faucet token %+v: want key = <path>.<symbol>", tok)
	}
	if want := gnoPkgAddress(record.Gno.Realms["transfer"]); transferAddr != want {
		t.Fatalf("record's transfer_address %q, derived %s", transferAddr, want)
	}
	gnoClient, ethClient := record.Gno.Clients["ethereum"], record.Ethereum.Clients["gno"]
	if gnoClient == "" || ethClient == "" {
		t.Fatalf("no client pair in the record (gno %q, ethereum %q)", gnoClient, ethClient)
	}
	user, ethUser := record.GnoKey(t, "user").Address, record.EthKey(t, "user")
	ethVoucherDenom := "transfer/" + ethClient + "/" + tok.Key // Spectre's ICS20 names a foreign denom by its path
	const amount, refused = int64(1_000_000), int64(777_000)   // 1 SGT and 0.777 SGT

	// Funds "user" from the faucet through a fresh account (user may have claimed within the hour).
	home, src := freshGnoKey(t)
	if out, err := gnokeyTx(home, "fresh", "call", "-pkgpath", tok.Path, "-func", "Faucet"); err != nil {
		t.Fatalf("Faucet: %v: %s", err, out)
	}
	out, err := gnokeyTx(home, "fresh", "call", "-pkgpath", tok.Path, "-func", "Transfer", "-args", user, "-args", "10000000")
	if err != nil {
		t.Fatalf("GRC20 Transfer to user: %v: %s", err, out)
	}
	t.Logf("token Transfer of 10 SGT %s -> %s: gas used %s", src, user, txField(out, "GAS USED"))

	type balances struct {
		user, escrow, realm int64
		voucher             *big.Int
	}
	show := func(b balances) string {
		return fmt.Sprintf("gno user %d, EscrowedGRC20 %d, realm's balance %d; ethereum user voucher %s", b.user, b.escrow, b.realm, b.voucher)
	}
	snapshot := func() balances {
		return balances{grc20Of(t, tok.Path, user), qevalInt(t, fmt.Sprintf("%s.EscrowedGRC20(%q, %q)", record.Gno.Realms["transfer"], gnoClient, tok.Key), "int64"),
			grc20Of(t, tok.Path, transferAddr), voucherBalance(t, ethVoucherDenom, ethUser.Address)}
	}
	before := snapshot()
	t.Logf("before: %s", show(before))

	out, err = gnokeyTx(profilePath(record.Gno.GnokeyHome), "user", "call", "-pkgpath", tok.Path, "-func", "Approve",
		"-args", transferAddr, "-args", strconv.FormatInt(amount+refused, 10))
	if err != nil {
		t.Fatalf("Approve: %v: %s", err, out)
	}
	t.Logf("token Approve of the transfer realm: gas used %s", txField(out, "GAS USED"))
	seqOut := gnoTransfer(t, tok.Key, amount, ethUser.Address, gnoClient)
	seqBad := gnoTransfer(t, tok.Key, refused, "not-an-eth-address", gnoClient)
	sent := before
	sent.user -= amount + refused
	sent.escrow += amount + refused
	sent.realm += amount + refused
	if got := snapshot(); got.user != sent.user || got.escrow != sent.escrow || got.realm != sent.realm {
		t.Fatalf("after the sends: %s, want %s", show(got), show(sent))
	}
	if got := qevalInt(t, fmt.Sprintf("%s.Allowance(%q, %q)", tok.Path, user, transferAddr), "int64"); got != 0 {
		t.Errorf("allowance after the sends %d, want 0", got)
	}
	t.Logf("sent: gno seq %d (ok) and %d (bad receiver) over %s", seqOut, seqBad, gnoClient)

	start := time.Now()
	seen := map[string]bool{}
	mark := func(name string, ok bool) bool {
		if ok && !seen[name] {
			seen[name] = true
			t.Logf("%6s  %s", time.Since(start).Round(time.Second), name)
		}
		return ok
	}
	var seqHome uint64
	for deadline := time.Now().Add(20 * time.Minute); ; time.Sleep(5 * time.Second) {
		if seqHome == 0 && mark("voucher minted on ethereum",
			voucherBalance(t, ethVoucherDenom, ethUser.Address).Cmp(new(big.Int).Add(before.voucher, big.NewInt(amount))) == 0) {
			voucher := strings.TrimSpace(cast(t, "call", record.Ethereum.Contracts["ics20Transfer"], "ibcERC20Contract(string)(address)", ethVoucherDenom))
			castSend(t, ethUser, voucher, "approve(address,uint256)", record.Ethereum.Contracts["ics20Transfer"], strconv.FormatInt(amount, 10))
			seqHome = ethTransfer(t, voucher, amount, user, ethClient)
			t.Logf("        voucher %s sent back to gno, ethereum seq %d", voucher, seqHome)
		}
		done := mark("ack cleared the commitment on gno", !gnoCommitted(t, gnoClient, seqOut))
		done = mark("error ack (bad receiver) cleared the commitment on gno", !gnoCommitted(t, gnoClient, seqBad)) && done
		done = seqHome != 0 && mark("return trip: ack cleared the commitment on ethereum", !ethCommitted(t, ethClient, seqHome)) && done
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("not settled after 20 min (reached: %v); see ~/.spectre-gno-devnet/logs", seen)
		}
	}
	// The refused amount refunded, the returned amount released: everything where it started.
	if got := snapshot(); got.user != before.user || got.escrow != before.escrow || got.realm != before.realm || got.voucher.Cmp(before.voucher) != 0 {
		t.Fatalf("after the return trip and the refund: %s, want %s", show(got), show(before))
	}
	t.Logf("balances restored; settled %s after the sends", time.Since(start).Round(time.Second))
}

// startPaths sets up both paths, starts the relayers that are not running (stopping them at the end)
// and reloads the record.
func startPaths(t *testing.T) {
	scripts := []string{"../devnet/gno-to-eth.sh", "../devnet/eth-to-gno.sh"}
	for _, script := range scripts { // both setups before any start (see TestBridgeAcceptance)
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

// freshGnoKey creates a new gno key "fresh" in its own gnokey home, funds it with 100 GNOT from the
// deployer and returns the home and the address.
func freshGnoKey(t *testing.T) (home, addr string) {
	t.Helper()
	home = t.TempDir()
	mnemonic, err := exec.Command("gnokey", "generate").Output()
	if err != nil {
		t.Fatalf("gnokey generate: %v", err)
	}
	add := exec.Command("gnokey", "add", "--recover", "--insecure-password-stdin", "--quiet", "--home", home, "fresh")
	add.Stdin = strings.NewReader(strings.TrimSpace(string(mnemonic)) + "\n\n")
	if out, err := add.CombinedOutput(); err != nil {
		t.Fatalf("gnokey add: %v: %s", err, out)
	}
	list, _ := exec.Command("gnokey", "list", "--home", home).Output()
	m := regexp.MustCompile(`addr: (g1[0-9a-z]+)`).FindSubmatch(list)
	if m == nil {
		t.Fatalf("gnokey list: %s", list)
	}
	addr = string(m[1])
	if out, err := gnokeyTx(profilePath(record.Gno.GnokeyHome), "deployer", "send", "-send", "100000000ugnot", "-to", addr); err != nil {
		t.Fatalf("funding %s: %v: %s", addr, err, out)
	}
	return home, addr
}

// freshEthKey is a new Ethereum key funded with 1 ETH by the deployer.
func freshEthKey(t *testing.T) EthKey {
	t.Helper()
	var w struct {
		Data []struct {
			Address    string `json:"address"`
			PrivateKey string `json:"private_key"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(cast(t, "wallet", "new", "--json")), &w); err != nil || len(w.Data) != 1 {
		t.Fatalf("cast wallet new: %v", err)
	}
	k := EthKey{Name: "fresh", Address: w.Data[0].Address, PrivateKey: w.Data[0].PrivateKey}
	castSend(t, record.EthKey(t, "deployer"), k.Address, "--value", "1ether")
	return k
}

// gnokeyTx runs `gnokey maketx ARGS` signed by key of the gnokey home (empty password, the devnet's
// fixed gas) and returns its output; a failed tx is an error.
func gnokeyTx(home, key string, args ...string) (string, error) {
	c := exec.Command("gnokey", append(append([]string{"maketx"}, args...), "-gas-wanted", "200000000", "-gas-fee", "10000000ugnot",
		"-broadcast", "-chainid", record.Gno.ChainID, "-remote", strings.Replace(record.Gno.RPC, "http://", "tcp://", 1),
		"-home", home, "-insecure-password-stdin", key)...)
	c.Stdin = strings.NewReader("\n")
	out, err := c.CombinedOutput()
	return string(out), err
}

// txField is a "NAME: value" line of gnokey's output or a "name  value" line of cast send's ("?" when
// absent).
func txField(out, name string) string {
	m := regexp.MustCompile(`(?m)^` + name + `:?[ \t]+(\S+)`).FindStringSubmatch(out)
	if m == nil {
		return "?"
	}
	return m[1]
}

// gnoBlockTime is the unix time (seconds) of gno block height.
func gnoBlockTime(t *testing.T, height string) int64 {
	t.Helper()
	var b struct {
		Result struct {
			Block struct {
				Header struct{ Time time.Time }
			}
		}
	}
	getJSON(t, record.Gno.RPC+"/block?height="+height, &b)
	return b.Result.Block.Header.Time.Unix()
}

// qevalInt evaluates a gno expression of type typ (int, int64, ...) with vm/qeval.
func qevalInt(t *testing.T, expr, typ string) int64 {
	t.Helper()
	out := string(gnoQuery(t, "vm/qeval", expr))
	m := regexp.MustCompile(`^\((-?\d+) ` + typ + `\)`).FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("%s: %q", expr, out)
	}
	n, _ := strconv.ParseInt(m[1], 10, 64)
	return n
}

// grc20Of is owner's balance of the GRC20 realm's token.
func grc20Of(t *testing.T, realm, owner string) int64 {
	return qevalInt(t, fmt.Sprintf("%s.BalanceOf(%q)", realm, owner), "int64")
}

// gnoPkgAddress derives a realm's address as gno does (tm2 crypto.AddressFromPreimage of
// "pkgPath:"+path: the first 20 bytes of its SHA-256), bech32 with prefix "g". Written from the
// algorithm, not gno's code, as a check on the profile's value.
func gnoPkgAddress(path string) string {
	sum := sha256.Sum256([]byte("pkgPath:" + path))
	return bech32("g", sum[:20])
}

// bech32 encodes data (BIP 173).
func bech32(hrp string, data []byte) string {
	const charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
	var five []byte // 8-bit bytes regrouped into 5-bit words, zero padded
	acc, bits := 0, 0
	for _, b := range data {
		acc, bits = acc<<8|int(b), bits+8
		for ; bits >= 5; bits -= 5 {
			five = append(five, byte(acc>>(bits-5)&31))
		}
	}
	if bits > 0 {
		five = append(five, byte(acc<<(5-bits)&31))
	}
	polymod := func(v []byte) uint32 {
		gen := [5]uint32{0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3}
		chk := uint32(1)
		for _, x := range v {
			top := chk >> 25
			chk = (chk&0x1ffffff)<<5 ^ uint32(x)
			for i := range 5 {
				if top>>i&1 == 1 {
					chk ^= gen[i]
				}
			}
		}
		return chk
	}
	var v []byte
	for _, c := range hrp {
		v = append(v, byte(c>>5))
	}
	v = append(v, 0)
	for _, c := range hrp {
		v = append(v, byte(c&31))
	}
	v = append(append(v, five...), 0, 0, 0, 0, 0, 0)
	mod := polymod(v) ^ 1
	out := hrp + "1"
	for _, d := range five {
		out += string(charset[d])
	}
	for i := range 6 {
		out += string(charset[mod>>(5*(5-i))&31])
	}
	return out
}
