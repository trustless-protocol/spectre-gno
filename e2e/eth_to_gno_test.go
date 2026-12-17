package e2e

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestEthereumToGnoTransfer sends the devnet ERC20 through Spectre's ICS20Transfer to a gno
// address and waits for Spectre's relayer (EVM source, beacon-to-gno builder with Groth16 step
// and committee-keys proofs, gno destination) to deliver it: the ERC20 is escrowed on Ethereum
// and the receiver's GRC20 voucher balance in gno.land/r/spectre/transfer grows. The client
// update and the RecvPacket land in one gno transaction. The router's allow-list for the client
// holds only the relayer key: that RecvPacket replayed by "user" and a client update by "deployer"
// (the router admin, not a relayer) are refused. Replayed by the relayer key it returns NOOP, and
// the same proof under a forged packet (fresh sequence, other amount) is rejected.
//
// devnet/eth-to-gno.sh setup prepares the path (SPECTRE_REPO names the Spectre checkout the
// relayer is built from). The test starts the relayer with eth-to-gno.sh start when it is not
// running, and stops what it started (PROVE_LOCK is passed through).
func TestEthereumToGnoTransfer(t *testing.T) {
	devnetOnly(t)
	run(t, "../devnet/eth-to-gno.sh", "setup")
	if err := loadRecord(); err != nil {
		t.Fatal(err)
	}
	if exec.Command("../devnet/eth-to-gno.sh", "running").Run() != nil {
		run(t, "../devnet/eth-to-gno.sh", "start")
		t.Cleanup(func() { run(t, "../devnet/eth-to-gno.sh", "stop") })
	}

	gnoClient := record.Gno.Clients["ethereum"]
	ethClient := record.Ethereum.Clients["gno"]
	if gnoClient == "" || ethClient == "" {
		t.Fatalf("no ethereum -> gno client pair in the record (gno %q, ethereum %q)", gnoClient, ethClient)
	}
	erc20 := strings.ToLower(record.Ethereum.Contracts["erc20"])
	ics20 := record.Ethereum.Contracts["ics20Transfer"]
	sender := record.EthKey(t, "user")
	receiver := record.GnoKey(t, "user").Address
	// gno amounts are int64: one transfer (and a voucher's supply) stays far below 2^63.
	const amount = 1000

	// gno names the voucher by its path: transfer/<destination client>/<Spectre's denom, the
	// lower-case ERC20 address>.
	voucher := qevalString(t, fmt.Sprintf("%s.IBCDenom(%q)", record.Gno.Realms["transfer"], "transfer/"+gnoClient+"/"+erc20))
	// ICS20Transfer deploys a client's escrow on its first send: none yet holds nothing.
	escrowOf := func() string {
		return strings.Fields(cast(t, "call", ics20, "getEscrow(string)(address)", ethClient))[0]
	}
	fundERC20(t, erc20, sender, amount)
	voucherBefore := grc20Balance(t, voucher, receiver)
	escrowBefore := erc20Balance(t, erc20, escrowOf())
	senderBefore := erc20Balance(t, erc20, sender.Address)
	gnoStart := gnoHeight(t)

	cast(t, "send", erc20, "approve(address,uint256)", ics20, strconv.Itoa(amount), "--private-key", sender.PrivateKey)
	timeout := time.Now().Add(23 * time.Hour).Unix() // seconds; gno's router accepts at most 24 h ahead
	start := time.Now()
	var receipt struct {
		Logs []struct {
			Address string
			Topics  []string
		}
	}
	out := cast(t, "send", ics20, "sendTransfer((address,uint256,string,string,string,uint64,string))",
		fmt.Sprintf(`(%s,%d,%s,%s,transfer,%d,"")`, erc20, amount, receiver, ethClient, timeout), "--private-key", sender.PrivateKey, "--json")
	if err := json.Unmarshal([]byte(out), &receipt); err != nil {
		t.Fatalf("sendTransfer: %v: %s", err, out)
	}
	seq := ""
	for _, l := range receipt.Logs { // ICS26Router SendPacket(clientId indexed, sequence indexed, packet)
		if strings.EqualFold(l.Address, record.Ethereum.Contracts["ics26Router"]) && len(l.Topics) == 3 {
			seq = hexInt(t, l.Topics[2]).String()
		}
	}
	if seq == "" {
		t.Fatalf("sendTransfer emitted no SendPacket: %s", out)
	}
	escrow := escrowOf()
	if got := erc20Balance(t, erc20, escrow); got.Cmp(new(big.Int).Add(escrowBefore, big.NewInt(amount))) != 0 {
		t.Fatalf("escrow %s holds %s, want %s + %d", escrow, got, escrowBefore, amount)
	}
	if got := erc20Balance(t, erc20, sender.Address); got.Cmp(new(big.Int).Sub(senderBefore, big.NewInt(amount))) != 0 {
		t.Fatalf("sender holds %s, want %s - %d", got, senderBefore, amount)
	}
	t.Logf("sendTransfer seq %s of %d %s over %s to %s; escrowed in %s", seq, amount, erc20, ethClient, receiver, escrow)

	// Ethereum finality (~2 epochs of 8 six-second slots) plus client updates with proofs.
	var found gnoRecvTx
	for deadline := time.Now().Add(8 * time.Minute); ; time.Sleep(5 * time.Second) {
		if found = findGnoRecv(t, gnoStart, gnoClient, ethClient, seq); found.args != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("packet %s not received on gno after 8 min; is the relayer running? (see ~/.spectre-gno-devnet/logs/eth-to-gno.log)", seq)
		}
	}
	if !found.update {
		t.Fatalf("gno tx at height %d received packet %s without a client update in the same tx", found.height, seq)
	}
	// Packets an interrupted earlier run left unrelayed (same amount, same receiver) may ride along.
	want := voucherBefore + int64(found.received)*amount
	if got := grc20Balance(t, voucher, receiver); got != want {
		t.Fatalf("voucher balance %d, want %d + %d packet(s) x %d", got, voucherBefore, found.received, amount)
	}
	recv := found.args
	t.Logf("voucher %s of %s: %d -> %d, %s after sendTransfer", voucher, receiver, voucherBefore, want, time.Since(start).Round(time.Second))
	t.Logf("gno tx at height %d: update_client + %d recv_packet, gas %s; RecvPacket proof height (slot) %s, proof %d bytes",
		found.height, found.inTx, found.gas, recv[2], len(recv[1])*3/4)

	// Allow-list: other accounts may neither relay nor update the client. The router checks the
	// caller first, so the replay is refused before the receipt is looked at (as ibc-go v10).
	relayer := record.GnoKey(t, "relayer").Address
	if got := qevalString(t, fmt.Sprintf("%s.AllowedRelayers(%q)", record.Gno.Realms["router"], gnoClient)); got != relayer {
		t.Fatalf("router allow-list of %s: %q, want the relayer %s", gnoClient, got, relayer)
	}
	notAllowed := "is not allowed for client " + gnoClient
	if out, err := gnoRecv("user", recv); err == nil || !strings.Contains(out, notAllowed) {
		t.Errorf("RecvPacket replayed by user: want %q, got err=%v: %s", notAllowed, err, out)
	}
	if out, err := gnoCall("deployer", "UpdateClient", gnoClient, "AA=="); err == nil || !strings.Contains(out, notAllowed) {
		t.Errorf("UpdateClient by deployer: want %q, got err=%v: %s", notAllowed, err, out)
	}
	if got := grc20Balance(t, voucher, receiver); got != want {
		t.Errorf("voucher balance after the refused relays %d, want %d", got, want)
	}
	t.Log("allow-list: RecvPacket by user and UpdateClient by deployer refused")

	// Replay by the relayer key: the router finds the receipt and returns NOOP. (The running
	// relayer signs with the same key; it is idle once the packet is received.)
	out, err := gnoRecv("relayer", recv)
	if err != nil || !strings.Contains(out, `("NOOP" string)`) {
		t.Errorf("replayed RecvPacket: want NOOP, got err=%v: %s", err, out)
	}
	if got := grc20Balance(t, voucher, receiver); got != want {
		t.Errorf("voucher balance after replay %d, want %d", got, want)
	}
	t.Log("replay: NOOP")

	// Like ibc-go v10, the router answers NOOP for a received sequence before it looks at the
	// proof. So the forgery takes a sequence never received, with the amount changed (1000 ->
	// 1001 in the ABI payload), under the same proof: the proof must not verify for it.
	packet, err := base64.StdEncoding.DecodeString(recv[0])
	if err != nil {
		t.Fatal(err)
	}
	word := func(n int64) []byte { w := make([]byte, 32); binary.BigEndian.PutUint64(w[24:], uint64(n)); return w }
	if bytes.Count(packet, word(amount)) != 1 {
		t.Fatalf("amount word appears %d times in the packet", bytes.Count(packet, word(amount)))
	}
	_, n := binary.Uvarint(packet[1:]) // field 1, sequence: 0x08 <varint>
	if packet[0] != 0x08 || n <= 0 {
		t.Fatalf("packet does not start with its sequence: %x", packet[:8])
	}
	fresh := binary.AppendUvarint([]byte{0x08}, 1<<40)
	forgedPacket := append(fresh, bytes.Replace(packet[1+n:], word(amount), word(amount+1), 1)...)
	forged := append([]string{base64.StdEncoding.EncodeToString(forgedPacket)}, recv[1:]...)
	if out, err := gnoRecv("relayer", forged); err == nil {
		t.Errorf("RecvPacket of a forged packet under the real proof: accepted: %s", out)
	}
	if got := grc20Balance(t, voucher, receiver); got != want {
		t.Errorf("voucher balance after the forged packet %d, want %d", got, want)
	}
	t.Logf("forged packet (sequence 2^40, amount %d) under the real proof: rejected", amount+1)
}

