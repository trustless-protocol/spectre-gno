package ibc

import (
	"encoding/hex"
	"testing"
)

func unhex(t *testing.T, s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestPacketVectors(t *testing.T) {
	for _, v := range packetVectors {
		p, err := UnmarshalPacket(unhex(t, v.ProtoHex))
		if err != nil {
			t.Fatalf("seq %d: decode: %v", v.Sequence, err)
		}
		want := Packet{v.Sequence, v.SrcClient, v.DstClient, v.Timeout,
			[]Payload{{v.SrcPort, v.DstPort, v.Version, v.Encoding, unhex(t, v.ValueHex)}}}
		if hex.EncodeToString(want.Marshal()) != v.ProtoHex {
			t.Errorf("seq %d: marshal mismatch", v.Sequence)
		}
		if hex.EncodeToString(p.Marshal()) != v.ProtoHex {
			t.Errorf("seq %d: decode/encode round trip mismatch", v.Sequence)
		}
		if err := p.ValidateBasic(); err != nil {
			t.Errorf("seq %d: %v", v.Sequence, err)
		}
		if got := hex.EncodeToString(CommitPacket(p)); got != v.CommitHex {
			t.Errorf("seq %d: commitment %s, want %s", v.Sequence, got, v.CommitHex)
		}
		if hex.EncodeToString(PacketCommitmentKey(p.SourceClient, p.Sequence)) != v.CommitKey ||
			hex.EncodeToString(PacketReceiptKey(p.DestinationClient, p.Sequence)) != v.ReceiptKey ||
			hex.EncodeToString(PacketAcknowledgementKey(p.DestinationClient, p.Sequence)) != v.AckKey {
			t.Errorf("seq %d: ICS24 key mismatch", v.Sequence)
		}
	}
}

func TestAckVectors(t *testing.T) {
	if hex.EncodeToString(ErrorAcknowledgement()) != ackVectors[1].AppAckHex {
		t.Error("error acknowledgement mismatch")
	}
	for _, v := range ackVectors {
		a, err := UnmarshalAcknowledgement(unhex(t, v.ProtoHex))
		if err != nil {
			t.Fatal(err)
		}
		if err := a.Validate(); err != nil {
			t.Error(err)
		}
		if hex.EncodeToString(a.Marshal()) != v.ProtoHex {
			t.Error("ack round trip mismatch")
		}
		if hex.EncodeToString(CommitAcknowledgement(a)) != v.CommitHex {
			t.Error("ack commitment mismatch")
		}
	}
}

func TestUnmarshalRejects(t *testing.T) {
	good := packetVectors[0].ProtoHex
	cases := map[string]string{
		"truncated":       good[:len(good)-2],
		"unknown field":   good + "3001",           // field 6 varint
		"wrong wire type": "0a01" + good[2:],       // field 1 as bytes
		"field zero":      "0001",
		"varint overflow": "08ffffffffffffffffff02",
		"long length":     "1205" + "6162",
		"bad payload":     "2a023801",              // payload with field 7
	}
	for name, h := range cases {
		if _, err := UnmarshalPacket(unhex(t, h)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, err := UnmarshalAcknowledgement(unhex(t, "1200")); err == nil {
		t.Error("ack with field 2 accepted")
	}
}

func TestValidateBasicRejects(t *testing.T) {
	base := func() Packet {
		return Packet{1, "spectre-0", "gnoland-1", 10, []Payload{{"transfer", "transfer", "ics20-1", "abi", []byte{1}}}}
	}
	mut := []func(p *Packet){
		func(p *Packet) { p.Sequence = 0 },
		func(p *Packet) { p.TimeoutTimestamp = 0 },
		func(p *Packet) { p.SourceClient = "gno-1" },        // < 8 chars
		func(p *Packet) { p.DestinationClient = "a/b-12345" }, // separator
		func(p *Packet) { p.Payloads = nil },
		func(p *Packet) { p.Payloads = append(p.Payloads, p.Payloads[0]) },
		func(p *Packet) { p.Payloads[0].Value = nil },
		func(p *Packet) { p.Payloads[0].Version = " " },
		func(p *Packet) { p.Payloads[0].Encoding = "" },
		func(p *Packet) { p.Payloads[0].SourcePort = "t" },
		func(p *Packet) { p.Payloads[0].Value = make([]byte, MaximumPayloadsSize+1) },
	}
	if err := base().ValidateBasic(); err != nil {
		t.Fatal(err)
	}
	for i, m := range mut {
		p := base()
		m(&p)
		if p.ValidateBasic() == nil {
			t.Errorf("mutation %d accepted", i)
		}
	}
}

func TestValidateClientID(t *testing.T) {
	for _, id := range []string{"spectre-0", "07-tendermint-12", "gnoland-1"} {
		if err := ValidateClientID(id); err != nil {
			t.Errorf("%s: %v", id, err)
		}
	}
	for _, id := range []string{"spectre", "-1", "spectre-", "spe-x", "a-1-", "spectre-99999999999999999999"} {
		if ValidateClientID(id) == nil {
			t.Errorf("%s accepted", id)
		}
	}
}
