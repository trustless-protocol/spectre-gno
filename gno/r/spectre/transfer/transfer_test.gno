package transfer

import (
	"chain"
	"chain/banker"
	"encoding/binary"
	"encoding/hex"
	"strconv"
	"strings"
	"testing"

	"gno.land/p/nt/grc20/v0"
	"gno.land/p/spectre/ibc"
	"gno.land/r/nt/grc20reg/v0"
	"gno.land/r/spectre/router"
	_ "gno.land/r/spectre/testing/mocklc"
)

// ICS20 realm tests through the Router realm with the mock light client
// (accepts every proof but "bad"). Payload bytes and voucher denoms come from
// ibc-go (vectors_test.gno), which Spectre's Solidity reproduces
// (tools/solvectors). gno test block time is 1234567890.

const timeout = 1234571490

var (
	realmAddr = chain.PackageAddress("gno.land/r/spectre/transfer")
	user      = address("g1d598tyfatprdstalqutk62cnzpm3thvyy9mypg") // vectors' gno sender/receiver
	bob       = address("g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5")
	ethUser   = "0xfcd9569ab54097047d3b512510674826aaf444d6"
	ethPrefix = []byte{0x0a, 0x00}
	proof     = []byte("proof")
)

func vec(name string) ics20Vector {
	for _, v := range ics20Vectors {
		if v.Name == name {
			return v
		}
	}
	panic("no vector " + name)
}

func unhex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func lcState(height, tsSeconds uint64) []byte {
	b := make([]byte, 16)
	binary.BigEndian.PutUint64(b, height)
	binary.BigEndian.PutUint64(b[8:], tsSeconds*1000000000)
	return b
}

func newClient(cur realm) string {
	id := router.CreateClient(cross(cur), "mocklc", lcState(100, 1234567000), nil)
	router.RegisterCounterparty(cross(cur), id, ethPrefix, "gnoland-1")
	return id
}

func payload(value []byte) ibc.Payload { return ibc.Payload{Port, Port, Version, Encoding, value} }

// sent is the packet gno sent on id; received is one Ethereum sent to id.
func sent(seq uint64, id string, value []byte) ibc.Packet {
	return ibc.Packet{seq, id, "gnoland-1", timeout, []ibc.Payload{payload(value)}}
}

func received(seq uint64, id string, pl ibc.Payload) []byte {
	return ibc.Packet{seq, "gnoland-1", id, timeout, []ibc.Payload{pl}}.Marshal()
}

func ack(appAck []byte) []byte { return ibc.Acknowledgement{[][]byte{appAck}}.Marshal() }

func ackCommit(appAck []byte) string {
	return hex.EncodeToString(ibc.CommitAcknowledgement(ibc.Acknowledgement{[][]byte{appAck}}))
}

func ugnot(addr address) int64 { return banker.NewReadonlyBanker().GetCoin(addr, NativeDenom) }

// pay makes the next MsgCall send coins, credited to the realm as the VM does
// before the call. (testing.SetRealm must be called in the test's own frame:
// an override set in a helper ends with the helper.)
func pay(coins chain.Coins) {
	testing.SetOriginSend(coins)
	if len(coins) > 0 {
		testing.IssueCoins(realmAddr, coins)
	}
}

func assertAborts(t *testing.T, name, want string, f func()) {
	r := revive(f)
	if r == nil {
		t.Errorf("%s: accepted", name)
		return
	}
	if msg, _ := r.(string); !strings.Contains(msg, want) {
		t.Errorf("%s: panic %v, want %q", name, r, want)
	}
}

func assertCommitment(cur realm, t *testing.T, p ibc.Packet) {
	got := hex.EncodeToString(router.GetPacketCommitment(cross(cur), p.SourceClient, p.Sequence))
	if want := hex.EncodeToString(ibc.CommitPacket(p)); got != want {
		t.Errorf("commitment of seq %d: %s, want %s", p.Sequence, got, want)
	}
}

