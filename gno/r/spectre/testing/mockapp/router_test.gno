package mockapp

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"strings"
	"testing"

	"gno.land/p/spectre/ibc"
	"gno.land/r/spectre/router"
	"gno.land/r/spectre/testing/mocklc"
)

// Router realm tests through the mock app and mock light client. Expected
// commitments, keys and protobuf bytes come from ibc-go (vectors_test.gno).
// gno test block time is 1234567890.

const timeout = 1234571490

func unhex(t *testing.T, s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func lcState(height, tsSeconds uint64) []byte {
	b := make([]byte, 16)
	binary.BigEndian.PutUint64(b, height)
	binary.BigEndian.PutUint64(b[8:], tsSeconds*1000000000)
	return b
}

var ethPrefix = []byte{0x0a, 0x00} // merkle prefix [""]

func newClient(cur realm) string {
	id := router.CreateClient(cross(cur), "mocklc", lcState(100, 1234567000), nil)
	router.RegisterCounterparty(cross(cur), id, ethPrefix, "gnoland-1")
	return id
}

func pkt(seq uint64, src, dst string, to uint64, value string) []byte {
	return ibc.Packet{seq, src, dst, to, []ibc.Payload{{Port, Port, "v1", "application/octet-stream", []byte(value)}}}.Marshal()
}

func assertPath(t *testing.T, want string) {
	if len(mocklc.LastPath) != 1 || hex.EncodeToString(mocklc.LastPath[0]) != want {
		t.Errorf("verified path %x, want [%s]", mocklc.LastPath, want)
	}
}

func assertAborts(t *testing.T, name, want string, f func()) {
	r := revive(f)
	if r == nil {
		t.Errorf("%s: accepted", name)
		return
	}
	if msg := r.(string); !strings.Contains(msg, want) {
		t.Errorf("%s: panic %q, want %q", name, msg, want)
	}
}

// Runs first: the client must be mocklc-0 to match the vectors.
func TestFlow(cur realm, t *testing.T) {
	send, recv := packetVectors[3], packetVectors[4]
	id := newClient(cur)
	if id != "mocklc-0" {
		t.Fatalf("client id %s", id)
	}

	// Send: commitment equals ibc-go's for the same packet.
	if seq := Send(cross(cur), id, timeout, []byte("hello")); seq != 1 {
		t.Fatalf("sequence %d", seq)
	}
	if got := hex.EncodeToString(router.GetPacketCommitment(cross(cur), id, 1)); got != send.CommitHex {
		t.Errorf("stored commitment %s, want %s", got, send.CommitHex)
	}

	// Receive: the light client is asked for the counterparty's commitment at
	// the ICS24 key under prefix [""]; receipt and ack commitment are stored.
	if r := router.RecvPacket(cross(cur), unhex(t, recv.ProtoHex), []byte("proof"), 100); r != "SUCCESS" {
		t.Fatalf("recv %s", r)
	}
	assertPath(t, recv.CommitKey)
	if hex.EncodeToString(mocklc.LastValue) != recv.CommitHex || mocklc.LastHeight != 100 {
		t.Errorf("verified value %x at %d", mocklc.LastValue, mocklc.LastHeight)
	}
	if !bytes.Equal(router.GetPacketReceipt(cross(cur), id, 7), []byte{2}) {
		t.Error("receipt not stored")
	}
	if got := hex.EncodeToString(router.GetPacketAcknowledgement(cross(cur), id, 7)); got != ackVectors[2].CommitHex {
		t.Errorf("ack commitment %s", got)
	}

	// Receiving the same packet again is a no-op: no second delivery.
	if r := router.RecvPacket(cross(cur), unhex(t, recv.ProtoHex), []byte("proof"), 100); r != "NOOP" {
		t.Errorf("second recv %s", r)
	}

	// Acknowledge the sent packet: proven ack commitment, commitment cleared.
	if r := router.Acknowledgement(cross(cur), unhex(t, send.ProtoHex), unhex(t, ackVectors[2].ProtoHex), []byte("proof"), 100); r != "SUCCESS" {
		t.Fatalf("ack %s", r)
	}
	assertPath(t, send.AckKey)
	if hex.EncodeToString(mocklc.LastValue) != ackVectors[2].CommitHex {
		t.Errorf("verified ack value %x", mocklc.LastValue)
	}
	if len(router.GetPacketCommitment(cross(cur), id, 1)) != 0 {
		t.Error("commitment not cleared by ack")
	}
	if r := router.Acknowledgement(cross(cur), unhex(t, send.ProtoHex), unhex(t, ackVectors[2].ProtoHex), []byte("proof"), 100); r != "NOOP" {
		t.Errorf("second ack %s", r)
	}

	// Time out a second packet once the counterparty's clock passes it.
	if seq := Send(cross(cur), id, timeout, []byte("x")); seq != 2 {
		t.Fatalf("sequence %d", seq)
	}
	router.UpdateClient(cross(cur), id, lcState(101, timeout))
	if r := router.Timeout(cross(cur), pkt(2, id, "gnoland-1", timeout, "x"), []byte("proof"), 101); r != "SUCCESS" {
		t.Fatalf("timeout %s", r)
	}
	assertPath(t, hex.EncodeToString(ibc.PacketReceiptKey("gnoland-1", 2)))
	if len(router.GetPacketCommitment(cross(cur), id, 2)) != 0 {
		t.Error("commitment not cleared by timeout")
	}

	want := "recv:7,ack:1:ok,timeout:2"
	if got := strings.Join(Log, ","); got != want {
		t.Errorf("app log %q, want %q", got, want)
	}
}

func TestRecvFailureWritesErrorAck(cur realm, t *testing.T) {
	id := newClient(cur)
	n := len(Log)
	if r := router.RecvPacket(cross(cur), pkt(1, "gnoland-1", id, timeout, "fail"), []byte("p"), 100); r != "SUCCESS" {
		t.Fatalf("recv %s", r)
	}
	if got := hex.EncodeToString(router.GetPacketAcknowledgement(cross(cur), id, 1)); got != ackVectors[1].CommitHex {
		t.Errorf("ack commitment %s, want error ack", got)
	}
	if len(Log) != n {
		t.Error("failed receive was logged as delivered")
	}
}

func TestRecvRejects(cur realm, t *testing.T) {
	id := newClient(cur)
	good := pkt(1, "gnoland-1", id, timeout, "v")
	assertAborts(t, "bad proof", "bad proof", func() { router.RecvPacket(cross(cur), good, []byte("bad"), 100) })
	if len(router.GetPacketReceipt(cross(cur), id, 1)) != 0 {
		t.Error("receipt written for rejected packet")
	}
	assertAborts(t, "empty proof", "proof cannot be empty", func() { router.RecvPacket(cross(cur), good, nil, 100) })
	assertAborts(t, "wrong source", "does not match", func() {
		router.RecvPacket(cross(cur), pkt(1, "gnoland-2", id, timeout, "v"), []byte("p"), 100)
	})
	assertAborts(t, "unknown client", "counterparty not found", func() {
		router.RecvPacket(cross(cur), pkt(1, "gnoland-1", "mocklc-99", timeout, "v"), []byte("p"), 100)
	})
	assertAborts(t, "timed out", "timeout elapsed", func() {
		router.RecvPacket(cross(cur), pkt(1, "gnoland-1", id, 1234567890, "v"), []byte("p"), 100)
	})
	assertAborts(t, "garbage", "proto", func() { router.RecvPacket(cross(cur), []byte{0xff}, []byte("p"), 100) })
	assertAborts(t, "invalid packet", "sequence cannot be 0", func() {
		router.RecvPacket(cross(cur), pkt(0, "gnoland-1", id, timeout, "v"), []byte("p"), 100)
	})
	assertAborts(t, "no app", "no app bound", func() {
		bz := ibc.Packet{2, "gnoland-1", id, timeout, []ibc.Payload{{"transfer", "transfer", "v1", "e", []byte{1}}}}.Marshal()
		router.RecvPacket(cross(cur), bz, []byte("p"), 100)
	})
	router.UpdateClient(cross(cur), id, []byte("freeze"))
	assertAborts(t, "frozen client", "not active", func() { router.RecvPacket(cross(cur), good, []byte("p"), 100) })
	assertAborts(t, "update frozen client", "not active", func() {
		router.UpdateClient(cross(cur), id, lcState(200, 1234567000))
	})
}

func TestAckAndTimeoutRejects(cur realm, t *testing.T) {
	id := newClient(cur)
	Send(cross(cur), id, timeout, []byte("v"))
	sent := pkt(1, id, "gnoland-1", timeout, "v")
	okAck := unhex(t, ackVectors[2].ProtoHex)
	assertAborts(t, "tampered packet", "commitment bytes are not equal", func() {
		router.Acknowledgement(cross(cur), pkt(1, id, "gnoland-1", timeout, "w"), okAck, []byte("p"), 100)
	})
	assertAborts(t, "bad ack proof", "bad proof", func() {
		router.Acknowledgement(cross(cur), sent, okAck, []byte("bad"), 100)
	})
	assertAborts(t, "empty ack", "must be of length one", func() {
		router.Acknowledgement(cross(cur), sent, nil, []byte("p"), 100)
	})
	assertAborts(t, "wrong destination", "does not match", func() {
		router.Acknowledgement(cross(cur), pkt(1, id, "gnoland-9", timeout, "v"), okAck, []byte("p"), 100)
	})
	assertAborts(t, "timeout not reached", "timeout not reached", func() {
		router.Timeout(cross(cur), sent, []byte("p"), 100)
	})
	router.UpdateClient(cross(cur), id, lcState(101, timeout))
	assertAborts(t, "bad non-membership proof", "bad proof", func() {
		router.Timeout(cross(cur), sent, []byte("bad"), 101)
	})
	assertAborts(t, "unknown proof height", "consensus state not found", func() {
		router.Timeout(cross(cur), sent, []byte("p"), 102)
	})
	if len(router.GetPacketCommitment(cross(cur), id, 1)) == 0 {
		t.Error("commitment cleared by a rejected message")
	}
}

func TestSendRejects(cur realm, t *testing.T) {
	id := newClient(cur)
	assertAborts(t, "past timeout", "timeout elapsed", func() { Send(cross(cur), id, 1234567890, []byte("v")) })
	assertAborts(t, "timeout beyond 24h", "maximum", func() { Send(cross(cur), id, 1234567890+86401, []byte("v")) })
	ahead := router.CreateClient(cross(cur), "mocklc", lcState(100, 1234569000), nil)
	router.RegisterCounterparty(cross(cur), ahead, ethPrefix, "gnoland-1")
	assertAborts(t, "client clock past timeout", "latest client timestamp", func() { Send(cross(cur), ahead, 1234568000, []byte("v")) })
	assertAborts(t, "empty value", "value cannot be empty", func() { Send(cross(cur), id, timeout, nil) })
	assertAborts(t, "no counterparty", "counterparty not found", func() {
		cid := router.CreateClient(cross(cur), "mocklc", lcState(100, 1234567000), nil)
		Send(cross(cur), cid, timeout, []byte("v"))
	})
	testing.SetRealm(testing.NewCodeRealm("gno.land/r/spectre/other"))
	assertAborts(t, "foreign realm on bound port", "not bound to port", func() {
		router.SendPacket(cross(cur), id, timeout, ibc.Payload{Port, Port, "v1", "e", []byte{1}})
	})
}

func TestRegistrationRejects(cur realm, t *testing.T) {
	id := router.CreateClient(cross(cur), "mocklc", lcState(100, 1234567000), nil)
	assertAborts(t, "unknown client type", "not registered", func() {
		router.CreateClient(cross(cur), "nope", nil, nil)
	})
	assertAborts(t, "bad client state", "mocklc", func() {
		router.CreateClient(cross(cur), "mocklc", []byte{1}, nil)
	})
	assertAborts(t, "empty prefix", "prefix cannot be empty", func() {
		router.RegisterCounterparty(cross(cur), id, nil, "gnoland-1")
	})
	assertAborts(t, "bad counterparty id", "format", func() {
		router.RegisterCounterparty(cross(cur), id, ethPrefix, "gnoland")
	})
	router.RegisterCounterparty(cross(cur), id, ethPrefix, "gnoland-1")
	assertAborts(t, "counterparty twice", "already set", func() {
		router.RegisterCounterparty(cross(cur), id, ethPrefix, "gnoland-2")
	})
	assertAborts(t, "duplicate port", "already bound", func() { router.RegisterApp(cross(cur), Port, app) })
	assertAborts(t, "duplicate client type", "already registered", func() {
		router.RegisterLightClient(cross(cur), "mocklc", nil)
	})

	testing.SetRealm(testing.NewUserRealm(address("g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5")))
	cid := router.CreateClient(cross(cur), "mocklc", lcState(100, 1234567000), nil)
	testing.SetRealm(testing.NewUserRealm(address("g1us8428u2a5satrlxzagqqa5m6vmuze025anjlj")))
	assertAborts(t, "counterparty by non-creator", "CreateClient signer", func() {
		router.RegisterCounterparty(cross(cur), cid, ethPrefix, "gnoland-1")
	})
	testing.SetRealm(testing.NewCodeRealm("gno.land/r/evil/app"))
	assertAborts(t, "app outside namespace", "namespace", func() { router.RegisterApp(cross(cur), "evil", app) })
	assertAborts(t, "client type outside namespace", "namespace", func() {
		router.RegisterLightClient(cross(cur), "evil", nil)
	})
	testing.SetRealm(testing.NewCodeRealm("gno.land/r/spectrex/app"))
	assertAborts(t, "sibling-prefix namespace", "namespace", func() { router.RegisterApp(cross(cur), "evil", app) })
}

// Relayer allow-list (ibc-go v10 MsgUpdateClientConfig). The config is set by
// the client's CreateClient signer here: the router admin is the deployer
// (origin caller at init), and gno test initialises imported realms without one.
//
// testing.SetRealm only takes effect for calls made by the named function that
// called it (not by closures), so each caller-specific call has a helper.
const (
	creator = address("g1jg8mtutu9khhfwc4nxmuhcpftf0pajdhfvsqf5")
	relayer = address("g1kcdd3n0d472g2p5l8svyg9t0wq6h5857nq992f")
	other   = address("g1d598tyfatprdstalqutk62cnzpm3thvyy9mypg")
)

func clientAs(cur realm, a address) string {
	testing.SetRealm(testing.NewUserRealm(a))
	id := router.CreateClient(cross(cur), "mocklc", lcState(100, 1234567000), nil)
	router.RegisterCounterparty(cross(cur), id, ethPrefix, "gnoland-1")
	return id
}

func configAs(cur realm, a address, id, list string) {
	testing.SetRealm(testing.NewUserRealm(a))
	router.UpdateClientConfig(cross(cur), id, list)
}

func updateAs(cur realm, a address, id string, msg []byte) {
	testing.SetRealm(testing.NewUserRealm(a))
	router.UpdateClient(cross(cur), id, msg)
}

func recvAs(cur realm, a address, packet []byte) string {
	testing.SetRealm(testing.NewUserRealm(a))
	return router.RecvPacket(cross(cur), packet, []byte("p"), 100)
}

func ackAs(cur realm, a address, packet, ack []byte) string {
	testing.SetRealm(testing.NewUserRealm(a))
	return router.Acknowledgement(cross(cur), packet, ack, []byte("p"), 100)
}

func timeoutAs(cur realm, a address, packet []byte, height uint64) string {
	testing.SetRealm(testing.NewUserRealm(a))
	return router.Timeout(cross(cur), packet, []byte("p"), height)
}

func recvFromRealm(cur realm, packet []byte) string {
	testing.SetRealm(testing.NewCodeRealm("gno.land/r/spectre/other"))
	return router.RecvPacket(cross(cur), packet, []byte("p"), 100)
}

// listedClient creates a client as creator, sends packet 1 on it and allows
// only relayer.
func listedClient(cur realm, t *testing.T) string {
	id := clientAs(cur, creator)
	Send(cross(cur), id, timeout, []byte("v"))
	configAs(cur, creator, id, relayer.String()+","+creator.String())
	configAs(cur, creator, id, relayer.String()) // replaces the list
	if got := router.AllowedRelayers(id); got != relayer.String() {
		t.Fatalf("allowed relayers %q", got)
	}
	return id
}

func TestClientConfigRejects(cur realm, t *testing.T) {
	id := clientAs(cur, creator)
	for _, c := range []struct {
		name   string
		caller address
		client string
		list   string
		want   string
	}{
		{"config by another user", other, id, other.String(), "unauthorized"},
		{"config by a relayer", relayer, id, relayer.String(), "unauthorized"},
		{"unknown client", creator, "mocklc-99", relayer.String(), "client not found"},
		{"invalid address", creator, id, relayer.String() + ",g1nope", "invalid relayer address"},
		{"trailing comma", creator, id, relayer.String() + ",", "invalid relayer address"},
		{"21 relayers", creator, id, strings.Repeat(relayer.String()+",", 20) + relayer.String(), "must not exceed 20"},
	} {
		assertAborts(t, c.name, c.want, func() { configAs(cur, c.caller, c.client, c.list) })
	}
	if got := router.AllowedRelayers(id); got != "" {
		t.Errorf("rejected configs left allowed relayers %q", got)
	}
}

func TestAllowListRejectsOthers(cur realm, t *testing.T) {
	id := listedClient(cur, t)
	recv := pkt(1, "gnoland-1", id, timeout, "v")
	sent := pkt(1, id, "gnoland-1", timeout, "v")
	okAck := unhex(t, ackVectors[2].ProtoHex)
	n := len(Log)
	want := "relayer g1d598tyfatprdstalqutk62cnzpm3thvyy9mypg is not allowed for client " + id
	assertAborts(t, "update by another user", want, func() { updateAs(cur, other, id, lcState(101, timeout)) })
	assertAborts(t, "recv by another user", want, func() { recvAs(cur, other, recv) })
	assertAborts(t, "ack by another user", want, func() { ackAs(cur, other, sent, okAck) })
	assertAborts(t, "timeout by another user", want, func() { timeoutAs(cur, other, sent, 100) })
	assertAborts(t, "update by the creator", "not allowed", func() { updateAs(cur, creator, id, lcState(101, timeout)) })
	assertAborts(t, "recv by the creator", "not allowed", func() { recvAs(cur, creator, recv) })
	assertAborts(t, "recv through a realm", "not allowed", func() { recvFromRealm(cur, recv) })
	if len(router.GetPacketReceipt(cross(cur), id, 1)) != 0 || len(router.GetPacketCommitment(cross(cur), id, 1)) == 0 || len(Log) != n {
		t.Error("a rejected relayer changed state")
	}

	// The listed relayer relays; its update to 101 shows the rejected ones did not apply.
	updateAs(cur, relayer, id, lcState(101, timeout))
	if r := recvAs(cur, relayer, recv); r != "SUCCESS" {
		t.Fatalf("recv by relayer %s", r)
	}
	if r := timeoutAs(cur, relayer, sent, 101); r != "SUCCESS" {
		t.Fatalf("timeout by relayer %s", r)
	}
	// As in ibc-go, the check comes before the replay NOOP.
	assertAborts(t, "replay by another user", "not allowed", func() { recvAs(cur, other, recv) })
}

func TestAllowListPerClientAndClearable(cur realm, t *testing.T) {
	id := listedClient(cur, t)
	open := clientAs(cur, creator)
	if r := recvAs(cur, other, pkt(1, "gnoland-1", open, timeout, "v")); r != "SUCCESS" {
		t.Errorf("recv by anyone on a client without a list %s", r)
	}
	if r := ackAs(cur, relayer, pkt(1, id, "gnoland-1", timeout, "v"), unhex(t, ackVectors[2].ProtoHex)); r != "SUCCESS" {
		t.Errorf("ack by relayer %s", r)
	}
	configAs(cur, creator, id, "")
	if got := router.AllowedRelayers(id); got != "" {
		t.Errorf("cleared list %q", got)
	}
	updateAs(cur, other, id, lcState(101, timeout)) // open again
}