func erc20Balance(t *testing.T, token, owner string) *big.Int {
	t.Helper()
	bal := strings.Fields(cast(t, "call", token, "balanceOf(address)(uint256)", owner))[0]
	n, ok := new(big.Int).SetString(bal, 10)
	if !ok {
		t.Fatalf("balanceOf(%s): %q", owner, bal)
	}
	return n
}

// grc20Balance is owner's balance of a voucher of the transfer realm (0 before it exists).
func grc20Balance(t *testing.T, denom, owner string) int64 {
	t.Helper()
	out := string(gnoQuery(t, "vm/qeval", fmt.Sprintf("%s.BalanceOf(%q, %q)", record.Gno.Realms["transfer"], denom, owner)))
	m := regexp.MustCompile(`^\((-?\d+) int64\)`).FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("BalanceOf(%s, %s): %q", denom, owner, out)
	}
	n, _ := strconv.ParseInt(m[1], 10, 64)
	return n
}

func qevalString(t *testing.T, expr string) string {
	t.Helper()
	out := string(gnoQuery(t, "vm/qeval", expr))
	m := regexp.MustCompile(`^\("(.*)" string\)`).FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("%s: %q", expr, out)
	}
	return m[1]
}

// gnoRecv calls the router's RecvPacket(packet, proof, proofHeight) as key.
func gnoRecv(key string, args []string) (string, error) {
	return gnoCall(key, "RecvPacket", args...)
}