// Runs first: the client must be mocklc-0 to match the vectors.
func TestFlow(cur realm, t *testing.T) {
	id := newClient(cur)
	if id != "mocklc-0" {
		t.Fatalf("client id %s", id)
	}
	gnoUgnot := unhex(vec("gnoUgnot").AbiHex)
	ugnot1000 := chain.Coins{{NativeDenom, 1000}}

	// Send ugnot: escrowed, and the payload is byte-identical to ibc-go/Solidity's.
	testing.SetRealm(testing.NewUserRealm(user))
	pay(ugnot1000)
	if seq := Transfer(cross(cur), NativeDenom, 1000, ethUser, id, timeout, "hello from gno"); seq != 1 {
		t.Fatalf("sequence %d", seq)
	}
	assertCommitment(cur, t, sent(1, id, gnoUgnot))
	if Escrowed(id) != 1000 || ugnot(realmAddr) != 1000 {
		t.Errorf("escrow %d, realm balance %d", Escrowed(id), ugnot(realmAddr))
	}

	// Error acknowledgement: refunded.
	if r := router.Acknowledgement(cross(cur), sent(1, id, gnoUgnot).Marshal(), ack(ibc.ErrorAcknowledgement()), proof, 100); r != "SUCCESS" {
		t.Fatalf("ack %s", r)
	}
	if Escrowed(id) != 0 || ugnot(user) != 1000 || ugnot(realmAddr) != 0 {
		t.Errorf("after error ack: escrow %d, user %d, realm %d", Escrowed(id), ugnot(user), ugnot(realmAddr))
	}

	// Success acknowledgement: stays escrowed.
	testing.SetRealm(testing.NewUserRealm(user))
	pay(ugnot1000)
	Transfer(cross(cur), NativeDenom, 1000, ethUser, id, timeout, "hello from gno")
	router.Acknowledgement(cross(cur), sent(2, id, gnoUgnot).Marshal(), ack(SuccessAck), proof, 100)
	if Escrowed(id) != 1000 || ugnot(user) != 1000 {
		t.Errorf("after success ack: escrow %d, user %d", Escrowed(id), ugnot(user))
	}

	// Receive Ethereum's ERC20: voucher minted under ibc-go's denom, success ack.
	router.RecvPacket(cross(cur), received(1, id, payload(unhex(vec("ethERC20").AbiHex))), proof, 100)
	if got := hex.EncodeToString(router.GetPacketAcknowledgement(cross(cur), id, 1)); got != ackCommit(SuccessAck) {
		t.Errorf("recv ack commitment %s, want success", got)
	}
	voucherDenom := denomVectors[0][1]
	if BalanceOf(voucherDenom, user) != 1000000 || DenomPath(voucherDenom) != denomVectors[0][0] {
		t.Errorf("voucher %s: balance %d, path %q", voucherDenom, BalanceOf(voucherDenom, user), DenomPath(voucherDenom))
	}

	// Receive ugnot coming back: unescrowed to bob.
	router.RecvPacket(cross(cur), received(2, id, payload(unhex(vec("ethReturnUgnot").AbiHex))), proof, 100)
	if got := hex.EncodeToString(router.GetPacketAcknowledgement(cross(cur), id, 2)); got != ackCommit(SuccessAck) {
		t.Errorf("return ack commitment %s, want success", got)
	}
	if ugnot(bob) != 400 || Escrowed(id) != 600 {
		t.Errorf("after return: bob %d, escrow %d", ugnot(bob), Escrowed(id))
	}

	// Send the voucher back: burned, payload byte-identical; an error ack re-mints.
	gnoReturn := unhex(vec("gnoReturnVoucher").AbiHex)
	testing.SetRealm(testing.NewUserRealm(user))
	pay(nil)
	if seq := Transfer(cross(cur), voucherDenom, 250, ethUser, id, timeout, ""); seq != 3 {
		t.Fatalf("sequence %d", seq)
	}
	assertCommitment(cur, t, sent(3, id, gnoReturn))
	if BalanceOf(voucherDenom, user) != 999750 || vouchers[voucherDenom].Token.TotalSupply() != 999750 {
		t.Errorf("after burn: balance %d", BalanceOf(voucherDenom, user))
	}
	router.Acknowledgement(cross(cur), sent(3, id, gnoReturn).Marshal(), ack(ibc.ErrorAcknowledgement()), proof, 100)
	if BalanceOf(voucherDenom, user) != 1000000 {
		t.Errorf("after error ack: voucher balance %d", BalanceOf(voucherDenom, user))
	}

	// Timeouts refund both kinds.
	testing.SetRealm(testing.NewUserRealm(user))
	pay(nil)
	Transfer(cross(cur), voucherDenom, 250, ethUser, id, timeout, "")
	testing.SetRealm(testing.NewUserRealm(user))
	pay(ugnot1000)
	Transfer(cross(cur), NativeDenom, 1000, ethUser, id, timeout, "hello from gno")
	router.UpdateClient(cross(cur), id, lcState(101, timeout))
	if r := router.Timeout(cross(cur), sent(4, id, gnoReturn).Marshal(), proof, 101); r != "SUCCESS" {
		t.Fatalf("timeout %s", r)
	}
	router.Timeout(cross(cur), sent(5, id, gnoUgnot).Marshal(), proof, 101)
	if BalanceOf(voucherDenom, user) != 1000000 || ugnot(user) != 2000 || Escrowed(id) != 600 {
		t.Errorf("after timeouts: voucher %d, ugnot %d, escrow %d", BalanceOf(voucherDenom, user), ugnot(user), Escrowed(id))
	}
}

