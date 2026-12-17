package ethclient

import (
	"encoding/hex"
	"strings"
	"testing"

	"gno.land/p/spectre/ethgroth16"
)

// Tests run on ticket 09's Ethereum devnet capture (fixture_test.gno). Expected
// values come from the Beacon API and the relayer (fixture.json, rpc.json),
// never from this package. Messages are mutated with the small protobuf
// splicer below.

func unhex(t *testing.T, s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func b32(t *testing.T, s string) [32]byte {
	var r [32]byte
	copy(r[:], unhex(t, s))
	return r
}

// --- protobuf splicer (test only) ---

type tfield struct {
	n   int
	wt  int
	u   uint64
	raw []byte
}

func appendVarint(b []byte, v uint64) []byte {
	for v >= 0x80 {
		b = append(b, byte(v)|0x80)
		v >>= 7
	}
	return append(b, byte(v))
}

func split(t *testing.T, msg []byte) []tfield {
	var out []tfield
	for i := 0; i < len(msg); {
		tag, j, err := readVarint(msg, i)
		if err != nil {
			t.Fatal(err)
		}
		f := tfield{n: int(tag >> 3), wt: int(tag & 7)}
		v, k, err := readVarint(msg, j)
		if err != nil {
			t.Fatal(err)
		}
		if f.wt == 0 {
			f.u, i = v, k
		} else {
			f.raw, i = msg[k:k+int(v)], k+int(v)
		}
		out = append(out, f)
	}
	return out
}

func join(fs []tfield) []byte {
	var b []byte
	for _, f := range fs {
		b = appendVarint(b, uint64(f.n<<3|f.wt))
		if f.wt == 0 {
			b = appendVarint(b, f.u)
		} else {
			b = appendVarint(b, uint64(len(f.raw)))
			b = append(b, f.raw...)
		}
	}
	return b
}

// get returns the values of field n.
func get(t *testing.T, msg []byte, n int) [][]byte {
	var out [][]byte
	for _, f := range split(t, msg) {
		if f.n == n {
			out = append(out, f.raw)
		}
	}
	return out
}

// set replaces field n by the given bytes values (none drops it), keeping field order.
func set(t *testing.T, msg []byte, n int, vals ...[]byte) []byte {
	var fs []tfield
	done := false
	for _, f := range split(t, msg) {
		if f.n != n {
			fs = append(fs, f)
			continue
		}
		if !done {
			for _, v := range vals {
				fs = append(fs, tfield{n: n, wt: 2, raw: v})
			}
			done = true
		}
	}
	if !done {
		for _, v := range vals {
			fs = append(fs, tfield{n: n, wt: 2, raw: v})
		}
	}
	return join(fs)
}

func setU(t *testing.T, msg []byte, n int, v uint64) []byte {
	fs := split(t, msg)
	for i := range fs {
		if fs[i].n == n {
			fs[i].u = v
			return join(fs)
		}
	}
	return join(append(fs, tfield{n: n, wt: 0, u: v}))
}

// edit applies f to the single value of field n.
func edit(t *testing.T, msg []byte, n int, f func([]byte) []byte) []byte {
	v := get(t, msg, n)
	if len(v) != 1 {
		t.Fatalf("field %d has %d values", n, len(v))
	}
	return set(t, msg, n, f(append([]byte{}, v[0]...)))
}

func flip(i int) func([]byte) []byte {
	return func(b []byte) []byte {
		b[i] ^= 1
		return b
	}
}

// --- fixture states ---

func created(t *testing.T) *Client {
	c, err := Initialize(ethgroth16.Verifier{}, unhex(t, fxClientState), unhex(t, fxConsensusState))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func rotated(t *testing.T) *Client {
	c := created(t)
	if err := c.Update(unhex(t, fxRotationHeader)); err != nil {
		t.Fatal(err)
	}
	return c
}

func stepped(t *testing.T) *Client {
	c := rotated(t)
	if err := c.Update(unhex(t, fxStepHeader)); err != nil {
		t.Fatal(err)
	}
	return c
}

func expectErr(t *testing.T, name string, err error, want string) {
	if err == nil {
		t.Errorf("%s: accepted", name)
		return
	}
	if !strings.Contains(err.Error(), want) {
		t.Errorf("%s: error %q, want %q", name, err.Error(), want)
	}
}

func path() [][]byte { return [][]byte{unhexMust(fxPath)} }

func unhexMust(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

// --- acceptance ---

func TestSSZAgainstBeaconAPI(t *testing.T) {
	// rpc.json: light_client/bootstrap/<checkpoint root> header.beacon.
	h := BeaconBlockHeader{
		Slot:          512,
		ProposerIndex: 25,
		ParentRoot:    b32(t, "8626097531b7057269c9b53e14f9cee7a4fdaedf6dd61e2d0c8f82f256b81f48"),
		StateRoot:     b32(t, "491919c7bfb557fa841a3a9c373572ee8ccef5ac05e9130e3b9e3fed466c0d8e"),
		BodyRoot:      b32(t, "b99a8068d19cfffbb9e34915ebdf13e4f3c70139b75a4a5309789254d088e38d"),
	}
	if got := HashBeaconHeader(h); got != b32(t, fxCheckpointRoot) {
		t.Errorf("checkpoint root %x", got)
	}
}

func TestSigningRootsAndKeysHash(t *testing.T) {
	c := created(t)
	for _, tc := range []struct{ header, root string }{
		{fxRotationHeader, fxRotationSigningRoot},
		{fxStepHeader, fxStepSigningRoot},
	} {
		h, err := decodeHeader(unhex(t, tc.header))
		if err != nil {
			t.Fatal(err)
		}
		got := SigningRoot(HashBeaconHeader(h.Attested), c.forkVersion(c.epoch(h.SignatureSlot-1)), c.State.GenesisValidatorsRoot)
		if got != b32(t, tc.root) {
			t.Errorf("signing root %x, want %s", got, tc.root)
		}
	}
	con, err := decodeConsensusState(unhex(t, fxConsensusState))
	if err != nil {
		t.Fatal(err)
	}
	if _, kh := CommitteeRootAndKeysHash(con.Current.Pubkeys, con.Current.AggregatePubkey); kh != b32(t, fxKeysHash8) {
		t.Errorf("keys hash %x", kh)
	}
	if k := CommitmentStorageKey(unhex(t, fxPath), c.State.IbcCommitmentSlot); k != b32(t, fxStorageKey) {
		t.Errorf("storage key %x", k)
	}
}

func TestCreateRotateStepMembership(t *testing.T) {
	c := created(t)
	if c.LatestSlot != 512 || c.Committees[8].Fingerprint != b32(t, fxFingerprint8) || c.Committees[9].Fingerprint != b32(t, fxFingerprint9) {
		t.Fatalf("after create: slot %d committees %v", c.LatestSlot, c.Committees)
	}
	if err := c.Update(unhex(t, fxRotationHeader)); err != nil {
		t.Fatal(err)
	}
	if c.LatestSlot != 576 || c.Consensus[576].StateRoot != b32(t, fxRotationStateRoot) || c.Committees[10].Fingerprint != b32(t, fxFingerprint10) {
		t.Fatalf("after rotation: slot %d", c.LatestSlot)
	}
	if err := c.Update(unhex(t, fxStepHeader)); err != nil {
		t.Fatal(err)
	}
	if c.LatestSlot != 592 || c.Consensus[592].StateRoot != b32(t, fxStepStateRoot) || len(c.Committees) != 3 {
		t.Fatalf("after step: slot %d", c.LatestSlot)
	}
	if ts, err := c.TimestampAtHeight(592); err != nil || ts != 1797020557 { // rpc.json finalized execution timestamp
		t.Errorf("timestamp %d %v", ts, err)
	}
	if err := c.VerifyMembership(592, unhex(t, fxMembershipProof), path(), unhex(t, fxCommitment)); err != nil {
		t.Fatal(err)
	}
}

// A rotation may finalize a slot at or before the latest one: it only registers the committee.
func TestLearnOnlyRotation(t *testing.T) {
	c := created(t)
	c.LatestSlot = 576 // as if a step to 576 had been applied
	c.Consensus[576] = Consensus{}
	if err := c.Update(setU(t, unhex(t, fxRotationHeader), 1, 576)); err != nil {
		t.Fatal(err)
	}
	if c.LatestSlot != 576 || c.Consensus[576] != (Consensus{}) || c.Committees[10].Fingerprint != b32(t, fxFingerprint10) {
		t.Errorf("learn-only rotation changed the consensus state or missed the committee")
	}
}

// --- rejections: create ---

func TestCreateRejections(t *testing.T) {
	cs, con := unhex(t, fxClientState), unhex(t, fxConsensusState)
	committee := func(n int) []byte { return get(t, con, n)[0] }
	pubkey0 := get(t, committee(4), 1)[0]
	forgedKey := append([]byte{}, pubkey0...)
	forgedKey[10] ^= 1
	keys := get(t, committee(4), 1)
	forgedKeys := [][]byte{forgedKey, keys[1], keys[2], keys[3]}

	cases := []struct {
		name   string
		cs     []byte
		con    []byte
		expect string
	}{
		{"forged committee key", cs, set(t, con, 4, set(t, committee(4), 1, forgedKeys...)), "committee keys proof"},
		{"fingerprint of another committee", cs, set(t, con, 4, set(t, committee(4), 3, get(t, committee(5), 3)[0])), "committee keys proof"},
		{"proof of another committee", cs, set(t, con, 4, set(t, committee(4), 4, get(t, committee(5), 4)[0])), "committee keys proof"},
		{"forged next committee", cs, set(t, con, 5, set(t, committee(5), 2, get(t, committee(4), 2)[0])), "committee keys proof"},
		{"three keys", cs, set(t, con, 4, set(t, committee(4), 1, keys[:3]...)), "wrong size"},
		{"zero fingerprint", cs, set(t, con, 4, set(t, committee(4), 3, make([]byte, 32))), "zero committee fingerprint"},
		{"no current committee", cs, set(t, con, 4), "missing current"},
		{"short state root", cs, set(t, con, 2, make([]byte, 31)), "wrong length"},
		{"zero slot", cs, setU(t, con, 1, 0), "slot and timestamp"},
		{"committee size 3", setU(t, cs, 4, 3), con, "invalid chain spec"},
		{"zero slots per epoch", setU(t, cs, 9, 0), con, "invalid chain spec"},
		{"short contract address", set(t, cs, 14, make([]byte, 19)), con, "wrong length"},
		{"no fork parameters", set(t, cs, 7), con, "missing fork parameters"},
		{"unknown field", append(append([]byte{}, cs...), 0x98, 0x01, 0x01), con, "unknown field"},
		{"truncated", cs[:len(cs)-1], con, "truncated"},
	}
	for _, tc := range cases {
		_, err := Initialize(ethgroth16.Verifier{}, tc.cs, tc.con)
		expectErr(t, tc.name, err, tc.expect)
	}
	// The chain's committee size must be the verifier's: 8 is a valid spec, not this setup's.
	_, err := Initialize(ethgroth16.Verifier{}, setU(t, cs, 4, 8), con)
	expectErr(t, "committee size 8 under the size-4 verifier", err, "not the verifier's")
	_, err = Initialize(nil, cs, con)
	expectErr(t, "no verifier", err, "not the verifier's")
}

// --- rejections: updates ---

func TestRotationRejections(t *testing.T) {
	rot := unhex(t, fxRotationHeader)
	con := unhex(t, fxConsensusState)
	next := get(t, rot, 7)[0]
	keys := get(t, next, 1)
	forgedKey := append([]byte{}, keys[0]...)
	forgedKey[20] ^= 1

	cases := []struct {
		name   string
		msg    []byte
		expect string
	}{
		// Committee 9 with its own valid committee-keys proof: KeysHash matches its keys,
		// but its root is not the next_sync_committee proven under the attested state.
		{"valid proof of another committee", set(t, rot, 7, get(t, con, 5)[0]), "next sync committee branch"},
		{"forged committee key", set(t, rot, 7, set(t, next, 1, forgedKey, keys[1], keys[2], keys[3])), "committee keys proof"},
		{"forged aggregate key", set(t, rot, 7, edit(t, next, 2, flip(5))), "committee keys proof"},
		{"fingerprint of another committee", set(t, rot, 7, set(t, next, 3, unhex(t, fxFingerprint9))), "committee keys proof"},
		{"tampered next committee branch", set(t, rot, 8, append(get(t, rot, 8)[:5], make([]byte, 32))...), "next sync committee branch"},
		{"short next committee branch", set(t, rot, 8, get(t, rot, 8)[:5]...), "wrong depth"},
		{"branch without committee", set(t, rot, 7), "branch without committee"},
		{"wrong trusted slot", setU(t, rot, 1, 511), "trusted slot"},
		{"step proof over the step header's signing root", set(t, rot, 6, get(t, unhex(t, fxStepHeader), 6)[0]), "invalid step proof"},
	}
	for _, tc := range cases {
		c := created(t)
		expectErr(t, tc.name, c.Update(tc.msg), tc.expect)
		if c.LatestSlot != 512 || len(c.Committees) != 2 {
			t.Errorf("%s: state changed", tc.name)
		}
	}

	// A second committee for period 10: replay the rotation (learn-only) once 10 is registered.
	c := rotated(t)
	expectErr(t, "second committee for a period", c.Update(setU(t, rot, 1, 576)), "already registered")
}

func TestStepRejections(t *testing.T) {
	step := unhex(t, fxStepHeader)
	rot := unhex(t, fxRotationHeader)
	attested := get(t, step, 2)[0]
	finalized := get(t, step, 3)[0]
	execution := get(t, finalized, 2)[0]
	fin := get(t, step, 4)

	cases := []struct {
		name   string
		msg    []byte
		expect string
	}{
		{"step proof over another signing root", set(t, step, 6, get(t, rot, 6)[0]), "invalid step proof"},
		{"attested header changed", set(t, step, 2, setU(t, attested, 2, 63)), "invalid step proof"},
		{"tampered finality branch", set(t, step, 4, append([][]byte{fin[0], fin[1]}, append([][]byte{edit0(fin[2])}, fin[3:]...)...)...), "finality branch"},
		{"tampered finality epoch leaf", set(t, step, 4, append([][]byte{edit0(fin[0])}, fin[1:]...)...), "finality branch"},
		{"short finality branch", set(t, step, 4, fin[:6]...), "wrong depth"},
		{"finalized header changed", set(t, step, 3, set(t, finalized, 1, setU(t, get(t, finalized, 1)[0], 1, 591))), "finality branch"},
		{"wrong execution state root", set(t, step, 3, set(t, finalized, 2, set(t, execution, 3, unhex(t, fxRotationStateRoot)))), "execution branch"},
		{"wrong execution timestamp", set(t, step, 3, set(t, finalized, 2, setU(t, execution, 10, 1797020558))), "execution branch"},
		{"tampered execution branch", set(t, step, 3, set(t, finalized, 3, append([][]byte{edit0(get(t, finalized, 3)[0])}, get(t, finalized, 3)[1:]...)...)), "execution branch"},
		{"no execution payload", set(t, step, 3, set(t, finalized, 2)), "exactly one of execution"},
		{"payload header and block hash", set(t, step, 3, set(t, finalized, 4, get(t, execution, 13)[0])), "exactly one of execution"},
		{"block hash of the wrong length", set(t, step, 3, set(t, set(t, finalized, 2), 4, make([]byte, 31))), "block hash has the wrong length"},
		{"execution header rlp beside a payload header", set(t, step, 9, unhex(t, devnetRawHeader)), "rlp with a pre-Gloas-format header"},
		{"wrong trusted slot", setU(t, step, 1, 512), "trusted slot"},
		{"signature slot in an unregistered period", setU(t, step, 5, 11*64), "no committee registered"},
		{"signature slot not after attested", setU(t, step, 5, 609), "slot order"},
		{"unexpected next committee branch", set(t, step, 8, get(t, rot, 8)...), "branch without committee"},
		{"unknown field", append(append([]byte{}, step...), 0x50, 0x01), "unknown field"},
	}
	for _, tc := range cases {
		c := rotated(t)
		expectErr(t, tc.name, c.Update(tc.msg), tc.expect)
		if c.LatestSlot != 576 || len(c.Consensus) != 2 {
			t.Errorf("%s: state changed", tc.name)
		}
	}

	// The step header before the rotation: built on 576, latest is 512.
	expectErr(t, "step on the checkpoint", created(t).Update(step), "trusted slot")
	// Non-monotonic: the same finalized slot again, anchored on the latest slot.
	expectErr(t, "non-monotonic update", stepped(t).Update(setU(t, step, 1, 592)), "does not advance")
	// Replay.
	expectErr(t, "replayed step", stepped(t).Update(step), "trusted slot")
}

func edit0(b []byte) []byte {
	out := append([]byte{}, b...)
	out[0] ^= 1
	return out
}

// --- rejections: membership ---

func TestMembershipRejections(t *testing.T) {
	c := stepped(t)
	proof := unhex(t, fxMembershipProof)
	commitment := unhex(t, fxCommitment)
	acct := get(t, proof, 1)[0]
	stor := get(t, proof, 2)[0]
	snodes := get(t, stor, 3)
	anodes := get(t, acct, 2)
	otherPath := unhex(t, fxPath)
	otherPath[len(otherPath)-1] = 2 // sequence 2
	badValue := edit0(commitment)

	tamper := func(nodes [][]byte, i int) [][]byte {
		out := append([][]byte{}, nodes...)
		out[i] = append([]byte{}, nodes[i]...)
		out[i][len(out[i])-1] ^= 1
		return out
	}

	cases := []struct {
		name   string
		slot   uint64
		proof  []byte
		path   [][]byte
		value  []byte
		expect string
	}{
		{"wrong value", 592, proof, path(), badValue, "proven value"},
		{"value changed in the proof too", 592, set(t, proof, 2, set(t, stor, 2, badValue)), path(), badValue, "does not hold the value"},
		{"wrong path", 592, proof, [][]byte{otherPath}, commitment, "storage key does not match"},
		{"proof for another key", 592, set(t, proof, 2, set(t, stor, 1, unhex(t, fxStepStateRoot))), path(), commitment, "storage key does not match"},
		{"two path elements", 592, proof, [][]byte{{}, unhex(t, fxPath)}, commitment, "one element"},
		{"tampered storage node", 592, set(t, proof, 2, set(t, stor, 3, tamper(snodes, len(snodes)-1)...)), path(), commitment, "missing"},
		{"missing storage node", 592, set(t, proof, 2, set(t, stor, 3, snodes[:len(snodes)-1]...)), path(), commitment, "missing"},
		{"tampered account node", 592, set(t, proof, 1, set(t, acct, 2, tamper(anodes, len(anodes)-1)...)), path(), commitment, "missing"},
		{"wrong storage root", 592, set(t, proof, 1, set(t, acct, 1, unhex(t, fxStepStateRoot))), path(), commitment, "storage root does not match"},
		{"wrong state root (slot 576)", 576, proof, path(), commitment, "missing the root node"},
		{"unknown slot", 600, proof, path(), commitment, "consensus state not found"},
		{"empty proof", 592, nil, path(), commitment, "missing account or storage proof"},
	}
	for _, tc := range cases {
		expectErr(t, tc.name, c.VerifyMembership(tc.slot, tc.proof, tc.path, tc.value), tc.expect)
	}

	// Non-membership of a stored commitment.
	zeroed := set(t, proof, 2, set(t, stor, 2, make([]byte, 32)))
	expectErr(t, "non-membership of a commitment", c.VerifyNonMembership(592, zeroed, path()), "holds a value")
	expectErr(t, "non-membership with a value", c.VerifyNonMembership(592, proof, path()), "must be zero")
}