// gnoCall calls the router's fn as key (args base64 for []byte, as MsgCall wants) and returns
// gnokey's output; a failed tx is an error.
func gnoCall(key, fn string, args ...string) (string, error) {
	a := []string{"maketx", "call", "-pkgpath", record.Gno.Realms["router"], "-func", fn}
	for _, v := range args {
		a = append(a, "-args", v)
	}
	c := exec.Command("gnokey", append(a, "-gas-wanted", "300000000", "-gas-fee", "10000000ugnot",
		"-broadcast", "-chainid", record.Gno.ChainID, "-remote", strings.Replace(record.Gno.RPC, "http://", "tcp://", 1),
		"-home", record.Gno.GnokeyHome, "-insecure-password-stdin", key)...)
	c.Stdin = strings.NewReader("\n")
	out, err := c.CombinedOutput()
	return string(out), err
}

type gnoEvent struct {
	Type    string `json:"type"`
	PkgPath string `json:"pkg_path"`
	Attrs   []struct {
		Key   string `json:"key"`
		Value string `json:"value"`
	} `json:"attrs"`
}

func (e gnoEvent) attr(k string) string {
	for _, a := range e.Attrs {
		if a.Key == k {
			return a.Value
		}
	}
	return ""
}

type gnoRecvTx struct {
	height   int64
	args     []string // RecvPacket(packet, proof, proofHeight) of the packet looked for; nil: not found
	update   bool     // its tx also updated the client
	inTx     int      // recv_packet events from the counterparty in that tx
	received int      // recv_packet events from the counterparty since the scan start
	gas      string
}

