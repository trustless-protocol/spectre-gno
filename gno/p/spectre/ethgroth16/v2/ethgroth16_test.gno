package ethgroth16

import (
	"encoding/hex"
	"testing"
)

// fixture is a real Solidity-target proof over the Sepolia capture (testdata/groth16/v2)
// (fixtures_test.gno), plus the default-options proof of the same witness.
type fixture struct {
	proof, defaultProof string
	input               [3]string
}

type verifyFn func(proof []byte, input [3][32]byte) error

type circuitCase struct {
	name   string
	verify verifyFn
	fx     fixture
}

var circuits = []circuitCase{
	{"committeekeys", VerifyCommitteeKeys, committeeKeysFixture},
	{"step", VerifyStep, stepFixture},
	{"stepfast", VerifyStepFast, stepFastFixture},
}

// r is the BN254 scalar field modulus, written out independently of verifier.gno.
const r = "30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001"

func decode(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("bad hex: %v", err)
	}
	return b
}

func inputs(t *testing.T, fx fixture) [3][32]byte {
	var in [3][32]byte
	for i, s := range fx.input {
		copy(in[i][:], decode(t, s))
	}
	return in
}

// addBE returns a + b over 32-byte big-endian values (no overflow in our uses).
func addBE(a, b []byte) []byte {
	out := make([]byte, 32)
	carry := 0
	for i := 31; i >= 0; i-- {
		s := int(a[i]) + int(b[i]) + carry
		out[i] = byte(s)
		carry = s >> 8
	}
	return out
}

func TestRealProofsVerify(t *testing.T) {
	for _, c := range circuits {
		if err := c.verify(decode(t, c.fx.proof), inputs(t, c.fx)); err != nil {
			t.Errorf("%s: real proof rejected: %v", c.name, err)
		}
	}
}

// Byte ranges of the proof: A [0,64) B [64,192) C [192,256) commitment [256,320) PoK [320,384).
type proofTamper struct {
	name   string
	tamper func(p []byte) []byte
}

var proofTampers = []proofTamper{
	{"A off curve", func(p []byte) []byte { p[63] ^= 1; return p }},
	{"A replaced by C", func(p []byte) []byte { copy(p[0:64], p[192:256]); return p }},
	{"B off curve", func(p []byte) []byte { p[100] ^= 1; return p }},
	{"B x and y swapped", func(p []byte) []byte {
		x := append([]byte{}, p[64:128]...)
		copy(p[64:128], p[128:192])
		copy(p[128:192], x)
		return p
	}},
	{"C off curve", func(p []byte) []byte { p[255] ^= 1; return p }},
	{"C replaced by A", func(p []byte) []byte { copy(p[192:256], p[0:64]); return p }},
	{"commitment off curve", func(p []byte) []byte { p[319] ^= 1; return p }},
	{"commitment replaced by PoK", func(p []byte) []byte { copy(p[256:320], p[320:384]); return p }},
	{"PoK off curve", func(p []byte) []byte { p[383] ^= 1; return p }},
	{"PoK replaced by commitment", func(p []byte) []byte { copy(p[320:384], p[256:320]); return p }},
	{"commitment and PoK zeroed", func(p []byte) []byte {
		for i := 256; i < 384; i++ {
			p[i] = 0
		}
		return p
	}},
	{"truncated", func(p []byte) []byte { return p[:383] }},
	{"extended", func(p []byte) []byte { return append(p, 0) }},
	{"commitment and PoK stripped", func(p []byte) []byte { return p[:256] }},
	{"empty", func(p []byte) []byte { return nil }},
}

func TestTamperedProofsRejected(t *testing.T) {
	for _, c := range circuits {
		for _, tc := range proofTampers {
			p := tc.tamper(decode(t, c.fx.proof))
			if err := c.verify(p, inputs(t, c.fx)); err == nil {
				t.Errorf("%s: %s: accepted", c.name, tc.name)
			}
		}
	}
}

// A proof made with gnark's default options hashes the commitment differently
// from the Solidity target: it verifies in Go but must be rejected here, as on Ethereum.
func TestDefaultOptionsProofRejected(t *testing.T) {
	for _, c := range circuits {
		if err := c.verify(decode(t, c.fx.defaultProof), inputs(t, c.fx)); err == nil {
			t.Errorf("%s: default-options proof accepted", c.name)
		}
	}
}

func TestWrongPublicInputsRejected(t *testing.T) {
	for _, c := range circuits {
		for i := 0; i < 3; i++ {
			in := inputs(t, c.fx)
			in[i][31] ^= 1
			if err := c.verify(decode(t, c.fx.proof), in); err == nil {
				t.Errorf("%s: input %d changed: accepted", c.name, i)
			}
		}
		in := inputs(t, c.fx)
		in[0], in[1] = in[1], in[0]
		if err := c.verify(decode(t, c.fx.proof), in); err == nil {
			t.Errorf("%s: inputs 0 and 1 swapped: accepted", c.name)
		}
		if err := c.verify(decode(t, c.fx.proof), [3][32]byte{}); err == nil {
			t.Errorf("%s: zero inputs: accepted", c.name)
		}
	}
}

// input + R is the same scalar for the curve; like the Solidity verifier, an
// unreduced input must be refused rather than reduced.
func TestUnreducedInputRejected(t *testing.T) {
	for _, c := range circuits {
		for i := 0; i < 3; i++ {
			in := inputs(t, c.fx)
			if in[i][0] >= 0x30 { // input + R would overflow 256 bits; not a valid case
				continue
			}
			copy(in[i][:], addBE(in[i][:], decode(t, r)))
			if err := c.verify(decode(t, c.fx.proof), in); err != ErrInputNotInField {
				t.Errorf("%s: input %d + R: got %v, want ErrInputNotInField", c.name, i, err)
			}
		}
	}
}

// A proof verifies only against its own circuit's key.
func TestProofForAnotherCircuitRejected(t *testing.T) {
	for _, c := range circuits {
		for _, other := range circuits {
			if other.name == c.name {
				continue
			}
			if err := other.verify(decode(t, c.fx.proof), inputs(t, c.fx)); err == nil {
				t.Errorf("%s proof accepted by %s verifier", c.name, other.name)
			}
		}
	}
}