func TestVectors(t *testing.T) {
	for _, v := range ics20Vectors {
		bz := unhex(v.AbiHex)
		d, err := DecodePacketData(bz)
		if v.Name == "over2pow63" || v.Name == "maxUint256" {
			if err == nil {
				t.Errorf("%s: decoded an amount above int64", v.Name)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", v.Name, err)
			continue
		}
		if d.Denom != v.Denom || d.Sender != v.Sender || d.Receiver != v.Receiver ||
			strconv.FormatInt(d.Amount, 10) != v.Amount || d.Memo != v.Memo {
			t.Errorf("%s: decoded %+v", v.Name, d)
		}
		if got := hex.EncodeToString(d.Encode()); got != v.AbiHex {
			t.Errorf("%s: encoded %s", v.Name, got)
		}
	}
	for _, dv := range denomVectors {
		if got := IBCDenom(dv[0]); got != dv[1] {
			t.Errorf("IBCDenom(%s) = %s, want %s", dv[0], got, dv[1])
		}
	}
}

func malformed() map[string][]byte {
	good := unhex(vec("gnoUgnot").AbiHex) // memo "hello from gno" is padded
	mut := func(f func(b []byte) []byte) []byte {
		b := append([]byte{}, good...)
		return f(b)
	}
	return map[string][]byte{
		"empty":         nil,
		"short":         good[:31],
		"bad tuple off": mut(func(b []byte) []byte { b[31] = 0x40; return b }),
		"truncated":     good[:len(good)-1],
		"trailing":      append(append([]byte{}, good...), make([]byte, 32)...),
		"dirty padding": mut(func(b []byte) []byte { b[len(b)-1] = 1; return b }),
		"offset oob":    mut(func(b []byte) []byte { b[63] = 0xff; b[62] = 0xff; return b }),
		"offset huge":   mut(func(b []byte) []byte { b[32] = 0xff; return b }),
		"length huge":   mut(func(b []byte) []byte { b[32+160+30] = 0xff; return b }),
		"amount high":   mut(func(b []byte) []byte { b[32+96] = 1; return b }),
	}
}

func TestDecodeRejects(t *testing.T) {
	for name, bz := range malformed() {
		if r := revive(func() {
			if _, err := DecodePacketData(bz); err == nil {
				t.Errorf("%s: accepted", name)
			}
		}); r != nil {
			t.Errorf("%s: panicked: %v", name, r)
		}
	}
}

// Malformed or unacceptable payloads get the error acknowledgement and change nothing.
func TestRecvErrorAck(cur realm, t *testing.T) {
	id := newClient(cur)
	testing.SetRealm(testing.NewUserRealm(user))
	pay(chain.Coins{{NativeDenom, 100}})
	Transfer(cross(cur), NativeDenom, 100, ethUser, id, timeout, "")

	valid := PacketData{"0xdead", ethUser, string(user), 5, ""}
	with := func(f func(d *PacketData)) ibc.Payload {
		d := valid
		f(&d)
		return payload(d.Encode())
	}
	cases := map[string]ibc.Payload{
		"wrong version":       {Port, Port, "ics20-2", Encoding, valid.Encode()},
		"wrong encoding":      {Port, Port, Version, "application/json", valid.Encode()},
		"wrong source port":   {"other", Port, Version, Encoding, valid.Encode()},
		"amount over int64":   payload(unhex(vec("over2pow63").AbiHex)),
		"amount zero":         with(func(d *PacketData) { d.Amount = 0 }),
		"receiver not gno":    with(func(d *PacketData) { d.Receiver = ethUser }),
		"blank sender":        with(func(d *PacketData) { d.Sender = " " }),
		"blank denom":         with(func(d *PacketData) { d.Denom = "" }),
		"return above escrow": with(func(d *PacketData) { d.Denom = "transfer/gnoland-1/ugnot"; d.Amount = 101 }),
		"return unknown":      with(func(d *PacketData) { d.Denom = "transfer/gnoland-1/uatom" }),
	}
	for name, bz := range malformed() {
		cases["abi "+name] = payload(bz)
	}
	delete(cases, "abi empty") // the router rejects empty values before the app
	userBefore := ugnot(user)
	seq := uint64(0)
	for name, pl := range cases {
		seq++
		n := len(vouchers)
		if r := router.RecvPacket(cross(cur), received(seq, id, pl), proof, 100); r != "SUCCESS" {
			t.Errorf("%s: recv %s", name, r)
		}
		if got := hex.EncodeToString(router.GetPacketAcknowledgement(cross(cur), id, seq)); got != ackCommit(ibc.ErrorAcknowledgement()) {
			t.Errorf("%s: ack commitment %s, want error ack", name, got)
		}
		if len(vouchers) != n || Escrowed(id) != 100 || ugnot(user) != userBefore {
			t.Errorf("%s: state changed (vouchers %d, escrow %d, user %d)", name, len(vouchers), Escrowed(id), ugnot(user))
		}
	}

	// The valid payload is accepted (the cases above fail for their own reason).
	seq++
	router.RecvPacket(cross(cur), received(seq, id, payload(valid.Encode())), proof, 100)
	if BalanceOf(IBCDenom("transfer/"+id+"/0xdead"), user) != 5 {
		t.Error("valid payload not minted")
	}
}

func TestTransferRejects(cur realm, t *testing.T) {
	id := newClient(cur)
	voucherDenom := denomVectors[0][1] // minted on mocklc-0 by TestFlow
	coins := chain.Coins{{NativeDenom, 10}}

	testing.SetRealm(testing.NewCodeRealm("gno.land/r/spectre/other"))
	assertAborts(t, "realm caller", "direct user call", func() {
		Transfer(cross(cur), NativeDenom, 10, ethUser, id, timeout, "")
	})
	testing.SetRealm(testing.NewUserRealm(user))
	pay(coins)
	assertAborts(t, "zero amount", "strictly positive", func() { Transfer(cross(cur), NativeDenom, 0, ethUser, id, timeout, "") })
	assertAborts(t, "blank receiver", "invalid receiver", func() { Transfer(cross(cur), NativeDenom, 10, " ", id, timeout, "") })
	assertAborts(t, "memo too long", "memo", func() {
		Transfer(cross(cur), NativeDenom, 10, ethUser, id, timeout, strings.Repeat("m", MaximumMemoLength+1))
	})
	assertAborts(t, "underpaid", "exactly the amount", func() { Transfer(cross(cur), NativeDenom, 11, ethUser, id, timeout, "") })
	assertAborts(t, "coins with voucher", "no coins", func() { Transfer(cross(cur), voucherDenom, 1, ethUser, "mocklc-0", timeout, "") })
	testing.SetRealm(testing.NewUserRealm(user))
	pay(chain.Coins{{NativeDenom, 10}, {"uatom", 1}})
	assertAborts(t, "extra denom", "exactly the amount", func() { Transfer(cross(cur), NativeDenom, 10, ethUser, id, timeout, "") })
	testing.SetRealm(testing.NewUserRealm(bob))
	pay(nil)
	assertAborts(t, "unknown denom", "unknown denom", func() { Transfer(cross(cur), "ibc/00", 1, ethUser, id, timeout, "") })
	assertAborts(t, "voucher on another client", "source client", func() { Transfer(cross(cur), voucherDenom, 1, ethUser, id, timeout, "") })
	assertAborts(t, "voucher balance", "insufficient", func() { Transfer(cross(cur), voucherDenom, 1, ethUser, "mocklc-0", timeout, "") })
	testing.SetRealm(testing.NewUserRealm(user))
	pay(coins)
	assertAborts(t, "no counterparty", "counterparty not found", func() { Transfer(cross(cur), NativeDenom, 10, ethUser, "mocklc-99", timeout, "") })

	// A custom (non-sentinel) error acknowledgement is rejected, as in ibc-go v2.
	testing.SetRealm(testing.NewUserRealm(user))
	pay(coins)
	seq := Transfer(cross(cur), NativeDenom, 10, ethUser, id, timeout, "")
	p := ibc.Packet{seq, id, "gnoland-1", timeout, []ibc.Payload{payload(PacketData{NativeDenom, string(user), ethUser, 10, ""}.Encode())}}
	assertAborts(t, "custom ack", "custom error acknowledgement", func() {
		router.Acknowledgement(cross(cur), p.Marshal(), ack([]byte(`{"error":"x"}`)), proof, 100)
	})
	if Escrowed(id) != 10 {
		t.Errorf("escrow %d", Escrowed(id))
	}
}

func TestCallbacksOnlyFromRouter(cur realm, t *testing.T) {
	pl := payload(unhex(vec("ethERC20").AbiHex))
	assertAborts(t, "recv", "not the router", func() { app.OnRecvPacket(cross(cur), "gnoland-1", "mocklc-0", 99, pl, user) })
	assertAborts(t, "ack", "not the router", func() {
		app.OnAcknowledgementPacket(cross(cur), "mocklc-0", "gnoland-1", 99, ibc.ErrorAcknowledgement(), pl, user)
	})
	assertAborts(t, "timeout", "not the router", func() { app.OnTimeoutPacket(cross(cur), "mocklc-0", "gnoland-1", 99, pl, user) })
}

// GRC20 bridging, with a token of realm tokenRealm created and registered in
// grc20reg by the test. On chain the user approves through the token realm's
// own Approve; the ledger stands in for it here.

const (
	tokenRealm = "gno.land/r/spectre/testing/token"
	tokenKey   = tokenRealm + ".SGT" // grc20reg key: the vectors' GRC20 denom
)

var (
	testToken  *grc20.Token
	testLedger *grc20.PrivateLedger
)

func approve(cur realm, owner address, amount int64) {
	check(testLedger.Approve(owner, realmAddr, amount))
}

func sgt(addr address) int64 { return testToken.BalanceOf(addr) }

// recvAck delivers pl on id as Ethereum's packet seq and returns the hex ack commitment.
func recvAck(cur realm, t *testing.T, seq uint64, id string, pl ibc.Payload) string {
	if r := router.RecvPacket(cross(cur), received(seq, id, pl), proof, 100); r != "SUCCESS" {
		t.Fatalf("recv %d: %s", seq, r)
	}
	return hex.EncodeToString(router.GetPacketAcknowledgement(cross(cur), id, seq))
}

func TestGRC20(cur realm, t *testing.T) {
	id, id2 := newClient(cur), newClient(cur)
	testing.SetRealm(testing.NewCodeRealm(tokenRealm))
	testToken, testLedger = grc20.NewToken("Spectre Test GRC20", "SGT", 6, 0, cur)
	check(testLedger.Mint(user, 10000))
	approve(cur, user, 1000)

	// Not registered yet: refused although approved.
	testing.SetRealm(testing.NewUserRealm(user))
	pay(nil)
	assertAborts(t, "unregistered key", "unknown denom", func() { Transfer(cross(cur), tokenKey, 1000, ethUser, id, timeout, "") })

	testing.SetRealm(testing.NewCodeRealm(tokenRealm))
	if key := grc20reg.Register(cross(cur), testToken, ""); key != tokenKey {
		t.Fatalf("registry key %s", key)
	}

	testing.SetRealm(testing.NewUserRealm(user))
	pay(nil)
	assertAborts(t, "bare realm path", "unknown denom", func() { Transfer(cross(cur), tokenRealm, 10, ethUser, id, timeout, "") })
	assertAborts(t, "unregistered symbol", "unknown denom", func() { Transfer(cross(cur), tokenRealm+".SMT", 10, ethUser, id, timeout, "") })
	assertAborts(t, "insufficient approval", "allowance", func() { Transfer(cross(cur), tokenKey, 1001, ethUser, id, timeout, "") })
	check(testLedger.Mint(bob, 50))
	testing.SetRealm(testing.NewUserRealm(bob))
	pay(nil)
	assertAborts(t, "no approval", "allowance", func() { Transfer(cross(cur), tokenKey, 1, ethUser, id, timeout, "") })
	approve(cur, bob, 100)
	testing.SetRealm(testing.NewUserRealm(bob))
	pay(nil)
	assertAborts(t, "insufficient balance", "balance", func() { Transfer(cross(cur), tokenKey, 51, ethUser, id, timeout, "") })
	check(testLedger.Burn(bob, 50))
	testing.SetRealm(testing.NewUserRealm(user))
	pay(chain.Coins{{NativeDenom, 1000}})
	assertAborts(t, "coins with GRC20", "no coins", func() { Transfer(cross(cur), tokenKey, 1000, ethUser, id, timeout, "") })
	if sgt(user) != 10000 || sgt(realmAddr) != 0 || testToken.Allowance(user, realmAddr) != 1000 {
		t.Fatalf("after rejections: user %d, realm %d, allowance %d", sgt(user), sgt(realmAddr), testToken.Allowance(user, realmAddr))
	}

	// Send: pulled into escrow on id; the payload is byte-identical to ibc-go/Solidity's.
	gnoGRC20 := unhex(vec("gnoGRC20").AbiHex)
	testing.SetRealm(testing.NewUserRealm(user))
	pay(nil)
	seq := Transfer(cross(cur), tokenKey, 1000, ethUser, id, timeout, "")
	assertCommitment(cur, t, sent(seq, id, gnoGRC20))
	router.Acknowledgement(cross(cur), sent(seq, id, gnoGRC20).Marshal(), ack(SuccessAck), proof, 100)
	if EscrowedGRC20(id, tokenKey) != 1000 || sgt(realmAddr) != 1000 || sgt(user) != 9000 || testToken.Allowance(user, realmAddr) != 0 {
		t.Errorf("after send: escrow %d, realm %d, user %d", EscrowedGRC20(id, tokenKey), sgt(realmAddr), sgt(user))
	}

	// Escrow is per client.
	approve(cur, user, 300)
	testing.SetRealm(testing.NewUserRealm(user))
	pay(nil)
	Transfer(cross(cur), tokenKey, 300, ethUser, id2, timeout, "")
	if EscrowedGRC20(id, tokenKey) != 1000 || EscrowedGRC20(id2, tokenKey) != 300 || EscrowedGRC20(id, tokenRealm) != 0 {
		t.Errorf("per client escrow: %d, %d", EscrowedGRC20(id, tokenKey), EscrowedGRC20(id2, tokenKey))
	}

	// Returns that must fail: error ack, nothing changes.
	ret := vec("ethReturnGRC20")
	retData := PacketData{ret.Denom, ret.Sender, ret.Receiver, 600, ""}
	with := func(f func(d *PacketData)) ibc.Payload {
		d := retData
		f(&d)
		return payload(d.Encode())
	}
	overInt64 := unhex(ret.AbiHex)
	overInt64[32+96] = 1 // amount word: 2^248 + 600
	bad := []struct {
		name string
		id   string
		pl   ibc.Payload
	}{
		{"beyond the client's escrow (other client holds it)", id2, payload(unhex(ret.AbiHex))},
		{"beyond escrow", id, with(func(d *PacketData) { d.Amount = 1001 })},
		{"amount over int64", id, payload(overInt64)},
		{"unknown GRC20 key", id, with(func(d *PacketData) { d.Denom = "transfer/gnoland-1/gno.land/r/spectre/testing/other.SGT" })},
		{"realm path, not key", id, with(func(d *PacketData) { d.Denom = "transfer/gnoland-1/" + tokenRealm })},
	}
	for i, c := range bad {
		if got := recvAck(cur, t, uint64(100+i), c.id, c.pl); got != ackCommit(ibc.ErrorAcknowledgement()) {
			t.Errorf("%s: ack %s, want error ack", c.name, got)
		}
		if EscrowedGRC20(id, tokenKey) != 1000 || EscrowedGRC20(id2, tokenKey) != 300 || sgt(realmAddr) != 1300 || sgt(bob) != 0 {
			t.Errorf("%s: state changed", c.name)
		}
	}

	// The voucher returns over id: released from id's escrow to bob.
	if got := recvAck(cur, t, 200, id, payload(unhex(ret.AbiHex))); got != ackCommit(SuccessAck) {
		t.Errorf("return ack %s, want success", got)
	}
	if sgt(bob) != 600 || EscrowedGRC20(id, tokenKey) != 400 || EscrowedGRC20(id2, tokenKey) != 300 || sgt(realmAddr) != 700 {
		t.Errorf("after return: bob %d, escrow %d/%d", sgt(bob), EscrowedGRC20(id, tokenKey), EscrowedGRC20(id2, tokenKey))
	}

	// Error acknowledgement refunds.
	approve(cur, user, 200)
	testing.SetRealm(testing.NewUserRealm(user))
	pay(nil)
	seq = Transfer(cross(cur), tokenKey, 200, ethUser, id, timeout, "")
	p := sent(seq, id, PacketData{tokenKey, string(user), ethUser, 200, ""}.Encode())
	if sgt(user) != 8500 || EscrowedGRC20(id, tokenKey) != 600 {
		t.Errorf("before error ack: user %d, escrow %d", sgt(user), EscrowedGRC20(id, tokenKey))
	}
	router.Acknowledgement(cross(cur), p.Marshal(), ack(ibc.ErrorAcknowledgement()), proof, 100)
	if sgt(user) != 8700 || EscrowedGRC20(id, tokenKey) != 400 || sgt(realmAddr) != 700 {
		t.Errorf("after error ack: user %d, escrow %d", sgt(user), EscrowedGRC20(id, tokenKey))
	}

	// Timeout refunds from the sending client's escrow.
	approve(cur, user, 100)
	testing.SetRealm(testing.NewUserRealm(user))
	pay(nil)
	seq = Transfer(cross(cur), tokenKey, 100, ethUser, id2, timeout, "")
	router.UpdateClient(cross(cur), id2, lcState(101, timeout))
	p = sent(seq, id2, PacketData{tokenKey, string(user), ethUser, 100, ""}.Encode())
	if r := router.Timeout(cross(cur), p.Marshal(), proof, 101); r != "SUCCESS" {
		t.Fatalf("timeout %s", r)
	}
	if sgt(user) != 8700 || EscrowedGRC20(id2, tokenKey) != 300 || EscrowedGRC20(id, tokenKey) != 400 || sgt(realmAddr) != 700 {
		t.Errorf("after timeout: user %d, escrow %d/%d", sgt(user), EscrowedGRC20(id, tokenKey), EscrowedGRC20(id2, tokenKey))
	}
}