// findGnoRecv scans gno blocks from height from for the router's recv_packet of packet seq from
// ethClient to gnoClient, and returns its transaction's facts and RecvPacket arguments.
func findGnoRecv(t *testing.T, from int64, gnoClient, ethClient, seq string) gnoRecvTx {
	t.Helper()
	router := record.Gno.Realms["router"]
	var r gnoRecvTx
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
		for i, tx := range br.Result.Results.DeliverTx {
			var update, ours bool
			inTx := 0
			for _, e := range tx.ResponseBase.Events {
				if e.PkgPath != router {
					continue
				}
				update = update || (e.Type == "update_client" && e.attr("client_id") == gnoClient)
				if e.Type == "recv_packet" && e.attr("packet_dest_client") == gnoClient && e.attr("packet_source_client") == ethClient {
					inTx++
					ours = ours || e.attr("packet_sequence") == seq
				}
			}
			r.received += inTx
			if !ours {
				continue
			}
			var b struct {
				Result struct {
					Block struct {
						Data struct{ Txs [][]byte }
					}
				}
			}
			getJSON(t, fmt.Sprintf("%s/block?height=%d", record.Gno.RPC, h), &b)
			if i >= len(b.Result.Block.Data.Txs) {
				t.Fatalf("block %d has %d txs, results name tx %d", h, len(b.Result.Block.Data.Txs), i)
			}
			args, err := recvPacketArgs(b.Result.Block.Data.Txs[i], router, seq)
			if err != nil {
				t.Fatalf("gno tx %d at height %d: %v", i, h, err)
			}
			r.height, r.args, r.update, r.inTx, r.gas = h, args, update, inTx, tx.GasUsed
		}
	}
	return r
}

// recvPacketArgs reads the RecvPacket MsgCall's arguments out of an amino std.Tx: Tx field 1
// holds the messages as Any{1 type URL, 2 value}; vm.MsgCall has pkg_path 4, func 5, args 6.
func recvPacketArgs(tx []byte, router, seq string) ([]string, error) {
	msgs, err := protoFields(tx)
	if err != nil {
		return nil, err
	}
	for _, m := range msgs[1] {
		anyMsg, err := protoFields(m)
		if err != nil {
			return nil, err
		}
		if len(anyMsg[1]) != 1 || string(anyMsg[1][0]) != "/vm.m_call" || len(anyMsg[2]) != 1 {
			continue
		}
		call, err := protoFields(anyMsg[2][0])
		if err != nil {
			return nil, err
		}
		if len(call[5]) != 1 || string(call[5][0]) != "RecvPacket" || len(call[4]) != 1 || string(call[4][0]) != router {
			continue
		}
		if len(call[6]) != 3 {
			return nil, fmt.Errorf("RecvPacket with %d args", len(call[6]))
		}
		if packetSequence(string(call[6][0])) != seq {
			continue
		}
		return []string{string(call[6][0]), string(call[6][1]), string(call[6][2])}, nil
	}
	return nil, errors.New("no RecvPacket call to the router")
}

// packetSequence is field 1 (sequence) of a base64 protobuf Packet, "" when unreadable.
func packetSequence(b64 string) string {
	pkt, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(pkt) == 0 || pkt[0] != 0x08 {
		return ""
	}
	v, n := binary.Uvarint(pkt[1:])
	if n <= 0 {
		return ""
	}
	return strconv.FormatUint(v, 10)
}

// protoFields splits protobuf wire bytes into the payloads of their length-delimited fields,
// by field number; varint and fixed fields are skipped.
func protoFields(b []byte) (map[int][][]byte, error) {
	out := map[int][][]byte{}
	for len(b) > 0 {
		key, n := binary.Uvarint(b)
		if n <= 0 {
			return nil, errors.New("bad field key")
		}
		b = b[n:]
		switch key & 7 {
		case 0:
			if _, n = binary.Uvarint(b); n <= 0 {
				return nil, errors.New("bad varint")
			}
			b = b[n:]
		case 1, 5:
			size := map[uint64]int{1: 8, 5: 4}[key&7]
			if len(b) < size {
				return nil, errors.New("truncated fixed field")
			}
			b = b[size:]
		case 2:
			l, n := binary.Uvarint(b)
			if n <= 0 || uint64(len(b)-n) < l {
				return nil, errors.New("truncated field")
			}
			out[int(key>>3)] = append(out[int(key>>3)], b[n:n+int(l)])
			b = b[n+int(l):]
		default:
			return nil, fmt.Errorf("wire type %d", key&7)
		}
	}
	return out, nil
}
